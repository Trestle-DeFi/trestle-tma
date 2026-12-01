// Authentication for the Set & Forget plugin API.
//
// The plugin API is an off-chain index of on-chain state. It is still
// per-user data: a sub-account row, a preference row and a configuration
// history belong to exactly one wallet. Before this module existed every
// route trusted a client-supplied `address`, so any caller could read or
// write another user's rows.
//
// The caller therefore proves control of the wallet with a signature over a
// short, time-boxed message. The worker recovers the address from the
// signature and uses THAT address as the identity — the address in the body
// or query string is only ever accepted when it matches the recovered one.

import { isAddress, recoverMessageAddress } from "viem";

/** A signed assertion is valid for five minutes. */
export const AUTH_MAX_AGE_MS = 5 * 60 * 1000;

/** The version tag is part of the signed message, so old assertions never replay. */
const AUTH_DOMAIN = "trestle-setforget-v1";

/**
 * The origins a signed assertion may be issued for. The public API hosts are
 * listed explicitly; anything on localhost is allowed so a developer can run
 * the TMA and the worker locally.
 */
const ALLOWED_ASSERTION_ORIGINS = [
  "https://tma.trestle.website",
  "https://vault.trestle.website",
];

/**
 * Check that a URI may be used in a signed assertion.
 *
 * @param {string} uri
 * @returns {boolean}
 */
export function isAllowedAssertionUri(uri) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (ALLOWED_ASSERTION_ORIGINS.includes(parsed.origin)) return true;
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  );
}

/**
 * Normalise and validate a wallet address.
 *
 * @param {unknown} value
 * @returns {string|null} the lower-cased address, or null when it is not an address
 */
export function normalizeAddress(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // `strict: false` accepts the address in any case: the checksum is only a
  // typo guard, and the caller is identified by the recovered signature.
  if (!isAddress(trimmed, { strict: false })) return null;
  return trimmed.toLowerCase();
}

/**
 * Build the exact message the client has to sign.
 *
 * The URI binds the assertion to the API host it was issued for, so a
 * signature captured from one deployment cannot be replayed against another.
 *
 * @param {{ uri: string, address: string, timestamp: string }} params
 */
export function buildAuthMessage({ uri, address, timestamp }) {
  return [
    "Trestle Set & Forget plugin API",
    `URI: ${uri}`,
    `Address: ${address}`,
    `Timestamp: ${timestamp}`,
    `Nonce: ${AUTH_DOMAIN}`,
  ].join("\n");
}

/**
 * Verify a signed assertion.
 *
 * @param {{ address?: string, signature?: string, timestamp?: string, uri: string, now?: number }} params
 * @returns {Promise<string|null>} the authenticated (lower-cased) address, or null
 */
export async function verifyWalletAssertion({ address, signature, timestamp, uri, now = Date.now() }) {
  const claimed = normalizeAddress(address);
  if (!claimed) return null;
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
  if (typeof timestamp !== "string" || timestamp.length > 64) return null;

  const issuedAt = Date.parse(timestamp);
  if (!Number.isFinite(issuedAt)) return null;
  if (Math.abs(now - issuedAt) > AUTH_MAX_AGE_MS) return null;

  const message = buildAuthMessage({ uri, address: claimed, timestamp });
  let recovered;
  try {
    // `recoverMessageAddress` returns the signer. (`verifyMessage` only
    // returns a boolean, which cannot identify the caller.)
    recovered = await recoverMessageAddress({ message, signature });
  } catch {
    return null;
  }
  return normalizeAddress(recovered) === claimed ? claimed : null;
}

/**
 * Hono middleware that requires a valid signed assertion and exposes the
 * authenticated address as `c.get("address")`.
 */
export function walletAuthMiddleware() {
  return async (c, next) => {
    // The client states which API host it signed for, because the worker's
    // internal request URL is not the public host the browser talked to.
    const uri = c.req.header("X-Trestle-Uri");
    if (!uri || !isAllowedAssertionUri(uri)) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const authenticated = await verifyWalletAssertion({
      address: c.req.header("X-Trestle-Address"),
      signature: c.req.header("X-Trestle-Signature"),
      timestamp: c.req.header("X-Trestle-Timestamp"),
      uri,
    });

    if (!authenticated) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    c.set("address", authenticated);
    await next();
  };
}

/**
 * Check that a client-supplied address belongs to the authenticated caller.
 *
 * @param {any} c Hono context
 * @param {unknown} requested
 * @returns {string|null} the normalised address, or null when it does not match
 */
export function authorizedAddress(c, requested) {
  const authenticated = c.get("address");
  const candidate = normalizeAddress(requested);
  if (!candidate || !authenticated) return null;
  return candidate === authenticated ? candidate : null;
}
