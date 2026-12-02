import { createPublicClient, http, keccak256, toHex } from "viem";
import { normalizeAddress } from "./auth.js";
import {
  ValidationError,
  NotFoundError,
  ConflictError,
} from "./subAccountWorker.js";

// ─── On-chain configuration ────────────────────────────────────────────────
// ReactiveGuard lives on Lasna (Reactive Network testnet, chainId 5318007).
export const DEFAULT_GUARD_ADDRESS = "0x6A08C1eE8102B41935a758b5E3093b075113E615";
export const DEFAULT_LASNA_RPC = "https://lasna-rpc.rnk.dev/";

// The vault refuses a top-up below this amount, so the mirror never records
// one either (contracts/src/TrestleMainVault.sol, MIN_TOPUP_AMOUNT).
export const MIN_TOPUP_AMOUNT = 1_000_000_000_000_000;

// topic0 of the origin-chain event the guard reacts to:
//   LowBalanceDetected(address indexed subAccount, uint256 currentBalance, uint256 targetTopUp, uint64 sequence)
export const LOW_BALANCE_TOPIC = keccak256(
  toHex("LowBalanceDetected(address,uint256,uint256,uint64)")
);

// The per-user Subscription struct. The deployed guard may still run the
// previous version, which had no `cooldown` field, so the worker decodes
// both layouts and keeps working before and after the redeploy.
const SUBSCRIPTION_COMPONENTS = [
  { name: "subAccount", type: "address" },
  { name: "maxDailyRefills", type: "uint64" },
  { name: "dailyRefillCount", type: "uint64" },
  { name: "lastRefillDay", type: "uint256" },
  { name: "lastCooldownAt", type: "uint256" },
  { name: "cooldown", type: "uint64" },
  { name: "lastEventHash", type: "bytes32" },
  { name: "isActive", type: "bool" },
  { name: "createdAt", type: "uint256" },
];

const LEGACY_SUBSCRIPTION_COMPONENTS = SUBSCRIPTION_COMPONENTS.filter(
  (component) => component.name !== "cooldown"
);

// The guard's default cooldown, used when reading a pre-redeploy guard whose
// Subscription struct has no `cooldown` field.
const DEFAULT_COOLDOWN = 300;

const GUARD_ABI = [
  {
    type: "function",
    name: "ORIGIN_CHAIN_ID",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "ORIGIN_CONTRACT",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "LOW_BALANCE_TOPIC",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "callbackRecipient",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "maxDailyRefillsLimit",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint64" }],
  },
  {
    type: "function",
    name: "getSubscriptionStatus",
    stateMutability: "view",
    inputs: [{ name: "subAccount", type: "address" }],
    outputs: [
      {
        type: "tuple",
        components: SUBSCRIPTION_COMPONENTS,
      },
    ],
  },
];

// Same ABI, but for a guard that still runs the previous Subscription struct.
const LEGACY_GUARD_ABI = GUARD_ABI.map((entry) =>
  entry.name === "getSubscriptionStatus"
    ? {
        ...entry,
        outputs: [
          {
            type: "tuple",
            components: LEGACY_SUBSCRIPTION_COMPONENTS,
          },
        ],
      }
    : entry
);

export function guardConfig(env = {}) {
  return {
    guardAddress: env.REACTIVE_GUARD_ADDRESS || DEFAULT_GUARD_ADDRESS,
    rpcUrl: env.LASNA_RPC_URL || DEFAULT_LASNA_RPC,
  };
}

function lasnaClient(env = {}) {
  const { rpcUrl } = guardConfig(env);
  return createPublicClient({ transport: http(rpcUrl) });
}

// ─── D1 helpers ────────────────────────────────────────────────────────────

/**
 * Read the on-chain subscription for a sub-account from the ReactiveGuard.
 */
export async function readOnChainSubscription(env, subAccountAddress) {
  const { guardAddress } = guardConfig(env);
  const client = lasnaClient(env);

  let status;
  let legacy = false;
  try {
    status = await client.readContract({
      address: guardAddress,
      abi: GUARD_ABI,
      functionName: "getSubscriptionStatus",
      args: [subAccountAddress],
    });
  } catch {
    // A guard deployed before the per-user cooldown existed returns the old
    // Subscription layout. Fall back to it so the worker keeps working until
    // the guard is redeployed with the new bytecode.
    status = await client.readContract({
      address: guardAddress,
      abi: LEGACY_GUARD_ABI,
      functionName: "getSubscriptionStatus",
      args: [subAccountAddress],
    });
    legacy = true;
  }

  return {
    subAccount: status.subAccount,
    isActive: status.isActive,
    createdAt: Number(status.createdAt),
    lastEventHash: status.lastEventHash,
    lastCooldownAt: Number(status.lastCooldownAt),
    // The per-user cooldown is a live on-chain value the user chose.
    cooldown: Number(status.cooldown ?? DEFAULT_COOLDOWN),
    maxDailyRefills: Number(status.maxDailyRefills),
    dailyRefillCount: Number(status.dailyRefillCount),
    lastRefillDay: Number(status.lastRefillDay),
    // True when the guard is still running the pre-redeploy bytecode.
    legacy,
  };
}

/**
 * The on-chain subscription state the UI needs to explain *why* a top-up was
 * or was not triggered.
 *
 * `cooldown` is the per-user value the user chose on-chain. It has to travel
 * with the rest of the state: without it the UI can say that a cooldown
 * exists but not how long is left, which is the one thing a user asking
 * "why did nothing happen?" actually wants to know.
 */
export function onChainState(chain) {
  return {
    isActive: chain.isActive,
    cooldown: chain.cooldown,
    maxDailyRefills: chain.maxDailyRefills,
    dailyRefillCount: chain.dailyRefillCount,
    lastRefillDay: chain.lastRefillDay,
    lastCooldownAt: chain.lastCooldownAt,
    lastEventHash: chain.lastEventHash,
    createdAt: chain.createdAt,
  };
}

/**
 * Read the protocol-wide cap on daily refills from the guard.
 *
 * Every contract in the path enforces its own limit, so the effective bound
 * is the strictest one. The guard's cap is the binding limit in the current
 * deployment (the registry allows 1000 daily spends and the vault 100 daily
 * requests, but the guard only permits 10 daily refills).
 */
export async function readGuardMaxDailyLimit(env = {}) {
  const { guardAddress } = guardConfig(env);
  const client = lasnaClient(env);
  const limit = await client.readContract({
    address: guardAddress,
    abi: GUARD_ABI,
    functionName: "maxDailyRefillsLimit",
  });
  return Number(limit);
}

/**
 * Read the live Reactive Network configuration from the guard on Lasna.
 */
export async function readOnChainGuardConfig(env) {  const { guardAddress } = guardConfig(env);
  const client = lasnaClient(env);
  const [originChainId, originContract, lowBalanceTopic, recipient] = await Promise.all([
    client.readContract({ address: guardAddress, abi: GUARD_ABI, functionName: "ORIGIN_CHAIN_ID" }),
    client.readContract({ address: guardAddress, abi: GUARD_ABI, functionName: "ORIGIN_CONTRACT" }),
    client.readContract({ address: guardAddress, abi: GUARD_ABI, functionName: "LOW_BALANCE_TOPIC" }),
    client.readContract({ address: guardAddress, abi: GUARD_ABI, functionName: "callbackRecipient" }),
  ]);
  return {
    originChainId: Number(originChainId),
    originContract,
    lowBalanceTopic: `0x${lowBalanceTopic.toString(16).padStart(64, "0")}`,
    callbackRecipient: recipient,
  };
}

function mapSubscription(row) {
  return {
    id: row.id,
    subAccountAddress: row.sub_account_address,
    lasnaTopic: row.lasna_topic,
    callbackUrl: row.callback_url,
    isActive: !!row.is_active,
    lastCheck: row.last_check ?? null,
    createdAt: row.created_at,
  };
}

/**
 * Persist a subscription in D1. Re-subscribing the same sub-account updates
 * the existing row rather than creating a duplicate.
 */
export async function persistSubscription(db, subAccountAddress, callbackUrl, lasnaTopic = LOW_BALANCE_TOPIC) {
  const owner = normalizeAddress(subAccountAddress);
  if (!owner) {
    throw new ValidationError("subAccountAddress must be a valid wallet address");
  }
  const now = Math.floor(Date.now() / 1000);

  // The unique index on sub_account_address makes this an upsert: two
  // concurrent requests for the same sub-account can no longer leave two
  // subscription rows behind.
  await db.prepare(
    "INSERT INTO reactive_subscriptions (sub_account_address, lasna_topic, callback_url, is_active, last_check, created_at) VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(sub_account_address) DO UPDATE SET callback_url = excluded.callback_url, lasna_topic = excluded.lasna_topic, is_active = 1, last_check = excluded.last_check"
  ).bind(owner, lasnaTopic, callbackUrl, now, now).run();

  const row = await db.prepare(
    "SELECT * FROM reactive_subscriptions WHERE sub_account_address = ?"
  ).bind(owner).first();

  return mapSubscription(row);
}

/**
 * List the mirrored subscriptions. When an address is given only that
 * wallet's rows are returned.
 */
export async function listSubscriptions(db, address = null) {
  const owner = address ? normalizeAddress(address) : null;
  if (address && !owner) return [];
  const { results } = owner
    ? await db.prepare(
        "SELECT * FROM reactive_subscriptions WHERE sub_account_address = ? ORDER BY created_at DESC"
      ).bind(owner).all()
    : await db.prepare(
        "SELECT * FROM reactive_subscriptions ORDER BY created_at DESC"
      ).all();
  return (results || []).map(mapSubscription);
}

/**
 * Build the aggregate status the TMA plugin renders.
 *
 * `isConnected` reflects real reachability of the Lasna RPC — it is never faked.
 * `subscriptionCount` is the number of active on-chain subscriptions mirrored
 * in D1; `pendingCount` and `lastTrigger` come from the worker's own D1 state.
 */
export async function getReactiveStatus(db, env = {}, address = null) {
  const { guardAddress } = guardConfig(env);
  const owner = address ? normalizeAddress(address) : null;

  let onChainSubscriptionCount = 0;
  let isConnected = false;
  let lastError;
  let subscriptions = [];
  let guardConfigState = null;

  try {
    guardConfigState = await readOnChainGuardConfig(env);
    isConnected = true;
  } catch (e) {
    lastError = `Lasna RPC unreachable: ${e.message}`;
  }

  // Merge the D1 mirror with live on-chain truth where possible.
  const stored = await listSubscriptions(db, owner).catch(() => []);
  // The mirror and the chain are two independent facts. `subscriptionCount`
  // is what the app has on file; `onChainSubscriptionCount` is what the
  // guard really holds. They used to be the same number, which hid the
  // difference between "mirrored" and "live".
  const mirroredSubscriptionCount = stored.length;
  subscriptions = await Promise.all(
    stored.map(async (sub) => {
      const configRow = await db
        .prepare(
          "SELECT threshold, target, cooldown, max_daily FROM sub_accounts WHERE user_address = ?"
        )
        .bind(sub.subAccountAddress)
        .first()
        .catch(() => null);

      const userConfig = configRow
        ? {
            threshold: String(configRow.threshold),
            target: String(configRow.target),
            cooldown: Number(configRow.cooldown),
            maxDaily: Number(configRow.max_daily),
          }
        : null;

      if (!isConnected) return { ...sub, config: userConfig };
      try {
        const chain = await readOnChainSubscription(env, sub.subAccountAddress);
        return {
          ...sub,
          isActive: chain.isActive,
          config: userConfig,
          onChain: onChainState(chain),
        };
      } catch {
        return { ...sub, config: userConfig };
      }
    })
  );
  onChainSubscriptionCount = subscriptions.filter((sub) => sub.onChain?.isActive).length;

  const pendingRow = owner
    ? await db.prepare(
        "SELECT COUNT(*) AS c FROM topup_requests WHERE status = 'pending' AND sub_account_address = ?"
      ).bind(owner).first().catch(() => null)
    : await db.prepare(
        "SELECT COUNT(*) AS c FROM topup_requests WHERE status = 'pending'"
      ).first().catch(() => null);

  const lastEventRow = owner
    ? await db.prepare(
        "SELECT MAX(timestamp) AS t FROM sub_account_events WHERE sub_account_address = ?"
      ).bind(owner).first().catch(() => null)
    : await db.prepare(
        "SELECT MAX(timestamp) AS t FROM sub_account_events"
      ).first().catch(() => null);

  const lastTriggerTs = lastEventRow?.t ? Number(lastEventRow.t) : null;

  return {
    subscriptionCount: mirroredSubscriptionCount,
    onChainSubscriptionCount,
    pendingCount: pendingRow ? Number(pendingRow.c) : 0,
    lastTrigger: lastTriggerTs ? new Date(lastTriggerTs * 1000).toISOString() : null,
    isConnected,
    guardAddress,
    subscriptions,
    ...(guardConfigState ? { guardConfig: guardConfigState } : {}),
    ...(lastError ? { lastError } : {}),
  };
}

/**
 * Handle a reactive callback delivered to the worker's callback endpoint.
 * Records the top-up request and emits an audit event.
 */
export async function processReactiveCallback(db, env, { subAccountAddress, requestId, amount, eventData }) {
  const owner = normalizeAddress(subAccountAddress);
  if (!owner) {
    throw new ValidationError("subAccountAddress must be a valid wallet address");
  }

  const subAccount = await db.prepare(
    "SELECT * FROM sub_accounts WHERE user_address = ?"
  ).bind(owner).first();

  if (!subAccount) {
    throw new NotFoundError(`Sub-account not found: ${owner}`);
  }
  if (!subAccount.is_active) {
    throw new ValidationError(`Sub-account is not active: ${owner}`);
  }

  // The vault refuses a top-up below MIN_TOPUP_AMOUNT, so the mirror never
  // records one either.
  const parsedAmount = Number(amount ?? 0);
  if (!Number.isFinite(parsedAmount) || !Number.isInteger(parsedAmount) || parsedAmount < MIN_TOPUP_AMOUNT) {
    throw new ValidationError(`Amount must be at least ${MIN_TOPUP_AMOUNT} wei`);
  }

  const now = Math.floor(Date.now() / 1000);

  if (requestId) {
    const existing = await db.prepare(
      "SELECT * FROM topup_requests WHERE request_id = ?"
    ).bind(requestId).first();

    if (existing) {
      // A request id is recorded once. A second callback for the same id may
      // not change the amount that was already settled.
      if (String(existing.amount) !== String(parsedAmount)) {
        throw new ConflictError(`Request ${requestId} was already recorded with a different amount`);
      }
    } else {
      await db.prepare(
        `INSERT INTO topup_requests (request_id, sub_account_address, amount, status, created_at, callback_triggered_at, expires_at, callback_data)
         VALUES (?, ?, ?, 'settled', ?, ?, ?, ?)`
      ).bind(
        requestId,
        owner,
        String(parsedAmount),
        now,
        now,
        now + 3600,
        eventData ? JSON.stringify(eventData) : null
      ).run();
    }
  }

  await db.prepare(
    "INSERT INTO sub_account_events (sub_account_address, event_type, current_balance, target_top_up, timestamp, details) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(
    owner,
    "TopUpReceived",
    // The callback carries the refill amount, not the resulting balance.
    null,
    String(parsedAmount),
    now,
    eventData ? JSON.stringify(eventData) : null
  ).run();

  return { success: true, requestId, amount: String(parsedAmount), timestamp: now };
}