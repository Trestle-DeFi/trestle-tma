import type { ReactNode } from 'react';
import { usePluginAuth } from '../lib/pluginAuth';

/**
 * Registers the wallet signer used by the plugin and vault API clients.
 *
 * It renders no UI: the hook only registers a provider that signs on demand
 * and caches the result, so the user sees a single wallet prompt per
 * assertion rather than one per request.
 */
export function PluginAuthProvider({ children }: { children?: ReactNode }) {
  usePluginAuth();
  return <>{children}</>;
}

export default PluginAuthProvider;
