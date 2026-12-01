// The parts of the Superbridge API response the keeper has to understand.
//
// These are kept apart from the keeper script itself because they are the
// part that cannot be checked against a live API without a key: the parsing
// and the selection rules are exercised here against recorded response
// shapes instead.

/// The native token on every chain Superbridge supports. A route for native
/// ETH uses this as both the source and the target token.
export const NATIVE_TOKEN = "0x0000000000000000000000000000000000000000";

/// Picks the quote to use out of a `/v1/routes` response.
///
/// A quote that carries an initiating transaction is the one that can
/// actually be executed; the others are provider errors. When a provider is
/// pinned, only that provider's executable quote is accepted, and the error
/// names the providers that were available.
export function pickQuote(results, { providerName = "", fromChain = "", toChain = "" } = {}) {
  const quotes = (results || [])
    .map((entry) => entry && entry.result)
    .filter((quote) => quote && quote.initiatingTransaction);

  if (quotes.length === 0) {
    const reasons = (results || [])
      .map((entry) => (entry && entry.result && entry.result.error ? entry.result.error : null))
      .filter(Boolean);
    throw new Error(
      `No executable route from ${fromChain} to ${toChain}: ${JSON.stringify(reasons).slice(0, 300)}`,
    );
  }

  if (providerName) {
    const pinned = quotes.find(
      (quote) => quote.meta && quote.meta.provider && quote.meta.provider.name === providerName,
    );
    if (!pinned) {
      const available = quotes.map(
        (quote) => quote.meta && quote.meta.provider && quote.meta.provider.name,
      );
      throw new Error(`Provider ${providerName} is not available. Available: ${available.join(", ")}`);
    }
    return pinned;
  }

  return quotes[0];
}

/// Finds the activity that belongs to a bridge the keeper started.
export function findActivityForTx(activity, txHash) {
  const items = Array.isArray(activity)
    ? activity
    : (activity && (activity.results || activity.activities)) || [];
  if (!txHash) return undefined;
  const wanted = txHash.toLowerCase();
  return items.find((item) =>
    item &&
    item.steps &&
    item.steps.some(
      (step) =>
        step &&
        step.confirmation &&
        step.confirmation.transactionHash &&
        step.confirmation.transactionHash.toLowerCase() === wanted,
    ),
  );
}

/// Finds a bridge by the amount and the recipient it was sent to.
///
/// This is the recovery path for a keeper that sent a bridge but died before
/// it recorded the transaction hash: the hash is unknown, but the amount and
/// the recipient are known. The most recent match wins, because a bridge
/// that was started later is the one still running.
export function findActivityForRequest(activity, { recipient = "", amount = "" } = {}) {
  const items = Array.isArray(activity)
    ? activity
    : (activity && (activity.results || activity.activities)) || [];
  if (!recipient) return undefined;

  const wantedAmount = amount === "" ? undefined : String(amount);
  const matches = items.filter((item) => {
    if (!item) return false;
    // The activity records the recipient as `to`.
    if (String(item.to || "").toLowerCase() !== recipient.toLowerCase()) return false;
    if (wantedAmount === undefined) return true;
    const itemAmount = item.amount ?? item.receiveAmount;
    return itemAmount !== undefined && String(itemAmount) === wantedAmount;
  });

  if (matches.length === 0) return undefined;
  // The most recent one is the one that is still running.
  return matches[matches.length - 1];
}

/// Whether every step of a bridge has finished.
///
/// A step is finished when its transaction is `done` (or `auto`, which
/// Superbridge uses for a transaction it sent itself) or when its wait is
/// `done`. A step of an unknown kind is not treated as finished, so a new
/// step type cannot be silently skipped.
export function isBridgeComplete(activity) {
  if (!activity || !Array.isArray(activity.steps) || activity.steps.length === 0) return false;
  return activity.steps.every((step) => {
    if (!step) return false;
    if (step.type === "transaction") {
      return step.transactionStatus === "done" || step.transactionStatus === "auto";
    }
    if (step.type === "wait") {
      return step.waitStatus === "done";
    }
    return false;
  });
}

/// The amount a completed bridge delivered, as a BigInt.
export function deliveredAmount(activity) {
  if (!activity) return 0n;
  const raw = activity.receiveAmount ?? activity.amount ?? "0";
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

/// Finds the chain a `/v1/chains` response lists under a chain key.
///
/// A chain may carry several keys, so the key can be anywhere in the array.
/// An ambiguous key — one that matches more than one chain — is refused
/// rather than picked from: Superbridge documents that some testnets and
/// mainnets share a chain id, so a key that resolves to the wrong network
/// would move real funds.
export function findChainByKey(chains, chainKey) {
  const wanted = String(chainKey || "").toLowerCase();
  if (!wanted) return undefined;
  const matches = (Array.isArray(chains) ? chains : []).filter(
    (chain) =>
      chain &&
      Array.isArray(chain.keys) &&
      chain.keys.some((key) => String(key).toLowerCase() === wanted),
  );
  if (matches.length === 0) return undefined;
  if (matches.length > 1) {
    throw new Error(
      `The chain key "${chainKey}" matches ${matches.length} chains ` +
        `(${matches.map((chain) => `${chain.name} id ${chain.id}`).join(", ")}). ` +
        "Use a different key, or the chain uid.",
    );
  }
  return matches[0];
}

/// Checks that a resolved chain really is the network the keeper expects.
///
/// The chain id is the hard check: it is what the escrow and the settler
/// were deployed for, and a quote for a different network would send the
/// user's ETH somewhere their contracts are not. The type check keeps a
/// testnet deployment from quoting a mainnet route.
export function checkChain(chain, { key, expectedId, expectedType }) {
  if (!chain) {
    throw new Error(`Superbridge does not know a chain with the key "${key}".`);
  }
  if (expectedId !== undefined && expectedId !== null && expectedId !== "") {
    if (String(chain.id) !== String(expectedId)) {
      throw new Error(
        `The chain key "${key}" resolves to ${chain.name} (id ${chain.id}), ` +
          `but chain ${expectedId} was expected. Set SUPERBRIDGE_FROM_CHAIN / ` +
          "SUPERBRIDGE_TO_CHAIN to the right key, or fix the expected chain id.",
      );
    }
  }
  if (expectedType && chain.type && chain.type !== expectedType) {
    throw new Error(
      `The chain key "${key}" resolves to ${chain.name}, which is a ${chain.type}, ` +
        `but a ${expectedType} was expected.`,
    );
  }
  return chain;
}

