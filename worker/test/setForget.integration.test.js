// Integration test for the Set & Forget plugin routes.
//
// Boots the real worker with `wrangler dev` in local mode (so D1 is a real
// local SQLite database and the worker is the actual deployed entrypoint) and
// drives the plugin's HTTP routes.
//
// Every per-user route requires a signed assertion from the wallet that owns
// the data, so the suite signs with a throw-away test key and then proves
// that the API refuses unauthenticated calls and other wallets' addresses.
//
// The reactive status assertions read the REAL ReactiveGuard on Lasna, so this
// test verifies the on-chain wiring end to end.
//
// Run with: node --test test/setForget.integration.test.js
// Opt out with: SKIP_INTEGRATION_TESTS=1 npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createPublicClient, http, keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildAuthMessage } from "../src/plugins/setForget/auth.js";

// Live deployment (contracts/deployments/*.json, Superbridge redeploy 2026-12-01):
//   TrestleSubAccount       0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740  Unichain Sepolia (1301)
//   TrestleSuperBridgeSettler 0xC878166Bc446cb6Db91Dc55e9CcD1405834bc06B  Unichain Sepolia (1301)
//   TrestleReactiveGuard    0x6A08C1eE8102B41935a758b5E3093b075113E615  Lasna (5318007)
//   TrestleMainVault        0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a  Base Sepolia (84532)
//   TrestleSuperBridgeEscrow 0xB8d1dE2A292eeB8d2aEF27D5294cD077F007e9c4  Base Sepolia (84532)
// The previous vault, 0x33F04DEa7F26a7Ef5FEE9dBDbA8751CEC60bB213, still holds
// the reserves of the users who have not migrated.
const GUARD_ADDRESS = "0x6A08C1eE8102B41935a758b5E3093b075113E615";
const MAIN_VAULT = "0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a";
// The guard keys subscriptions by the user that owns the sub-account — that
// is the address holding the live on-chain subscription.
const SUB_ACCOUNT = "0x9280b24542a52cEE54a78dB65A497D8BeC4BAB94";
const ORIGIN_CONTRACT = "0x5c6F85EdcCC12E4B0c096bd002fD27699B7Ae740";
const ORIGIN_CHAIN_ID = 1301;
const LOW_BALANCE_TOPIC =
  "0x51ade1b66b4d8c165822344a89904b54817158763b47b9faacee15c7645199ec";
const CALLBACK_SECRET = "integration-secret";

// The port is picked at run time. A fixed port is a trap: when a previous
// run leaves its `wrangler dev` behind, the new one cannot bind, and the
// test's HTTP requests quietly reach the OLD server — which answers with
// the OLD configuration and fails the assertions for reasons that have
// nothing to do with the code under test. A port nobody else is using
// cannot be answered by a stranger.
let PORT = Number(process.env.SET_FORGET_TEST_PORT || 0);
let BASE = `http://127.0.0.1:${PORT}`;
const WORKER_DIR = fileURLToPath(new URL("..", import.meta.url));
const SKIP = Boolean(process.env.SKIP_INTEGRATION_TESTS);
const READY_TIMEOUT_MS = Number(
  process.env.SET_FORGET_READY_TIMEOUT_MS || 120_000
);

// A throw-away key that only ever signs test assertions. It is never funded
// and never used on-chain.
const testAccount = privateKeyToAccount(
  "0x1111111111111111111111111111111111111111111111111111111111111111"
);
const TEST_ADDRESS = testAccount.address.toLowerCase();

let wrangler;
let persistDir;
let serverOutput = "";

const integrationTest = SKIP ? test.skip : test;

/**
 * Sign a fresh assertion for the local worker origin.
 */
async function authHeaders(account = testAccount) {
  const timestamp = new Date().toISOString();
  const message = buildAuthMessage({
    uri: BASE,
    address: account.address.toLowerCase(),
    timestamp,
  });
  const signature = await account.signMessage({ message });
  return {
    "X-Trestle-Address": account.address.toLowerCase(),
    "X-Trestle-Signature": signature,
    "X-Trestle-Timestamp": timestamp,
    "X-Trestle-Uri": BASE,
  };
}

async function waitForServer(timeoutMs = READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (wrangler && wrangler.exitCode !== null) {
      throw new Error(
        `wrangler dev exited with code ${wrangler.exitCode}\n${serverOutput}`
      );
    }
    try {
      // A public route: every per-user route needs a signed assertion.
      const res = await fetch(`${BASE}/api/vault/tiers`);
      if (res.ok) {
        // The route answered — but is it OUR server? If the port was taken
        // before wrangler could bind it, the answer came from a stranger.
        if (wrangler && wrangler.exitCode !== null) {
          throw new Error(
            `wrangler dev exited with code ${wrangler.exitCode}\n${serverOutput}`
          );
        }
        return;
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes("wrangler dev exited")) throw e;
      // not up yet
    }
    await sleep(500);
  }
  throw new Error(
    `wrangler dev did not become ready within ${timeoutMs}ms\n${serverOutput}`
  );
}

/// Asks the OS for a port nobody is using.
async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

before(async () => {
  if (SKIP) {
    return;
  }

  if (!PORT) {
    PORT = await freePort();
    BASE = `http://127.0.0.1:${PORT}`;
  }

  // Fresh local state per run so the suite never depends on leftovers from a
  // previous run (the reactive status reflects the D1 mirror, not just the chain).
  persistDir = await mkdtemp(join(tmpdir(), "trestle-setforget-"));

  wrangler = spawn(
    "npx",
    [
      "wrangler",
      "dev",
      "--local",
      "--port",
      String(PORT),
      "--ip",
      "127.0.0.1",
      "--persist-to",
      persistDir,
      "--var",
      `REACTIVE_CALLBACK_SECRET:${CALLBACK_SECRET}`,
      "--log-level",
      "error",
    ],
    {
      cwd: WORKER_DIR,
      env: { ...process.env, WRANGLER_LOG: "error" },
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group so we can tear down the whole tree (npx -> wrangler).
      detached: true,
    }
  );
  wrangler.stdout.on("data", (chunk) => {
    serverOutput += chunk.toString();
  });
  wrangler.stderr.on("data", (chunk) => {
    serverOutput += chunk.toString();
  });
  await waitForServer();
});

after(async () => {
  if (SKIP) {
    return;
  }

  if (wrangler?.pid) {
    try {
      process.kill(-wrangler.pid, "SIGTERM");
    } catch {
      try {
        wrangler.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  await sleep(500);

  if (persistDir) {
    await rm(persistDir, { recursive: true, force: true }).catch(() => {});
  }
});

async function call(path, init) {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const jsonPost = (body, headers = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

const jsonPut = (body, headers = {}) => ({
  method: "PUT",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

integrationTest(
  "per-user routes refuse calls without a signed assertion",
  async () => {
    const anonymous = await call("/api/plugins/set-forget/subaccounts");
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.json));

    const anonymousPreferences = await call(
      "/api/plugins/set-forget/configuration/preferences"
    );
    assert.equal(anonymousPreferences.status, 401);

    const anonymousStatus = await call(
      "/api/plugins/set-forget/reactive/status"
    );
    assert.equal(anonymousStatus.status, 401);
  }
);

integrationTest(
  "a signed assertion only grants access to the wallet that signed it",
  async () => {
    const headers = await authHeaders();
    const victim = "0x2222222222222222222222222222222222222222";

    // A body that names somebody else is rejected even with a valid signature.
    const foreignCreate = await call(
      "/api/plugins/set-forget/subaccounts",
      jsonPost(
        {
          address: victim,
          mainVault: MAIN_VAULT,
          threshold: "0.01",
          target: "0.05",
          cooldown: 300,
          maxDaily: 10,
        },
        headers
      )
    );
    assert.equal(foreignCreate.status, 403, JSON.stringify(foreignCreate.json));

    const foreignRead = await call(
      `/api/plugins/set-forget/subaccounts/${victim}`,
      { headers }
    );
    assert.equal(foreignRead.status, 403);

    const foreignDelete = await call(
      `/api/plugins/set-forget/subaccounts/${victim}`,
      { method: "DELETE", headers }
    );
    assert.equal(foreignDelete.status, 403);

    const foreignPreferences = await call(
      "/api/plugins/set-forget/configuration/preferences",
      jsonPut({ userAddress: victim, riskLevel: "high" }, headers)
    );
    assert.equal(foreignPreferences.status, 403);
  }
);

integrationTest(
  "schema is created on demand and sub-account CRUD round-trips in camelCase",
  async () => {
    const headers = await authHeaders();
    const address = TEST_ADDRESS;

    // Start from a clean slate to prove the self-heal creates the tables.
    await call(`/api/plugins/set-forget/subaccounts/${address}`, {
      method: "DELETE",
      headers,
    });

    const created = await call(
      "/api/plugins/set-forget/subaccounts",
      jsonPost(
        {
          address,
          mainVault: MAIN_VAULT,
          threshold: "0.01",
          target: "0.05",
          cooldown: 300,
          maxDaily: 10,
        },
        headers
      )
    );

    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(created.json.address, address);
    assert.equal(created.json.mainVault, MAIN_VAULT.toLowerCase());
    assert.equal(created.json.maxDaily, 10);
    assert.equal(created.json.isActive, true);
    assert.equal(created.json.threshold, "0.01");

    const list = await call("/api/plugins/set-forget/subaccounts", { headers });
    assert.equal(list.status, 200);
    assert.equal(list.json.subaccounts.length, 1);
    assert.equal(list.json.subaccounts[0].address, address);
    assert.equal(list.json.subaccounts[0].maxDaily, 10);

    // Creating the same wallet twice updates the one row instead of
    // creating a duplicate or refusing the request: the sub-account
    // already exists on-chain, so the worker has to accept the call and
    // re-point it rather than make the user unable to configure it.
    const duplicate = await call(
      "/api/plugins/set-forget/subaccounts",
      jsonPost(
        {
          address,
          mainVault: MAIN_VAULT,
          threshold: "0.03",
          target: "0.06",
          cooldown: 600,
          maxDaily: 9,
        },
        headers
      )
    );
    assert.equal(duplicate.status, 200, JSON.stringify(duplicate.json));
    assert.equal(duplicate.json.threshold, "0.03");
    assert.equal(duplicate.json.maxDaily, 9);

    const afterDuplicate = await call("/api/plugins/set-forget/subaccounts", {
      headers,
    });
    assert.equal(afterDuplicate.status, 200);
    assert.equal(
      afterDuplicate.json.subaccounts.length,
      1,
      "the wallet must still have exactly one sub-account row"
    );

    // The update bug: camelCase `maxDaily` was previously rejected.
    const updated = await call(
      `/api/plugins/set-forget/subaccounts/${address}`,
      jsonPut({ maxDaily: 7, threshold: "0.02" }, headers)
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.maxDaily, 7);
    assert.equal(updated.json.threshold, "0.02");

    const single = await call(`/api/plugins/set-forget/subaccounts/${address}`, {
      headers,
    });
    assert.equal(single.status, 200);
    assert.equal(single.json.maxDaily, 7);
  }
);

integrationTest(
  "per-user top-up settings are validated against protocol bounds",
  async () => {
    const headers = await authHeaders();

    const invalidTarget = await call(
      "/api/plugins/set-forget/subaccounts",
      jsonPost(
        {
          address: TEST_ADDRESS,
          mainVault: MAIN_VAULT,
          threshold: "0.05",
          target: "0.01",
          cooldown: 300,
          maxDaily: 10,
        },
        headers
      )
    );
    assert.equal(invalidTarget.status, 400, JSON.stringify(invalidTarget.json));
    assert.match(invalidTarget.json.error, /target must be greater/i);

    const shortCooldown = await call(
      "/api/plugins/set-forget/subaccounts",
      jsonPost(
        {
          address: TEST_ADDRESS,
          mainVault: MAIN_VAULT,
          threshold: "0.01",
          target: "0.05",
          cooldown: 10,
          maxDaily: 10,
        },
        headers
      )
    );
    assert.equal(shortCooldown.status, 400, JSON.stringify(shortCooldown.json));
    assert.match(shortCooldown.json.error, /cooldown/i);

    // A non-numeric cooldown used to be stored as 0.
    const nanCooldown = await call(
      "/api/plugins/set-forget/subaccounts",
      jsonPost(
        {
          address: TEST_ADDRESS,
          mainVault: MAIN_VAULT,
          threshold: "0.01",
          target: "0.05",
          cooldown: "abc",
          maxDaily: 10,
        },
        headers
      )
    );
    assert.equal(nanCooldown.status, 400, JSON.stringify(nanCooldown.json));
    assert.match(nanCooldown.json.error, /cooldown/i);

    // A fractional cooldown cannot be written to a uint64 on-chain.
    const fractionalCooldown = await call(
      "/api/plugins/set-forget/subaccounts",
      jsonPost(
        {
          address: TEST_ADDRESS,
          mainVault: MAIN_VAULT,
          threshold: "0.01",
          target: "0.05",
          cooldown: 300.5,
          maxDaily: 10,
        },
        headers
      )
    );
    assert.equal(
      fractionalCooldown.status,
      400,
      JSON.stringify(fractionalCooldown.json)
    );

    const excessiveLimit = await call(
      "/api/plugins/set-forget/subaccounts",
      jsonPost(
        {
          address: TEST_ADDRESS,
          mainVault: MAIN_VAULT,
          threshold: "0.01",
          target: "0.05",
          cooldown: 300,
          maxDaily: 5000,
        },
        headers
      )
    );
    assert.equal(excessiveLimit.status, 400, JSON.stringify(excessiveLimit.json));
    assert.match(excessiveLimit.json.error, /max daily/i);
  }
);

integrationTest(
  "preferences and configuration history are stored per user",
  async () => {
    const headers = await authHeaders();

    const saved = await call(
      "/api/plugins/set-forget/configuration/preferences",
      jsonPut(
        {
          userAddress: TEST_ADDRESS,
          autoTopupEnabled: false,
          notificationsEnabled: true,
          riskLevel: "high",
          gasOptimization: false,
        },
        headers
      )
    );
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.preferences.riskLevel, "high");
    assert.equal(saved.json.preferences.autoTopupEnabled, false);
    assert.equal(saved.json.preferences.userAddress, TEST_ADDRESS);

    const loaded = await call(
      "/api/plugins/set-forget/configuration/preferences",
      { headers }
    );
    assert.equal(loaded.status, 200, JSON.stringify(loaded.json));
    assert.equal(loaded.json.preferences.riskLevel, "high");
    assert.equal(loaded.json.preferences.gasOptimization, false);

    const invalid = await call(
      "/api/plugins/set-forget/configuration/preferences",
      jsonPut({ userAddress: TEST_ADDRESS, riskLevel: "extreme" }, headers)
    );
    assert.equal(invalid.status, 400, JSON.stringify(invalid.json));

    const history = await call(
      "/api/plugins/set-forget/configuration/history",
      { headers }
    );
    assert.equal(history.status, 200, JSON.stringify(history.json));
    assert.ok(history.json.history.length >= 1);
    const keys = history.json.history.map((entry) => entry.settingKey);
    assert.ok(
      keys.includes("maxDaily") || keys.includes("threshold"),
      `expected per-user history entries, got ${keys.join(",")}`
    );
    // A limit outside the accepted range is clamped instead of failing the
    // whole query.
    const clamped = await call(
      "/api/plugins/set-forget/configuration/history?limit=abc",
      { headers }
    );
    assert.equal(clamped.status, 200, JSON.stringify(clamped.json));
  }
);

integrationTest(
  "reactive subscription persists to D1 for the authenticated wallet",
  async () => {
    const headers = await authHeaders();

    const res = await call(
      "/api/plugins/set-forget/reactive/subscription",
      jsonPost(
        {
          subAccountAddress: TEST_ADDRESS,
          callbackUrl:
            "https://vault.trestle.website/api/plugins/set-forget/reactive/callback",
        },
        headers
      )
    );

    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(typeof res.json.subscriptionId, "number");
    assert.notEqual(res.json.subscriptionId, 0);
    assert.equal(res.json.subAccountAddress, TEST_ADDRESS);
    assert.equal(
      res.json.lasnaTopic,
      keccak256(toHex("LowBalanceDetected(address,uint256,uint256,uint64)"))
    );
    assert.equal(res.json.lasnaTopic, LOW_BALANCE_TOPIC);

    // Subscribing again updates the same row instead of adding a second one.
    const again = await call(
      "/api/plugins/set-forget/reactive/subscription",
      jsonPost({ subAccountAddress: TEST_ADDRESS }, headers)
    );
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.subscriptionId, res.json.subscriptionId);

    const subscriptions = await call(
      "/api/plugins/set-forget/reactive/subscriptions",
      { headers }
    );
    assert.equal(subscriptions.status, 200);
    assert.equal(subscriptions.json.subscriptions.length, 1);
  }
);

integrationTest(
  "reactive status reports live on-chain guard state, not placeholders",
  async () => {
    const headers = await authHeaders();
    const status = await call("/api/plugins/set-forget/reactive/status", {
      headers,
    });
    assert.equal(status.status, 200, JSON.stringify(status.json));

    // The mirrored subscription exists in D1. The throw-away test wallet has
    // no live subscription on Lasna, so the on-chain count is zero — the live
    // guard is verified separately against the deployed account.
    assert.equal(status.json.subscriptionCount, 1);
    assert.equal(status.json.onChainSubscriptionCount, 0);
    assert.equal(status.json.isConnected, true);
    assert.equal(status.json.guardAddress, GUARD_ADDRESS);
    assert.equal(status.json.pendingCount, 0);

    // The guard points at the deployed origin contract and callback recipient.
    assert.equal(status.json.guardConfig.originChainId, ORIGIN_CHAIN_ID);
    assert.equal(
      status.json.guardConfig.originContract.toLowerCase(),
      ORIGIN_CONTRACT.toLowerCase()
    );
    assert.equal(status.json.guardConfig.lowBalanceTopic, LOW_BALANCE_TOPIC);
    assert.equal(
      status.json.guardConfig.callbackRecipient.toLowerCase(),
      MAIN_VAULT.toLowerCase()
    );

    // Status now reflects the mirrored subscription.
    assert.equal(status.json.subscriptions.length, 1);
    assert.equal(status.json.subscriptions[0].subAccountAddress, TEST_ADDRESS);
  }
);

integrationTest(
  "the live guard still holds the on-chain subscription of the deployed account",
  async () => {
    // The plugin API only ever shows the caller's own subscription, so the
    // live on-chain wiring is verified directly against Lasna.
    const client = createPublicClient({
      transport: http("https://lasna-rpc.rnk.dev/"),
    });

    const subscription = await client.readContract({
      address: GUARD_ADDRESS,
      abi: [
        {
          type: "function",
          name: "subscriptions",
          stateMutability: "view",
          inputs: [{ name: "subAccount", type: "address" }],
          outputs: [
            {
              type: "tuple",
              components: [
                { name: "subAccount", type: "address" },
                { name: "maxDailyRefills", type: "uint64" },
                { name: "dailyRefillCount", type: "uint64" },
                { name: "lastRefillDay", type: "uint256" },
                { name: "lastCooldownAt", type: "uint256" },
                { name: "cooldown", type: "uint64" },
                { name: "lastEventHash", type: "bytes32" },
                { name: "isActive", type: "bool" },
                { name: "createdAt", type: "uint256" },
              ],
            },
          ],
        },
      ],
      functionName: "subscriptions",
      args: [SUB_ACCOUNT],
    });

    assert.equal(subscription.subAccount.toLowerCase(), SUB_ACCOUNT.toLowerCase());
    assert.equal(subscription.isActive, true);
    assert.equal(Number(subscription.maxDailyRefills), 10);
    assert.equal(typeof Number(subscription.dailyRefillCount), "number");
    assert.ok(subscription.dailyRefillCount >= 0);
  }
);

integrationTest(
  "callback endpoint requires the shared secret and records the top-up",
  async () => {
    const unauthenticated = await call(
      "/api/plugins/set-forget/reactive/callback",
      jsonPost({
        subAccountAddress: TEST_ADDRESS,
        requestId: "0x" + "ab".repeat(32),
        amount: "1000000000000000",
      })
    );
    assert.equal(unauthenticated.status, 401, JSON.stringify(unauthenticated.json));

    const res = await call(
      "/api/plugins/set-forget/reactive/callback",
      jsonPost(
        {
          subAccountAddress: TEST_ADDRESS,
          requestId: "0x" + "ab".repeat(32),
          amount: "1000000000000000",
          eventData: { source: "reactive-guard" },
        },
        { "X-Reactive-Callback-Secret": CALLBACK_SECRET }
      )
    );

    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.success, true);

    // A replayed request id may not change the settled amount.
    const replay = await call(
      "/api/plugins/set-forget/reactive/callback",
      jsonPost(
        {
          subAccountAddress: TEST_ADDRESS,
          requestId: "0x" + "ab".repeat(32),
          amount: "2000000000000000",
        },
        { "X-Reactive-Callback-Secret": CALLBACK_SECRET }
      )
    );
    assert.equal(replay.status, 409, JSON.stringify(replay.json));

    const headers = await authHeaders();
    const status = await call("/api/plugins/set-forget/reactive/status", {
      headers,
    });
    assert.ok(status.json.lastTrigger, "lastTrigger should be set after a callback");
  }
);

integrationTest(
  "callback for an unknown sub-account is rejected",
  async () => {
    const res = await call(
      "/api/plugins/set-forget/reactive/callback",
      jsonPost(
        {
          subAccountAddress: "0x1111111111111111111111111111111111111111",
          requestId: "0x" + "cd".repeat(32),
          amount: "1000000000000000",
        },
        { "X-Reactive-Callback-Secret": CALLBACK_SECRET }
      )
    );

    assert.equal(res.status, 404, JSON.stringify(res.json));
    assert.match(res.json.error, /not found/i);
  }
);
