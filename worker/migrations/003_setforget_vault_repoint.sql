-- Point the Set & Forget sub-accounts at the current vault.
--
-- The auto-topup path was switched from the CCIP bridge to Superbridge, and
-- that needed a fresh TrestleMainVault on Base Sepolia: the escrow refunds a
-- shortfall through `vault.creditTopupRefund`, which the previous vault's
-- bytecode does not have. The registry and the reactive guard kept their
-- addresses, so the sub-account configuration and the subscriptions survive
-- the switch — but every row still names the vault it was created against.
--
-- `main_vault_ref` is a reference only: it is written when a sub-account is
-- created and read back for display. The balances themselves live on-chain in
-- the registry's `virtualBalances`, and the reserve lives in the vault, so
-- this update changes no funds and no authority — it only stops the API from
-- telling a user their reserve lives in a vault it no longer does.
--
-- The users' reserves in the previous vault are NOT moved by this migration.
-- A previous vault pays a user's reserve to the user's own address, so the
-- user withdraws it and then migrates it in themselves — two transactions,
-- both signed by the user.
--
-- The table is created first, so this migration works on a database that has
-- never run the plugin. Wrangler only applies migrations from the TOP LEVEL
-- of `migrations/`, so the plugin's own schema migration
-- (`migrations/plugins/setForget/001_subaccounts_schema.sql`) is never
-- applied by wrangler — the plugin creates its tables on demand at runtime
-- instead (see `src/plugins/setForget/schema.js`). Without this statement
-- the UPDATE below fails with "no such table: sub_accounts" on a fresh
-- database. The definition matches the plugin's runtime schema, so on a
-- database that already has the table this is a no-op.

CREATE TABLE IF NOT EXISTS sub_accounts (
  user_address TEXT PRIMARY KEY,
  main_vault_ref TEXT NOT NULL,
  threshold TEXT NOT NULL DEFAULT '0',
  target TEXT NOT NULL DEFAULT '0',
  sequence INTEGER DEFAULT 0,
  cooldown INTEGER DEFAULT 0,
  max_daily INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  total_spent_today TEXT DEFAULT '0'
);

UPDATE sub_accounts
   SET main_vault_ref = '0x2B7d4Ad5507ac79Ddc818e16549Fb4877c63760a'
 WHERE lower(main_vault_ref) = '0x33f04dea7f26a7ef5fee9dbdba8751cec60bb213';
