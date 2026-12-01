import { useCallback, useEffect, useRef } from 'react';
import { useAccount, useSignMessage } from 'wagmi';

/**
 * Wallet-signature authentication for the Set & Forget plugin API.
 *
 * The plugin API is a per-user index: a sub-account row, a preference row and
 * a configuration history belong to exactly one wallet. The worker therefore
 * ignores any address in the request body and identifies the caller by the
 * address it recovers from a signature.
 *
 * The client signs a short, time-boxed message and sends it as four headers.
 * The message is bound to the API origin, so an assertion captured from one
 * deployment cannot be replayed against another.
 */

/** The worker accepts an assertion for five minutes. */
export const AUTH_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Re-sign a little before the worker would reject the assertion, so a
 * request never fails because the signature expired mid-flight.
 */
export const AUTH_REFRESH_MS = 4 * 60 * 1000;

/**
 * After the user rejects the signature the wallet prompt must not repeat on
 * every subsequent request — that would trap the user in a prompt loop.
 */
export const AUTH_RETRY_COOLDOWN_MS = 60 * 1000;

/** The version tag is part of the signed message, so old assertions never replay. */
const AUTH_DOMAIN = 'trestle-setforget-v1';

export interface AuthHeaders {
  'X-Trestle-Address': string;
  'X-Trestle-Signature': string;
  'X-Trestle-Timestamp': string;
  'X-Trestle-Uri': string;
}

/**
 * Build the exact message the client has to sign.
 *
 * This must stay byte-identical to `buildAuthMessage` in
 * `worker/src/plugins/setForget/auth.js`.
 */
export function buildAuthMessage({ uri, address, timestamp }: { uri: string; address: string; timestamp: string }): string {
  return [
    'Trestle Set & Forget plugin API',
    `URI: ${uri}`,
    `Address: ${address}`,
    `Timestamp: ${timestamp}`,
    `Nonce: ${AUTH_DOMAIN}`,
  ].join('\n');
}

/**
 * The canonical origin of an API base URL. The signed message uses the
 * origin so a trailing slash or a path prefix cannot change it.
 */
export function assertionUri(base: string): string {
  try {
    return new URL(base).origin;
  } catch {
    return base;
  }
}

type CacheEntry = { headers: AuthHeaders; issuedAt: number };

// The cache lives at module scope so it survives component remounts and is
// shared by every hook that talks to the API.
const cache = new Map<string, CacheEntry>();
const lastRejection = new Map<string, number>();

export type AuthHeaderProvider = (uri: string) => Promise<AuthHeaders | null>;

let authHeaderProvider: AuthHeaderProvider | null = null;

/** Register the signer used by every API client. */
export function setAuthHeaderProvider(provider: AuthHeaderProvider | null): void {
  authHeaderProvider = provider;
}

/**
 * Resolve the assertion headers for an API origin, or null when the caller
 * is not connected or declined to sign.
 */
export async function resolveAuthHeaders(base: string): Promise<AuthHeaders | null> {
  if (!authHeaderProvider) return null;
  try {
    return await authHeaderProvider(assertionUri(base));
  } catch {
    // A failed signature must not break the request path — the API answers
    // 401 and the caller decides how to surface it.
    return null;
  }
}

/** Drop a cached assertion (used when the wallet changes or a retry is forced). */
export function clearAuthCache(): void {
  cache.clear();
  lastRejection.clear();
}

/**
 * Provide the wallet signature used by the plugin and vault API clients.
 *
 * The hook registers a provider that signs on demand and caches the result,
 * so a burst of requests costs a single wallet prompt.
 */
export function usePluginAuth() {
  const { address } = useAccount();
  const { mutateAsync: signMessageAsync } = useSignMessage();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A different wallet must not reuse the previous wallet's assertion.
  useEffect(() => {
    if (!address) {
      cache.clear();
    }
    return () => {
      if (!address) return;
    };
  }, [address]);

  const getAuthHeaders = useCallback(
    async (uri: string): Promise<AuthHeaders | null> => {
      if (!address) return null;

      const key = `${uri}|${address.toLowerCase()}`;
      const cached = cache.get(key);
      if (cached && Date.now() - cached.issuedAt < AUTH_REFRESH_MS) {
        return cached.headers;
      }

      const rejectedAt = lastRejection.get(key);
      if (rejectedAt && Date.now() - rejectedAt < AUTH_RETRY_COOLDOWN_MS) {
        return null;
      }

      const timestamp = new Date().toISOString();
      const lowerAddress = address.toLowerCase();
      const message = buildAuthMessage({ uri, address: lowerAddress, timestamp });

      let signature: string;
      try {
        signature = await signMessageAsync({ message });
      } catch (err) {
        lastRejection.set(key, Date.now());
        throw err;
      }

      const headers: AuthHeaders = {
        'X-Trestle-Address': lowerAddress,
        'X-Trestle-Signature': signature,
        'X-Trestle-Timestamp': timestamp,
        'X-Trestle-Uri': uri,
      };

      if (mounted.current) {
        cache.set(key, { headers, issuedAt: Date.now() });
      }
      return headers;
    },
    [address, signMessageAsync],
  );

  // Register the signer for the API clients. The provider identity changes
  // whenever the wallet changes, so the old one is unregistered first.
  useEffect(() => {
    setAuthHeaderProvider(getAuthHeaders);
    return () => setAuthHeaderProvider(null);
  }, [getAuthHeaders]);

  /** Force a fresh signature on the next request. */
  const reset = useCallback(() => {
    clearAuthCache();
  }, []);

  return {
    address,
    canAuthenticate: Boolean(address),
    getAuthHeaders,
    reset,
  };
}
