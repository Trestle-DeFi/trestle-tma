// Tests for the D1 data migrations.
//
// The migrations are plain SQL, so they are run against an in-memory SQLite
// database — the same engine D1 uses. This catches the two failure modes
// that are invisible in a code review and only show up when the migration is
// applied:
//
//   - the migration refers to a table that does not exist yet. Wrangler only
//     applies migrations from the TOP LEVEL of `migrations/`, so the plugin's
//     own schema migration is never applied by wrangler and a migration that
//     assumes the table is there fails with "no such table: sub_accounts";
//   - the migration compares against an address that is one character off.
//     The UPDATE then matches ZERO rows and the migration "succeeds" while
//     doing nothing, which is the worst possible outcome: the API keeps
//     pointing the users at the vault they no longer have a reserve in.
//
// The expected addresses are read from the contracts' deployment files, so
// the test cannot drift away from what is actually deployed.
//
// Run with: node --test test/migrations.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workerRoot = join(here, "..");
const repoRoot = join(workerRoot, "..");

function readDeployment(name) {
  const path = join(repoRoot, "contracts", "deployments", name);
  if (!existsSync(path)) {
    throw new Error(`missing deployment file: ${path}`);
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

function readMigration(name) {
  return readFileSync(join(workerRoot, "migrations", name), "utf8");
}

/// Runs a migration file against a database.
function applyMigration(db, sql) {
  db.exec(sql);
}

// ── the vault re-point ────────────────────────────────────────────────────

const LEGACY = readDeployment("baseSepolia-TrestleMainVault-legacy.json").address;
const CURRENT = readDeployment("baseSepolia-TrestleMainVault.json").address;
const REPOINT = readMigration("003_setforget_vault_repoint.sql");

test("the re-point migration runs on a database that has no plugin tables yet", () => {
  // A fresh D1 has never run the plugin's schema migration, because wrangler
  // only applies the top level of `migrations/`. The migration has to stand
  // on its own.
  const db = new DatabaseSync(":memory:");
  assert.throws(() => db.exec("SELECT * FROM sub_accounts"), /no such table/);

  applyMigration(db, REPOINT);

  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sub_accounts'")
    .get();
  assert.ok(table, "the migration must create the table it updates");
  db.close();
});

test("the re-point migration moves the rows that name the previous vault", () => {
  const db = new DatabaseSync(":memory:");
  applyMigration(db, REPOINT);

  const insert = db.prepare(
    "INSERT INTO sub_accounts (user_address, main_vault_ref, created_at, updated_at) VALUES (?, ?, 0, 0)",
  );
  // The address is stored in whatever case it was written in, so both the
  // lowercase form and the checksummed form have to be caught.
  insert.run("0x1111111111111111111111111111111111111111", LEGACY.toLowerCase());
  insert.run("0x2222222222222222222222222222222222222222", LEGACY);
  // A row that already names the current vault, and one that names something
  // else entirely, must not be touched.
  insert.run("0x3333333333333333333333333333333333333333", CURRENT);
  insert.run("0x4444444444444444444444444444444444444444", "0xSomeOtherVault");

  applyMigration(db, REPOINT);

  const rows = db.prepare("SELECT user_address, main_vault_ref FROM sub_accounts ORDER BY user_address").all();
  assert.equal(rows.length, 4, "no row may be added or removed");
  assert.equal(rows[0].main_vault_ref, CURRENT, "the lowercase previous vault must be re-pointed");
  assert.equal(rows[1].main_vault_ref, CURRENT, "the checksummed previous vault must be re-pointed");
  assert.equal(rows[2].main_vault_ref, CURRENT, "the current vault must be left alone");
  assert.equal(rows[3].main_vault_ref, "0xSomeOtherVault", "an unrelated vault must be left alone");

  db.close();
});

test("the re-point migration names the previous vault exactly", () => {
  // The migration compares a lowercased address against a literal. A single
  // wrong character turns the UPDATE into a no-op that still reports success.
  const expected = LEGACY.toLowerCase();
  assert.match(REPOINT, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(REPOINT, new RegExp(CURRENT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("the re-point migration is idempotent", () => {
  const db = new DatabaseSync(":memory:");
  applyMigration(db, REPOINT);
  db.prepare(
    "INSERT INTO sub_accounts (user_address, main_vault_ref, created_at, updated_at) VALUES (?, ?, 0, 0)",
  ).run("0x1111111111111111111111111111111111111111", LEGACY);

  applyMigration(db, REPOINT);
  applyMigration(db, REPOINT);

  const row = db.prepare("SELECT main_vault_ref FROM sub_accounts").get();
  assert.equal(row.main_vault_ref, CURRENT);
  db.close();
});

// ── the other migrations ──────────────────────────────────────────────────

test("the migrations apply cleanly in order to an empty database", () => {
  // Wrangler applies the migrations in order to the same database, and some
  // of them depend on the tables the earlier ones create — `002` adds
  // columns to the table `001` makes.
  const db = new DatabaseSync(":memory:");
  for (const name of ["001_virtual_vault.sql", "002_biometric_ttl.sql", "003_setforget_vault_repoint.sql"]) {
    applyMigration(db, readMigration(name));
  }

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const expected of ["biometric_verification", "virtual_balances", "settlement_nonces", "sub_accounts"]) {
    assert.ok(tables.includes(expected), `${expected} must exist after the migrations`);
  }
  db.close();
});

test("the re-point migration runs on a database that has the earlier migrations", () => {
  // The production database has 001 and 002 applied but never the plugin's
  // schema, because wrangler only applies the top level of `migrations/`.
  const db = new DatabaseSync(":memory:");
  applyMigration(db, readMigration("001_virtual_vault.sql"));
  applyMigration(db, readMigration("002_biometric_ttl.sql"));

  assert.throws(() => db.exec("SELECT * FROM sub_accounts"), /no such table/);
  applyMigration(db, REPOINT);
  db.close();
});
