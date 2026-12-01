import { useCallback, useRef } from 'react';
import { useAccount, usePublicClient, useSwitchChain, useWriteContract } from 'wagmi';
import { ChainMismatchError, parseEther, formatEther, type Address } from 'viem';
import { SET_FORGET_CONTRACTS, CHAIN_CONFIG, CHAIN_KEY_BY_ID } from '../../../config/contracts';
import { SET_FORGET_CHAIN_FALLBACK_LIMITS, type SetForgetChainLimits } from '../config';

// ABIs below expose only the per-user, self-service entry points. Every one of
// them is callable by the user themself; none of them require the protocol
// owner and none of them let one user touch another user's funds.

export const VAULT_ABI = [
  {
    type: 'function',
    name: 'depositFor',
    stateMutability: 'payable',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'withdraw',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'amount', type: 'uint256' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'migrateReserve',
    stateMutability: 'payable',
    inputs: [
      { name: 'sourceVault', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'setMyDailyRequestLimit',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'limit', type: 'uint64' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'balances',
    stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'getEffectiveDailyLimit',
    stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [{ type: 'uint64' }],
  },
  {
    type: 'function',
    name: 'maxDailyRequestsLimit',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint64' }],
  },
] as const;

const SUBCONFIG_COMPONENTS = [
  { name: 'mainVault', type: 'address' },
  { name: 'owner', type: 'address' },
  { name: 'threshold', type: 'uint256' },
  { name: 'target', type: 'uint256' },
  { name: 'cooldown', type: 'uint64' },
  { name: 'maxDaily', type: 'uint64' },
  { name: 'sequence', type: 'uint64' },
  { name: 'spendsToday', type: 'uint64' },
  { name: 'totalSpentToday', type: 'uint256' },
  { name: 'lastSpendDay', type: 'uint256' },
  { name: 'isActive', type: 'bool' },
  { name: 'createdAt', type: 'uint256' },
  { name: 'lastTopUpTime', type: 'uint256' },
];

export const REGISTRY_ABI = [
  {
    type: 'function',
    name: 'createSubAccount',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'mainVault', type: 'address' },
      { name: 'threshold', type: 'uint256' },
      { name: 'target', type: 'uint256' },
      { name: 'cooldown', type: 'uint64' },
      { name: 'maxDaily', type: 'uint64' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'getSubAccountInfo',
    stateMutability: 'view',
    inputs: [{ name: 'subAccount', type: 'address' }],
    outputs: [{ type: 'tuple', components: SUBCONFIG_COMPONENTS }],
  },
  {
    type: 'function',
    name: 'virtualBalances',
    stateMutability: 'view',
    inputs: [{ name: 'subAccount', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'isSubAccountActive',
    stateMutability: 'view',
    inputs: [{ name: 'subAccount', type: 'address' }],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'function',
    name: 'depositTopUp',
    stateMutability: 'payable',
    inputs: [],
    outputs: [],
  },
  {
    type: 'function',
    name: 'withdraw',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'amount', type: 'uint256' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'updateConfig',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'newThreshold', type: 'uint256' },
      { name: 'newTarget', type: 'uint256' },
      { name: 'newCooldown', type: 'uint64' },
      { name: 'newMaxDaily', type: 'uint64' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'activate',
    stateMutability: 'nonpayable',
    inputs: [],
    outputs: [],
  },
  {
    type: 'function',
    name: 'deactivate',
    stateMutability: 'nonpayable',
    inputs: [],
    outputs: [],
  },
  // The limits the registry enforces on the user's own configuration.
  {
    type: 'function',
    name: 'minThreshold',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'minCooldownPeriod',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint64' }],
  },
  {
    type: 'function',
    name: 'maxDailyLimit',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint64' }],
  },
] as const;

// The guard keeps a legacy 2-arg setupSubscription next to the 3-arg one, so
// this ABI deliberately carries only the 3-arg form: the UI always sets the
// user's own cooldown and never falls back to the protocol default.
export const GUARD_ABI = [
  {
    type: 'function',
    name: 'registerSubAccount',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'subAccount', type: 'address' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'setupSubscription',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'subAccount', type: 'address' },
      { name: 'maxDailyRefills', type: 'uint64' },
      { name: 'cooldown', type: 'uint64' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'updateSubscription',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'subAccount', type: 'address' },
      { name: 'isActive', type: 'bool' },
      { name: 'newMaxDailyRefills', type: 'uint64' },
      { name: 'newCooldown', type: 'uint64' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'pauseSubscription',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'subAccount', type: 'address' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'getSubscriptionStatus',
    stateMutability: 'view',
    inputs: [{ name: 'subAccount', type: 'address' }],
    outputs: [
      {
        type: 'tuple',
        components: [
          { name: 'subAccount', type: 'address' },
          { name: 'maxDailyRefills', type: 'uint64' },
          { name: 'dailyRefillCount', type: 'uint64' },
          { name: 'lastRefillDay', type: 'uint256' },
          { name: 'lastCooldownAt', type: 'uint256' },
          { name: 'cooldown', type: 'uint64' },
          { name: 'lastEventHash', type: 'bytes32' },
          { name: 'isActive', type: 'bool' },
          { name: 'createdAt', type: 'uint256' },
        ],
      },
    ],
  },
  // The limits the guard enforces on the user's own subscription.
  {
    type: 'function',
    name: 'maxDailyRefillsLimit',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint64' }],
  },
  {
    type: 'function',
    name: 'minCooldownPeriod',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint64' }],
  },
] as const;

/**
 * A contract reader, narrowed to what the limit reads need. The public
 * clients are optional (wagmi returns undefined before a chain is available),
 * so every read is best-effort.
 */
type ContractReader = { readContract: (args: any) => Promise<unknown> } | undefined;

/**
 * Reads the limits the deployed contracts enforce. The registry, the guard and
 * the vault each cap the user's own configuration, so the UI validates
 * against the strictest live limit instead of a hard-coded number.
 */
async function readChainLimits(
  baseClient: ContractReader,
  unichainClient: ContractReader,
  lasnaClient: ContractReader,
): Promise<SetForgetChainLimits> {
  const read = async <T>(
    client: ContractReader,
    address: string,
    abi: readonly unknown[],
    functionName: string,
  ): Promise<T | undefined> => {
    if (!client) return undefined;
    try {
      return (await client.readContract({
        address: address as Address,
        abi: abi as never,
        functionName,
      })) as T;
    } catch {
      return undefined;
    }
  };

  const [minThresholdWei, minCooldownPeriod, registryMaxDaily, guardMaxDaily, vaultMaxDaily] =
    await Promise.all([
      read<bigint>(
        unichainClient,
        SET_FORGET_CONTRACTS.subAccount.address,
        REGISTRY_ABI,
        'minThreshold',
      ),
      read<bigint>(
        unichainClient,
        SET_FORGET_CONTRACTS.subAccount.address,
        REGISTRY_ABI,
        'minCooldownPeriod',
      ),
      read<bigint>(
        unichainClient,
        SET_FORGET_CONTRACTS.subAccount.address,
        REGISTRY_ABI,
        'maxDailyLimit',
      ),
      read<bigint>(
        lasnaClient,
        SET_FORGET_CONTRACTS.reactiveGuard.address,
        GUARD_ABI,
        'maxDailyRefillsLimit',
      ),
      read<bigint>(
        baseClient,
        SET_FORGET_CONTRACTS.mainVault.address,
        VAULT_ABI,
        'maxDailyRequestsLimit',
      ),
    ]);

  return {
    minThresholdWei: minThresholdWei ?? SET_FORGET_CHAIN_FALLBACK_LIMITS.minThresholdWei,
    minCooldownSeconds: Number(
      minCooldownPeriod ?? SET_FORGET_CHAIN_FALLBACK_LIMITS.minCooldownSeconds,
    ),
    registryMaxDaily: Number(registryMaxDaily ?? SET_FORGET_CHAIN_FALLBACK_LIMITS.registryMaxDaily),
    guardMaxDaily: Number(guardMaxDaily ?? SET_FORGET_CHAIN_FALLBACK_LIMITS.guardMaxDaily),
    vaultMaxDaily: Number(vaultMaxDaily ?? SET_FORGET_CHAIN_FALLBACK_LIMITS.vaultMaxDaily),
  };
}

export interface OnchainState {
  /** The user's reserve in the vault, in wei. */
  reserveBalance: bigint;
  /**
   * The user's reserve still sitting in the previous vault, in wei. It is
   * moved over with two user transactions — a withdrawal and a migration in
   * — because the previous vault pays a user's reserve to the user's own
   * address and no contract can pull it out on their behalf.
   */
  legacyReserveBalance: bigint;
  /**
   * How much of that reserve can actually be moved. The previous vault's
   * ledger can promise more than the vault holds, and a withdrawal of the
   * recorded amount reverts with "Transfer failed", so the amount that can
   * move is capped at the vault's own ETH balance.
   */
  legacyMigratableBalance: bigint;
  /**
   * The part of the recorded reserve that the previous vault no longer
   * holds. It was spent on the callback fees the previous vault charged to
   * the reserve, so no migration can bring it back.
   */
  legacyReserveShortfall: bigint;
  /** The user's operational balance held by the registry, in wei. */
  virtualBalance: bigint;
  /** The user's effective daily top-up request cap. */
  dailyLimit: number;
  /** Whether the user has an on-chain sub-account. */
  hasSubAccount: boolean;
  /** Whether that sub-account is active. */
  subAccountActive: boolean;
  /** The user's on-chain threshold / target, in wei. */
  threshold: bigint;
  target: bigint;
  /** The user's own cooldown and daily refill cap from the guard. */
  cooldown: number;
  maxDaily: number;
  /** Whether the guard subscription is active. */
  subscriptionActive: boolean;
  /** Whether the user has a guard subscription at all (as opposed to none). */
  hasSubscription: boolean;
  /** The limits the deployed contracts enforce, read from the chain. */
  limits?: SetForgetChainLimits;
}

export const EMPTY_ONCHAIN_STATE: OnchainState = {
  reserveBalance: 0n,
  legacyReserveBalance: 0n,
  legacyMigratableBalance: 0n,
  legacyReserveShortfall: 0n,
  virtualBalance: 0n,
  dailyLimit: 0,
  hasSubAccount: false,
  subAccountActive: false,
  threshold: 0n,
  target: 0n,
  cooldown: 0,
  maxDaily: 0,
  subscriptionActive: false,
  hasSubscription: false,
};

/**
 * Self-service contract access for the Set & Forget plugin.
 *
 * Every action here is performed by the connected user's own wallet:
 *  - create their sub-account on the Unichain registry (permissionless),
 *  - fund and withdraw their own reserve on the Base vault,
 *  - set their own daily request cap,
 *  - register and subscribe themselves on the Lasna guard.
 *
 * No protocol owner transaction is involved anywhere in this flow.
 */
export const useOnchain = () => {
  const { address } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  // One client per chain: a single client is bound to the wallet's current
  // chain, so reading the vault while connected to Unichain would query the
  // wrong network.
  const currentClient = usePublicClient();
  const baseClient = usePublicClient({ chainId: SET_FORGET_CONTRACTS.mainVault.chainId });
  const unichainClient = usePublicClient({ chainId: SET_FORGET_CONTRACTS.subAccount.chainId });
  const lasnaClient = usePublicClient({ chainId: SET_FORGET_CONTRACTS.reactiveGuard.chainId });

  // The wallet's current chain is read at CALL time. The write helpers are
  // memoized, so a callback created before a chain switch would otherwise
  // decide whether to switch based on the chain as it was back then — and
  // could skip a needed switch or name a stale chain in its error message.
  const currentChainIdRef = useRef<number | undefined>(currentClient?.chain?.id);
  currentChainIdRef.current = currentClient?.chain?.id;

  const user = address as Address | undefined;

  const requireUser = (): Address => {
    if (!user) throw new Error('Connect your wallet first');
    return user;
  };

  const switchTo = async (chainId: number, force = false) => {
    if (!currentClient) throw new Error('No wallet client available');
    if (force || currentChainIdRef.current !== chainId) {
      await switchChainAsync({ chainId });
    }
  };

  const write = async (params: {
    chainId: number;
    abi: readonly unknown[];
    address: Address;
    functionName: string;
    args?: readonly unknown[];
    value?: bigint;
  }) => {
    const send = () =>
      writeContractAsync({
        // The chain is pinned to the contract's chain. Without it a rejected
        // chain switch would silently send the transaction to whatever chain
        // the wallet is on — e.g. a Lasna guard call executed on Unichain,
        // where it hits an address without code and burns gas for nothing.
        // Pinning it makes wagmi refuse the write instead.
        chainId: params.chainId,
        abi: params.abi as never,
        address: params.address,
        functionName: params.functionName,
        args: (params.args ?? []) as never,
        ...(params.value !== undefined ? { value: params.value } : {}),
      });

    await switchTo(params.chainId);

    try {
      return await send();
    } catch (err: any) {
      // The wallet did not actually move to the target chain — the switch
      // prompt was dismissed, or the wallet reported the old chain. Ask once
      // more and retry, so a single dismissed prompt does not abort a
      // multi-chain save.
      const message = String(err?.shortMessage ?? err?.message ?? err);
      const isChainMismatch =
        err instanceof ChainMismatchError ||
        message.includes('does not match the target chain') ||
        message.includes('ChainMismatch');
      if (!isChainMismatch) throw err;

      await switchTo(params.chainId, true);
      try {
        return await send();
      } catch (retryErr: any) {
        const retryMessage = String(retryErr?.shortMessage ?? retryErr?.message ?? retryErr);
        if (
          retryErr instanceof ChainMismatchError ||
          retryMessage.includes('does not match the target chain') ||
          retryMessage.includes('ChainMismatch')
        ) {
          const chain = CHAIN_CONFIG[CHAIN_KEY_BY_ID[params.chainId]];
          throw new Error(
            `Your wallet is still on chain ${currentChainIdRef.current}. ` +
              `Switch it to ${chain?.name ?? `chain ${params.chainId}`} ` +
              `(id ${params.chainId}) and approve the prompt, then try again.`,
          );
        }
        throw retryErr;
      }
    }
  };

  /** Create the caller's own sub-account on the Unichain registry. */
  const createSubAccount = useCallback(
    async (params: { threshold: string; target: string; cooldown: number; maxDaily: number }) => {
      requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.subAccount.chainId,
        abi: REGISTRY_ABI,
        address: SET_FORGET_CONTRACTS.subAccount.address,
        functionName: 'createSubAccount',
        args: [
          SET_FORGET_CONTRACTS.mainVault.address,
          parseEther(params.threshold),
          parseEther(params.target),
          BigInt(Math.max(1, Math.floor(params.cooldown))),
          BigInt(Math.max(1, Math.floor(params.maxDaily))),
        ],
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /** Fund the caller's own reserve. This is the only source of top-up money. */
  const depositReserve = useCallback(
    async (amountEth: string) => {
      const me = requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.mainVault.chainId,
        abi: VAULT_ABI,
        address: SET_FORGET_CONTRACTS.mainVault.address,
        functionName: 'depositFor',
        args: [me],
        value: parseEther(amountEth),
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /** Withdraw the caller's own unused reserve. Only the owner of the funds can. */
  const withdrawReserve = useCallback(
    async (amountEth: string) => {
      requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.mainVault.chainId,
        abi: VAULT_ABI,
        address: SET_FORGET_CONTRACTS.mainVault.address,
        functionName: 'withdraw',
        args: [parseEther(amountEth)],
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /**
   * Move the caller's own reserve from the previous vault into this one.
   *
   * The previous vault pays a user's reserve to the user's OWN address — its
   * `withdraw` pays `msg.sender` — so no contract can pull a user's funds
   * out of it on their behalf. The migration is therefore two transactions,
   * both signed by the user: the withdrawal and the migration in.
   */
  const migrateReserve = useCallback(
    async (amountWei?: bigint) => {
      const me = requireUser();
      if (!baseClient) throw new Error('No Base client available');
      const legacy = SET_FORGET_CONTRACTS.legacyMainVault;

      const legacyBalance = (await baseClient.readContract({
        address: legacy.address,
        abi: VAULT_ABI,
        functionName: 'balances',
        args: [me],
      })) as bigint;

      // The previous vault's ledger can promise more than the vault holds.
      // On the live testnet deployment it does — the vault's whole ETH
      // balance is smaller than the reserve it records — and withdrawing the
      // recorded amount reverts with "Transfer failed". The vault can never
      // pay out more than it holds, so the amount that can be moved is the
      // smaller of the two.
      const legacyEth = await baseClient.getBalance({ address: legacy.address });
      const available = legacyBalance < legacyEth ? legacyBalance : legacyEth;
      const amount = amountWei ?? available;
      if (amount <= 0n) {
        throw new Error('There is nothing to migrate in the previous vault.');
      }
      if (amount > available) {
        throw new Error(
          'That is more than the previous vault can actually pay for you.',
        );
      }

      // 1. The previous vault pays the user's own address. The withdrawal
      //    has to be mined before the ETH can be sent on, so wait for it.
      const withdraw = await write({
        chainId: legacy.chainId,
        abi: VAULT_ABI,
        address: legacy.address,
        functionName: 'withdraw',
        args: [amount],
      });
      const receipt = await baseClient.waitForTransactionReceipt({ hash: withdraw });
      if (receipt.status !== 'success') {
        throw new Error('The withdrawal failed, so nothing was migrated.');
      }

      // 2. The user sends the same ETH to this vault, which credits the
      //    reserve and records where it came from.
      return write({
        chainId: SET_FORGET_CONTRACTS.mainVault.chainId,
        abi: VAULT_ABI,
        address: SET_FORGET_CONTRACTS.mainVault.address,
        functionName: 'migrateReserve',
        args: [legacy.address, amount],
        value: amount,
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync, baseClient]
  );

  /** Set the caller's own daily top-up request cap. */
  const setDailyRequestLimit = useCallback(
    async (limit: number) => {
      requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.mainVault.chainId,
        abi: VAULT_ABI,
        address: SET_FORGET_CONTRACTS.mainVault.address,
        functionName: 'setMyDailyRequestLimit',
        args: [BigInt(Math.max(1, Math.floor(limit)))],
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /** Fund the caller's own operational wallet on the Unichain registry. */
  const fundOperationalWallet = useCallback(
    async (amountEth: string) => {
      requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.subAccount.chainId,
        abi: REGISTRY_ABI,
        address: SET_FORGET_CONTRACTS.subAccount.address,
        functionName: 'depositTopUp',
        args: [],
        value: parseEther(amountEth),
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /** Withdraw the caller's own unspent operational balance. */
  const withdrawOperational = useCallback(
    async (amountEth: string) => {
      requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.subAccount.chainId,
        abi: REGISTRY_ABI,
        address: SET_FORGET_CONTRACTS.subAccount.address,
        functionName: 'withdraw',
        args: [parseEther(amountEth)],
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /**
   * Update the caller's own threshold / target / cooldown / daily cap in the
   * Unichain registry.
   *
   * This is the on-chain counterpart of the configuration panel: the registry
   * is what emits `LowBalanceDetected`, so a threshold that is only stored in
   * the worker's database would never trigger a refill. The call is made by
   * the user's own wallet and the contract only accepts the caller for their
   * own sub-account, so no protocol owner transaction is involved.
   */
  const updateSubAccountConfig = useCallback(
    async (params: { threshold: string; target: string; cooldown: number; maxDaily: number }) => {
      requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.subAccount.chainId,
        abi: REGISTRY_ABI,
        address: SET_FORGET_CONTRACTS.subAccount.address,
        functionName: 'updateConfig',
        args: [
          parseEther(params.threshold),
          parseEther(params.target),
          BigInt(Math.max(1, Math.floor(params.cooldown))),
          BigInt(Math.max(1, Math.floor(params.maxDaily))),
        ],
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /**
   * Activate or deactivate the caller's own sub-account in the registry.
   *
   * A deactivated sub-account stops emitting low-balance events, so this is
   * the user's own off switch for the operational side of the flow. The
   * protocol owner cannot move or configure a user's sub-account here.
   */
  const setSubAccountActive = useCallback(
    async (active: boolean) => {
      requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.subAccount.chainId,
        abi: REGISTRY_ABI,
        address: SET_FORGET_CONTRACTS.subAccount.address,
        functionName: active ? 'activate' : 'deactivate',
        args: [],
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /** Register the caller on the Lasna guard and open their subscription. */
  const subscribeSelf = useCallback(
    async (params: { maxDaily: number; cooldown: number }) => {
      const me = requireUser();
      const maxDaily = BigInt(Math.max(1, Math.floor(params.maxDaily)));
      const cooldown = BigInt(Math.max(1, Math.floor(params.cooldown)));

      await write({
        chainId: SET_FORGET_CONTRACTS.reactiveGuard.chainId,
        abi: GUARD_ABI,
        address: SET_FORGET_CONTRACTS.reactiveGuard.address,
        functionName: 'registerSubAccount',
        args: [me],
      });

      try {
        await write({
          chainId: SET_FORGET_CONTRACTS.reactiveGuard.chainId,
          abi: GUARD_ABI,
          address: SET_FORGET_CONTRACTS.reactiveGuard.address,
          functionName: 'setupSubscription',
          args: [me, maxDaily, cooldown],
        });
      } catch (error) {
        // The subscription already exists - update it instead of failing.
        try {
          await write({
            chainId: SET_FORGET_CONTRACTS.reactiveGuard.chainId,
            abi: GUARD_ABI,
            address: SET_FORGET_CONTRACTS.reactiveGuard.address,
            functionName: 'updateSubscription',
            args: [me, true, maxDaily, cooldown],
          });
        } catch (updateError: any) {
          const reason = String(updateError?.shortMessage ?? updateError?.message ?? updateError);
          // The subscription already has exactly these settings.
          if (!reason.includes('No change needed')) throw updateError;
        }
        return error;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /** Pause the caller's own subscription (the user's off switch). */
  const pauseSelf = useCallback(async () => {
    const me = requireUser();
    return write({
      chainId: SET_FORGET_CONTRACTS.reactiveGuard.chainId,
      abi: GUARD_ABI,
      address: SET_FORGET_CONTRACTS.reactiveGuard.address,
      functionName: 'pauseSubscription',
      args: [me],
    });
  }, [user, switchChainAsync, writeContractAsync]);

  /**
   * Update the caller's own guard subscription while preserving its active
   * state.
   *
   * The guard rejects a write that changes nothing ("No change needed"), so
   * callers treat that specific revert as a no-op. The contract only accepts
   * the subscription owner — the user themself — so this is self-service.
   */
  const updateSelfSubscription = useCallback(
    async (params: { maxDaily: number; cooldown: number; isActive: boolean }) => {
      const me = requireUser();
      return write({
        chainId: SET_FORGET_CONTRACTS.reactiveGuard.chainId,
        abi: GUARD_ABI,
        address: SET_FORGET_CONTRACTS.reactiveGuard.address,
        functionName: 'updateSubscription',
        args: [
          me,
          params.isActive,
          BigInt(Math.max(1, Math.floor(params.maxDaily))),
          BigInt(Math.max(1, Math.floor(params.cooldown))),
        ],
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user, switchChainAsync, writeContractAsync]
  );

  /** Resume / reconfigure the caller's own subscription. */
  const resumeSelf = useCallback(
    async (params: { maxDaily: number; cooldown: number }) => {
      return updateSelfSubscription({ ...params, isActive: true });
    },
    [updateSelfSubscription]
  );

  /** Read the live on-chain state for the connected user. */
  const refresh = useCallback(async (): Promise<OnchainState> => {
    const me = requireUser();
    if (!baseClient || !unichainClient || !lasnaClient) return EMPTY_ONCHAIN_STATE;

    const [
      reserveBalance,
      legacyReserveBalance,
      legacyVaultEth,
      dailyLimit,
      virtualBalance,
      subAccount,
      subscription,
    ] = await Promise.all([
      baseClient.readContract({
        address: SET_FORGET_CONTRACTS.mainVault.address,
        abi: VAULT_ABI,
        functionName: 'balances',
        args: [me],
      }) as Promise<bigint>,
      // The reserve the user has not migrated out of the previous vault yet.
      // A failed read is not fatal: it just means nothing is shown to migrate.
      baseClient
        .readContract({
          address: SET_FORGET_CONTRACTS.legacyMainVault.address,
          abi: VAULT_ABI,
          functionName: 'balances',
          args: [me],
        })
        .catch(() => 0n) as Promise<bigint>,
      // What the previous vault actually holds. Its ledger can promise more
      // than the vault has, and a withdrawal of the recorded amount reverts
      // with "Transfer failed", so the amount that can move is capped here.
      baseClient
        .getBalance({ address: SET_FORGET_CONTRACTS.legacyMainVault.address })
        .catch(() => 0n) as Promise<bigint>,      baseClient.readContract({
        address: SET_FORGET_CONTRACTS.mainVault.address,
        abi: VAULT_ABI,
        functionName: 'getEffectiveDailyLimit',
        args: [me],
      }) as Promise<bigint>,
      unichainClient.readContract({
        address: SET_FORGET_CONTRACTS.subAccount.address,
        abi: REGISTRY_ABI,
        functionName: 'virtualBalances',
        args: [me],
      }) as Promise<bigint>,
      unichainClient.readContract({
        address: SET_FORGET_CONTRACTS.subAccount.address,
        abi: REGISTRY_ABI,
        functionName: 'getSubAccountInfo',
        args: [me],
      }) as Promise<{
        mainVault: Address;
        owner: Address;
        threshold: bigint;
        target: bigint;
        cooldown: bigint;
        maxDaily: bigint;
        isActive: boolean;
      }>,
      lasnaClient.readContract({
        address: SET_FORGET_CONTRACTS.reactiveGuard.address,
        abi: GUARD_ABI,
        functionName: 'getSubscriptionStatus',
        args: [me],
      }) as Promise<{
        subAccount: Address;
        maxDailyRefills: bigint;
        cooldown: bigint;
        isActive: boolean;
        createdAt: bigint;
      }>,
    ]);

    // The limits live in the contracts, not in the UI: read them so the form
    // always validates against the deployed deployment. A failed read is not
    // fatal — the fallback mirrors the current deployment.
    const limits = await readChainLimits(baseClient, unichainClient, lasnaClient);

    // The previous vault can hold less ETH than its ledger records. Only
    // what it holds can be withdrawn, so the migratable amount is the
    // smaller of the two and the difference is the shortfall.
    const legacyMigratableBalance =
      legacyReserveBalance < legacyVaultEth ? legacyReserveBalance : legacyVaultEth;
    const legacyReserveShortfall = legacyReserveBalance - legacyMigratableBalance;

    return {
      reserveBalance,
      legacyReserveBalance,
      legacyMigratableBalance,
      legacyReserveShortfall,
      virtualBalance,
      dailyLimit: Number(dailyLimit),
      hasSubAccount: subAccount.owner !== '0x0000000000000000000000000000000000000000',
      subAccountActive: Boolean(subAccount.isActive),
      threshold: subAccount.threshold,
      target: subAccount.target,
      cooldown: Number(subscription.cooldown ?? subAccount.cooldown ?? 0),
      maxDaily: Number(subscription.maxDailyRefills ?? subAccount.maxDaily ?? 0),
      subscriptionActive: Boolean(subscription.isActive),
      // A subscription that was never opened has a zero sub-account address
      // and a zero creation timestamp; a paused one keeps both.
      hasSubscription:
        subscription.subAccount !== '0x0000000000000000000000000000000000000000' ||
        BigInt(subscription.createdAt ?? 0) > 0n,
      limits,
    };
  }, [user, baseClient, unichainClient, lasnaClient]);

  return {
    createSubAccount,
    updateSubAccountConfig,
    setSubAccountActive,
    depositReserve,
    withdrawReserve,
    migrateReserve,
    fundOperationalWallet,
    withdrawOperational,
    setDailyRequestLimit,
    subscribeSelf,
    updateSelfSubscription,
    pauseSelf,
    resumeSelf,
    refresh,
    formatEth: (wei: bigint) => formatEther(wei),
  };
};
