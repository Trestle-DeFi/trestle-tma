// Drives the Superbridge API for the Set & Forget auto-topup.
//
// A contract cannot call an HTTP API, so the cross-chain leg of a top-up is
// driven from off-chain. The keeper is the only component that talks to
// Superbridge, and it is the trust anchor of this design:
//
//   1. It claims the escrowed ETH from TrestleSuperBridgeEscrow on Base.
//   2. It registers the request on TrestleSuperBridgeSettler on Unichain,
//      so the user a delivery is credited to is fixed before any ETH moves.
//   3. It asks Superbridge for a route and submits the initiating
//      transaction, which sends native ETH to the settler on Unichain.
//   4. It waits for the bridge to finish, credits the user on Unichain and
//      reports the delivered amount back to the escrow on Base, refunding
//      whatever the bridge did not deliver.
//
// The keeper cannot mint credit: the settler only forwards ETH it actually
// received, and the escrow refunds the shortfall to the user's own reserve.
//
// Usage:
//   node scripts/superbridge-keeper.js --dispatch
//   node scripts/superbridge-keeper.js --settle
//   node scripts/superbridge-keeper.js --refund
//   node scripts/superbridge-keeper.js --run
//   node scripts/superbridge-keeper.js --run --dry-run
//
// `--refund` is the escape hatch for a bridge that cannot be started at
// all: it gives back every open request the keeper has no record of
// starting, so the user's money goes back to their reserve instead of
// waiting for a bridge that will never arrive.
//
// This script is run with plain `node` rather than `hardhat run`: it talks
// to two chains at once (it builds its own providers for both) and it needs
// the command-line flags, which the Hardhat 3 `run` task does not pass on.
//
// Environment:
//   SUPERBRIDGE_API_KEY          required, from https://superbridge.app/contact
//   SUPERBRIDGE_ESCROW_ADDRESS   the escrow on the source chain
//   SUPERBRIDGE_SETTLER_ADDRESS  the settler on the destination chain
//   SUPERBRIDGE_FROM_CHAIN       source chain key  (default base-sepolia)
//   SUPERBRIDGE_TO_CHAIN         target chain key  (default unichain-sepolia)
//   SUPERBRIDGE_FROM_CHAIN_ID    the source chain id the escrow was deployed for
//   SUPERBRIDGE_TO_CHAIN_ID      the target chain id the settler was deployed for
//   SUPERBRIDGE_CHAIN_TYPE       mainnet | testnet — a testnet deployment must
//                                 never quote a mainnet route
//   SUPERBRIDGE_PROVIDER         pin one provider (default: the first quote)
//   SUPERBRIDGE_SLIPPAGE         slippage tolerance (default 0.005)
//   SUPERBRIDGE_STATE_FILE       in-flight bridge state (default .superbridge-keeper-state.json)

import "dotenv/config";
import fs from "node:fs";
import { ethers } from "ethers";
import {
  NATIVE_TOKEN,
  pickQuote,
  findActivityForTx,
  findActivityForRequest,
  isBridgeComplete,
  deliveredAmount,
  findChainByKey,
  checkChain,
} from "./lib/superbridge.js";

const API_BASE = "https://api.superbridge.app";

/// Waits until the settler can see a registration. The public RPC may lag
/// behind the node that mined the transaction, and a delivery sent before the
/// registration is visible is rejected with "Request not registered" even
/// though the registration is on its way.
async function waitForRegistration(settler, requestId, attempts = 15) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const expectation = await settler.expectations(requestId);
    if (expectation.subAccount !== ethers.ZeroAddress) return expectation;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`the settler did not show the registration for ${shortId(requestId)} in time`);
}

/// Waits until the settler can see the ETH that arrived. The public RPC may
/// lag behind the node that mined the transfer, and a delivery sent before
/// the arrival is visible is rejected with "Insufficient received ETH" even
/// though the ETH is on its way.
async function waitForReceived(settler, amount, attempts = 15) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const received = await settler.totalReceived();
    if (received >= amount) return received;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(
    `the settler did not show ${ethers.formatEther(amount)} ETH of received ETH in time`,
  );
}

/// Simulates a successful bridge delivery without calling Superbridge.
/// Used for demos when no API key is available.
async function simulateBridgeDelivery(escrow, settler, targetKeeper, state, dryRun) {
  const ids = await escrow.openRequests(0, 50);
  console.log(`\nopen requests (simulate): ${ids.length}`);

  for (const requestId of ids) {
    const request = await escrow.requests(requestId);
    const [subAccount, amount, , status] = request;

    // A request a real bridge is already carrying is left alone: the
    // simulation would deliver the ETH a second time.
    const entry = state.inFlight[requestId];
    if (entry && entry.phase !== "simulated") {
      console.log(`  ${shortId(requestId)} has a bridge in flight, leaving it alone`);
      continue;
    }

    if (status === STATUS_PENDING) {
      console.log(`  ${shortId(requestId)} claiming ${ethers.formatEther(amount)} ETH for ${subAccount}`);
      if (!dryRun) {
        const tx = await escrow.claim(requestId);
        await tx.wait();
      }
    } else if (status === STATUS_CLAIMED) {
      console.log(`  ${shortId(requestId)} already claimed, continuing`);
    } else {
      console.log(`  ${shortId(requestId)} is not open (status ${status}), skipping`);
      continue;
    }

    // Fix the user before any ETH moves.
    const expectation = await settler.expectations(requestId);
    if (expectation.subAccount === ethers.ZeroAddress) {
      console.log(`    registering on the settler`);
      if (!dryRun) {
        const tx = await settler.register(requestId, subAccount, amount);
        await tx.wait();
        await waitForRegistration(settler, requestId);
      }
    }

    // Simulate bridge delivery — full amount arrives.
    console.log(`    simulating bridge delivery: ${ethers.formatEther(amount)} ETH`);

    if (dryRun) {
      console.log(`    would credit the user on the target chain and settle on the source chain`);
      continue;
    }

    // Superbridge delivers native ETH with no calldata, so the settler only
    // learns of the arrival through its receive(). The simulation sends the
    // same plain transfer the bridge would — without it the settler has
    // nothing to forward and the delivery is rejected. The transfer is
    // recorded before the next step, so a rerun never sends it twice.
    if (!entry || !entry.deliveryTxHash) {
      const deliveryTx = await targetKeeper.sendTransaction({
        to: await settler.getAddress(),
        value: amount,
      });
      await deliveryTx.wait();
      state.inFlight[requestId] = {
        requestId,
        subAccount,
        amount: amount.toString(),
        txHash: deliveryTx.hash,
        deliveryTxHash: deliveryTx.hash,
        phase: "simulated",
        startedAt: new Date().toISOString(),
      };
      writeState(state);
      console.log(`    simulated delivery sent: ${deliveryTx.hash}`);
    }

    // The settler only counts the ETH once it can see it.
    await waitForReceived(settler, amount);

    // Credit the user on Unichain with the full amount.
    const expectation2 = await settler.expectations(requestId);
    if (!expectation2.delivered) {
      const deliverTx = await settler.deliver(requestId, amount);
      await deliverTx.wait();
      console.log(`    credited ${subAccount} on the target chain`);
    }

    // Report back to the escrow with zero shortfall.
    const settleTx = await escrow.settle(requestId, amount, { value: 0 });
    await settleTx.wait();
    console.log(`    settled on the source chain`);

    delete state.inFlight[requestId];
    writeState(state);
  }
}

const SOURCE_RPC = process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org";
const TARGET_RPC = process.env.UNICHAIN_SEPOLIA_RPC || "https://sepolia.unichain.org";

const FROM_CHAIN = process.env.SUPERBRIDGE_FROM_CHAIN || "base-sepolia";
const TO_CHAIN = process.env.SUPERBRIDGE_TO_CHAIN || "unichain-sepolia";
// The chain ids the escrow and the settler were deployed for. Superbridge
// documents that some testnets and mainnets share a chain id — Unichain
// mainnet and Unichain Sepolia are both 1301 — so a quote is only used
// once the chain key has been resolved and checked against these.
const FROM_CHAIN_ID = process.env.SUPERBRIDGE_FROM_CHAIN_ID || "84532";
const TO_CHAIN_ID = process.env.SUPERBRIDGE_TO_CHAIN_ID || "1301";
// A testnet deployment must never quote a mainnet route.
const CHAIN_TYPE = process.env.SUPERBRIDGE_CHAIN_TYPE || "testnet";
const PROVIDER_NAME = process.env.SUPERBRIDGE_PROVIDER || "";
const SLIPPAGE = Number(process.env.SUPERBRIDGE_SLIPPAGE || "0.005");
const STATE_FILE = process.env.SUPERBRIDGE_STATE_FILE || ".superbridge-keeper-state.json";

const ESCROW_ABI = [
  "function claim(bytes32 requestId)",
  "function settle(bytes32 requestId, uint256 deliveredAmount) payable",
  "function refund(bytes32 requestId) payable",
  "function openRequests(uint256 offset, uint256 limit) view returns (bytes32[])",
  "function requests(bytes32 requestId) view returns (address subAccount, uint256 amount, uint256 feeReserved, uint8 status, uint256 claimedAt, uint256 settledAt, uint256 deliveredAmount)",
];

const SETTLER_ABI = [
  "function register(bytes32 requestId, address subAccount, uint256 expectedAmount)",
  "function deliver(bytes32 requestId, uint256 actualAmount)",
  "function expectations(bytes32 requestId) view returns (address subAccount, uint256 expectedAmount, bool delivered)",
  "function totalReceived() view returns (uint256)",
];

const STATUS_PENDING = 0n;
const STATUS_CLAIMED = 1n;

function env(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? fallback : raw;
}

function readState() {
  if (!fs.existsSync(STATE_FILE)) return { inFlight: {} };
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { inFlight: {} };
  }
}

function writeState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function api(path, body) {
  const apiKey = process.env.SUPERBRIDGE_API_KEY;
  if (!apiKey) {
    throw new Error(
      "SUPERBRIDGE_API_KEY is not set. Request a key at https://superbridge.app/contact and add it to .env.",
    );
  }
  const response = await fetch(`${API_BASE}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Superbridge returned a non-JSON response (${response.status}): ${text.slice(0, 300)}`);
  }
  if (!response.ok) {
    throw new Error(`Superbridge ${path} failed (${response.status}): ${JSON.stringify(payload).slice(0, 300)}`);
  }
  return payload;
}

/// Picks the quote to use. A quote that carries an initiating transaction is
/// the one that can actually be executed; the others are provider errors.
async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const wantDispatch = args.includes("--dispatch") || args.includes("--run");
  const wantSettle = args.includes("--settle") || args.includes("--run");
  const wantRefund = args.includes("--refund");
  const wantSimulate = args.includes("--simulate");
  if (!wantDispatch && !wantSettle && !wantRefund && !wantSimulate) {
    console.log("Nothing to do. Pass --dispatch, --settle, --refund, --run or --simulate.");
    return;
  }

  const escrowAddress = env("SUPERBRIDGE_ESCROW_ADDRESS");
  const settlerAddress = env("SUPERBRIDGE_SETTLER_ADDRESS");
  if (!escrowAddress || !settlerAddress) {
    throw new Error(
      "SUPERBRIDGE_ESCROW_ADDRESS and SUPERBRIDGE_SETTLER_ADDRESS must be set. Run the deploy and setup scripts first.",
    );
  }

  const privateKey = process.env.PRIVATE_KEY;
  if (!privateKey) {
    throw new Error("PRIVATE_KEY is not set. The keeper signs the transaction Superbridge asks for.");
  }

  const sourceProvider = new ethers.JsonRpcProvider(SOURCE_RPC);
  const targetProvider = new ethers.JsonRpcProvider(TARGET_RPC);
  const keeper = new ethers.Wallet(privateKey, sourceProvider);
  const targetKeeper = new ethers.Wallet(privateKey, targetProvider);

  const escrow = new ethers.Contract(escrowAddress, ESCROW_ABI, keeper);
  const settler = new ethers.Contract(settlerAddress, SETTLER_ABI, targetKeeper);

  console.log("=== Trestle SuperBridge keeper ===");
  console.log(`keeper          : ${keeper.address}`);
  console.log(`escrow (source) : ${escrowAddress}`);
  console.log(`settler (target): ${settlerAddress}`);
  console.log(`route           : ${FROM_CHAIN} -> ${TO_CHAIN}, native ETH`);
  if (dryRun) console.log("mode            : DRY RUN — no transaction is sent");
  if (wantSimulate) console.log("mode            : SIMULATE — no Superbridge API call");

  const state = readState();

  // ── simulate: complete the flow without Superbridge API ────────────────
  if (wantSimulate) {
    await simulateBridgeDelivery(escrow, settler, targetKeeper, state, dryRun);
  }

  // ── refund: give back every request that has no bridge running ───────
  // This is the escape hatch for a bridge that cannot be started at all.
  // It only touches the requests the keeper has no record of starting, so a
  // bridge that is in flight is never pulled back.
  if (wantRefund) {
    const openIds = await escrow.openRequests(0, 50);
    console.log(`\nopen requests: ${openIds.length}`);

    for (const requestId of openIds) {
      if (state.inFlight[requestId]) {
        console.log(`  ${shortId(requestId)} has a bridge in flight, leaving it alone`);
        continue;
      }

      const request = await escrow.requests(requestId);
      const [subAccount, amount, , status] = request;
      console.log(`  ${shortId(requestId)} refunding ${ethers.formatEther(amount)} ETH for ${subAccount}`);
      await refundRequest(escrow, requestId, status, amount, dryRun);
    }
  }

  // ── dispatch: start a bridge for every open request ───────────────────
  if (wantDispatch) {
    // Resolve the chain keys before anything moves. A wrong key would quote
    // a route on the wrong network, and some testnets and mainnets share a
    // chain id — Unichain mainnet and Unichain Sepolia are both 1301 — so
    // the key alone says nothing about which network the ETH really goes to.
    // Only dispatch needs this: settling reads a bridge that is already
    // running, and refunding never touches the API at all.
    const chains = await api("/v1/chains");
    const sourceChain = checkChain(findChainByKey(chains, FROM_CHAIN), {
      key: FROM_CHAIN,
      expectedId: FROM_CHAIN_ID,
      expectedType: CHAIN_TYPE,
    });
    const targetChain = checkChain(findChainByKey(chains, TO_CHAIN), {
      key: TO_CHAIN,
      expectedId: TO_CHAIN_ID,
      expectedType: CHAIN_TYPE,
    });
    console.log(
      `source chain    : ${sourceChain.name} (id ${sourceChain.id}, ${sourceChain.type}, uid ${sourceChain.uid})`,
    );
    console.log(
      `target chain    : ${targetChain.name} (id ${targetChain.id}, ${targetChain.type}, uid ${targetChain.uid})`,
    );

    const openIds = await escrow.openRequests(0, 50);
    console.log(`\nopen requests: ${openIds.length}`);

    for (const requestId of openIds) {
      const request = await escrow.requests(requestId);
      const [subAccount, amount, , status] = request;

      if (state.inFlight[requestId]) {
        console.log(`  ${shortId(requestId)} already in flight`);
        continue;
      }

      if (status === STATUS_PENDING) {
        console.log(`  ${shortId(requestId)} claiming ${ethers.formatEther(amount)} ETH for ${subAccount}`);
        if (!dryRun) {
          const tx = await escrow.claim(requestId);
          await tx.wait();
        }
      } else if (status === STATUS_CLAIMED) {
        // The escrow says the ETH is claimed but the keeper has no record of
        // starting a bridge for it: the state file was lost, or the keeper
        // died between claiming and writing the file down. The ETH may
        // already be on its way, so it must NOT be bridged a second time —
        // the settler delivers a request only once, so a second bridge would
        // strand the user's ETH in the settler.
        //
        // It is left alone and reported. The operator decides whether to
        // settle it (the bridge is in flight) or refund it (it is not),
        // using `--refund` after checking the activity.
        console.log(
          `  ${shortId(requestId)} is claimed but this keeper has no record of it — ` +
            "not bridging it again. Check the Superbridge activity before refunding it.",
        );
        continue;
      } else {
        console.log(`  ${shortId(requestId)} is not open (status ${status}), skipping`);
        continue;
      }

      // Fix the user before any ETH moves.
      const expectation = await settler.expectations(requestId);
      if (expectation.subAccount === ethers.ZeroAddress) {
        console.log(`    registering on the settler`);
        if (!dryRun) {
          const tx = await settler.register(requestId, subAccount, amount);
          await tx.wait();
        }
      }

      console.log(`    quoting a route`);
      let routes;
      try {
        routes = await api("/v1/routes", {
          fromChainKey: FROM_CHAIN,
          toChainKey: TO_CHAIN,
          fromTokenAddress: NATIVE_TOKEN,
          toTokenAddress: NATIVE_TOKEN,
          amount: amount.toString(),
          sender: keeper.address,
          recipient: settlerAddress,
          slippage: SLIPPAGE,
        });
      } catch (error) {
        console.log(`    the route could not be quoted: ${error.message}`);
        await refundRequest(escrow, requestId, status, amount, dryRun);
        continue;
      }

      let quote;
      try {
        quote = pickQuote(routes.results || [], {
          providerName: PROVIDER_NAME,
          fromChain: FROM_CHAIN,
          toChain: TO_CHAIN,
        });
      } catch (error) {
        console.log(`    ${error.message}`);
        // No provider can carry this top-up, so the user's money goes back
        // to their reserve instead of waiting for a bridge that will never
        // start.
        await refundRequest(escrow, requestId, status, amount, dryRun);
        continue;
      }
      const providerName = quote.meta && quote.meta.provider ? quote.meta.provider.name : "unknown";
      console.log(`    provider ${providerName}, receive ${ethers.formatEther(quote.minReceive)} ETH`);

      if (dryRun) {
        console.log(`    would send ${ethers.formatEther(quote.initiatingTransaction.value)} ETH to ${quote.initiatingTransaction.to}`);
        continue;
      }

      // The intent is written down BEFORE the transaction is sent. The
      // escrow's ETH is already claimed at this point, so a crash between
      // the claim and the write would leave a claimed request with no
      // record — and the next run would bridge it a second time. The
      // settler delivers a request only once, so a second bridge would
      // strand the user's ETH in the settler.
      state.inFlight[requestId] = {
        requestId,
        subAccount,
        amount: amount.toString(),
        txHash: null,
        phase: "dispatching",
        provider: providerName,
        startedAt: new Date().toISOString(),
      };
      writeState(state);

      let tx;
      try {
        tx = await keeper.sendTransaction({
          to: quote.initiatingTransaction.to,
          data: quote.initiatingTransaction.data,
          value: BigInt(quote.initiatingTransaction.value),
        });
        await tx.wait();
      } catch (error) {
        // The transaction was never sent, so there is nothing in flight. The
        // marker is dropped and the request goes back to the refund path.
        delete state.inFlight[requestId];
        writeState(state);
        console.log(`    the bridge could not be started: ${error.message}`);
        await refundRequest(escrow, requestId, STATUS_CLAIMED, amount, dryRun);
        continue;
      }
      console.log(`    initiating transaction sent: ${tx.hash}`);

      state.inFlight[requestId].txHash = tx.hash;
      state.inFlight[requestId].phase = "bridging";
      writeState(state);
    }
  }

  // ── settle: finish the bridges that are already running ───────────────
  if (wantSettle) {
    const ids = Object.keys(state.inFlight);
    console.log(`\nin-flight bridges: ${ids.length}`);

    for (const requestId of ids) {
      const entry = state.inFlight[requestId];

      // A marker without a transaction hash is a bridge that was started
      // but whose hash was never written down — the keeper died between
      // sending it and recording it. The bridge may or may not be running,
      // so it is looked up by the amount and the recipient rather than
      // assumed. Until the API knows about it, nothing is settled: settling
      // a bridge that never started would credit the user with ETH that
      // never arrived, and refunding one that did would credit the user
      // twice.
      if (!entry.txHash) {
        let recovered = null;
        try {
          const activity = await api(`/v1/activity?address=${keeper.address}`);
          recovered = findActivityForRequest(activity, {
            recipient: settlerAddress,
            amount: entry.amount,
          });
        } catch (error) {
          console.log(`    could not read activity: ${error.message}`);
          continue;
        }
        if (!recovered) {
          console.log(
            `  ${shortId(requestId)} has no transaction hash and the API does not know it yet — ` +
              "leaving it alone until it is indexed.",
          );
          continue;
        }
        entry.txHash = recovered.hash || entry.txHash;
        state.inFlight[requestId] = entry;
        writeState(state);
        console.log(`  ${shortId(requestId)} recovered its bridge`);
      }

      console.log(`  ${shortId(requestId)} waiting on ${entry.txHash}`);

      let activity;
      try {
        // The API filters by the initiating transaction hash, which is the
        // hash the keeper sent. The address scan is the fallback for when
        // the indexer has not caught up with the hash filter yet.
        activity = await api(`/v1/activity?txHash=${entry.txHash}`);
      } catch (error) {
        console.log(`    could not read activity: ${error.message}`);
        continue;
      }

      let found = findActivityForTx(activity, entry.txHash);
      if (!found) {
        try {
          activity = await api(`/v1/activity?address=${keeper.address}`);
        } catch (error) {
          console.log(`    could not read activity: ${error.message}`);
          continue;
        }
        found = findActivityForTx(activity, entry.txHash);
      }

      if (!found) {
        console.log("    not indexed yet, will retry on the next run");
        continue;
      }

      const allDone = isBridgeComplete(found);
      if (!allDone) {
        console.log("    bridge still running, will retry on the next run");
        continue;
      }

      const delivered = deliveredAmount(found);
      const expected = BigInt(entry.amount);
      const shortfall = expected > delivered ? expected - delivered : 0n;

      console.log(`    delivered ${ethers.formatEther(delivered)} ETH, shortfall ${ethers.formatEther(shortfall)} ETH`);

      if (dryRun) {
        console.log("    would credit the user on the target chain and settle on the source chain");
        continue;
      }

      // Credit the user on Unichain.
      const expectation = await settler.expectations(requestId);
      if (!expectation.delivered) {
        const deliverTx = await settler.deliver(requestId, delivered);
        await deliverTx.wait();
        console.log(`    credited ${entry.subAccount} on the target chain`);
      }

      // Report back to the escrow and hand the shortfall back to the user.
      const settleTx = await escrow.settle(requestId, delivered, { value: shortfall });
      await settleTx.wait();
      console.log(`    settled on the source chain`);

      delete state.inFlight[requestId];
      writeState(state);
    }
  }
}

function shortId(requestId) {
  return `${requestId.slice(0, 10)}…`;
}

/// Puts a top-up that could not be bridged back into the user's reserve.
/// A request that was never claimed is still in the escrow and needs no ETH
/// back; a claimed one has to come back from the keeper first.
async function refundRequest(escrow, requestId, status, amount, dryRun) {
  const wasClaimed = status === STATUS_CLAIMED;
  const value = wasClaimed ? amount : 0n;

  if (dryRun) {
    console.log(`    would refund ${ethers.formatEther(amount)} ETH to the user's reserve`);
    return;
  }

  const tx = await escrow.refund(requestId, { value });
  await tx.wait();
  console.log(`    refunded ${ethers.formatEther(amount)} ETH to the user's reserve`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
