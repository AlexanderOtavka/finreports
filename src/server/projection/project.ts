import { merchantKey } from "../../shared/merchant.js";
import { ruleActions } from "../../shared/rules.js";
import { matches, type RuleRow } from "../rules.js";
import type { TxnRow } from "../txns.js";
import { idForName, idForPlaid, resolve, ruleVersionAt, versionSavedAfter, type Catalog, type CatalogRule } from "./catalog.js";
import { isoUs } from "./time.js";

/**
 * `project(import, decisions, catalog)`: a transaction's merchant, category and gift from what
 * the backend reports about it, the decisions logged about it, and the catalog. Pure.
 *
 * Each is a fold of the transaction's decisions in the order they were made (newest wins),
 * falling back to the rules and then to what the backend reports. "Rule inputs" are what rules
 * look at: the import's description, amount, account, date and type, and the merchant. When
 * they change (`rules_input_at`, or a newer merchant decision), what a rule set is looked at
 * again; what a person, here or in the backend, chose is not.
 *
 * **Merchant**, first, since category and gift rules match on it:
 *
 * 1. The newest of: a person's rename here (`manual`), a change in the backend (`edited`), a
 *    backfill of a merchant rule (`rule:<id>`, never over `manual`).
 * 2. The newest merchant rule, as it stood when the rule inputs last changed, matching the
 *    transaction as the backend has it (`rule:<id>`; never a transfer).
 * 3. The backend's merchant (`backend`).
 *
 * **Category**:
 *
 * 1. The newest explicit decision: a pick here (`manual`) or a change in the backend
 *    (`backend`).
 * 2. A backfill (`rule:<id>`) newer than the last change of the rule inputs.
 * 3. The backend's own category when it is neither Plaid's nor ours (`backend`).
 * 4. The newest matching category rule as it stood when the rule inputs last changed.
 * 5. Plaid's category, mapped onto the tree (`plaid`).
 *
 * **Gift**:
 *
 * 1. The newest mark or unmark by hand (`manual`, `manual:off`).
 * 2. A gift rule's mark (`rule:<id>`), from a backfill or from the newest gift rule matching as
 *    it stood when the rule inputs last changed. It holds until the rule is saved again in a
 *    version that no longer matches: a gift rule's gifts follow what it matches now. Deleting
 *    the rule gives nothing away.
 * 3. For a posted transaction, its pending authorization's gift, however that was marked.
 *
 * A posted transaction also inherits its pending one's category picks and backfills.
 *
 * Every category is resolved through deletions (`replacedBy`) and every backend name through
 * renames and deletions (the former names) at projection time, so neither depends on the order
 * in which a sync and a rename or delete committed. A decision whose category resolves to
 * nothing (deleted with no replacement) falls through to the next step.
 *
 * A `migrated` decision is a transaction's state as the model before this one left it (one per
 * transaction, logged by migration 014). It supersedes everything logged before it, and holds
 * as that state did: a rule's or Plaid's category until the rule inputs change, a person's for
 * good.
 */
export type TxnDecision = { id: number; /** When it was made (ISO). */ at: string } & (
  | { kind: "pick"; categoryId: string | null }
  | { kind: "backend"; name: string | null; /** The importer derived it from Plaid's: a reset. */ fromPlaid: boolean }
  | { kind: "merchant"; merchant: string }
  | { kind: "backendMerchant"; merchant: string | null }
  | { kind: "gift"; on: boolean }
  | {
      kind: "backfill";
      ruleId: number;
      /** What the backfill set; absent for what it left alone. */
      categoryId?: string | null;
      merchant?: string | null;
      gift?: boolean;
    }
  | {
      kind: "migrated";
      categoryId: string | null;
      categoryProvenance: string | null;
      merchant: string | null;
      merchantProvenance: string;
      giftSource: string | null;
    }
);

/** What the projection reads of an import: `txn_import`'s columns. */
export type ImportFacts = Pick<
  TxnRow,
  | "id"
  | "type"
  | "description"
  | "account_name"
  | "amount"
  | "date"
  | "plaid_primary"
  | "plaid_detailed"
  | "backend_category"
  | "backend_category_from_plaid"
  | "backend_category_ours"
  | "source_merchant"
> & { rules_input_at: Date | string };

export interface Projected {
  categoryId: string | null;
  provenance: string | null;
  merchant: string | null;
  merchantKey: string;
  merchantProvenance: string;
  giftSource: string | null;
}

/** A pending transaction a posted one replaces. */
export interface Ancestor {
  imp: ImportFacts;
  decisions: TxnDecision[];
}

const byTime = (ds: TxnDecision[]) => [...ds].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id));

// ---- Merchant -------------------------------------------------------------------------------

type MerchantState =
  | { kind: "auto" }
  | { kind: "set"; merchant: string | null; provenance: string; at: string; soft: boolean };

export function foldMerchant(imp: ImportFacts, decisions: TxnDecision[]): MerchantState {
  const inputsAt = isoUs(imp.rules_input_at);
  let s: MerchantState = { kind: "auto" };
  let reset = false;
  const resetForInputs = () => {
    if (!reset && s.kind === "set" && s.soft) s = { kind: "auto" };
    reset = true;
  };
  for (const d of byTime(decisions)) {
    if (d.at >= inputsAt) resetForInputs();
    if (d.kind === "merchant") s = { kind: "set", merchant: d.merchant, provenance: "manual", at: d.at, soft: false };
    else if (d.kind === "backendMerchant") s = { kind: "set", merchant: d.merchant, provenance: "edited", at: d.at, soft: false };
    else if (d.kind === "backfill" && d.merchant !== undefined && imp.type !== "transfer") {
      if (!(s.kind === "set" && s.provenance === "manual")) {
        s = { kind: "set", merchant: d.merchant, provenance: `rule:${d.ruleId}`, at: d.at, soft: true };
      }
    } else if (d.kind === "migrated") {
      const sticky = d.merchantProvenance === "manual" || d.merchantProvenance === "edited";
      s = { kind: "set", merchant: d.merchant, provenance: d.merchantProvenance, at: d.at, soft: !sticky };
    }
  }
  resetForInputs();
  return s;
}

function projectMerchant(imp: ImportFacts, decisions: TxnDecision[], catalog: Catalog): { merchant: string | null; provenance: string; at: string } {
  const inputsAt = isoUs(imp.rules_input_at);
  const s = foldMerchant(imp, decisions);
  if (s.kind === "set") return { merchant: s.merchant, provenance: s.provenance, at: s.at > inputsAt ? s.at : inputsAt };
  if (imp.type !== "transfer") {
    const row = ruleRow(imp, imp.source_merchant);
    for (const rule of newestFirst(catalog)) {
      const v = ruleVersionAt(rule, inputsAt);
      if (!v) continue;
      const merchant = ruleActions(v.definition).merchant;
      if (merchant !== null && matches(v, row)) return { merchant, provenance: `rule:${rule.id}`, at: inputsAt };
    }
  }
  return { merchant: imp.source_merchant, provenance: "backend", at: inputsAt };
}

// ---- Category -------------------------------------------------------------------------------

type CategoryState =
  | { kind: "auto" }
  | { kind: "manual"; categoryId: string | null }
  | { kind: "backend"; name: string | null }
  | { kind: "backendId"; categoryId: string | null }
  | { kind: "rule"; categoryId: string | null; ruleId: number }
  | { kind: "kept"; categoryId: string | null; provenance: string | null };

/** `fold` for a transaction's category: its decisions, oldest first, into the one in force. */
export function foldTxn(imp: ImportFacts, decisions: TxnDecision[], inputsAt: string = isoUs(imp.rules_input_at)): CategoryState {
  let s: CategoryState =
    imp.backend_category && !imp.backend_category_from_plaid && !imp.backend_category_ours
      ? { kind: "backend", name: imp.backend_category }
      : { kind: "auto" };
  let reset = false;
  const resetForInputs = () => {
    // New rule inputs: the rules look again, except at what a person (here or there) chose.
    if (!reset && (s.kind === "rule" || s.kind === "kept")) s = { kind: "auto" };
    reset = true;
  };
  for (const d of byTime(decisions)) {
    if (d.at >= inputsAt) resetForInputs();
    if (d.kind === "pick") s = { kind: "manual", categoryId: d.categoryId };
    else if (d.kind === "backend") s = d.fromPlaid ? { kind: "auto" } : { kind: "backend", name: d.name };
    else if (d.kind === "backfill" && d.categoryId !== undefined) {
      if (s.kind !== "manual") s = { kind: "rule", categoryId: d.categoryId, ruleId: d.ruleId };
    } else if (d.kind === "migrated") {
      const p = d.categoryProvenance;
      if (p === "manual") s = { kind: "manual", categoryId: d.categoryId };
      else if (p === "backend") s = { kind: "backendId", categoryId: d.categoryId };
      else if (p?.startsWith("rule:")) s = { kind: "rule", categoryId: d.categoryId, ruleId: Number(p.slice(5)) };
      else s = { kind: "kept", categoryId: d.categoryId, provenance: p };
    }
  }
  resetForInputs();
  return s;
}

/** The newest category rule in force at `at` that matches and sets a live category. */
export function autoRule(imp: ImportFacts, catalog: Catalog, merchant: string | null = imp.source_merchant, at = isoUs(imp.rules_input_at)): { ruleId: number; categoryId: string } | null {
  const row = ruleRow(imp, merchant);
  for (const rule of newestFirst(catalog)) {
    const v = ruleVersionAt(rule, at);
    if (!v) continue;
    const target = ruleActions(v.definition).categoryId;
    if (target === null) continue;
    const resolved = resolve(catalog, target);
    if (resolved === null) continue;
    if (matches(v, row)) return { ruleId: rule.id, categoryId: resolved };
  }
  return null;
}

function projectCategory(imp: ImportFacts, decisions: TxnDecision[], catalog: Catalog, merchant: string | null, inputsAt: string): { categoryId: string | null; provenance: string | null } {
  const s = foldTxn(imp, decisions, inputsAt);
  if (s.kind === "manual") {
    const id = resolve(catalog, s.categoryId);
    if (id) return { categoryId: id, provenance: "manual" };
  } else if (s.kind === "backend") {
    const id = idForName(catalog, s.name);
    if (id) return { categoryId: id, provenance: "backend" };
  } else if (s.kind === "backendId") {
    const id = resolve(catalog, s.categoryId);
    if (id) return { categoryId: id, provenance: "backend" };
  } else if (s.kind === "rule") {
    const id = resolve(catalog, s.categoryId);
    if (id) return { categoryId: id, provenance: `rule:${s.ruleId}` };
  } else if (s.kind === "kept") {
    if (s.categoryId === null) return { categoryId: null, provenance: null };
    const id = resolve(catalog, s.categoryId);
    if (id) return { categoryId: id, provenance: s.provenance ?? "plaid" };
  }
  const rule = autoRule(imp, catalog, merchant, inputsAt);
  if (rule) return { categoryId: rule.categoryId, provenance: `rule:${rule.ruleId}` };
  if (imp.plaid_primary && (imp.backend_category_from_plaid || imp.backend_category_ours)) {
    const id = idForPlaid(catalog, { primary: imp.plaid_primary, detailed: imp.plaid_detailed });
    if (id) return { categoryId: id, provenance: "plaid" };
  }
  return { categoryId: null, provenance: null };
}

// ---- Gift -----------------------------------------------------------------------------------

type GiftState = { kind: "none" } | { kind: "manual"; on: boolean } | { kind: "rule"; ruleId: number; at: string };

export function foldGift(decisions: TxnDecision[]): GiftState {
  let s: GiftState = { kind: "none" };
  for (const d of byTime(decisions)) {
    if (d.kind === "gift") s = { kind: "manual", on: d.on };
    else if (d.kind === "backfill" && d.gift && s.kind === "none") s = { kind: "rule", ruleId: d.ruleId, at: d.at };
    else if (d.kind === "migrated") {
      const g = d.giftSource;
      if (g === "manual" || g === "manual:off") s = { kind: "manual", on: g === "manual" };
      else if (g?.startsWith("rule:")) s = { kind: "rule", ruleId: Number(g.slice(5)), at: d.at };
      else s = { kind: "none" };
    }
  }
  return s;
}

/** A gift rule's mark from `at` still holds: the rule has not been saved since in a version that no longer matches. */
function holds(rule: CatalogRule | undefined, at: string, row: RuleRow): boolean {
  if (!rule) return true;
  const v = versionSavedAfter(rule, at);
  return !v || (ruleActions(v.definition).gift && matches(v, row));
}

function projectGift(imp: ImportFacts, decisions: TxnDecision[], catalog: Catalog, merchant: string | null, inherited: string | null): string | null {
  const s = foldGift(decisions);
  if (s.kind === "manual") return s.on ? "manual" : "manual:off";
  const row = ruleRow(imp, merchant);
  if (s.kind === "rule" && holds(catalog.rules[s.ruleId], s.at, row)) return `rule:${s.ruleId}`;
  if (inherited !== null) return inherited;
  const inputsAt = isoUs(imp.rules_input_at);
  for (const rule of newestFirst(catalog)) {
    const v = ruleVersionAt(rule, inputsAt);
    if (v && ruleActions(v.definition).gift && matches(v, row) && holds(rule, inputsAt, row)) return `rule:${rule.id}`;
  }
  return null;
}

// ---- All of it ------------------------------------------------------------------------------

export function project(imp: ImportFacts, decisions: TxnDecision[], catalog: Catalog, ancestor?: Ancestor): Projected {
  const m = projectMerchant(imp, decisions, catalog);
  // Inherited from the pending transaction: its picks and backfills of a category.
  const inherited = ancestor
    ? ancestor.decisions.flatMap((d): TxnDecision[] => {
        if (d.kind === "pick" || (d.kind === "backfill" && d.categoryId !== undefined)) return [d];
        if (d.kind === "migrated" && (d.categoryProvenance === "manual" || d.categoryProvenance?.startsWith("rule:"))) return [d];
        return [];
      })
    : [];
  const c = projectCategory(imp, [...inherited, ...decisions], catalog, m.merchant, m.at);
  const ancestorGift = ancestor ? project(ancestor.imp, ancestor.decisions, catalog).giftSource : null;
  const giftSource = projectGift(imp, decisions, catalog, m.merchant, ancestorGift);
  return {
    ...c,
    merchant: m.merchant,
    merchantKey: merchantKey(m.merchant, imp.description),
    merchantProvenance: m.provenance,
    giftSource,
  };
}

function newestFirst(catalog: Catalog): CatalogRule[] {
  return Object.values(catalog.rules).sort((a, b) => b.id - a.id);
}

function ruleRow(imp: ImportFacts, merchant: string | null): RuleRow {
  return {
    type: imp.type,
    merchant,
    source_merchant: imp.source_merchant,
    description: imp.description,
    account_name: imp.account_name,
    amount: imp.amount,
    date: imp.date,
  };
}
