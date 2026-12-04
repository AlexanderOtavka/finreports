import { useEffect, useMemo, useRef, useState } from "react";
import type { BuilderCandidateDto, BuilderGroupDto, CategoryDto, RecategorizeRequest, RuleDto, RulePreviewCounts, SuggestionsDto, TxnDto, UiContext } from "../../shared/api.js";
import { descriptionKey } from "../../shared/merchant.js";
import { ruleActions, ruleFor, type Predicate, type RuleDefinition } from "../../shared/rules.js";
import { PLAID_TAXONOMY } from "../../shared/taxonomy.js";
import { api } from "../api.js";
import type { CategoryTree } from "../categories.js";
import { formatDate, formatMoney, formatRange } from "../format.js";
import { describePredicate, ruleTitle } from "../rules-text.js";
import { Amount, confidenceLabel } from "./builder-parts.js";
import { GiftIcon } from "./GiftSheet.js";
import { RecurringToggle } from "./Recurring.js";
import { CADENCES, type Cadence, type RecurringRule } from "../recurring.js";
import { useSheet } from "./sheet.js";

/** What the sheet is about: one transaction (from a report), a rules builder group, or a rule. */
export type SheetSubject =
  | { kind: "txn"; txn: TxnDto }
  | { kind: "group"; group: BuilderGroupDto }
  | { kind: "rule"; rule: RuleDto; definition: RuleDefinition };

interface Props {
  subject: SheetSubject;
  categories: CategoryTree;
  uiContext: UiContext;
  onClose(): void;
  /** A transaction's change, for the app to save (and show at once). */
  onSave?(req: RecategorizeRequest): void;
  /** A group's new rule, or a rule's new version: for the caller to save (and show at once). */
  onSaveRule?(definition: RuleDefinition, applyToPast: boolean): void;
  onDeleteRule?(): void;
  /** For a rule: the transactions it has set now. */
  applied?: TxnDto[];
  /** Show every transaction from this transaction's merchant. */
  onSearchMerchant?(txn: TxnDto): void;
  /** For a charge: whether its merchant recurs, to mark or unmark from here. */
  recurring?: {
    rule: RecurringRule | null;
    /** The merchant's charges. */
    charges: readonly TxnDto[];
    today: string;
    /** A cadence marks the merchant recurring; null stops marking it. */
    onSave(cadence: Cadence | null): void;
  };
}

/** A web search for the merchant, to work out who an unfamiliar one is. */
export const lookUpUrl = (merchant: string): string => `https://duckduckgo.com/?q=${encodeURIComponent(merchant)}`;

const mapUrl = ({ lat, lon }: { lat: number; lon: number }): string =>
  `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;

function plaidLabel(primary: string | null, detailed: string | null): string | null {
  if (!primary) return null;
  const p = PLAID_TAXONOMY.find((x) => x.primary === primary);
  const d = p?.detailed.find(([code]) => code === detailed);
  return [p?.name ?? primary, d?.[1]].filter(Boolean).join(" › ");
}

function reason(c: BuilderCandidateDto): string {
  const n = c.evidence[0]?.count ?? 0;
  const of = `${n} of its ${n === 1 ? "transaction" : "transactions"}`;
  if (c.reason === "same") return `Same description as ${of}`;
  if (c.reason === "similar") return `Description like ${of}`;
  return "Its name is in the description";
}

/** Where a transaction's merchant comes from, in words. */
function merchantSourceLabel(source: string | undefined): string {
  if (source === undefined) return "From the ledger";
  if (source === "none") return "No merchant: this is the bank's description, cleaned up";
  if (source === "manual") return "Named by you";
  if (source === "edited") return "Renamed in the ledger";
  if (source.startsWith("rule:")) return `Named by rule #${source.slice(5)}`;
  return "From the ledger";
}

/** Transactions of a rule drawn at first, and added with "Show more". */
const APPLIED_PAGE = 50;

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * The sheet for changing a transaction, or a group of them in the rules builder: the same
 * sheet, the same choices, from top to bottom.
 *
 * - Copy from: merchants that look like it, with the evidence (only when something is missing).
 * - Merchant: rename it.
 * - Category: suggestions, search, or browse the whole tree.
 * - Rule: do the same for every transaction like it (by merchant or by description), with a
 *   live count of what it would change now. Always on for a group: the rule is the point.
 *
 * - Gift: keep its merchant out of the lists, charts and search (it still shows here), or not.
 *
 * For a rule already saved: what it sets (the merchant and the category, to change), what it
 * matches (as it is), and the transactions it has set; or delete it.
 */
export function RuleSheet({ subject, categories, uiContext, onClose, onSave, onSaveRule, onDeleteRule, applied, onSearchMerchant, recurring }: Props) {
  const txn = subject.kind === "txn" ? subject.txn : null;
  const group = subject.kind === "group" ? subject.group : null;
  const rule = subject.kind === "rule" ? subject : null;
  /** What the rule being edited sets now. */
  const saved = rule ? ruleActions(rule.definition) : null;
  const key = txn ? descriptionKey(txn.description) : (group?.key ?? "");

  const [suggestions, setSuggestions] = useState<SuggestionsDto | null>(null);
  const candidates = group?.candidates ?? suggestions?.candidates ?? [];
  const first = group?.candidates[0];

  const [choice, setChoice] = useState<number | null>(first ? 0 : null);
  const initialMerchant = txn ? txn.merchant : saved ? (saved.merchant ?? "") : (first?.merchant ?? group!.label);
  const [merchant, setMerchant] = useState(initialMerchant);
  const [renaming, setRenaming] = useState(group ? group.missingMerchant > 0 : saved ? saved.merchant !== null : false);
  const [selected, setSelected] = useState<string | null>(
    group ? (first?.categoryId ?? group.ownCategory?.categoryId ?? null) : saved ? saved.categoryId : null,
  );
  const [query, setQuery] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [ruleOn, setRuleOn] = useState(!txn);
  const [match, setMatch] = useState<"merchant" | "description">(txn && txn.merchantSource !== "none" ? "merchant" : "description");
  const [applyToPast, setApplyToPast] = useState(true);
  const [preview, setPreview] = useState<{ key: string; counts: RulePreviewCounts } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [appliedLimit, setAppliedLimit] = useState(APPLIED_PAGE);
  const [giftOn, setGiftOn] = useState(txn?.gift ?? false);
  const giftChange = txn !== null && giftOn !== txn.gift;
  const [recurringValue, setRecurringValue] = useState<Cadence | null>(recurring?.rule?.cadence ?? null);
  const recurringChange = recurring !== undefined && recurringValue !== (recurring.rule?.cadence ?? null);
  const sheet = useRef<HTMLDivElement>(null);
  useSheet(sheet, onClose);

  useEffect(() => {
    if (!txn) return;
    let live = true;
    api
      .suggestions(txn.id)
      .then((s) => live && setSuggestions({ ...s, candidates: s.candidates ?? [] }))
      .catch(() => live && setSuggestions({ likely: [], recent: [], candidates: [] }));
    return () => {
      live = false;
    };
    // One request per transaction opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txn?.id]);


  const name = merchant.trim();
  /** The merchant this saves (on the transaction, and in the rule), if it sets one. */
  const newMerchant = renaming && name ? name : null;
  const merchantChange = txn ? newMerchant !== null && (newMerchant !== txn.merchant || txn.merchantSource === "none") : newMerchant !== null;
  const ruleCategory = selected ?? txn?.categoryId ?? null;
  const when: Predicate = rule
    ? rule.definition.when
    : match === "merchant" && txn
      ? { merchant: { equals: txn.merchantKey } }
      : { descriptionKey: { equals: key } };
  const definition = useMemo(() => {
    const made = ruleOn ? ruleFor(when, { merchant: newMerchant, categoryId: ruleCategory }) : null;
    // A rule's name stays with it through edits.
    return made && rule?.definition.name ? { ...made, name: rule.definition.name } : made;
    // `when` is new every render; what it is made of is here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ruleOn, match, key, txn?.merchantKey, rule, newMerchant, ruleCategory]);
  /** A saved rule only changes, and counts what it would change, once it sets something else. */
  const edited = !saved || (definition !== null && (newMerchant !== saved.merchant || ruleCategory !== saved.categoryId));
  const proposed = edited ? definition : null;
  const definitionKey = JSON.stringify(proposed);

  // What the rule would change now, a moment after the last edit.
  useEffect(() => {
    if (!proposed) return;
    const ctl = new AbortController();
    setPreviewError(null);
    const timer = setTimeout(() => {
      api
        .previewRule(proposed, txn?.id, ctl.signal)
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
  }, [definitionKey, txn?.id]);
  const counts = preview && preview.key === definitionKey ? preview.counts : null;

  const pick = (i: number | null) => {
    setChoice(i);
    const c = i === null ? undefined : candidates[i];
    if (!c) return;
    setMerchant(c.merchant);
    setRenaming(true);
    setSelected(c.categoryId);
  };

  const undoRename = () => {
    setRenaming(false);
    setMerchant(rule ? "" : initialMerchant);
  };

  // The categories worth a tap: the merchants it looks like, the group's own, this merchant's
  // other transactions and Plaid's guess, and the ones recently chosen by hand.
  const quick = useMemo(() => {
    const ids = [
      ...candidates.map((c) => c.categoryId),
      ...(group?.ownCategory ? [group.ownCategory.categoryId] : []),
      ...(saved?.categoryId ? [saved.categoryId] : []),
      ...(suggestions?.likely ?? []),
      ...(suggestions?.recent ?? []),
    ];
    return [...new Set(ids)].filter((id) => categories.byId.has(id)).slice(0, 8);
  }, [candidates, group, suggestions, categories]);
  const results = useMemo(() => categories.search(query), [categories, query]);

  const nothingToDo = txn ? selected === null && !merchantChange && definition === null && !giftChange && !recurringChange : proposed === null;
  /** Only the recurring switch changed: nothing for the ledger to save. */
  const recurringOnly = recurringChange && selected === null && !merchantChange && definition === null && !giftChange;

  // The sheet closes at once: the change is shown, and saved behind it. Without a count yet,
  // the past is changed if asked; with one of nothing, there is nothing to change.
  const save = () => {
    const past = applyToPast && (counts === null || counts.count > 0);
    if (txn) {
      if (recurringChange) recurring!.onSave(recurringValue);
      if (recurringOnly) {
        onClose();
        return;
      }
      onSave?.({
        ...(selected !== null ? { categoryId: selected } : {}),
        ...(merchantChange ? { merchant: newMerchant! } : {}),
        ...(giftChange ? { gift: giftOn } : {}),
        ...(definition ? { rule: { definition, applyToPast: past } } : {}),
        uiContext: { ...uiContext, surface: "recategorize-sheet" },
      });
      return;
    }
    if (proposed) onSaveRule?.(proposed, past);
  };

  // Deleting a rule leaves what it set as it is; it only stops setting it.
  const remove = () => {
    if (confirmDelete) onDeleteRule?.();
    else setConfirmDelete(true);
  };

  const buttonLabel = group
    ? "Create rule"
    : rule
      ? edited
        ? "Save rule"
        : "No changes"
      : nothingToDo
        ? "Pick a category, or rename"
        : recurringOnly
          ? recurringValue
            ? `Mark recurring, ${CADENCES[recurringValue].label.toLowerCase()}`
            : "Not recurring"
        : giftChange && selected === null && !merchantChange && !definition
          ? giftOn
            ? "Mark as a gift"
            : "Not a gift"
          : selected !== null && !merchantChange && !definition
          ? selected === txn!.categoryId
            ? `Confirm ${categories.name(selected)}`
            : `Move to ${categories.name(selected)}`
          : "Save";

  const option = (c: CategoryDto, sub = false) => (
    <button
      key={c.id}
      type="button"
      role="option"
      aria-selected={selected === c.id}
      className={`cat-option${sub ? " sub" : ""}${selected === c.id ? " selected" : ""}${txn?.categoryId === c.id ? " current" : ""}`}
      onClick={() => setSelected(c.id)}
      data-category-id={c.id}
    >
      <span>{c.name}</span>
      {txn?.categoryId === c.id && <span className="cat-current">current</span>}
    </button>
  );
  // Spending categories first: they are what gets recategorized.
  const kindOrder = { expense: 0, income: 1, transfer: 2 } as const;
  const tops = [...categories.tops].sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.sort - b.sort);

  // Plaid's guess is worth showing only once the category has moved away from it.
  const plaidRaw = txn ? plaidLabel(txn.plaidPrimary, txn.plaidDetailed) : null;
  const plaid = txn && plaidRaw && plaidRaw !== categories.path(txn.categoryId) ? plaidRaw : null;
  const title = txn ? txn.merchant : rule ? ruleTitle(rule.definition) : group!.label;
  const canRename = txn ? txn.type !== "transfer" : true;
  // A rule matching on something other than a merchant has no one to look up, unless it names one.
  const canLookUp = !rule || saved!.merchant !== null || "merchant" in rule.definition.when;
  const appliedTotal = applied?.reduce((sum, t) => sum + (t.type === "transfer" ? 0 : t.amount), 0) ?? null;

  return (
    <div className="sheet-backdrop" onClick={onClose} data-testid="sheet-backdrop">
      <div
        className="sheet"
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
        <header className="sheet-header">
          <div className="sheet-title-row">
            <h2 id="sheet-title" className="sheet-merchant">
              {txn && onSearchMerchant ? (
                <button
                  type="button"
                  className="sheet-merchant-link"
                  onClick={() => onSearchMerchant(txn)}
                  title={`All transactions from ${title}`}
                  data-testid="merchant-search"
                >
                  {title}
                </button>
              ) : (
                <span className="sheet-merchant-text">{title}</span>
              )}
              {canLookUp && (
                <a
                  className="sheet-lookup"
                  href={lookUpUrl(title)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`Look up ${title} on DuckDuckGo`}
                  data-testid="merchant-lookup"
                >
                  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
                    <path d="M9 2h5v5M14 2 7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  Look up
                </a>
              )}
            </h2>
            {txn ? (
              <span className={`sheet-amount ${txn.type === "transfer" ? "transfer" : txn.amount > 0 ? "inflow" : "outflow"}`}>
                {txn.amount > 0 ? "+" : ""}
                {formatMoney(Math.abs(txn.amount))}
              </span>
            ) : group ? (
              <span className="sheet-amount">
                <Amount value={group.total} />
              </span>
            ) : (
              appliedTotal !== null && (
                <span className="sheet-amount">
                  <Amount value={appliedTotal} />
                </span>
              )
            )}
          </div>
          {txn ? (
            <>
              {txn.gift && (
                <p className="sheet-gift-note" data-testid="gift-note">
                  <span className="prov prov-gift">
                    <GiftIcon /> Gift
                  </span>{" "}
                  Hidden from the lists and search. Keep the secret!
                </p>
              )}
              <p className="sheet-sub">
                {formatDate(txn.date)}
                {txn.accountName ? ` · ${txn.accountName}` : ""}
                {txn.pending ? " · Pending" : ""}
              </p>
              <p className="sheet-raw" title="Description from the bank">
                {txn.description}
              </p>
              {(txn.counterparty || txn.website || txn.location || txn.notes || txn.tags.length > 0) && (
                <dl className="sheet-details" data-testid="txn-details">
                  {txn.counterparty && (
                    <>
                      <dt>Payee</dt>
                      <dd>{txn.counterparty}</dd>
                    </>
                  )}
                  {txn.website && (
                    <>
                      <dt>Website</dt>
                      <dd>
                        <a href={txn.website} target="_blank" rel="noopener noreferrer">
                          {txn.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}
                        </a>
                      </dd>
                    </>
                  )}
                  {txn.location && (
                    <>
                      <dt>Location</dt>
                      <dd>
                        <a href={mapUrl(txn.location)} target="_blank" rel="noopener noreferrer" data-testid="txn-location">
                          Show on map
                        </a>
                      </dd>
                    </>
                  )}
                  {txn.notes && (
                    <>
                      <dt>Notes</dt>
                      <dd className="sheet-notes">{txn.notes}</dd>
                    </>
                  )}
                  {txn.tags.length > 0 && (
                    <>
                      <dt>Tags</dt>
                      <dd>
                        {txn.tags.map((t) => (
                          <span key={t} className="prov sheet-tag">
                            {t}
                          </span>
                        ))}
                      </dd>
                    </>
                  )}
                </dl>
              )}
            </>
          ) : rule ? (
            <p className="sheet-sub" data-testid="rule-sub">
              {plural(applied?.length ?? 0, "transaction")} · {rule.rule.version > 1 ? "changed" : "made"} {formatDate(rule.rule.updatedAt.slice(0, 10))}
            </p>
          ) : (
            <>
              <p className="sheet-sub">
                {plural(group!.size, "transaction")} · {group!.from === group!.to ? formatDate(group!.from) : formatRange(group!.from, group!.to)}
                {group!.accounts.length > 0 ? ` · ${group!.accounts.join(", ")}` : ""}
              </p>
              <ul className="sheet-descs" title="Descriptions from the bank">
                {group!.descriptions.map((d) => (
                  <li key={d.description} className="sheet-raw">
                    {d.description}
                    {d.count > 1 && <span className="muted"> ×{d.count}</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
          <button type="button" className="sheet-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="sheet-body">
          {candidates.length > 0 && (
            <section aria-labelledby="sheet-copy">
              <h3 className="sheet-section" id="sheet-copy">
                Looks like
              </h3>
              <div className="candidates" role="radiogroup" aria-labelledby="sheet-copy">
                {candidates.map((c, i) => (
                  <button
                    key={c.merchant}
                    type="button"
                    role="radio"
                    aria-checked={choice === i}
                    className={`candidate${choice === i ? " selected" : ""}`}
                    onClick={() => pick(choice === i && txn ? null : i)}
                    data-testid="candidate"
                  >
                    <span className="candidate-head">
                      <strong>{c.merchant}</strong>
                      <span className="muted candidate-cat">{categories.name(c.categoryId)}</span>
                      <span className={`confidence confidence-${confidenceLabel(c.confidence)}`} title="How sure the match is">
                        {Math.round(c.confidence * 100)}%
                      </span>
                    </span>
                    {choice === i && (
                      <span className="candidate-detail">
                        <span className="muted">
                          {reason(c)} · {c.categoryCount} of its {c.sourceCount} in {categories.path(c.categoryId)}
                        </span>
                        <ul className="candidate-evidence" aria-label="Its descriptions most like this one">
                          {c.evidence.map((e) => (
                            <li key={e.description}>
                              <span className="mono">{e.description}</span>
                              <span className="muted">
                                {" "}
                                ×{e.count} · {Math.round(e.similarity * 100)}%
                              </span>
                            </li>
                          ))}
                        </ul>
                        <ul className="candidate-examples" aria-label={`Some of ${c.merchant}'s transactions`}>
                          {c.examples.map((x) => (
                            <li key={x.id}>
                              <span className="muted">{formatDate(x.date)}</span> <span className="mono">{x.description}</span> <Amount value={x.amount} />
                            </li>
                          ))}
                        </ul>
                      </span>
                    )}
                  </button>
                ))}
                {group && (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={choice === null}
                    className={`candidate${choice === null ? " selected" : ""}`}
                    onClick={() => pick(null)}
                    data-testid="candidate-own"
                  >
                    <span className="candidate-head">
                      <strong>None of these</strong>
                    </span>
                  </button>
                )}
              </div>
            </section>
          )}
          {group && candidates.length === 0 && (
            <p className="sheet-note" data-testid="no-candidates">
              No match. Name it yourself.
              {group.ownCategory && ` ${group.ownCategory.count} of its own are in ${categories.name(group.ownCategory.categoryId)}.`}
            </p>
          )}

          {canRename && (
            <section aria-labelledby="sheet-merchant-label">
              <h3 className="sheet-section" id="sheet-merchant-label">
                Merchant
              </h3>
              <input
                type="text"
                className="search sheet-input"
                value={merchant}
                onChange={(e) => {
                  setMerchant(e.target.value);
                  setRenaming(true);
                }}
                placeholder="Merchant name"
                aria-labelledby="sheet-merchant-label"
                maxLength={200}
                autoComplete="off"
                data-testid="merchant-input"
              />
              <p className="sheet-hint">
                {txn && merchantChange ? (
                  <>
                    Renamed from <strong>{txn.merchant}</strong>{" "}
                    <button type="button" className="link-button" onClick={undoRename} data-testid="merchant-undo">
                      Undo
                    </button>
                  </>
                ) : txn ? (
                  merchantSourceLabel(txn.merchantSource)
                ) : rule ? (
                  newMerchant ? (
                    <>
                      Names them
                      {saved!.merchant !== null && newMerchant !== saved!.merchant && <> (was {saved!.merchant})</>}{" "}
                      <button type="button" className="link-button" onClick={undoRename} data-testid="merchant-undo">
                        Don't name them
                      </button>
                    </>
                  ) : saved!.merchant !== null ? (
                    `Stops naming them ${saved!.merchant}`
                  ) : (
                    "Doesn't name them"
                  )
                ) : renaming ? (
                  <>
                    {group!.missingMerchant > 0 ? `${group!.missingMerchant} have none` : "Renames them all"}{" "}
                    <button type="button" className="link-button" onClick={undoRename} data-testid="merchant-undo">
                      Keep theirs
                    </button>
                  </>
                ) : (
                  "Keeping their merchants"
                )}
              </p>
            </section>
          )}

          <section aria-labelledby="sheet-category-label">
            <h3 className="sheet-section" id="sheet-category-label">
              Category
              {txn && (
                <span className="sheet-section-note">
                  {" "}
                  · now {categories.path(txn.categoryId)}
                  {plaid && <> · Plaid said {plaid}</>}
                </span>
              )}
            </h3>
            {quick.length > 0 && (
              <div className="chips" role="listbox" aria-label="Suggested categories">
                {quick.map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="option"
                    aria-selected={selected === id}
                    className={`chip${selected === id ? " selected" : ""}`}
                    onClick={() => setSelected(selected === id && !txn ? null : id)}
                    data-category-id={id}
                    data-testid="suggestion"
                  >
                    {categories.name(id)}
                    {categories.parentName(id) && <span className="chip-parent">{categories.parentName(id)}</span>}
                  </button>
                ))}
              </div>
            )}
            {selected && !quick.includes(selected) && (
              <p className="sheet-hint">
                Picked <strong>{categories.path(selected)}</strong>
              </p>
            )}
            <input
              type="search"
              className="search"
              placeholder="Search all categories"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search categories"
              data-testid="category-search"
            />
            {query ? (
              <div className="tree" role="listbox" aria-label="Categories found">
                {results.length > 0 ? (
                  results.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      role="option"
                      aria-selected={selected === c.id}
                      className={`cat-option${selected === c.id ? " selected" : ""}`}
                      onClick={() => setSelected(c.id)}
                      data-category-id={c.id}
                    >
                      <span>{c.name}</span>
                      {c.parentId && <span className="cat-parent">{categories.name(c.parentId)}</span>}
                    </button>
                  ))
                ) : (
                  <p className="empty">No category matches “{query}”.</p>
                )}
              </div>
            ) : browsing ? (
              <div className="tree" role="listbox" aria-label="All categories">
                {tops.map((top) => (
                  <div key={top.id} className="tree-group">
                    {option(top)}
                    {(categories.children.get(top.id) ?? []).map((c) => option(c, true))}
                  </div>
                ))}
              </div>
            ) : (
              <button type="button" className="btn-quiet browse-all" onClick={() => setBrowsing(true)} data-testid="browse-categories">
                Browse all categories
              </button>
            )}
          </section>

          {txn && txn.type !== "transfer" && (
            <section aria-labelledby="sheet-gift-label" className="sheet-gift">
              <label className="toggle-row">
                <span className="toggle-text">
                  <span className="sheet-section" id="sheet-gift-label">
                    Gift
                  </span>
                  <span className="sheet-hint">
                    {giftOn ? "Merchant hidden from the lists, charts and search. It still counts." : "Hide the merchant from the lists, charts and search"}
                  </span>
                </span>
                <input type="checkbox" role="switch" className="switch" checked={giftOn} onChange={(e) => setGiftOn(e.target.checked)} data-testid="gift-toggle" />
              </label>
            </section>
          )}

          {txn && recurring && (
            <RecurringToggle
              rule={recurring.rule}
              charges={recurring.charges}
              merchantKey={txn.merchantKey}
              label={txn.merchant}
              today={recurring.today}
              value={recurringValue}
              onChange={setRecurringValue}
            />
          )}

          <section aria-labelledby="sheet-rule-label" className="sheet-rule">
            {txn ? (
              <label className="toggle-row">
                <span className="toggle-text sheet-section" id="sheet-rule-label">
                  Make it a rule
                </span>
                <input type="checkbox" role="switch" className="switch" checked={ruleOn} onChange={(e) => setRuleOn(e.target.checked)} data-testid="always-toggle" />
              </label>
            ) : (
              <h3 className="sheet-section" id="sheet-rule-label">
                Rule
              </h3>
            )}
            {ruleOn && (
              <>
                {txn && (
                  <div className="chips match-options" role="radiogroup" aria-label="Transactions like it are the ones">
                    {txn.merchantSource !== "none" && (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={match === "merchant"}
                        className={`chip${match === "merchant" ? " selected" : ""}`}
                        onClick={() => setMatch("merchant")}
                        data-testid="match-merchant"
                      >
                        Same merchant
                        <span className="chip-parent">{txn.merchant}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="radio"
                      aria-checked={match === "description"}
                      className={`chip${match === "description" ? " selected" : ""}`}
                      onClick={() => setMatch("description")}
                      data-testid="match-description"
                    >
                      Same description
                      <span className="chip-parent">{key}</span>
                    </button>
                  </div>
                )}
                <p className="rule-summary" data-testid="rule-summary">
                  When{" "}
                  {rule ? (
                    describePredicate(rule.definition.when)
                  ) : match === "merchant" && txn ? (
                    <>
                      the merchant is <strong>{txn.merchant}</strong>
                    </>
                  ) : (
                    <>
                      the description reduces to <code>{key}</code>
                    </>
                  )}
                  {definition ? (
                    <>
                      {newMerchant && (
                        <>
                          , name it <strong>{newMerchant}</strong>
                        </>
                      )}
                      {ruleCategory && (
                        <>
                          {newMerchant ? " and file" : ", file"} it under <strong>{categories.path(ruleCategory)}</strong>
                        </>
                      )}
                      .
                    </>
                  ) : (
                    <span className="muted">: pick a category or a merchant name for it to set.</span>
                  )}
                </p>
              </>
            )}
          </section>

          {rule && (
            <section aria-labelledby="sheet-applied-label" className="sheet-applied">
              <h3 className="sheet-section" id="sheet-applied-label">
                Applied to{applied && applied.length > 0 ? ` ${plural(applied.length, "transaction")}` : ""}
              </h3>
              {!applied || applied.length === 0 ? (
                <p className="sheet-note" data-testid="applied-none">
                  Nothing yet.
                </p>
              ) : (
                <ul className="sheet-txns" data-testid="applied-txns">
                  {applied.slice(0, appliedLimit).map((x) => (
                    <li key={x.id} data-testid="applied-txn">
                      <span className="sheet-txn-main">
                        <span className="sheet-txn-head">
                          {x.gift ? <strong className="gift-hidden">Merchant hidden</strong> : <strong>{x.merchant}</strong>}
                          <span className="muted"> · {categories.name(x.categoryId)}</span>
                          {x.gift && (
                            <span className="prov prov-gift">
                              <GiftIcon /> Gift
                            </span>
                          )}
                        </span>
                        {!x.gift && <span className="mono">{x.description}</span>}
                        <span className="muted">
                          {formatDate(x.date)}
                          {x.accountName ? ` · ${x.accountName}` : ""}
                          {" · "}
                          {[x.merchantSource === `rule:${rule.rule.id}` ? "named" : null, x.provenance === `rule:${rule.rule.id}` ? "categorized" : null]
                            .filter(Boolean)
                            .join(", ")}
                        </span>
                      </span>
                      <Amount value={x.amount} />
                    </li>
                  ))}
                  {applied.length > appliedLimit && (
                    <li>
                      <button type="button" className="btn-quiet" onClick={() => setAppliedLimit((n) => n + APPLIED_PAGE)}>
                        Show more ({(applied.length - appliedLimit).toLocaleString("en-US")})
                      </button>
                    </li>
                  )}
                </ul>
              )}
            </section>
          )}

          {group && (
            <details className="sheet-group-txns">
              <summary>The {plural(group.size, "transaction")}</summary>
              <ul className="sheet-txns" data-testid="group-txns">
                {group.txns.map((x) => (
                  <li key={x.id}>
                    <span className="sheet-txn-main">
                      <span className="mono">{x.description}</span>
                      <span className="muted">
                        {formatDate(x.date)}
                        {x.accountName ? ` · ${x.accountName}` : ""} · {x.merchant ?? "no merchant"} · {categories.name(x.categoryId)}
                      </span>
                    </span>
                    <Amount value={x.amount} />
                  </li>
                ))}
                {group.size > group.txns.length && <li className="muted">and {group.size - group.txns.length} more</li>}
              </ul>
            </details>
          )}
        </div>

        <footer className="sheet-footer">
          {proposed && (
            <div className="rule-preview" data-testid="rule-preview" aria-live="polite">
              {previewError ? (
                <span className="error">{previewError}</span>
              ) : !counts ? (
                <span className="muted">Counting…</span>
              ) : counts.count === 0 ? (
                <span className="muted">Nothing to change now. Applies to new ones.</span>
              ) : (
                <label className="check-row">
                  <input type="checkbox" checked={applyToPast} onChange={(e) => setApplyToPast(e.target.checked)} data-testid="apply-past" />
                  <span>
                    Apply to <strong data-testid="preview-count">{counts.count}</strong> past {counts.count === 1 ? "transaction" : "transactions"}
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
          )}
          <button type="button" className="btn-primary" disabled={nothingToDo} onClick={save} data-testid="save">
            {buttonLabel}
          </button>
          {rule && (
            <button type="button" className="btn-quiet btn-danger" onClick={remove} data-testid="delete-rule">
              {confirmDelete ? "Tap again to delete (what it set stays)" : "Delete rule"}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
