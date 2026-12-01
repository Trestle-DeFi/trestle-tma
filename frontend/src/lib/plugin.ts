import { PLUGIN_API_BASE } from '../config/contracts';
import { resolveAuthHeaders } from './pluginAuth';

/**
 * Client for the Set & Forget plugin API.
 *
 * The plugin routes are mounted on the trestle-vault worker (vault.trestle.website),
 * NOT on the reward API. Reward-hub calls (tasks / verify / bounty) must keep using
 * `lib/api.ts` → `API_BASE` → reward-api.trestle.website.
 *
 * Every per-user route is authenticated with a wallet signature. The worker
 * recovers the signer from the signature and ignores any address in the
 * request body, so the headers below are what identify the caller.
 */
export class PluginApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'PluginApiError';
    this.status = status;
  }
}

export async function pluginApi<T = any>(path: string, opts?: RequestInit): Promise<T> {
  const auth = await resolveAuthHeaders(PLUGIN_API_BASE);

  const r = await fetch(`${PLUGIN_API_BASE}${path}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ?? {}),
      ...(opts?.headers ?? {}),
    },
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({ error: r.statusText }));
    const message =
      r.status === 401 && !auth
        ? 'Connect your wallet to use the Set & Forget plugin.'
        : e.error || r.statusText;
    throw new PluginApiError(message, r.status);
  }
  return r.json();
}
