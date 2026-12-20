import { ruleActions } from "../../shared/rules.js";
import { matches } from "../rules.js";
import type { TxnRow } from "../txns.js";
import { idForName, idForPlaid, resolve, ruleVersionAt, type Catalog } from "./catalog.js";

/**
 * `project(import, folded)`: a transaction's category from what the backend reports about it,
 * the decisions logged about it, and the catalog. Pure.
 *
 * Precedence:
 *
 * 1. The newest explicit decision: a person's pick here (`manual`) or a category change made in
 *    the backend (`backend`). Newest by when it was made. A rule never overrides a pick; a
 *    backfill someone asked for overrides a backend change older than it (as before).
 * 2. A backfill: a rule applied to the past by request (`rule:<id>`), newer than the last time
 *    the transaction's rule inputs changed.
 * 3. The backend's own category when it is not Plaid's (`backend`): someone or something there
 *    chose it. Rules leave it alone, as before.
 * 4. The rules as they stood when the transaction's rule inputs last changed (`rule:<id>`): the
 *    newest matching rule whose category exists. A rule saved or changed later does not reach
 *    a transaction already imported unless it is applied to the past (as before).
 * 5. Plaid's category, mapped onto the tree (`plaid`).
 *
 * Every category is resolved through deletions (`replacedBy`) and every backend name through
 * renames and deletions (the former names) at projection time, so neither depends on the order
 * in which a sync and a rename or delete committed. A decision whose category resolves to
 * nothing (deleted with no replacement) falls through to the next step.
 */
export interface TxnDecision {
  id: number;
  /** When it was made (ISO). */
  at: string;
  kind: "pick" | "backend" | "backfill";
  /** pick, backfill: the category chosen. */
  categoryId?: string | null;
  /** backend: the name the backend has. */
  name?: string | null;
  /** backend: the name is the one the backend's importer derived from Plaid's (a reset). */
  fromPlaid?: boolean;
  /** backfill: the rule. */
  ruleId?: number;
}

/** What the projection reads of an import: `txn`'s backend columns (and its current merchant). */
export type ImportFacts = Pick<
  TxnRow,
  | "id"
  | "type"
  | "merchant"
  | "backend_merchant"
  | "description"
  | "account_name"
  | "amount"
  | "date"
  | "plaid_primary"
  | "plaid_detailed"
  | "backend_category"
> & { backend_category_from_plaid: boolean; rules_input_at: Date | string };

export interface Projected {
  categoryId: string | null;
  provenance: string | null;
}

type State =
  | { kind: "auto" }
  | { kind: "manual"; categoryId: string | null }
  | { kind: "backend"; name: string | null }
  | { kind: "rule"; categoryId: string | null; ruleId: number };

const iso = (d: Date | string) => (typeof d === "string" ? new Date(d).toISOString() : d.toISOString());

/** `fold` for one transaction: its decisions, oldest first, into the one in force. */
export function foldTxn(imp: ImportFacts, decisions: TxnDecision[]): State {
  const inputsAt = iso(imp.rules_input_at);
  const sorted = [...decisions].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id));
  let s: State =
    imp.backend_category && !imp.backend_category_from_plaid ? { kind: "backend", name: imp.backend_category } : { kind: "auto" };
  let reset = false;
  const resetForInputs = () => {
    // New rule inputs: the rules look again, except at what a person (here or there) chose.
    if (!reset && s.kind === "rule") s = { kind: "auto" };
    reset = true;
  };
  for (const d of sorted) {
    if (d.at >= inputsAt) resetForInputs();
    if (d.kind === "pick") s = { kind: "manual", categoryId: d.categoryId ?? null };
    else if (d.kind === "backend") s = d.fromPlaid ? { kind: "auto" } : { kind: "backend", name: d.name ?? null };
    else if (s.kind !== "manual") s = { kind: "rule", categoryId: d.categoryId ?? null, ruleId: d.ruleId! };
  }
  resetForInputs();
  return s;
}

/** The newest rule in force when the inputs last changed that matches and sets a live category. */
export function autoRule(imp: ImportFacts, catalog: Catalog): { ruleId: number; categoryId: string } | null {
  const at = iso(imp.rules_input_at);
  const rules = Object.values(catalog.rules).sort((a, b) => b.id - a.id);
  for (const rule of rules) {
    const v = ruleVersionAt(rule, at);
    if (!v) continue;
    const target = ruleActions(v.definition).categoryId;
    const resolved = resolve(catalog, target);
    if (resolved === null) continue;
    if (matches(v, imp as TxnRow)) return { ruleId: rule.id, categoryId: resolved };
  }
  return null;
}

export function project(imp: ImportFacts, decisions: TxnDecision[], catalog: Catalog): Projected {
  const s = foldTxn(imp, decisions);
  if (s.kind === "manual") {
    const id = resolve(catalog, s.categoryId);
    if (id) return { categoryId: id, provenance: "manual" };
  } else if (s.kind === "backend") {
    const id = idForName(catalog, s.name);
    if (id) return { categoryId: id, provenance: "backend" };
  } else if (s.kind === "rule") {
    const id = resolve(catalog, s.categoryId);
    if (id) return { categoryId: id, provenance: `rule:${s.ruleId}` };
  }
  const rule = autoRule(imp, catalog);
  if (rule) return { categoryId: rule.categoryId, provenance: `rule:${rule.ruleId}` };
  if (imp.backend_category_from_plaid && imp.plaid_primary) {
    const id = idForPlaid(catalog, { primary: imp.plaid_primary, detailed: imp.plaid_detailed });
    if (id) return { categoryId: id, provenance: "plaid" };
  }
  return { categoryId: null, provenance: null };
}
