import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { BuilderCandidateDto, BuilderGroupDto, RuleDto, RulePreviewCounts, TxnDto } from "../../shared/api.js";
import { ruleActions, ruleFor, type RuleDefinition } from "../../shared/rules.js";
import { api } from "../api.js";
import type { CategoryTree } from "../categories.js";
import { formatDate, formatRange } from "../format.js";
import { describePredicate, ruleTitle } from "../rules-text.js";
import { Amount, confidenceLabel } from "./builder-parts.js";
import { GiftIcon } from "./GiftSheet.js";
import { useSheet } from "./sheet.js";
import { CategoryPage, CategoryPill, CHECK, CloseButton, Detail, EXTERNAL, Icon, PageHead, PENCIL } from "./sheet-parts.js";

/** What the sheet is about: a rules builder group, or a rule. */
export type SheetSubject = { kind: "group"; group: BuilderGroupDto } | { kind: "rule"; rule: RuleDto; definition: RuleDefinition };

interface Props {
  subject: SheetSubject;
  categories: CategoryTree;
  /** The chart's color for a top-level category. */
  categoryColor?(topId: string): string | null;
  onClose(): void;
  /** A group's new rule, or a rule's new version: for the caller to save (and show at once). */
  onSaveRule?(definition: RuleDefinition, applyToPast: boolean): void;
  onDeleteRule?(): void;
  /** For a rule: the transactions it has set now. */
  applied?: TxnDto[];
}

/** A web search for the merchant, to work out who an unfamiliar one is. */
export const lookUpUrl = (merchant: string): string => `https://duckduckgo.com/?q=${encodeURIComponent(merchant)}`;

function reason(c: BuilderCandidateDto): string {
  const n = c.evidence[0]?.count ?? 0;
  const of = `${n} of its ${n === 1 ? "transaction" : "transactions"}`;
  if (c.reason === "same") return `Same statement as ${of}`;
  if (c.reason === "similar") return `Statement like ${of}`;
  return "Its name is in the statement";
}

/** Rows of a list drawn at first, and added with "Show more". */
const PAGE = 50;
/** A group's transactions shown before "Show all". */
const GROUP_PREVIEW = 5;

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * The sheet for a rules builder group, or a rule already saved: read first, edit second, like
 * the transaction's.
 *
 * The title says what the rule names them (tap to rename) and what they come to; the category
 * pill opens the category's page. A group lists the merchants it looks like (picking one copies
 * its name and category), then what the rule would match and the transactions. A rule lists the
 * transactions it has set. The rule's summary, its count of past ones, and the save button show
 * once there is something to save.
 */
export function RuleSheet({ subject, categories, categoryColor, onClose, onSaveRule, onDeleteRule, applied }: Props) {
  const group = subject.kind === "group" ? subject.group : null;
  const rule = subject.kind === "rule" ? subject : null;
  /** What the rule being edited sets now. */
  const saved = rule ? ruleActions(rule.definition) : null;
  const candidates = group?.candidates ?? [];
  const first = group?.candidates[0];

  const [choice, setChoice] = useState<number | null>(first ? 0 : null);
  const initialMerchant = saved ? (saved.merchant ?? "") : (first?.merchant ?? group!.label);
  const initialRenaming = group ? group.missingMerchant > 0 : saved!.merchant !== null;
  const initialCategory = group ? (first?.categoryId ?? group.ownCategory?.categoryId ?? null) : saved!.categoryId;
  const [merchant, setMerchant] = useState(initialMerchant);
  const [renaming, setRenaming] = useState(initialRenaming);
  const [selected, setSelected] = useState<string | null>(initialCategory);
  const [editing, setEditing] = useState<"category" | null>(null);
  const [naming, setNaming] = useState(false);
  const [applyToPast, setApplyToPast] = useState(true);
  const [preview, setPreview] = useState<{ key: string; counts: RulePreviewCounts } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [allGroup, setAllGroup] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  useSheet(sheet, onClose);

  const name = merchant.trim();
  /** The merchant the rule names them, if it names them. */
  const newMerchant = renaming && name ? name : null;
  const when = rule ? rule.definition.when : { descriptionKey: { equals: group!.key } };
  const definition = useMemo(() => {
    const made = ruleFor(when, { merchant: newMerchant, categoryId: selected });
    // A rule's name stays with it through edits.
    return made && rule?.definition.name ? { ...made, name: rule.definition.name } : made;
    // `when` is new every render; what it is made of is here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group?.key, rule, newMerchant, selected]);
  /** A saved rule only changes, and counts what it would change, once it sets something else. */
  const edited = !saved || (definition !== null && (newMerchant !== saved.merchant || selected !== saved.categoryId));
  const proposed = edited ? definition : null;
  const definitionKey = JSON.stringify(proposed);
  const changed = merchant !== initialMerchant || renaming !== initialRenaming || selected !== initialCategory;

  // What the rule would change now, a moment after the last edit.
  useEffect(() => {
    if (!proposed) return;
    const ctl = new AbortController();
    setPreviewError(null);
    const timer = setTimeout(() => {
      api
        .previewRule(proposed, undefined, ctl.signal)
        .then((counts) => setPreview({ key: definitionKey, counts }))
        .catch((err: Error) => {
          if (err.name !== "AbortError") setPreviewError(err.message);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
    // definitionKey stands for proposed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [definitionKey]);
  const counts = preview && preview.key === definitionKey ? preview.counts : null;

  const pick = (i: number | null) => {
    setChoice(i);
    const c = i === null ? undefined : candidates[i];
    if (!c) return;
    setMerchant(c.merchant);
    setRenaming(true);
    setSelected(c.categoryId);
  };
  const undo = () => {
    setChoice(first ? 0 : null);
    setMerchant(initialMerchant);
    setRenaming(initialRenaming);
    setSelected(initialCategory);
  };

  // The categories worth a tap: the merchants it looks like, the group's own, the rule's.
  const quick = useMemo(() => {
    const ids = [...candidates.map((c) => c.categoryId), ...(group?.ownCategory ? [group.ownCategory.categoryId] : []), ...(saved?.categoryId ? [saved.categoryId] : [])];
    return [...new Set(ids)].filter((id) => categories.byId.has(id)).slice(0, 6);
  }, [candidates, group, saved, categories]);

  // The sheet closes at once: the change is shown, and saved behind it. Without a count yet,
  // the past is changed if asked; with one of nothing, there is nothing to change.
  const save = () => {
    const past = applyToPast && (counts === null || counts.count > 0);
    if (proposed) onSaveRule?.(proposed, past);
  };
  // Deleting a rule leaves what it set as it is; it only stops setting it.
  const remove = () => {
    if (confirmDelete) onDeleteRule?.();
    else setConfirmDelete(true);
  };

  // --- The name, a text field in the title -----------------------------------------------

  // Focused in the tap itself: iOS only brings up the keyboard for a focus inside the gesture.
  const startNaming = () => {
    flushSync(() => setNaming(true));
    nameInput.current?.focus();
    nameInput.current?.select();
  };
  const stopNaming = () => {
    if (!merchant.trim()) setRenaming(false);
    setNaming(false);
  };
  const keepTheirs = () => {
    setRenaming(false);
    setMerchant(rule ? "" : initialMerchant);
    setChoice(null);
  };
  const shownTitle = newMerchant ?? (rule ? ruleTitle({ ...rule.definition, then: { ...rule.definition.then, merchant: undefined } } as RuleDefinition) : group!.label);
  const nameField = (
    <h2 id="sheet-title" className="ts-title-edit">
      <input
        ref={nameInput}
        type="text"
        className="ts-title-input"
        value={merchant}
        onChange={(e) => {
          setMerchant(e.target.value);
          setRenaming(true);
        }}
        onBlur={stopNaming}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") {
            e.stopPropagation();
            e.currentTarget.blur();
          }
        }}
        enterKeyHint="done"
        placeholder="Merchant name"
        aria-label="Merchant name"
        maxLength={200}
        autoComplete="off"
        autoCorrect="off"
        data-testid="merchant-input"
      />
    </h2>
  );

  /** What the rule does with their merchant, in words, and the way back. */
  const namesThem = newMerchant ? (
    <span className="ts-split">
      <span>
        {newMerchant}
        {saved?.merchant && newMerchant !== saved.merchant && <span className="muted"> · was {saved.merchant}</span>}
      </span>
      <button type="button" className="link-button" onClick={keepTheirs} data-testid="merchant-undo">
        {rule ? "Don't name" : "Keep theirs"}
      </button>
    </span>
  ) : (
    <span className="ts-split">
      <span className="muted">{saved?.merchant ? `Stops naming them ${saved.merchant}` : group && group.missingMerchant > 0 ? `${group.missingMerchant} have none` : "Keeps theirs"}</span>
      <button type="button" className="link-button" onClick={startNaming}>
        Name them
      </button>
    </span>
  );

  // --- The rule, once there is something to save ------------------------------------------

  const summary = (
    <p className="ts-scope-text" data-testid="rule-summary">
      When {rule ? describePredicate(rule.definition.when) : <>the statement reduces to <code>{group!.key}</code></>} →{" "}
      {[newMerchant ? `“${newMerchant}”` : null, selected ? categories.path(selected) : null].filter(Boolean).join(", ") || <span className="muted">nothing yet</span>}
      , from now on.
    </p>
  );
  const footer = proposed && editing === null && (
    <footer className="sheet-footer ts-footer">
      <div className="ts-scope">
        {summary}
        <div className="ts-preview" data-testid="rule-preview" aria-live="polite">
          {previewError ? (
            <span className="error">{previewError}</span>
          ) : !counts ? (
            <span className="muted">Counting…</span>
          ) : counts.count === 0 ? (
            <span className="muted">No past ones to change. Applies to new ones.</span>
          ) : (
            <label className="check-row">
              <input type="checkbox" checked={applyToPast} onChange={(e) => setApplyToPast(e.target.checked)} data-testid="apply-past" />
              <span>
                And <strong data-testid="preview-count">{counts.count}</strong> past {counts.count === 1 ? "one" : "ones"}
                <span className="muted">
                  {" "}
                  (
                  {[counts.merchantCount > 0 ? `${counts.merchantCount} named` : null, counts.categoryCount > 0 ? `${counts.categoryCount} categorized` : null]
                    .filter(Boolean)
                    .join(", ")}
                  )
                </span>
              </span>
            </label>
          )}
        </div>
      </div>
      <button type="button" className="btn-primary ts-primary" onClick={save} data-testid="save">
        <span className="ts-text">{group ? "Create rule" : "Save rule"}</span>
      </button>
    </footer>
  );

  // --- Reading ---------------------------------------------------------------------------

  const canLookUp = !rule || newMerchant !== null || "merchant" in rule.definition.when;
  const total = group ? group.total : (applied?.reduce((sum, t) => sum + (t.type === "transfer" ? 0 : t.amount), 0) ?? null);
  const picked = choice === null ? undefined : candidates[choice];

  const txnRow = (key: number, head: ReactNode, meta: ReactNode, amount: number, testId?: string) => (
    <div key={key} className="ts-list-row ts-txn-row" data-testid={testId}>
      <span className="ts-txn-main">
        <span className="ts-txn-head">{head}</span>
        <span className="ts-txn-meta">{meta}</span>
      </span>
      <span className="ts-txn-amount">
        <Amount value={amount} />
      </span>
    </div>
  );

  let content: ReactNode;
  if (editing) {
    content = (
      <>
        <PageHead title="Category" onBack={() => setEditing(null)} />
        <div className="sheet-body ts-body">
          <CategoryPage
            categories={categories}
            selected={selected}
            current={saved?.categoryId ? { id: saved.categoryId, note: "Set by this rule" } : null}
            quick={quick}
            categoryColor={categoryColor}
            onPick={(id) => {
              setSelected(id);
              setEditing(null);
            }}
          />
        </div>
      </>
    );
  } else {
    content = (
      <>
        <header className="ts-title">
          <div className="ts-title-row">
            {naming ? (
              nameField
            ) : (
              <button type="button" className={`ts-title-merchant${newMerchant !== null && newMerchant !== initialMerchant ? " changed" : ""}`} onClick={startNaming} aria-label={`Name them: ${shownTitle}`} data-testid="edit-merchant">
                <h2 id="sheet-title">{shownTitle}</h2>
                <Icon d={PENCIL} size={15} className="ts-pencil" />
              </button>
            )}
            {total !== null && (
              <span className="ts-amount">
                <Amount value={total} />
              </span>
            )}
            <CloseButton onClose={onClose} />
          </div>
          <div className="ts-title-meta">
            <CategoryPill id={selected} categories={categories} categoryColor={categoryColor} changed={selected !== initialCategory} onClick={() => setEditing("category")} />
            {changed && !naming && (
              <button type="button" className="ts-undo" onClick={undo} data-testid="undo">
                <span className="ts-text">Undo</span>
              </button>
            )}
          </div>
          <p className="ts-title-sub" data-testid={rule ? "rule-sub" : undefined}>
            {rule ? (
              <span>
                Rule · {plural(applied?.length ?? 0, "transaction")} · {rule.rule.version > 1 ? "changed" : "made"} {formatDate(rule.rule.updatedAt.slice(0, 10))}
              </span>
            ) : (
              <span>
                {plural(group!.size, "transaction")} · {group!.from === group!.to ? formatDate(group!.from) : formatRange(group!.from, group!.to)}
              </span>
            )}
          </p>
        </header>

        <div className="sheet-body ts-body">
          {group && candidates.length > 0 && (
            <>
              <span className="ts-label">Looks like</span>
              <div className="ts-list" role="radiogroup" aria-label="Looks like">
                {candidates.map((c, i) => (
                  <button key={c.merchant} type="button" role="radio" aria-checked={choice === i} className={`ts-list-row${choice === i ? " selected" : ""}`} onClick={() => pick(i)} data-testid="candidate">
                    <span className="ts-text ts-list-text">
                      <span className="ts-list-name">{c.merchant}</span> <span className="ts-list-parent">{categories.name(c.categoryId)}</span>
                    </span>
                    <span className={`confidence confidence-${confidenceLabel(c.confidence)}`} title="How sure the match is">
                      <span className="ts-text">{Math.round(c.confidence * 100)}%</span>
                    </span>
                    <span className="ts-list-check">{choice === i && <Icon d={CHECK} size={16} className="ts-check" />}</span>
                  </button>
                ))}
                <button type="button" role="radio" aria-checked={choice === null} className={`ts-list-row${choice === null ? " selected" : ""}`} onClick={() => setChoice(null)} data-testid="candidate-own">
                  <span className="ts-text ts-list-text">None of these</span>
                  <span className="ts-list-check">{choice === null && <Icon d={CHECK} size={16} className="ts-check" />}</span>
                </button>
              </div>
              {picked && (
                <div className="ts-why" data-testid="candidate-why">
                  <p>
                    {reason(picked)} · {picked.categoryCount} of its {picked.sourceCount} in {categories.path(picked.categoryId)}
                  </p>
                  <ul aria-label="Its statements most like these">
                    {picked.evidence.map((e) => (
                      <li key={e.description}>
                        <span className="mono">{e.description}</span>
                        <span className="muted">
                          ×{e.count} · {Math.round(e.similarity * 100)}%
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
          {group && candidates.length === 0 && (
            <p className="sheet-hint" data-testid="no-candidates">
              No merchant like it. Name it yourself.
              {group.ownCategory && ` ${group.ownCategory.count} of its own are in ${categories.name(group.ownCategory.categoryId)}.`}
            </p>
          )}

          <dl className="ts-details" data-testid="rule-details">
            <Detail label="Matches">{rule ? describePredicate(rule.definition.when) : <code>{group!.key}</code>}</Detail>
            <Detail label="Names them">{namesThem}</Detail>
            {group && (
              <Detail label="Statements" mono>
                <ul className="ts-plain">
                  {group.descriptions.map((d) => (
                    <li key={d.description}>
                      {d.description}
                      {d.count > 1 && <span className="muted"> ×{d.count}</span>}
                    </li>
                  ))}
                </ul>
              </Detail>
            )}
            {group && group.accounts.length > 0 && <Detail label={group.accounts.length > 1 ? "Accounts" : "Account"}>{group.accounts.join(", ")}</Detail>}
          </dl>

          {canLookUp && (
            <div className="ts-actions">
              <a className="ts-action" href={lookUpUrl(shownTitle)} target="_blank" rel="noopener noreferrer" data-testid="merchant-lookup">
                <Icon d={EXTERNAL} size={13} /> <span className="ts-text">Look up</span>
              </a>
            </div>
          )}

          {rule && (
            <>
              <span className="ts-label">Applied to{applied && applied.length > 0 ? ` ${plural(applied.length, "transaction")}` : ""}</span>
              {!applied || applied.length === 0 ? (
                <p className="sheet-hint" data-testid="applied-none">
                  Nothing yet.
                </p>
              ) : (
                <div className="ts-list" data-testid="applied-txns">
                  {applied.slice(0, limit).map((x) =>
                    txnRow(
                      x.id,
                      x.gift ? (
                        <>
                          <span className="gift-hidden">Merchant hidden</span>{" "}
                          <span className="prov prov-gift">
                            <GiftIcon /> Gift
                          </span>
                        </>
                      ) : (
                        x.merchant
                      ),
                      <>
                        {formatDate(x.date)} · {categories.name(x.categoryId)}
                        {" · "}
                        {[x.merchantSource === `rule:${rule.rule.id}` ? "named" : null, x.provenance === `rule:${rule.rule.id}` ? "categorized" : null].filter(Boolean).join(", ")}
                      </>,
                      x.amount,
                      "applied-txn",
                    ),
                  )}
                  {applied.length > limit && (
                    <button type="button" className="ts-list-row ts-more" onClick={() => setLimit((n) => n + PAGE)}>
                      <span className="ts-text">Show more ({(applied.length - limit).toLocaleString("en-US")})</span>
                    </button>
                  )}
                </div>
              )}
              <div className="ts-actions">
                <button type="button" className={`ts-action ts-danger${confirmDelete ? " confirm" : ""}`} onClick={remove} data-testid="delete-rule">
                  <span className="ts-text">{confirmDelete ? "Tap again to delete (what it set stays)" : "Delete rule"}</span>
                </button>
              </div>
            </>
          )}

          {group && (
            <>
              <span className="ts-label">The {plural(group.size, "transaction")}</span>
              <div className="ts-list" data-testid="group-txns">
                {(allGroup ? group.txns : group.txns.slice(0, GROUP_PREVIEW)).map((x) =>
                  txnRow(
                    x.id,
                    <span className="mono">{x.description}</span>,
                    <>
                      {formatDate(x.date)} · {x.merchant ?? "no merchant"} · {categories.name(x.categoryId)}
                    </>,
                    x.amount,
                  ),
                )}
                {!allGroup && group.txns.length > GROUP_PREVIEW ? (
                  <button type="button" className="ts-list-row ts-more" onClick={() => setAllGroup(true)}>
                    <span className="ts-text">Show all {group.size.toLocaleString("en-US")}</span>
                  </button>
                ) : (
                  group.size > group.txns.length && (
                    <div className="ts-list-row ts-more muted">
                      <span className="ts-text">and {group.size - group.txns.length} more</span>
                    </div>
                  )
                )}
              </div>
            </>
          )}
        </div>
      </>
    );
  }

  return (
    <div className="sheet-backdrop" onClick={onClose} data-testid="sheet-backdrop">
      <div
        className="sheet ts-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sheet-title"
        ref={sheet}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        data-testid="sheet"
        data-kind={subject.kind}
      >
        <div className="sheet-handle" aria-hidden="true" />
        {content}
        {footer}
      </div>
    </div>
  );
}
