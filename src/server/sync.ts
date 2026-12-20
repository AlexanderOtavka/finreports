import { merchantKey } from "../shared/merchant.js";
import type { BackendAdapter } from "./adapters/types.js";
import { inTransaction, type Db } from "./db.js";
import { appendDecision } from "./decisions.js";
import { applyRulesToPending } from "./rules.js";
import type { TxnRow } from "./txns.js";
import type { BackendTxn } from "./adapters/types.js";

export interface SyncStats {
  full: boolean;
  received: number;
  inserted: number;
  updated: number;
  deleted: number;
  ruleChanges: number;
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

/**
 * Columns the backend owns; a change to any of them (or to the backend's merchant) sends the
 * row back through the rules.
 */
const RULE_INPUTS = ["description", "account_name", "amount"] as const;

/** A change to any of these (or to the merchant or the backend's category) sends the category back through the rules. */
const CATEGORY_RULE_INPUTS = ["description", "account_name", "amount", "date", "type"] as const;

/**
 * Keeps `txn` in step with the backend: pull changes through the adapter, upsert them, run
 * the merchant and gift rules over what is new or changed, and write locally decided
 * categories and merchants back.
 *
 * For categories, sync only records what the backend reports (the imports): it looks nothing
 * up and decides nothing. The one thing it logs is a category changed in the backend by
 * someone other than us (not the echo of our own write-back): a decision, timestamped with
 * when the backend says it changed. The category itself is projected on commit.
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
          (await client.query<TxnRow>("SELECT * FROM txn WHERE backend = $1", [this.adapter.name])).rows.map((r) => [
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
            "UPDATE txn SET deleted_at = now() WHERE backend = $1 AND external_id = ANY($2) AND deleted_at IS NULL",
            [this.adapter.name, changes.removed],
          );
          deleted += res.rowCount ?? 0;
        }
        if (changes.completeFrom) {
          const res = await client.query(
            `UPDATE txn SET deleted_at = now()
             WHERE backend = $1 AND date >= $2 AND deleted_at IS NULL AND NOT (external_id = ANY($3))`,
            [this.adapter.name, changes.completeFrom, changes.txns.map((t) => t.externalId)],
          );
          deleted += res.rowCount ?? 0;
        }
        const ruleChanges = await applyRulesToPending(client);
        return { inserted, updated, deleted, ruleChanges };
      });
      await this.saveState({
        cursor: changes.cursor,
        lastFullAt: full ? now.toISOString() : state.lastFullAt,
        lastSyncAt: now.toISOString(),
        lastError: null,
      });
      const pushed = await this.pushDirty();
      const result: SyncStats = { full, received: changes.txns.length, ...stats, pushed: pushed.pushed, pushFailed: pushed.failed };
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
      const res = await client.query<TxnRow>(
        `INSERT INTO txn (backend, external_id, group_id, date, amount, currency, type, pending, merchant,
           merchant_key, description, account_id, account_name, counterparty, plaid_primary, plaid_detailed,
           backend_updated_at, backend_category, backend_category_from_plaid, replaces_txn_id,
           needs_rules, website, latitude, longitude, notes, tags, backend_merchant)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,true,$21,$22,$23,$24,$25,$9)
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
          b.merchant,
          merchantKey(b.merchant, b.description),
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
        ],
      );
      let inserted = res.rows[0]!;
      // A posted transaction inherits its pending authorization's gift: marked (by hand or by a
      // rule whose dates it may have just left), or unmarked by hand. (Its category decisions it
      // inherits in the projection, through `replaces_txn_id`.)
      if (replaced && replaced.gift_source !== null) {
        const gifted = await client.query<TxnRow>("UPDATE txn SET gift_source = $2 WHERE id = $1 RETURNING *", [
          inserted.id,
          replaced.gift_source,
        ]);
        inserted = gifted.rows[0]!;
      }
      existing.set(b.externalId, inserted);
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
    // A merchant changed in the backend and not by us: someone or something there chose it
    // (`edited`). One set here stays while its write is on the way, and once the backend has
    // it, the backend's and ours are the same.
    const backendRenamed = !row.merchant_dirty && b.merchant !== row.backend_merchant;
    const merchant = backendRenamed ? b.merchant : row.merchant;
    const merchantChanged = b.merchant !== row.backend_merchant || merchant !== row.merchant;
    if (changed.length === 0 && !categoryChanged && !merchantChanged && !row.deleted_at) return "unchanged";

    let writebackSeen = row.writeback_seen;
    if (categoryChanged) {
      // The echo of our own write-back is not a decision; anything else the backend did is.
      const echo = b.category === null || b.categoryFromPlaid
        ? undefined
        : (
            await client.query<{ id: number }>(
              "SELECT max(id) AS id FROM category_writeback WHERE txn_id = $1 AND id > $2 AND name = $3",
              [row.id, row.writeback_seen, b.category],
            )
          ).rows[0]?.id ?? undefined;
      if (echo) {
        writebackSeen = echo;
      } else if (!b.categoryFromPlaid || !row.backend_category_from_plaid) {
        // (Plaid's category changing under the importer is no one's decision: only its label moves.)
        const updated = b.updatedAt ? new Date(b.updatedAt) : now;
        await appendDecision(client, {
          actor: `backend:${this.adapter.name}`,
          action: "backend_recategorize",
          txnId: row.id,
          payload: { name: b.category, fromPlaid: b.categoryFromPlaid },
          effectiveAt: updated > now ? now : updated,
        });
      }
    }

    const rulesInputChanged =
      categoryChanged || merchantChanged || changed.some((k) => (CATEGORY_RULE_INPUTS as readonly string[]).includes(k));
    const needsRules = row.needs_rules || rulesInputChanged || changed.some((k) => (RULE_INPUTS as readonly string[]).includes(k));
    await client.query(
      `UPDATE txn SET group_id=$2, date=$3, amount=$4, currency=$5, type=$6, pending=$7, merchant=$8,
         merchant_key=$9, description=$10, account_id=$11, account_name=$12, counterparty=$13,
         plaid_primary=$14, plaid_detailed=$15, backend_updated_at=$16, synced_at=now(), deleted_at=NULL,
         needs_rules=$17, website=$18, latitude=$19, longitude=$20, notes=$21, tags=$22, backend_merchant=$23,
         merchant_provenance=CASE WHEN $24 THEN 'edited' ELSE merchant_provenance END,
         backend_category=$25, backend_category_from_plaid=$26, writeback_seen=$27,
         rules_input_at=CASE WHEN $28 THEN now() ELSE rules_input_at END, input_xid=pg_current_xact_id()
       WHERE id=$1`,
      [
        row.id,
        fields.group_id,
        fields.date,
        fields.amount,
        fields.currency,
        fields.type,
        fields.pending,
        merchant,
        merchantKey(merchant, b.description),
        fields.description,
        fields.account_id,
        fields.account_name,
        fields.counterparty,
        fields.plaid_primary,
        fields.plaid_detailed,
        fields.backend_updated_at,
        needsRules,
        fields.website,
        fields.latitude,
        fields.longitude,
        fields.notes,
        fields.tags,
        b.merchant,
        backendRenamed,
        b.category,
        b.categoryFromPlaid,
        writebackSeen,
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
    const merchants = await this.db.query<{ id: number; external_id: string; merchant: string }>(
      `SELECT id, external_id, merchant FROM txn
       WHERE merchant_dirty AND backend = $1 AND deleted_at IS NULL AND merchant IS NOT NULL
       ORDER BY id LIMIT 1000`,
      [this.adapter.name],
    );
    for (const row of merchants.rows) {
      try {
        await this.adapter.setMerchant(row.external_id, row.merchant);
        await this.db.query("UPDATE txn SET backend_merchant = $2 WHERE id = $1 AND merchant = $2", [
          row.id,
          row.merchant,
        ]);
        pushed += 1;
      } catch (err) {
        failed += 1;
        this.log.warn({ txn: row.id, err: (err as Error).message }, "merchant write-through failed; will retry");
      }
    }
    // The reconciler: what the projection says against what the backend has (or what we last
    // wrote and it has not reported back yet). The write is recorded before it is sent, so a
    // sync that sees it come back knows it for our own.
    const res = await this.db.query<{ txn_id: number; external_id: string; name: string }>(
      "SELECT txn_id, external_id, name FROM category_writeback_pending WHERE backend = $1 ORDER BY txn_id LIMIT 1000",
      [this.adapter.name],
    );
    for (const row of res.rows) {
      const write = await this.db.query<{ id: number }>(
        "INSERT INTO category_writeback (txn_id, name) VALUES ($1, $2) RETURNING id",
        [row.txn_id, row.name],
      );
      const id = write.rows[0]!.id;
      try {
        await this.adapter.setCategory(row.external_id, row.name);
        await this.db.query("UPDATE category_writeback SET status = 'done' WHERE id = $1", [id]);
        pushed += 1;
      } catch (err) {
        await this.db.query("UPDATE category_writeback SET status = 'failed' WHERE id = $1", [id]);
        failed += 1;
        this.log.warn({ txn: row.txn_id, err: (err as Error).message }, "category write-through failed; will retry");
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
