import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  initVaultSigner, getVaultSignerAddress,
  getVirtualBalance, getStakingTiers,
  toggleStaking, applyYield, generateSettlementVoucher, processAllYields,
} from "./vault.js";
import { writeLog } from "./log.js";
import setForgetPlugin from "./plugins/setForget/index.js";
import { walletAuthMiddleware, authorizedAddress } from "./plugins/setForget/auth.js";

const app = new Hono();

// The API is served to the TMA (tma.trestle.website) and to the local dev
// server. A wildcard origin would let any site read the API from a visitor's
// browser, so the allowlist is explicit.
const ALLOWED_ORIGINS = [
  "https://tma.trestle.website",
  "https://vault.trestle.website",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];
app.use("/*", cors({
  origin: (origin) => (ALLOWED_ORIGINS.includes(origin) ? origin : null),
  allowHeaders: ["Content-Type", "X-Trestle-Address", "X-Trestle-Signature", "X-Trestle-Timestamp", "X-Trestle-Uri"],
  allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
}));

// Mount Set & Forget plugin routes (/api/plugins/set-forget/*)
app.route("/", setForgetPlugin);

let initialized = false;
function ensureInitialized(env) {
  if (initialized) return;
  if (env.SIGNER_PRIVATE_KEY) initVaultSigner(env.SIGNER_PRIVATE_KEY);
  initialized = true;
}

// The vault routes act on a user's own balances and can sign a settlement
// voucher with the protocol signer key, so the caller has to prove that it
// owns the address it asks for.
const requireWallet = walletAuthMiddleware();
app.use("/api/vault/stake", requireWallet);
app.use("/api/vault/yield/apply", requireWallet);
app.use("/api/vault/settle/request", requireWallet);

/**
 * Map an exception onto a status code and a message that is safe to return.
 * Internal details only ever go to the log.
 */
function failure(c, e, source, user) {
  const status = e.code === "INVALID_CONFIG" ? 400 : e.code === "NOT_FOUND" ? 404 : 500;
  writeLog(c.env.DB, { message: e.message, source, user }).catch(() => {});
  return c.json({ error: status === 500 ? "Internal server error" : e.message }, status);
}

app.get("/api/vault/balance/:address", async (c) => {
  try {
    ensureInitialized(c.env);
    const bal = await getVirtualBalance(c.env.DB, c.req.param("address"));
    return c.json(bal);
  } catch (e) {
    return failure(c, e, "get-balance", c.req.param("address"));
  }
});

app.get("/api/vault/tiers", async (c) => {
  return c.json(getStakingTiers());
});

app.post("/api/vault/stake", async (c) => {
  let address = ""; // declared outside try so the catch block can always log it
  try {
    ensureInitialized(c.env);
    const body = await c.req.json();
    address = body.address || "";
    const { active, tierId } = body;
    if (!address) return c.json({ error: "address required" }, 400);
    const owner = authorizedAddress(c, address);
    if (!owner) {
      return c.json({ error: "address does not match the authenticated wallet" }, 403);
    }
    const result = await toggleStaking(c.env.DB, owner, active, tierId || 0);
    return c.json(result);
  } catch (e) {
    return failure(c, e, "stake", address);
  }
});

app.post("/api/vault/yield/apply", async (c) => {
  let address = ""; // declared outside try so the catch block can always log it
  try {
    const body = await c.req.json();
    address = body.address || "";
    if (!address) return c.json({ error: "address required" }, 400);
    const owner = authorizedAddress(c, address);
    if (!owner) {
      return c.json({ error: "address does not match the authenticated wallet" }, 403);
    }
    const bal = await applyYield(c.env.DB, owner);
    return c.json(bal);
  } catch (e) {
    return failure(c, e, "yield-apply", address);
  }
});

app.post("/api/vault/settle/request", async (c) => {
  let address = ""; // declared outside try so the catch block can always log it
  try {
    ensureInitialized(c.env);
    const body = await c.req.json();
    address = body.address || "";
    if (!address) return c.json({ error: "address required" }, 400);
    const owner = authorizedAddress(c, address);
    if (!owner) {
      return c.json({ error: "address does not match the authenticated wallet" }, 403);
    }
    const result = await generateSettlementVoucher(c.env, owner);
    return c.json(result);
  } catch (e) {
    return failure(c, e, "settle-request", address);
  }
});

app.post("/api/vault/yield/cron", async (c) => {
  try {
    // A missing secret must never pass the check: `undefined !== undefined`
    // is false, which would leave the endpoint open to anybody.
    const expected = c.env.CRON_SECRET;
    const provided = c.req.header("X-Cron-Secret");
    if (!expected || !provided || provided !== expected) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const count = await processAllYields(c.env.DB);
    return c.json({ processed: count });
  } catch (e) {
    return failure(c, e, "yield-cron");
  }
});

export default {
  fetch: app.fetch,
  async scheduled(event, env, ctx) {
    try {
      const count = await processAllYields(env.DB);
      console.log(`[Cron] Processed yields for ${count} active stakers`);
    } catch (e) {
      await writeLog(env.DB, { message: "Cron yield processing failed", details: e.message, source: "cron" });
    }
  },
};
