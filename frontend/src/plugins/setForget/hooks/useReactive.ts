import { useState, useCallback, useEffect } from 'react';
import { pluginApi } from '../../../lib/plugin';

/** The live subscription state on the guard, as the worker reports it. */
export interface ReactiveOnChainState {
  isActive: boolean;
  /** The per-user cooldown in seconds. 0 means the guard's 300 s default. */
  cooldown: number;
  maxDailyRefills: number;
  dailyRefillCount: number;
  /** The day (`timestamp / 86400`) the refills in `dailyRefillCount` belong to. */
  lastRefillDay: number;
  lastCooldownAt: number;
  lastEventHash: string;
  createdAt: number;
}

export interface ReactiveSubscription {
  id: number;
  subAccountAddress: string;
  lasnaTopic: string;
  callbackUrl: string;
  isActive: boolean;
  createdAt: number;
  /** The live on-chain state, when the guard could be read. */
  onChain?: ReactiveOnChainState;
}

export interface ReactiveStatus {
  subscriptionCount: number;
  lastTrigger?: string;
  pendingCount: number;
  lastError?: string;
  isConnected: boolean;
  // Live on-chain guard state (Lasna / Reactive Network)
  guardAddress?: string;
  onChainSubscriptionCount?: number;
  subscriptions?: ReactiveSubscription[];
}

const EMPTY_STATUS: ReactiveStatus = {
  subscriptionCount: 0,
  lastTrigger: undefined,
  pendingCount: 0,
  lastError: undefined,
  isConnected: false,
};

/**
 * Normalise one subscription from the worker.
 *
 * The on-chain block is optional: it is absent when the worker could not
 * read the guard (the Lasna RPC was unreachable), and the UI must not treat
 * that as "the automation is off". The numbers are coerced because the
 * worker sends them as JSON numbers, but a proxy in between is free to turn
 * them into strings.
 */
const normalizeSubscription = (raw: any): ReactiveSubscription => {
  const onChain = raw?.onChain;

  return {
    id: Number(raw?.id ?? 0),
    subAccountAddress: String(raw?.subAccountAddress ?? ''),
    lasnaTopic: String(raw?.lasnaTopic ?? ''),
    callbackUrl: String(raw?.callbackUrl ?? ''),
    isActive: Boolean(raw?.isActive ?? false),
    createdAt: Number(raw?.createdAt ?? 0),
    onChain: onChain
      ? {
          isActive: Boolean(onChain.isActive),
          cooldown: Number(onChain.cooldown ?? 0),
          maxDailyRefills: Number(onChain.maxDailyRefills ?? 0),
          dailyRefillCount: Number(onChain.dailyRefillCount ?? 0),
          lastRefillDay: Number(onChain.lastRefillDay ?? 0),
          lastCooldownAt: Number(onChain.lastCooldownAt ?? 0),
          lastEventHash: String(onChain.lastEventHash ?? ''),
          createdAt: Number(onChain.createdAt ?? 0),
        }
      : undefined,
  };
};

export const useReactive = () => {
  const [status, setStatus] = useState<ReactiveStatus>(EMPTY_STATUS);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyStatus = useCallback((response: any) => {
    const merged: ReactiveStatus = {
      subscriptionCount: Number(response?.subscriptionCount ?? 0),
      lastTrigger: response?.lastTrigger ?? undefined,
      pendingCount: Number(response?.pendingCount ?? 0),
      isConnected: Boolean(response?.isConnected ?? false),
      lastError: response?.lastError ?? undefined,
      guardAddress: response?.guardAddress,
      onChainSubscriptionCount: response?.onChainSubscriptionCount,
      subscriptions: Array.isArray(response?.subscriptions)
        ? response.subscriptions.map(normalizeSubscription)
        : [],
    };
    setStatus(merged);
    return merged;
  }, []);

  const getReactiveStatus = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);
      const response = await pluginApi<any>('/api/plugins/set-forget/reactive/status');
      return applyStatus(response);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch reactive status';
      setError(message);
      setStatus(prev => ({ ...prev, isConnected: false, lastError: message }));
      throw err;
    } finally {
      setIsLoading(false);
    }
  }, [applyStatus]);

  // Kept for API compatibility with the plugin UI — pulls current status from
  // the vault worker rather than creating anything.
  const fetchReactiveStatus = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);
      const response = await pluginApi<any>('/api/plugins/set-forget/reactive/status');
      return applyStatus(response);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to setup reactive subscription';
      setError(message);
      setStatus(prev => ({ ...prev, isConnected: false, lastError: message }));
      throw err;
    } finally {
      setIsLoading(false);
    }
  }, [applyStatus]);

  const subscribeToEvents = useCallback(async (subAccountAddress: string, callbackUrl: string) => {
    try {
      setIsLoading(true);
      setError(null);
      const response = await pluginApi<any>('/api/plugins/set-forget/reactive/subscription', {
        method: 'POST',
        body: JSON.stringify({ subAccountAddress, callbackUrl }),
      });
      // Re-read authoritative status so the counter reflects the worker's real state.
      await getReactiveStatus();
      return response;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to subscribe to events';
      setError(message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  }, [getReactiveStatus]);

  const refreshStatus = useCallback(async () => {
    try {
      await getReactiveStatus();
    } catch (err) {
      // Silent error handling for refresh
      console.error('Failed to refresh reactive status:', err);
    }
  }, [getReactiveStatus]);

  // Auto-refresh status every 30 seconds
  useEffect(() => {
    const interval = setInterval(() => {
      refreshStatus();
    }, 30000);

    return () => clearInterval(interval);
  }, [refreshStatus]);

  return {
    status,
    isLoading,
    error,
    fetchReactiveStatus,
    setupSubscription: fetchReactiveStatus,
    getReactiveStatus,
    subscribeToEvents,
    refreshStatus,
  };
};