import type { DeleteCategoryResponse, UiContext } from "../shared/api.js";
import { ruleActions, type RuleDefinition } from "../shared/rules.js";
import { CategoryIndex, categoryUsage } from "./categories.js";
import type { Db } from "./db.js";
import { appendDecision } from "./decisions.js";
import { HttpError } from "./errors.js";
import { commitAndProject } from "./projection/materialize.js";
import { deleteRule, loadActiveRules, saveRule } from "./rules.js";

/**
 * Deletes a category, and its subcategories with it, sending what was in it to `replacementId`
 * (or nowhere: uncategorized). One decision is logged (`category_delete`); the projection does
 * the rest, so nothing here touches a transaction:
 *
 * - its transactions: every category is resolved through `replacedBy` when projected, so they
 *   land in the replacement (keeping where their category came from), as does anything a sync
 *   imports into it later, whichever commits first. Those chosen here are written to the
 *   backend under the new name, because the reconciler sees the names differ. With no
 *   replacement, a decision for it falls through to the rules and then Plaid's category.
 * - its rules: each gets a new version that sets the replacement instead (a rule that set
 *   only this category, with nothing to replace it, is deleted; one that also sets a merchant
 *   or marks a gift keeps doing that). This is for the rules list: the projection would
 *   resolve the old target through `replacedBy` anyway.
 */
export async function deleteCategory(
  db: Db,
  id: string,
  replacementId: string | null,
  ctx: { actor: string; uiContext?: UiContext },
): Promise<DeleteCategoryResponse> {
  return commitAndProject(db, async (client) => {
    const usage = await categoryUsage(client, id);
    const gone = new Set(usage.ids);
    const categories = await CategoryIndex.load(client);
    if (replacementId !== null) {
      if (gone.has(replacementId)) throw new HttpError(400, "the replacement is being deleted too");
      if (!categories.has(replacementId)) throw new HttpError(400, "unknown replacement category");
    }
    await appendDecision(client, {
      actor: ctx.actor,
      action: "category_delete",
      oldCategoryId: id,
      newCategoryId: replacementId,
      payload: { ids: usage.ids },
      uiContext: ctx.uiContext,
    });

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
    return { removed: usage.ids, replacementId, moved: usage.txns, rulesUpdated, rulesDeleted };
  });
}
