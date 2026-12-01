import { VAULT_API_BASE } from "../config/contracts";
import { resolveAuthHeaders } from "./pluginAuth";
import { PluginApiError } from "./plugin";

async function vaultApi<T = any>(path: string, opts?: RequestInit): Promise<T> {
  // The mutating vault routes act on a user's own balances and can sign a
  // settlement voucher, so they need the same wallet assertion as the plugin
  // routes. The read-only routes simply ignore the headers.
  const auth = await resolveAuthHeaders(VAULT_API_BASE);

  const r = await fetch(`${VAULT_API_BASE}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(auth ?? {}),
      ...(opts?.headers ?? {}),
    },
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({ error: r.statusText }));
    const message =
      r.status === 401 && !auth
        ? "Connect your wallet to use the vault."
        : e.error || r.statusText;
    throw new PluginApiError(message, r.status);
  }
  return r.json();
}

export interface VirtualBalance {
  user_address: string;
  virtual_hnobt: string;
  btr_claimable: string;
  staking_active: number;
  staking_tier: number;
  last_yield_time: string | null;
}

export interface StakingTier {
  id: number;
  label: string;
  seconds: number;
  baseApr: number;
  bonus: number;
}

export interface SettlementVoucher {
  voucher: {
    walletAddress: string;
    btrAmount: string;
    hNobtStaked: string;
    nonce: number;
    deadline: number;
  };
  signature: string;
  domain: any;
}

export async function getVaultBalance(address: string): Promise<VirtualBalance> {
  return vaultApi(`/api/vault/balance/${address}`);
}

export async function getVaultTiers(): Promise<StakingTier[]> {
  return vaultApi("/api/vault/tiers");
}

export async function setVaultStaking(address: string, active: boolean, tierId: number = 0) {
  return vaultApi("/api/vault/stake", {
    method: "POST",
    body: JSON.stringify({ address, active, tierId }),
  });
}

export async function applyYield(address: string): Promise<VirtualBalance> {
  return vaultApi("/api/vault/yield/apply", {
    method: "POST",
    body: JSON.stringify({ address }),
  });
}

export async function requestSettlement(address: string): Promise<SettlementVoucher> {
  return vaultApi("/api/vault/settle/request", {
    method: "POST",
    body: JSON.stringify({ address }),
  });
}
