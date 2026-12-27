import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, inject } from "vitest";
import { seedCategories } from "../src/server/categories.js";
import { createPool, migrate, type Db } from "../src/server/db.js";

/**
 * A new, migrated, seeded database for this test file; dropped afterwards. `migrations` migrates
 * from another directory instead (to stop part way, say).
 */
export async function freshDb(options: { seed?: boolean; migrations?: string } = {}): Promise<Db> {
  const adminUrl = inject("pgAdminUrl");
  const name = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const db = createPool(url.toString(), {});
  await migrate(db, options.migrations);
  if (options.seed !== false) await seedCategories(db);
  afterAll(async () => {
    await db.end();
    const a = new pg.Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await a.end();
  });
  return db;
}

export const silentLog = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Selects whether a transaction's category waits to be written to the backend (the reconciler's
 * diff), for a query `FROM txn`.
 */
export const BACKEND_DIRTY = "EXISTS (SELECT 1 FROM category_writeback_pending p WHERE p.txn_id = txn.id) AS backend_dirty";

/** The same for a transaction's merchant. */
export const MERCHANT_DIRTY = "EXISTS (SELECT 1 FROM merchant_writeback_pending p WHERE p.txn_id = txn.id) AS merchant_dirty";

/**
 * Imports a transaction the way sync would, in a given category state, and materializes:
 *
 * - `plaid`: the backend has the category its importer derived from Plaid's (the category's
 *   Plaid codes);
 * - `backend`: the backend has the category's name, chosen there;
 * - `manual`: a person picked it here (logged), and it has been written to the backend.
 *
 * `merchantProvenance: "manual"` logs a rename by hand to `merchant` (written back: the backend
 * has it too); `"edited"`, a change in the backend.
 */
export async function importTxn(
  db: Db,
  f: {
    externalId: string;
    description: string;
    date?: string;
    amount?: number;
    type?: string;
    merchant?: string | null;
    merchantProvenance?: "backend" | "manual" | "edited";
    category?: string | null;
    provenance?: "plaid" | "backend" | "manual" | null;
    extra?: { website?: string; notes?: string };
  },
): Promise<number> {
  const { appendDecision } = await import("../src/server/decisions.js");
  const { materialize } = await import("../src/server/projection/materialize.js");
  const provenance = f.provenance === undefined ? (f.category ? "plaid" : null) : f.provenance;
  const cat = f.category
    ? (
        await db.query<{ name: string; plaid_primary: string | null; plaid_detailed: string | null; top: string }>(
          `SELECT c.name, c.plaid_primary, c.plaid_detailed, coalesce(p.name, c.name) AS top
           FROM category c LEFT JOIN category p ON p.id = c.parent_id WHERE c.id = $1`,
          [f.category],
        )
      ).rows[0]
    : undefined;
  if (f.category && !cat) throw new Error(`no category ${f.category}`);
  const fromPlaid = provenance === "plaid";
  const merchant = f.merchant ?? null;
  const res = await db.query<{ id: number }>(
    `INSERT INTO txn_import (backend, external_id, date, amount, type, backend_merchant, source_merchant, description,
       plaid_primary, plaid_detailed, backend_category, backend_category_from_plaid, backend_category_ours, website, notes)
     VALUES ('sample', $1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [
      f.externalId,
      f.date ?? "2026-05-01",
      f.amount ?? -20,
      f.type ?? "withdrawal",
      merchant,
      f.description,
      fromPlaid ? cat!.plaid_primary : null,
      fromPlaid ? cat!.plaid_detailed : null,
      provenance === null ? null : fromPlaid ? cat!.top : cat!.name,
      fromPlaid,
      provenance === "manual",
      f.extra?.website ?? null,
      f.extra?.notes ?? null,
    ],
  );
  const id = res.rows[0]!.id;
  if (provenance === "manual") {
    await appendDecision(db, { actor: "owner@example.com", action: "recategorize", txnId: id, newCategoryId: f.category!, newProvenance: "manual" });
  }
  if (f.merchantProvenance === "manual" && merchant !== null) {
    await appendDecision(db, { actor: "owner@example.com", action: "rename", txnId: id, newMerchant: merchant, payload: { merchant } });
  }
  if (f.merchantProvenance === "edited") {
    await appendDecision(db, { actor: "backend:sample", action: "backend_rename", txnId: id, payload: { name: merchant } });
  }
  await materialize(db);
  return id;
}
