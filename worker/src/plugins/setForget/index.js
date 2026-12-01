import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  initVaultSigner as initSubAccountSigner,
  createSubAccount,
  getSubAccount,
  listSubAccounts,
  updateSubAccount,
  deleteSubAccount,
  getUserPreferences,
  saveUserPreferences,
  getUserConfigurationHistory,
  resolveBounds,
  ValidationError,
} from "./subAccountWorker.js";
import {
  getReactiveStatus,
  persistSubscription,
  listSubscriptions,
  readOnChainSubscription,
  readGuardMaxDailyLimit,
  processReactiveCallback,
  LOW_BALANCE_TOPIC,
} from "./reactiveWorker.js";
import { writeLog } from "../../log.js";
import { withPluginSchema } from "./schema.js";
import { walletAuthMiddleware, authorizedAddress, normalizeAddress } from "./auth.js";

const app = new Hono();

// The plugin API is a public web API, but it is not a public *data* API: every
// route below scopes its data to the authenticated wallet. The CORS allowlist
// therefore lists the surfaces the TMA is served from — a wildcard would let
// any site on the internet read the API from a victim's browser.
const ALLOWED_ORIGINS = [
  "https://tma.trestle.website",
  "https://vault.trestle.website",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];
app.use("*", cors({
  origin: (origin) => (ALLOWED_ORIGINS.includes(origin) ? origin : null),
  allowHeaders: ["Content-Type", "X-Trestle-Address", "X-Trestle-Signature", "X-Trestle-Timestamp", "X-Trestle-Uri", "X-Reactive-Callback-Secret"],
  allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
}));

// Simple per-IP rate limiter (best-effort, per-isolate).
//
// Each limiter owns its own bucket map: sharing one map across limiters
// would let traffic on one route exhaust the budget of an unrelated route.
function rateLimit(windowMs, max) {
  const buckets = new Map();
  return async (c, next) => {
    const ip = c.req.header("CF-Connecting-IP") || c.req.header("x-forwarded-for") || "unknown";
    const now = Date.now();
    const bucket = buckets.get(ip) || { count: 0, reset: now + windowMs };
    if (now > bucket.reset) {
      bucket.count = 0;
      bucket.reset = now + windowMs;
    }
    bucket.count += 1;
    buckets.set(ip, bucket);
    if (bucket.count > max) {
      return c.json({ error: "Too many requests" }, 429);
    }
    await next();
  };
}

// Reads are cheap but still bounded; writes get a much smaller budget.
app.use("/api/plugins/set-forget/configuration/*", rateLimit(60_000, 60));
app.use("/api/plugins/set-forget/subaccounts", rateLimit(60_000, 60));
app.use("/api/plugins/set-forget/subaccounts/*", rateLimit(60_000, 60));
app.use("/api/plugins/set-forget/reactive/subscription", rateLimit(60_000, 30));
app.use("/api/plugins/set-forget/reactive/callback", rateLimit(60_000, 30));

// Every per-user route requires a signed assertion from the wallet that owns
// the data. The identity is the recovered address, never the request body.
const requireWallet = walletAuthMiddleware();
app.use("/api/plugins/set-forget/subaccounts", requireWallet);
app.use("/api/plugins/set-forget/subaccounts/*", requireWallet);
app.use("/api/plugins/set-forget/configuration/*", requireWallet);
app.use("/api/plugins/set-forget/reactive/subscription", requireWallet);
app.use("/api/plugins/set-forget/reactive/subscriptions", requireWallet);
app.use("/api/plugins/set-forget/reactive/status", requireWallet);

function ensureInitialized(env) {
  if (env.SIGNER_PRIVATE_KEY) initSubAccountSigner(env.SIGNER_PRIVATE_KEY);
}

/**
 * Resolve the bounds a configuration has to satisfy.
 *
 * The configured bound is the deployment's effective cap. The live guard
 * limit is checked as well, because the guard is what actually rejects an
 * oversized daily cap on-chain — the mirror must never accept a value the
 * chain would refuse.
 */
async function effectiveBounds(env) {
  const bounds = resolveBounds(env);
  try {
    const live = await readGuardMaxDailyLimit(env);
    if (live > 0) {
      bounds.maxDaily = Math.min(bounds.maxDaily, live);
    }
  } catch {
    // The Lasna RPC is unreachable: fall back to the configured bound.
  }
  return bounds;
}

/**
 * Map an exception onto an HTTP status and a message that is safe to return.
 * Internal details (SQL text, stack traces) only ever go to the log.
 */
function failure(c, e, source, user) {
  const status =
    e instanceof ValidationError || e.code === "INVALID_CONFIG" ? 400
    : e.code === "NOT_FOUND" ? 404
    : e.code === "CONFLICT" ? 409
    : e.code === "FORBIDDEN" ? 403
    : 500;

  writeLog(c.env.DB, {
    message: e.message,
    source,
    user: user ?? "unknown",
  }).catch(() => {});

  const message =
    status === 500
      ? "Internal server error"
      : e.message;

  return c.json({ error: message }, status);
}

// Sub-Account API endpoints
app.post("/api/plugins/set-forget/subaccounts", async (c) => {
  try {
    ensureInitialized(c.env);
    const body = await c.req.json();
    const { address, mainVault, ...config } = body;

    if (!address || !mainVault) {
      return c.json({ error: "address and mainVault are required" }, 400);
    }

    // The row belongs to the authenticated wallet, whatever the body claims.
    const owner = authorizedAddress(c, address);
    if (!owner) {
      return c.json({ error: "address does not match the authenticated wallet" }, 403);
    }

    const vaultRef = normalizeAddress(mainVault);
    if (!vaultRef) {
      return c.json({ error: "mainVault must be a valid address" }, 400);
    }

    const subAccount = await createSubAccount(
      c.env.DB,
      owner,
      vaultRef,
      config,
      await effectiveBounds(c.env)
    );

    return c.json(subAccount);
  } catch (e) {
    return failure(c, e, "create-subaccount");
  }
});

app.get("/api/plugins/set-forget/subaccounts", async (c) => {
  try {
    ensureInitialized(c.env);
    const owner = c.get("address");
    const subAccounts = await listSubAccounts(c.env.DB, owner);
    return c.json({ subaccounts: subAccounts });
  } catch (e) {
    return failure(c, e, "list-subaccounts");
  }
});

app.get("/api/plugins/set-forget/subaccounts/:address", async (c) => {
  try {
    ensureInitialized(c.env);
    const owner = authorizedAddress(c, c.req.param("address"));
    if (!owner) {
      return c.json({ error: "address does not match the authenticated wallet" }, 403);
    }

    const subAccount = await getSubAccount(c.env.DB, owner);
    if (!subAccount) {
      return c.json({ error: "Sub-account not found" }, 404);
    }

    return c.json(subAccount);
  } catch (e) {
    return failure(c, e, "get-subaccount", c.req.param("address"));
  }
});

app.put("/api/plugins/set-forget/subaccounts/:address", async (c) => {
  try {
    ensureInitialized(c.env);
    const owner = authorizedAddress(c, c.req.param("address"));
    if (!owner) {
      return c.json({ error: "address does not match the authenticated wallet" }, 403);
    }

    const updates = await c.req.json();
    const subAccount = await updateSubAccount(
      c.env.DB,
      owner,
      updates,
      await effectiveBounds(c.env)
    );

    return c.json(subAccount);
  } catch (e) {
    return failure(c, e, "update-subaccount", c.req.param("address"));
  }
});

app.delete("/api/plugins/set-forget/subaccounts/:address", async (c) => {
  try {
    ensureInitialized(c.env);
    const owner = authorizedAddress(c, c.req.param("address"));
    if (!owner) {
      return c.json({ error: "address does not match the authenticated wallet" }, 403);
    }

    await deleteSubAccount(c.env.DB, owner);
    return c.json({ success: true });
  } catch (e) {
    return failure(c, e, "delete-subaccount", c.req.param("address"));
  }
});

// ─── Per-user configuration API ───────────────────────────────────────────

app.get("/api/plugins/set-forget/configuration/preferences", async (c) => {
  try {
    const owner = c.get("address");
    const preferences = await withPluginSchema(c.env.DB, () =>
      getUserPreferences(c.env.DB, owner)
    );
    return c.json({ preferences });
  } catch (e) {
    return failure(c, e, "get-preferences");
  }
});

app.put("/api/plugins/set-forget/configuration/preferences", async (c) => {
  try {
    const body = await c.req.json();
    const owner = c.get("address");
    const { userAddress, ...preferences } = body;

    // A client may send the address it believes it owns, but the row is always
    // written for the authenticated wallet.
    if (userAddress && normalizeAddress(userAddress) !== owner) {
      return c.json({ error: "address does not match the authenticated wallet" }, 403);
    }

    const saved = await withPluginSchema(c.env.DB, () =>
      saveUserPreferences(c.env.DB, { ...preferences, userAddress: owner })
    );

    return c.json({ preferences: saved });
  } catch (e) {
    return failure(c, e, "save-preferences");
  }
});

app.get("/api/plugins/set-forget/configuration/history", async (c) => {
  try {
    const owner = c.get("address");
    const rawLimit = Number.parseInt(c.req.query("limit") || "50", 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
    const history = await withPluginSchema(c.env.DB, () =>
      getUserConfigurationHistory(c.env.DB, owner, limit)
    );
    return c.json({ history });
  } catch (e) {
    return failure(c, e, "get-configuration-history");
  }
});

// ─── Reactive API endpoints ───────────────────────────────────────────────

/**
 * Create or refresh a reactive subscription for a sub-account.
 *
 * The on-chain subscription is managed by the ReactiveGuard contract on Lasna.
 * A sub-account owner registers and subscribes its own account
 * (`registerSubAccount` + `setupSubscription`, both self-service), so no
 * protocol owner transaction is needed. This endpoint mirrors that state into
 * D1 and reports the live on-chain truth alongside it.
 */
app.post("/api/plugins/set-forget/reactive/subscription", async (c) => {
  try {
    const body = await c.req.json();
    const { subAccountAddress, callbackUrl } = body;

    const owner = authorizedAddress(c, subAccountAddress);
    if (!owner) {
      return c.json({ error: "subAccountAddress does not match the authenticated wallet" }, 403);
    }

    const subAccount = await getSubAccount(c.env.DB, owner);
    if (!subAccount) {
      return c.json({ error: "Sub-account not found" }, 404);
    }

    const resolvedCallbackUrl =
      callbackUrl || `${c.req.url.split("/api/")[0]}/api/plugins/set-forget/reactive/callback`;

    const subscription = await withPluginSchema(c.env.DB, () =>
      persistSubscription(c.env.DB, owner, resolvedCallbackUrl, LOW_BALANCE_TOPIC)
    );

    // Best-effort: surface the live on-chain subscription when the guard has one.
    let onChain = null;
    try {
      onChain = await readOnChainSubscription(c.env, owner);
    } catch {
      onChain = null;
    }

    await writeLog(c.env.DB, {
      level: "info",
      message: `Reactive subscription mirrored for ${owner}`,
      source: "create-subscription",
      user: owner,
    });

    return c.json({
      subscriptionId: subscription.id,
      subAccountAddress: owner,
      callbackUrl: resolvedCallbackUrl,
      lasnaTopic: subscription.lasnaTopic,
      isActive: subscription.isActive,
      config: {
        threshold: subAccount.threshold,
        target: subAccount.target,
        thresholdWei: subAccount.thresholdWei,
        targetWei: subAccount.targetWei,
        cooldown: subAccount.cooldown,
        maxDaily: subAccount.maxDaily,
      },
      onChain,
      events: ["LowBalanceDetected"],
    });
  } catch (e) {
    return failure(c, e, "create-subscription");
  }
});

app.get("/api/plugins/set-forget/reactive/subscriptions", async (c) => {
  try {
    const owner = c.get("address");
    const subscriptions = await withPluginSchema(c.env.DB, () =>
      listSubscriptions(c.env.DB, owner)
    );
    return c.json({ subscriptions });
  } catch (e) {
    return failure(c, e, "list-subscriptions");
  }
});

/**
 * Live Reactive Network status: on-chain guard state from Lasna plus the
 * worker's own pending/last-trigger bookkeeping from D1.
 */
app.get("/api/plugins/set-forget/reactive/status", async (c) => {
  try {
    const owner = c.get("address");
    const status = await withPluginSchema(c.env.DB, () =>
      getReactiveStatus(c.env.DB, c.env, owner)
    );
    return c.json(status);
  } catch (e) {
    return failure(c, e, "get-reactive-status");
  }
});

/**
 * Callback receiver for the Reactive Network / MainVault top-up flow.
 *
 * The callback is delivered by a trusted relay, never by a browser, so it
 * carries a shared secret. Without the secret configured the route refuses
 * every request: an open callback endpoint lets anybody write settlement
 * records for somebody else's sub-account.
 */
app.post("/api/plugins/set-forget/reactive/callback", async (c) => {
  try {
    const secret = c.env.REACTIVE_CALLBACK_SECRET;
    if (!secret) {
      return c.json({ error: "Callback authentication is not configured" }, 503);
    }
    const provided = c.req.header("X-Reactive-Callback-Secret");
    if (!provided || provided !== secret) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const body = await c.req.json();
    const { subAccountAddress, requestId, amount, eventData } = body;

    if (!subAccountAddress) {
      return c.json({ error: "subAccountAddress is required" }, 400);
    }

    const result = await withPluginSchema(c.env.DB, () =>
      processReactiveCallback(c.env.DB, c.env, {
        subAccountAddress,
        requestId,
        amount,
        eventData,
      })
    );

    return c.json(result);
  } catch (e) {
    return failure(c, e, "reactive-callback");
  }
});

// Export the Hono app itself so the parent worker can mount it with
// `app.route("/", setForgetPlugin)`. Hono's route() copies `app.routes` —
// exporting a bare `{ fetch }` object makes the mount throw at worker startup.
export default app;
