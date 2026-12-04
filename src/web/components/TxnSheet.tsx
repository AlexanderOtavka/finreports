import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { CategoryDto, RecategorizeRequest, RulePreviewCounts, SuggestionsDto, TxnDto, UiContext } from "../../shared/api.js";
import { descriptionKey } from "../../shared/merchant.js";
import { ruleFor, type Predicate } from "../../shared/rules.js";
import { PLAID_TAXONOMY } from "../../shared/taxonomy.js";
import { api } from "../api.js";
import type { CategoryTree } from "../categories.js";
import { formatDate, formatMoney } from "../format.js";
import { confidenceLabel } from "./builder-parts.js";
import { CADENCES, type Cadence, type RecurringRule } from "../recurring.js";
import { GiftIcon } from "./GiftSheet.js";
import { RecurringToggle } from "./Recurring.js";
import { lookUpUrl } from "./RuleSheet.js";
import { useSheet } from "./sheet.js";

/**
 * The sheet a transaction opens: read first, edit second.
 *
 * The title says what it is: the merchant, the amount, and its category as a pill, then when.
 * The merchant's name and the category pill are the edit buttons; each opens its editor as a
 * page of its own in the sheet, with a back button. The details (account, statement, website,
 * place, notes, tags) and the gift switch follow.
 *
 * The rule ("do this for every one like it") is only offered once something has changed, and
 * the save button only shows when there is something to save.
 */
interface Props {
  txn: TxnDto;
  categories: CategoryTree;
  uiContext: UiContext;
  /** The chart's color for a top-level category. */
  categoryColor?(topId: string): string | null;
  onClose(): void;
  onSave(req: RecategorizeRequest): void;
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

type Scope = "one" | "merchant" | "description";

const mapUrl = ({ lat, lon }: { lat: number; lon: number }): string =>
  `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;

function plaidLabel(primary: string | null, detailed: string | null): string | null {
  if (!primary) return null;
  const p = PLAID_TAXONOMY.find((x) => x.primary === primary);
  const d = p?.detailed.find(([code]) => code === detailed);
  return [p?.name ?? primary, d?.[1]].filter(Boolean).join(" › ");
}

function merchantSourceLabel(source: string | undefined): string {
  if (source === "none") return "No merchant yet: this is the statement, cleaned up";
  if (source === "manual") return "Named by you";
  if (source === "edited") return "Renamed in the ledger";
  if (source?.startsWith("rule:")) return `Named by rule #${source.slice(5)}`;
  return "From the ledger";
}

function categorySourceLabel(provenance: string | null): string | null {
  if (provenance === "manual") return "Set by you";
  if (provenance?.startsWith("rule:")) return `Set by rule #${provenance.slice(5)}`;
  if (provenance === "plaid") return "From Plaid";
  return null;
}

const Icon = ({ d, size = 14, className }: { d: string; size?: number; className?: string }) => (
  <svg className={`ts-icon${className ? ` ${className}` : ""}`} viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
    <path d={d} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const CHEVRON = "m6 3 5 5-5 5";
const BACK = "M10 3 5 8l5 5";
const PENCIL = "M11.2 2.3a1.5 1.5 0 0 1 2.1 2.1L5.6 12.1 2.5 13l.9-3.1z";
const EXTERNAL = "M9 2h5v5M14 2 7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5";
const FUNNEL = "M2 3h12L9.5 8.5V13l-3 1.5V8.5z";
const CLOSE = "M4 4l8 8M12 4l-8 8";
const CHECK = "M3 8.5 6.5 12 13 4.5";

export function TxnSheet({ txn, categories, uiContext, categoryColor, onClose, onSave, onSearchMerchant, recurring }: Props) {
  const key = descriptionKey(txn.description);
  const [suggestions, setSuggestions] = useState<SuggestionsDto | null>(null);
  const candidates = suggestions?.candidates ?? [];
  const [merchant, setMerchant] = useState(txn.merchant);
  const [renaming, setRenaming] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  /** The category page's list: the suggestions, or every category. */
  const [scope, setScope] = useState<Scope>("one");
  const [applyToPast, setApplyToPast] = useState(true);
  const [preview, setPreview] = useState<{ key: string; counts: RulePreviewCounts } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [giftOn, setGiftOn] = useState(txn.gift);
  const [recurringValue, setRecurringValue] = useState<Cadence | null>(recurring?.rule?.cadence ?? null);
  /** The street and the city: undefined while asked, null when there is none. */
  const [place, setPlace] = useState<string | null | undefined>(undefined);
  /** The category page is open. */
  const [editing, setEditing] = useState<"category" | null>(null);
  /** The merchant's name is a text field, in the title. */
  const [naming, setNaming] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  useSheet(sheet, onClose);

  useEffect(() => {
    let live = true;
    api
      .suggestions(txn.id)
      .then((s) => live && setSuggestions({ ...s, candidates: s.candidates ?? [] }))
      .catch(() => live && setSuggestions({ likely: [], recent: [], candidates: [] }));
    return () => {
      live = false;
    };
  }, [txn.id]);

  useEffect(() => {
    if (!txn.location) return;
    let live = true;
    api
      .place(txn.id)
      .then((p) => live && setPlace(p.label))
      .catch(() => live && setPlace(null));
    return () => {
      live = false;
    };
  }, [txn.id, txn.location]);

  const name = merchant.trim();
  const newMerchant = renaming && name ? name : null;
  const merchantChange = newMerchant !== null && (newMerchant !== txn.merchant || txn.merchantSource === "none");
  const giftChange = giftOn !== txn.gift;
  const recurringChange = recurring !== undefined && recurringValue !== (recurring.rule?.cadence ?? null);
  const categoryChange = selected !== null;
  const changed = merchantChange || categoryChange;
  const ruleCategory = selected ?? txn.categoryId;
  const canRename = txn.type !== "transfer";
  const canMatchMerchant = txn.merchantSource !== "none";

  const when: Predicate = scope === "merchant" ? { merchant: { equals: txn.merchantKey } } : { descriptionKey: { equals: key } };
  const definition = useMemo(
    () => (changed && scope !== "one" ? ruleFor(when, { merchant: newMerchant, categoryId: ruleCategory }) : null),
    // `when` is new every render; what it is made of is here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [changed, scope, key, txn.merchantKey, newMerchant, ruleCategory],
  );
  const definitionKey = JSON.stringify(definition);
  useEffect(() => {
    if (!definition) return;
    const ctl = new AbortController();
    setPreviewError(null);
    const timer = setTimeout(() => {
      api
        .previewRule(definition, txn.id, ctl.signal)
        .then((counts) => setPreview({ key: definitionKey, counts }))
        .catch((err: Error) => {
          if (err.name !== "AbortError") setPreviewError(err.message);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
    // definitionKey stands for definition.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [definitionKey, txn.id]);
  const counts = preview && preview.key === definitionKey ? preview.counts : null;

  const quick = useMemo(() => {
    const ids = [...candidates.map((c) => c.categoryId), ...(suggestions?.likely ?? []), ...(suggestions?.recent ?? [])];
    return [...new Set(ids)].filter((id) => categories.byId.has(id) && id !== txn.categoryId).slice(0, 5);
  }, [candidates, suggestions, categories, txn.categoryId]);
  const results = useMemo(() => categories.search(query), [categories, query]);
  const kindOrder = { expense: 0, income: 1, transfer: 2 } as const;
  const tops = [...categories.tops].sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.sort - b.sort);

  const nothingToDo = !changed && !giftChange && !recurringChange;
  /** Only the recurring switch changed: nothing for the ledger to save. */
  const recurringOnly = recurringChange && !changed && !giftChange;
  const save = () => {
    if (recurringChange) recurring!.onSave(recurringValue);
    if (recurringOnly) {
      onClose();
      return;
    }
    const past = applyToPast && (counts === null || counts.count > 0);
    onSave({
      ...(selected !== null ? { categoryId: selected } : {}),
      ...(merchantChange ? { merchant: newMerchant! } : {}),
      ...(giftChange ? { gift: giftOn } : {}),
      ...(definition ? { rule: { definition, applyToPast: past } } : {}),
      uiContext: { ...uiContext, surface: "recategorize-sheet" },
    });
  };

  const shownCategory = selected ?? txn.categoryId;
  const shownMerchant = merchantChange ? newMerchant! : txn.merchant;
  const dot = (id: string | null) => {
    const c = id ? categories.byId.get(id) : undefined;
    const color = c ? categoryColor?.(c.parentId ?? c.id) : null;
    return <span className="ts-dot" style={color ? { background: color } : undefined} aria-hidden="true" />;
  };
  const plaidRaw = plaidLabel(txn.plaidPrimary, txn.plaidDetailed);
  const plaid = plaidRaw && plaidRaw !== categories.path(txn.categoryId) ? plaidRaw : null;
  const catSource = categorySourceLabel(txn.provenance);

  const pickCategory = (id: string) => {
    setSelected(id);
    setQuery("");
    setEditing(null);
  };
  const undo = () => {
    setSelected(null);
    setRenaming(false);
    setMerchant(txn.merchant);
  };

  // --- Editors ---------------------------------------------------------------------------

  // The name becomes a text field in place, focused in the tap itself: iOS only brings up the
  // keyboard for a focus inside the user's gesture, so the field is drawn at once (flushSync).
  const startNaming = () => {
    flushSync(() => setNaming(true));
    nameInput.current?.focus();
    nameInput.current?.select();
  };
  const undoRename = () => {
    setRenaming(false);
    setMerchant(txn.merchant);
  };
  const stopNaming = () => {
    if (!merchant.trim()) undoRename();
    setNaming(false);
  };
  // Tapping a suggestion must not blur the field first (that would take the list away).
  const keepFocus = (e: { preventDefault(): void }) => e.preventDefault();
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
            // Not the sheet's Escape: only the field's.
            e.stopPropagation();
            undoRename();
            setNaming(false);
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
  const namingHelp = naming && (
    <div className="ts-naming" data-testid="merchant-editor">
      <p className="ts-naming-hint">
        {merchantChange ? (
          <>
            Was {txn.merchant} ·{" "}
            <button type="button" className="link-button" onMouseDown={keepFocus} onClick={undoRename} data-testid="merchant-undo">
              Undo
            </button>
          </>
        ) : (
          merchantSourceLabel(txn.merchantSource)
        )}
      </p>
      {candidates.length > 0 && (
        <>
          <span className="ts-label">Looks like</span>
          <div className="ts-list">
            {candidates.slice(0, 3).map((c) => (
              <button
                key={c.merchant}
                type="button"
                className="ts-list-row"
                onMouseDown={keepFocus}
                onClick={() => {
                  setMerchant(c.merchant);
                  setRenaming(true);
                  setSelected(c.categoryId);
                  nameInput.current?.blur();
                }}
                data-testid="candidate"
              >
                <span className="ts-text ts-list-text">
                  <span className="ts-list-name">{c.merchant}</span> <span className="ts-list-parent">{categories.name(c.categoryId)}</span>
                </span>
                <span className={`ts-list-end confidence confidence-${confidenceLabel(c.confidence)}`}>{Math.round(c.confidence * 100)}%</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );

  const catRow = (c: CategoryDto, sub = false) => (
    <button
      key={c.id}
      type="button"
      role="option"
      aria-selected={shownCategory === c.id}
      className={`ts-list-row${sub ? " sub" : ""}${shownCategory === c.id ? " selected" : ""}`}
      onClick={() => pickCategory(c.id)}
      data-category-id={c.id}
    >
      {!sub && dot(c.id)}
      <span className="ts-text ts-list-text">
        <span className="ts-list-name">{c.name}</span>
        {c.parentId && !sub && <> <span className="ts-list-parent">{categories.name(c.parentId)}</span></>}
      </span>
      {shownCategory === c.id && <Icon d={CHECK} size={16} className="ts-list-end ts-check" />}
    </button>
  );

  const categoryEditor = (
    <div className="ts-page" data-testid="category-editor">
      <input
        type="search"
        className="search ts-input"
        placeholder="Search categories"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="Search categories"
        data-testid="category-search"
      />
      {query ? (
        <div className="ts-list" role="listbox" aria-label="Categories found">
          {results.length > 0 ? results.map((c) => catRow(c)) : <p className="empty">No category matches “{query}”.</p>}
        </div>
      ) : (
        <>
          {txn.categoryId && categories.byId.has(txn.categoryId) && (
            <>
              <span className="ts-label">
                Now{catSource && <span className="ts-label-note"> · {catSource}</span>}
              </span>
              <div className="ts-list">{catRow(categories.byId.get(txn.categoryId)!)}</div>
            </>
          )}
          {quick.length > 0 && (
            <>
              <span className="ts-label">Suggested</span>
              <div className="ts-list" role="listbox" aria-label="Suggested categories">
                {quick.map((id) => catRow(categories.byId.get(id)!))}
              </div>
            </>
          )}
          {plaid && (
            <p className="sheet-hint">
              Plaid guessed <strong>{plaid}</strong>
            </p>
          )}
          <span className="ts-label">All categories</span>
          <div className="ts-list" role="listbox" aria-label="All categories" data-testid="all-categories">
            {tops.map((top) => (
              <div key={top.id} className="ts-list-group">
                {catRow(top)}
                {(categories.children.get(top.id) ?? []).map((c) => catRow(c, true))}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );

  // --- The rule, once something changed --------------------------------------------------

  const scopeLabel: Record<Scope, string> = { one: "This one", merchant: "Merchant", description: "Statement" };
  const scopes: Scope[] = canMatchMerchant ? ["one", "merchant", "description"] : ["one", "description"];
  const outcome = [merchantChange ? `“${newMerchant}”` : null, categoryChange ? categories.name(ruleCategory) : null].filter(Boolean).join(", ");
  const scopeBlock = changed && (
    <div className="ts-scope" data-testid="rule-scope">
      <div className="ts-scope-head">
        <span className="ts-scope-label">Apply to</span>
        <div className="ts-segmented" role="radiogroup" aria-label="Apply to">
          {scopes.map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={scope === s}
              className={scope === s ? "selected" : ""}
              onClick={() => setScope(s)}
              data-testid={`scope-${s}`}
            >
              <span className="ts-text">{scopeLabel[s]}</span>
            </button>
          ))}
        </div>
      </div>
      {scope !== "one" && (
        <p className="ts-scope-text" data-testid="rule-summary">
          {scope === "merchant" ? <strong>All {txn.merchant}</strong> : <code>{key}</code>} → {outcome}, from now on.
        </p>
      )}
      {definition && (
        <div className="ts-preview" aria-live="polite" data-testid="rule-preview">
          {previewError ? (
            <span className="error">{previewError}</span>
          ) : !counts ? (
            <span className="muted">Counting…</span>
          ) : counts.count === 0 ? (
            <span className="muted">No past ones to change.</span>
          ) : (
            <label className="check-row">
              <input type="checkbox" checked={applyToPast} onChange={(e) => setApplyToPast(e.target.checked)} data-testid="apply-past" />
              <span>
                And <strong data-testid="preview-count">{counts.count}</strong> past {counts.count === 1 ? "one" : "ones"}
              </span>
            </label>
          )}
        </div>
      )}
    </div>
  );

  const buttonLabel = definition
    ? "Save rule"
    : recurringOnly
      ? recurringValue
        ? `Mark recurring, ${CADENCES[recurringValue].label.toLowerCase()}`
        : "Not recurring"
    : giftChange && !changed
      ? giftOn
        ? "Mark as gift"
        : "Unmark gift"
      : categoryChange && !merchantChange
        ? selected === txn.categoryId
          ? `Confirm ${categories.name(selected)}`
          : `Move to ${categories.name(selected)}`
        : "Save";

  const footer = !nothingToDo && editing !== "category" && (
    <footer className="sheet-footer ts-footer">
      {scopeBlock}
      <button type="button" className="btn-primary ts-primary" onClick={save} data-testid="save">
        <span className="ts-text">{buttonLabel}</span>
      </button>
    </footer>
  );

  // --- Reading ---------------------------------------------------------------------------

  const detail = (label: ReactNode, value: ReactNode, mono = false) => (
    <div className="ts-detail">
      <dt>{label}</dt>
      <dd className={mono ? "mono" : undefined}>{value}</dd>
    </div>
  );

  let content: ReactNode;
  if (editing) {
    content = (
      <>
        <header className="ts-page-head">
          <button type="button" className="ts-back" onClick={() => setEditing(null)} data-testid="editor-back">
            <Icon d={BACK} size={16} /> <span className="ts-text">Back</span>
          </button>
          <h2 id="sheet-title" className="ts-page-title">
            Category
          </h2>
        </header>
        <div className="sheet-body ts-body">{categoryEditor}</div>
      </>
    );
  } else {
    content = (
      <>
        <header className="ts-title">
          <div className="ts-title-row">
            {naming ? (
              nameField
            ) : canRename ? (
              <button
                type="button"
                className={`ts-title-merchant${merchantChange ? " changed" : ""}`}
                onClick={startNaming}
                aria-label={`Rename ${shownMerchant}`}
                data-testid="edit-merchant"
              >
                <h2 id="sheet-title">{shownMerchant}</h2>
                <Icon d={PENCIL} size={15} className="ts-pencil" />
              </button>
            ) : (
              <h2 id="sheet-title" className="ts-title-merchant">
                {shownMerchant}
              </h2>
            )}
            <span className={`ts-amount ${txn.type === "transfer" ? "transfer" : txn.amount > 0 ? "inflow" : "outflow"}`}>
              {txn.amount > 0 ? "+" : txn.type === "transfer" ? "" : "−"}
              {formatMoney(Math.abs(txn.amount))}
            </span>
            <button type="button" className="ts-close" onClick={onClose} aria-label="Close">
              <Icon d={CLOSE} size={16} />
            </button>
          </div>
          {namingHelp}
          <div className="ts-title-meta">
            <button
              type="button"
              className={`ts-pill${categoryChange ? " changed" : ""}`}
              onClick={() => setEditing("category")}
              data-testid="edit-category"
            >
              {dot(shownCategory)}
              <span className="ts-text ts-pill-text">
                <span className="ts-pill-name">{categories.name(shownCategory)}</span>
                {categories.parentName(shownCategory) && <> <span className="ts-pill-parent">{categories.parentName(shownCategory)}</span></>}
              </span>
              <Icon d={CHEVRON} size={12} className="ts-chevron" />
            </button>
            {changed && !naming && (
              <button type="button" className="ts-undo" onClick={undo} data-testid="undo">
                <span className="ts-text">Undo</span>
              </button>
            )}
          </div>
          <p className="ts-title-sub">
            <span>{formatDate(txn.date)}</span>
            {txn.pending && <span className="prov prov-pending">Pending</span>}
            {txn.gift && (
              <span className="prov prov-gift">
                <GiftIcon /> Gift
              </span>
            )}
          </p>
        </header>
        <div className="sheet-body ts-body">
          <dl className="ts-details" data-testid="txn-details">
            {txn.accountName && detail("Account", txn.accountName)}
            {detail("Statement", txn.description, true)}
            {txn.counterparty && detail("Payee", txn.counterparty)}
            {txn.website &&
              detail(
                "Website",
                <a href={txn.website} target="_blank" rel="noopener noreferrer">
                  {txn.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}
                </a>,
              )}
            {txn.location &&
              detail(
                "Place",
                <span className="ts-place">
                  <a href={mapUrl(txn.location)} target="_blank" rel="noopener noreferrer" data-testid="txn-location">
                    {place === undefined ? "…" : (place ?? "Map")}
                  </a>
                  <span className="ts-attribution">© OpenStreetMap</span>
                </span>,
              )}
            {txn.notes && detail("Notes", txn.notes)}
            {txn.tags.length > 0 &&
              detail(
                "Tags",
                txn.tags.map((t) => (
                  <span key={t} className="prov sheet-tag">
                    {t}
                  </span>
                )),
              )}
            {txn.type !== "transfer" &&
              detail(
                <label htmlFor="ts-gift">Gift</label>,
                <span className="ts-gift">
                  <span className="muted">{giftOn ? "Merchant hidden" : "Hide merchant"}</span>
                  <input
                    id="ts-gift"
                    type="checkbox"
                    role="switch"
                    className="switch"
                    checked={giftOn}
                    onChange={(e) => setGiftOn(e.target.checked)}
                    data-testid="gift-toggle"
                  />
                </span>,
              )}
            {recurring && (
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
          </dl>
          <div className="ts-actions">
            {onSearchMerchant && (
              <button type="button" className="ts-action" onClick={() => onSearchMerchant(txn)} title={`Show only ${txn.merchant}`}
                data-testid="merchant-search">
                <Icon d={FUNNEL} size={13} /> <span className="ts-text">Filter to merchant</span>
              </button>
            )}
            <a className="ts-action" href={lookUpUrl(txn.merchant)} target="_blank" rel="noopener noreferrer" data-testid="merchant-lookup">
              <Icon d={EXTERNAL} size={13} /> <span className="ts-text">Look up</span>
            </a>
          </div>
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
        data-kind="txn"
      >
        <div className="sheet-handle" aria-hidden="true" />
        {content}
        {footer}
      </div>
    </div>
  );
}
