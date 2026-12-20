import type { DeleteCategoryResponse, UiContext } from "../shared/api.js";
import { ruleActions, type RuleDefinition } from "../shared/rules.js";
import { CategoryIndex, categoryUsage, lockCategories } from "./categories.js";
import { inTransaction, type Db } from "./db.js";
import { appendDecision } from "./decisions.js";
import { HttpError } from "./errors.js";
import { applyRulesToPending, deleteRule, loadActiveRules, saveRule } from "./rules.js";
import { snapshot, type TxnRow } from "./txns.js";

/**
 * Deletes a category, and its subcategories with it, sending what was in it to `replacementId`
 * (or nowhere: uncategorized). Three things go there:
 *
 * - its transactions, now: they keep where their category came from (a person, a rule, Plaid,
 *   the backend), and the ones chosen here are written to the backend under the new name;
 * - its rules, now: each gets a new version that sets the replacement instead (a rule that set
 *   only this category, with nothing to replace it, is deleted; one that also sets a merchant
 *   or marks a gift keeps doing that);
 * - what comes later: the category is archived with `replaced_by`, so a Plaid category that
 *   mapped to it, or the backend's name for it, maps to the replacement from now on.
 *
 * Every transaction moved is in the decision log (`category_delete`), as is every rule changed.
 */
export async function deleteCategory(
  db: Db,
  id: string,
  replacementId: string | null,
  ctx: { actor: string; uiContext?: UiContext },
): Promise<DeleteCategoryResponse> {
  return inTransaction(db, async (client) => {
    await lockCategories(client, "exclusive");
    const usage = await categoryUsage(client, id, true);
    const gone = new Set(usage.ids);
    if (replacementId !== null) {
      if (gone.has(replacementId)) throw new HttpError(400, "the replacement is being deleted too");
      const before = await CategoryIndex.load(client);
      if (!before.has(replacementId)) throw new HttpError(400, "unknown replacement category");
    }
    await client.query("UPDATE category SET archived = true, replaced_by = $2, updated_at = now() WHERE id = ANY($1)", [
      usage.ids,
      replacementId,
    ]);
    const categories = await CategoryIndex.load(client);

    let rulesUpdated = 0;
    let rulesDeleted = 0;
    for (const rule of await loadActiveRules(client)) {
      const target = ruleActions(rule.definition).categoryId;
      if (target === null || !gone.has(target)) continue;
      const { categoryId: _, ...rest } = rule.definition.then;
      const keepsSomething = Object.keys(rest).length > 0;
      if (replacementId === null && !keepsSomething) {
        await deleteRule(client, rule.id, ctx.actor, ctx.uiContext);
        rulesDeleted += 1;
        continue;
      }
      const definition = {
        ...rule.definition,
        then: replacementId === null ? rest : { ...rest, categoryId: replacementId },
      } as RuleDefinition;
      await saveRule(client, { definition, ruleId: rule.id, applyToPast: false, actor: ctx.actor, uiContext: ctx.uiContext, categories });
      rulesUpdated += 1;
    }

    const rows = await client.query<TxnRow>(
      "SELECT * FROM txn WHERE category_id = ANY($1) AND deleted_at IS NULL ORDER BY id FOR UPDATE",
      [usage.ids],
    );
    const name = replacementId ? categories.nameFor(replacementId) : null;
    for (const row of rows.rows) {
      const provenance = replacementId === null ? null : row.category_provenance;
      const chosenHere = provenance === "manual" || (provenance?.startsWith("rule:") ?? false);
      await client.query(
        `UPDATE txn SET category_id = $2, category_provenance = $3, category_set_at = now(),
           backend_dirty = ($4 AND $5::text IS DISTINCT FROM backend_category), needs_rules = $6
         WHERE id = $1`,
        [row.id, replacementId, provenance, chosenHere, name, replacementId === null],
      );
      await appendDecision(client, {
        actor: ctx.actor,
        action: "category_delete",
        txnId: row.id,
        txnSnapshot: snapshot(row),
        oldCategoryId: row.category_id,
        oldProvenance: row.category_provenance,
        newCategoryId: replacementId,
        newProvenance: provenance,
        uiContext: ctx.uiContext,
      });
    }
    // Uncategorized now: the other rules get a look at them.
    if (replacementId === null && rows.rows.length > 0) await applyRulesToPending(client, categories);
    return { removed: usage.ids, replacementId, moved: rows.rows.length, rulesUpdated, rulesDeleted };
  });
}
