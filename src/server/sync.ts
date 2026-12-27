import { merchantKey } from "../shared/merchant.js";
import type { BackendAdapter } from "./adapters/types.js";
import { inTransaction, type Db } from "./db.js";
import { appendDecision } from "./decisions.js";
import { materialize } from "./projection/materialize.js";
import type { TxnRow } from "./txns.js";
import type { BackendTxn } from "./adapters/types.js";

export interface SyncStats {
  full: boolean;
  received: number;
  inserted: number;
  updated: number;
  deleted: number;
  /** Transactions whose merchant, category or gift the projection changed. */
  projected: number;
  pushed: number;
  pushFailed: number;
}

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

interface SyncState {
  cursor: string | null;
  lastFullAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
}

/** A change to any of these (or to the merchant or the backend's category) is a change of the rules' inputs. */
const RULE_INPUTS = ["description", "account_name", "amount", "date", "type"] as const;

/**
 * Keeps the imports (`txn_import`) in step with the backend: pull changes through the adapter
 * and upsert them, then write locally decided categories and merchants back.
 *
 * Sync only records what the backend reports: it looks nothing up and decides nothing. The one
 * thing it logs is a category or merchant changed in the backend by someone other than us (not
 * the echo of our own write-back): a decision, dated when the backend says it changed. Merchant,
 * category and gift are projected once the import commits.
 */
export class SyncService {
  private running: Promise<SyncStats> | null = null;
  private pushing: Promise<{ pushed: number; failed: number }> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly adapter: BackendAdapter,
    private readonly log: Logger,
    private readonly options: { intervalMs: number; fullIntervalMs: number; now?: () => Date },
  ) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  async state(): Promise<SyncState> {
    const res = await this.db.query<{ value: SyncState }>("SELECT value FROM app_state WHERE key = $1", [this.stateKey()]);
    return res.rows[0]?.value ?? { cursor: null, lastFullAt: null, lastSyncAt: null, lastError: null };
  }

  private stateKey(): string {
    return `sync:${this.adapter.name}`;
  }

  private async saveState(state: SyncState): Promise<void> {
    await this.db.query(
      `INSERT INTO app_state (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [this.stateKey(), JSON.stringify(state)],
    );
  }

  /** One sync; concurrent callers share the run in progress. */
  run(options: { full?: boolean } = {}): Promise<SyncStats> {
    if (!this.running) {
      this.running = this.runOnce(options.full ?? false).finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async runOnce(forceFull: boolean): Promise<SyncStats> {
    const state = await this.state();
    const now = this.now();
    const full =
      forceFull ||
      !state.cursor ||
      !state.lastFullAt ||
      now.getTime() - new Date(state.lastFullAt).getTime() >= this.options.fullIntervalMs;
    try {
      const changes = await this.adapter.listChanges(state.cursor, { full });
      const stats = await inTransaction(this.db, async (client) => {
        const existing = new Map(
          (await client.query<TxnRow>("SELECT * FROM txn_import WHERE backend = $1", [this.adapter.name])).rows.map((r) => [
            r.external_id,
            r,
          ]),
        );
        let inserted = 0;
        let updated = 0;
        for (const b of changes.txns) {
          const result = await this.upsert(client, b, existing, now);
          if (result === "inserted") inserted += 1;
          if (result === "updated") updated += 1;
        }
        let deleted = 0;
        if (changes.removed.length > 0) {
          const res = await client.query(
            `UPDATE txn_import SET deleted_at = now(), input_xid = pg_current_xact_id()
             WHERE backend = $1 AND external_id = ANY($2) AND deleted_at IS NULL`,
            [this.adapter.name, changes.removed],
          );
          deleted += res.rowCount ?? 0;
        }
        if (changes.completeFrom) {
          const res = await client.query(
            `UPDATE txn_import SET deleted_at = now(), input_xid = pg_current_xact_id()
             WHERE backend = $1 AND date >= $2 AND deleted_at IS NULL AND NOT (external_id = ANY($3))`,
            [this.adapter.name, changes.completeFrom, changes.txns.map((t) => t.externalId)],
          );
          deleted += res.rowCount ?? 0;
        }
        return { inserted, updated, deleted };
      });
      // What was imported gets its merchant, category and gift before anything is written back.
      const projected = (await materialize(this.db)).changed;
      await this.saveState({
        cursor: changes.cursor,
        lastFullAt: full ? now.toISOString() : state.lastFullAt,
        lastSyncAt: now.toISOString(),
        lastError: null,
      });
      const pushed = await this.pushDirty();
      const result: SyncStats = {
        full,
        received: changes.txns.length,
        ...stats,
        projected,
        pushed: pushed.pushed,
        pushFailed: pushed.failed,
      };
      this.log.info({ sync: result }, "sync finished");
      return result;
    } catch (err) {
      await this.saveState({ ...state, lastError: (err as Error).message }).catch(() => undefined);
      throw err;
    }
  }

  private async upsert(
    client: import("pg").PoolClient,
    b: BackendTxn,
    existing: Map<string, TxnRow>,
    now: Date,
  ): Promise<"inserted" | "updated" | "unchanged"> {
    const fields = {
      group_id: b.groupId,
      date: b.date,
      amount: b.amount,
      currency: b.currency,
      type: b.type,
      pending: b.pending,
      description: b.description,
      account_id: b.accountId,
      account_name: b.accountName,
      counterparty: b.counterparty,
      plaid_primary: b.plaid?.primary ?? null,
      plaid_detailed: b.plaid?.detailed ?? null,
      website: b.website ?? null,
      latitude: b.location?.lat ?? null,
      longitude: b.location?.lon ?? null,
      notes: b.notes ?? null,
      tags: b.tags ?? [],
      backend_updated_at: b.updatedAt,
    };
    const row = existing.get(b.externalId);

    if (!row) {
      const replaced = b.replacesExternalId ? existing.get(b.replacesExternalId) : undefined;
      // (A posted transaction inherits its pending one's decisions in the projection, through
      // `replaces_txn_id`.)
      const res = await client.query<TxnRow>(
        `INSERT INTO txn_import (backend, external_id, group_id, date, amount, currency, type, pending, description,
           account_id, account_name, counterparty, plaid_primary, plaid_detailed, backend_updated_at, backend_category,
           backend_category_from_plaid, replaces_txn_id, website, latitude, longitude, notes, tags, backend_merchant,
           source_merchant)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$24)
         RETURNING *`,
        [
          this.adapter.name,
          b.externalId,
          fields.group_id,
          fields.date,
          fields.amount,
          fields.currency,
          fields.type,
          fields.pending,
          fields.description,
          fields.account_id,
          fields.account_name,
          fields.counterparty,
          fields.plaid_primary,
          fields.plaid_detailed,
          fields.backend_updated_at,
          b.category,
          b.categoryFromPlaid,
          replaced?.id ?? null,
          fields.website,
          fields.latitude,
          fields.longitude,
          fields.notes,
          fields.tags,
          b.merchant,
        ],
      );
      existing.set(b.externalId, res.rows[0]!);
      return "inserted";
    }

    const changed = (Object.keys(fields) as Array<keyof typeof fields>).filter((k) => {
      const now = fields[k];
      const was = row[k as keyof TxnRow];
      if (k === "backend_updated_at") {
        const wasIso = was instanceof Date ? was.toISOString() : was;
        return (typeof now === "string" ? new Date(now).toISOString() : null) !== (wasIso ?? null);
      }
      if (k === "tags") return JSON.stringify(now) !== JSON.stringify(was);
      return now !== was;
    });
    const categoryChanged = b.category !== row.backend_category || b.categoryFromPlaid !== row.backend_category_from_plaid;
    const merchantChanged = b.merchant !== row.backend_merchant;
    if (changed.length === 0 && !categoryChanged && !merchantChanged && !row.deleted_at) return "unchanged";

    // When the backend says it changed, but not before we last saw it as it was, nor in the future.
    const updatedAt = b.updatedAt ? new Date(b.updatedAt) : now;
    const effectiveAt = new Date(Math.min(now.getTime(), Math.max(updatedAt.getTime(), new Date(row.synced_at).getTime())));
    // The echo of one of our own writes is not a decision; anything else the backend did is.
    const echoOf = async (field: "category" | "merchant", value: string | null, seen: number): Promise<number | undefined> => {
      if (value === null) return undefined;
      const res = await client.query<{ id: number | null }>(
        "SELECT max(id) AS id FROM writeback WHERE txn_id = $1 AND field = $2 AND id > $3 AND value = $4",
        [row.id, field, seen, value],
      );
      return res.rows[0]?.id ?? undefined;
    };

    let categorySeen = row.category_writeback_seen;
    let ours = row.backend_category_ours;
    let categoryDecided = false;
    if (categoryChanged) {
      const echo = b.categoryFromPlaid ? undefined : await echoOf("category", b.category, row.category_writeback_seen);
      if (echo !== undefined) {
        categorySeen = echo;
        ours = true;
      } else {
        ours = false;
        // (Plaid's category changing under the importer is no one's decision: only its label moves.)
        if (!b.categoryFromPlaid || !row.backend_category_from_plaid) {
          await appendDecision(client, {
            actor: `backend:${this.adapter.name}`,
            action: "backend_recategorize",
            txnId: row.id,
            payload: { name: b.category, fromPlaid: b.categoryFromPlaid },
            effectiveAt,
          });
          categoryDecided = true;
        }
      }
    }

    let merchantSeen = row.merchant_writeback_seen;
    let source = row.source_merchant;
    if (merchantChanged) {
      const echo = await echoOf("merchant", b.merchant, row.merchant_writeback_seen);
      if (echo !== undefined) {
        merchantSeen = echo;
      } else {
        // Someone or something there chose it (`edited`).
        source = b.merchant;
        await appendDecision(client, {
          actor: `backend:${this.adapter.name}`,
          action: "backend_rename",
          txnId: row.id,
          payload: { name: b.merchant },
          effectiveAt,
        });
      }
    }

    const rulesInputChanged =
      categoryDecided || source !== row.source_merchant || changed.some((k) => (RULE_INPUTS as readonly string[]).includes(k));
    await client.query(
      `UPDATE txn_import SET group_id=$2, date=$3, amount=$4, currency=$5, type=$6, pending=$7, description=$8,
         account_id=$9, account_name=$10, counterparty=$11, plaid_primary=$12, plaid_detailed=$13, backend_updated_at=$14,
         synced_at=now(), deleted_at=NULL, website=$15, latitude=$16, longitude=$17, notes=$18, tags=$19,
         backend_merchant=$20, source_merchant=$21, backend_category=$22, backend_category_from_plaid=$23,
         backend_category_ours=$24, category_writeback_seen=$25, merchant_writeback_seen=$26,
         rules_input_at=CASE WHEN $27 THEN now() ELSE rules_input_at END, input_xid=pg_current_xact_id()
       WHERE id=$1`,
      [
        row.id,
        fields.group_id,
        fields.date,
        fields.amount,
        fields.currency,
        fields.type,
        fields.pending,
        fields.description,
        fields.account_id,
        fields.account_name,
        fields.counterparty,
        fields.plaid_primary,
        fields.plaid_detailed,
        fields.backend_updated_at,
        fields.website,
        fields.latitude,
        fields.longitude,
        fields.notes,
        fields.tags,
        b.merchant,
        source,
        b.category,
        b.categoryFromPlaid,
        ours,
        categorySeen,
        merchantSeen,
        rulesInputChanged,
      ],
    );
    return "updated";
  }

  /**
   * Writes locally decided merchants and categories to the backend. A failure leaves the row
   * dirty for the next round; a row changed again while its write was in flight stays dirty too.
   */
  pushDirty(): Promise<{ pushed: number; failed: number }> {
    if (!this.pushing) {
      this.pushing = this.pushOnce().finally(() => {
        this.pushing = null;
      });
    }
    return this.pushing;
  }

  private async pushOnce(): Promise<{ pushed: number; failed: number }> {
    let pushed = 0;
    let failed = 0;
    // The reconciler: what the projection says against what the backend has (or what we last
    // wrote and it has not reported back yet). Each write is recorded before it is sent, so a
    // sync that sees it come back knows it for our own.
    for (const field of ["merchant", "category"] as const) {
      const res = await this.db.query<{ txn_id: number; external_id: string; name: string }>(
        `SELECT txn_id, external_id, name FROM ${field}_writeback_pending WHERE backend = $1 ORDER BY txn_id LIMIT 1000`,
        [this.adapter.name],
      );
      for (const row of res.rows) {
        const write = await this.db.query<{ id: number }>(
          "INSERT INTO writeback (txn_id, field, value) VALUES ($1, $2, $3) RETURNING id",
          [row.txn_id, field, row.name],
        );
        const id = write.rows[0]!.id;
        try {
          if (field === "merchant") await this.adapter.setMerchant(row.external_id, row.name);
          else await this.adapter.setCategory(row.external_id, row.name);
          await this.db.query("UPDATE writeback SET status = 'done' WHERE id = $1", [id]);
          pushed += 1;
        } catch (err) {
          await this.db.query("UPDATE writeback SET status = 'failed' WHERE id = $1", [id]);
          failed += 1;
          this.log.warn({ txn: row.txn_id, err: (err as Error).message }, `${field} write-through failed; will retry`);
        }
      }
    }
    return { pushed, failed };
  }

  /** Runs `run()` every interval until `stop()`. */
  start(): void {
    this.stopped = false;
    const tick = async () => {
      try {
        await this.run();
      } catch (err) {
        this.log.error({ err: (err as Error).message }, "sync failed");
      }
      if (!this.stopped) this.timer = setTimeout(tick, this.options.intervalMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
    await this.pushing?.catch(() => undefined);
  }
}
