import { isDeepStrictEqual } from "node:util";
import type { RuleDto, UiContext } from "../shared/api.js";
import { evaluate, ruleActions, ruleDefinitionSchema, type RuleDefinition } from "../shared/rules.js";
import type { CategoryIndex } from "./categories.js";
import type { Queryable } from "./db.js";
import { appendDecision } from "./decisions.js";
import { HttpError } from "./errors.js";
import { backendSubject, merchantSettable, snapshot, toSubject, type TxnRow } from "./txns.js";

/**
 * Rules. Rules are versioned data (`rule` + `rule_version`, and each version in the decision
 * log); which merchant, category and gift a rule gives a transaction is decided by the
 * projection (projection/project.ts), from the rules as the log has them. This module saves
 * and deletes rules, previews and logs backfills, and counts what rules have set.
 *
 * Merchants first, then categories: the newest matching rule that sets a merchant sets it, and
 * then the newest matching rule that sets a category (looking at the merchant just set) sets
 * that. So a rule from the rules builder names an imported transaction, and a later "always
 * categorize <that merchant>" rule reaches it too. Rules never change a merchant or a category
 * set by hand (`manual`), and leave one changed in the backend alone unless backfilled.
 *
 * Gift rules mark what they match as a gift: the app keeps its merchant out of lists, charts and
 * search. A gift marked or unmarked by hand (`manual`) stays as it is.
 */
export interface ActiveRule {
  id: number;
  version: number;
  definition: RuleDefinition;
}

export async function loadActiveRules(db: Queryable): Promise<ActiveRule[]> {
  const res = await db.query<{ id: number; version: number; definition: unknown }>(
    `SELECT r.id, v.version, v.definition
     FROM rule r JOIN rule_version v ON v.rule_id = r.id AND v.version = r.current_version
     WHERE r.deleted_at IS NULL
     ORDER BY r.id DESC`,
  );
  const out: ActiveRule[] = [];
  for (const row of res.rows) {
    const parsed = ruleDefinitionSchema.safeParse(row.definition);
    if (parsed.success) out.push({ id: row.id, version: row.version, definition: parsed.data });
  }
  return out;
}

/** The active rule, or a 404. */
async function findRule(db: Queryable, ruleId: number): Promise<ActiveRule> {
  const found = (await loadActiveRules(db)).find((r) => r.id === ruleId);
  if (!found) throw new HttpError(404, "no such rule");
  return found;
}

/**
 * The active rules, newest first, with how many transactions each has set the
 * category or the merchant of, or marked as gifts (and still has: a person or a newer rule may
 * have changed them since).
 */
export async function listRules(db: Queryable): Promise<RuleDto[]> {
  const res = await db.query<{
    id: number;
    version: number;
    definition: unknown;
    created_at: Date;
    updated_at: Date;
    applied: number;
    categorized: number;
    named: number;
    gifted: number;
  }>(
    `WITH hits AS (
       SELECT id, category_provenance AS provenance, 'category' AS what FROM txn
       WHERE deleted_at IS NULL AND category_provenance LIKE 'rule:%'
       UNION ALL
       SELECT id, merchant_provenance, 'merchant' FROM txn
       WHERE deleted_at IS NULL AND merchant_provenance LIKE 'rule:%' AND merchant IS NOT NULL
       UNION ALL
       SELECT id, gift_source, 'gift' FROM txn
       WHERE deleted_at IS NULL AND gift_source LIKE 'rule:%'
     ), counts AS (
       SELECT substr(provenance, 6)::int AS rule_id, count(DISTINCT id)::int AS applied,
         count(*) FILTER (WHERE what = 'category')::int AS categorized,
         count(*) FILTER (WHERE what = 'merchant')::int AS named,
         count(*) FILTER (WHERE what = 'gift')::int AS gifted
       FROM hits GROUP BY 1
     )
     SELECT r.id, v.version, v.definition, r.created_at, r.updated_at,
       coalesce(c.applied, 0) AS applied, coalesce(c.categorized, 0) AS categorized, coalesce(c.named, 0) AS named,
       coalesce(c.gifted, 0) AS gifted
     FROM rule r JOIN rule_version v ON v.rule_id = r.id AND v.version = r.current_version
     LEFT JOIN counts c ON c.rule_id = r.id
     WHERE r.deleted_at IS NULL ORDER BY r.id DESC`,
  );
  return res.rows.map((r) => ({
    id: r.id,
    version: r.version,
    definition: r.definition,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    applied: r.applied,
    categorized: r.categorized,
    named: r.named,
    gifted: r.gifted,
  }));
}

/**
 * The transactions an active rule has set the category or the merchant of, or marked as gifts,
 * newest first.
 */
export async function ruleTransactions(db: Queryable, ruleId: number): Promise<TxnRow[]> {
  await findRule(db, ruleId);
  const res = await db.query<TxnRow>(
    `SELECT * FROM txn
     WHERE deleted_at IS NULL
       AND (category_provenance = $1 OR (merchant_provenance = $1 AND merchant IS NOT NULL) OR gift_source = $1)
     ORDER BY date DESC, id DESC`,
    [`rule:${ruleId}`],
  );
  return res.rows;
}

/**
 * Whether `rule` matches `row`. A rule that sets the merchant looks at the transaction as the
 * backend has it, so that filling in the merchant never changes what the rule matches, and
 * leaves transfers alone. So does a gift rule: a transfer is not a purchase.
 */
export type RuleRow = Pick<TxnRow, "type" | "merchant" | "source_merchant" | "description" | "account_name" | "amount" | "date">;

export function matches(rule: { definition: RuleDefinition }, row: RuleRow): boolean {
  const actions = ruleActions(rule.definition);
  if (actions.gift && row.type === "transfer") return false;
  if (actions.merchant === null) return evaluate(rule.definition.when, toSubject(row));
  // A rule naming a merchant is about purchases and refunds; a transfer has no merchant.
  return row.type !== "transfer" && evaluate(rule.definition.when, backendSubject(row));
}

export function parseDefinition(raw: unknown, categories: CategoryIndex): RuleDefinition {
  const parsed = ruleDefinitionSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, `invalid rule: ${parsed.error.issues[0]?.message ?? "bad definition"}`);
  const { categoryId } = ruleActions(parsed.data);
  if (categoryId !== null && !categories.has(categoryId)) throw new HttpError(400, "rule targets an unknown category");
  return parsed.data;
}

/** A transaction a backfill would change, and what about it. */
export interface BackfillCandidate {
  row: TxnRow;
  /** The merchant it would get, when that is a change. */
  merchant: string | null;
  /** The category it would get, when that is a change. */
  categoryId: string | null;
  /** Whether it would be marked as a gift. */
  gift: boolean;
}

/**
 * Transactions a backfill of `definition` would change: matching, and either not yet with the
 * merchant it sets or not yet in the category it sets, or not yet a gift (never a merchant, a
 * category or a gift set by hand).
 */
export async function backfillCandidates(
  db: Queryable,
  definition: RuleDefinition,
  options: { excludeTxnId?: number } = {},
): Promise<BackfillCandidate[]> {
  const actions = ruleActions(definition);
  const res = await db.query<TxnRow>(
    `SELECT * FROM txn
     WHERE deleted_at IS NULL AND id <> $1
       AND ((category_provenance IS DISTINCT FROM 'manual' AND category_id IS DISTINCT FROM $2) OR $3::text IS NOT NULL
         OR ($4::boolean AND gift_source IS NULL))
     ORDER BY date DESC, id DESC`,
    [options.excludeTxnId ?? -1, actions.categoryId, actions.merchant, actions.gift],
  );
  const out: BackfillCandidate[] = [];
  for (const row of res.rows) {
    if (!matches({ definition }, row)) continue;
    const merchant = actions.merchant !== null && merchantSettable(row, false) && row.merchant !== actions.merchant ? actions.merchant : null;
    const categoryId =
      actions.categoryId !== null && row.category_provenance !== "manual" && row.category_id !== actions.categoryId
        ? actions.categoryId
        : null;
    const gift = actions.gift && row.gift_source === null;
    if (merchant !== null || categoryId !== null || gift) out.push({ row, merchant, categoryId, gift });
  }
  return out;
}

/**
 * Applies a rule to the past: logs a backfill decision for every transaction it would change.
 * Nothing is written to the transactions: the projection reads the decisions.
 */
export async function backfill(
  db: Queryable,
  rule: { id: number; version: number; definition: RuleDefinition },
  ctx: { actor: string; uiContext?: UiContext; excludeTxnId?: number; categories: CategoryIndex },
): Promise<number> {
  const candidates = await backfillCandidates(db, rule.definition, { excludeTxnId: ctx.excludeTxnId });
  const newProvenance = `rule:${rule.id}`;
  const setsMerchant = ruleActions(rule.definition).merchant !== null;
  for (const { row, merchant, categoryId, gift } of candidates) {
    await appendDecision(db, {
      actor: ctx.actor,
      action: gift && merchant === null && categoryId === null ? "gift" : "rule_backfill",
      txnId: row.id,
      txnSnapshot: snapshot(row),
      oldCategoryId: row.category_id,
      oldProvenance: row.category_provenance,
      newCategoryId: categoryId ?? row.category_id,
      newProvenance: categoryId !== null ? newProvenance : row.category_provenance,
      ...(setsMerchant ? { oldMerchant: row.merchant, newMerchant: merchant ?? row.merchant } : {}),
      ruleId: rule.id,
      ruleVersion: rule.version,
      ruleDefinition: rule.definition,
      uiContext: ctx.uiContext,
      // What the projection reads: what this backfill set.
      payload: {
        ...(categoryId !== null ? { categoryId } : {}),
        ...(merchant !== null ? { merchant } : {}),
        ...(gift ? { gift: true } : {}),
      },
    });
  }
  return candidates.length;
}

export interface SaveRuleResult {
  id: number;
  version: number;
  action: "rule_create" | "rule_update";
  backfilled: number;
}

/**
 * Creates a rule, or adds a version to the active rule with the same predicate (so toggling
 * "always categorize X" twice edits one rule rather than stacking two). Must run inside a
 * transaction.
 */
export async function saveRule(
  db: Queryable,
  input: {
    definition: RuleDefinition;
    ruleId?: number;
    applyToPast: boolean;
    actor: string;
    uiContext?: UiContext;
    sourceTxn?: TxnRow;
    categories: CategoryIndex;
  },
): Promise<SaveRuleResult> {
  let ruleId = input.ruleId;
  let previous: RuleDefinition | undefined;
  if (ruleId === undefined) {
    const same = (await loadActiveRules(db)).find((r) => isDeepStrictEqual(r.definition.when, input.definition.when));
    if (same) {
      ruleId = same.id;
      previous = same.definition;
    }
  } else {
    previous = (await findRule(db, ruleId)).definition;
  }

  let version: number;
  let action: "rule_create" | "rule_update";
  if (ruleId === undefined) {
    const created = await db.query<{ id: number }>("INSERT INTO rule (created_by) VALUES ($1) RETURNING id", [input.actor]);
    ruleId = created.rows[0]!.id;
    version = 1;
    action = "rule_create";
  } else {
    const bumped = await db.query<{ current_version: number }>(
      "UPDATE rule SET current_version = current_version + 1, updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING current_version",
      [ruleId],
    );
    if (!bumped.rows[0]) throw new HttpError(404, "no such rule");
    version = bumped.rows[0].current_version;
    action = "rule_update";
  }
  await db.query("INSERT INTO rule_version (rule_id, version, definition, created_by) VALUES ($1, $2, $3, $4)", [
    ruleId,
    version,
    JSON.stringify(input.definition),
    input.actor,
  ]);
  await appendDecision(db, {
    actor: input.actor,
    action,
    txnId: input.sourceTxn?.id ?? null,
    txnSnapshot: input.sourceTxn ? snapshot(input.sourceTxn) : null,
    oldCategoryId: previous ? ruleActions(previous).categoryId : null,
    newCategoryId: ruleActions(input.definition).categoryId,
    newProvenance: `rule:${ruleId}`,
    oldMerchant: previous ? ruleActions(previous).merchant : null,
    newMerchant: ruleActions(input.definition).merchant,
    ruleId,
    ruleVersion: version,
    ruleDefinition: input.definition,
    uiContext: input.uiContext,
  });
  // A gift rule's gifts follow what it matches now: dates moved, the ones left out are unmarked
  // (by the projection; counted here).
  const unmarked = previous && ruleActions(previous).gift ? await unmatchedGifts(db, { id: ruleId, definition: input.definition }) : 0;
  const backfilled = input.applyToPast
    ? await backfill(
        db,
        { id: ruleId, version, definition: input.definition },
        { actor: input.actor, uiContext: input.uiContext, excludeTxnId: input.sourceTxn?.id, categories: input.categories },
      )
    : 0;
  return { id: ruleId, version, action, backfilled: backfilled + unmarked };
}

/** How many of the gifts a gift rule marked its new version no longer matches. */
async function unmatchedGifts(db: Queryable, rule: { id: number; definition: RuleDefinition }): Promise<number> {
  const marked = await db.query<TxnRow>("SELECT * FROM txn WHERE gift_source = $1 AND deleted_at IS NULL", [`rule:${rule.id}`]);
  return ruleActions(rule.definition).gift ? marked.rows.filter((row) => !matches(rule, row)).length : marked.rows.length;
}

/** Deletes a rule. What it set stays, gifts too: deleting a gift rule gives nothing away. */
export async function deleteRule(db: Queryable, ruleId: number, actor: string, uiContext?: UiContext): Promise<void> {
  const rule = await findRule(db, ruleId);
  await db.query("UPDATE rule SET deleted_at = now(), updated_at = now() WHERE id = $1", [ruleId]);
  await appendDecision(db, {
    actor,
    action: "rule_delete",
    oldCategoryId: ruleActions(rule.definition).categoryId,
    oldMerchant: ruleActions(rule.definition).merchant,
    ruleId,
    ruleVersion: rule.version,
    ruleDefinition: rule.definition,
    uiContext,
  });
}
