import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { TxnDto } from "../../shared/api.js";
import { listMerchant } from "../../shared/gift.js";
import type { CategoryTree } from "../categories.js";
import { formatDate, formatMoney } from "../format.js";
import { parseQuery, TxnSearch } from "../search.js";
import { marks, type RecurringRule } from "../recurring.js";
import { RepeatIcon } from "./Recurring.js";
import { GiftIcon } from "./GiftSheet.js";
import { Hl, SearchIcon } from "./search-parts.js";

interface Props {
  /** Merchant keys a recurring rule marks. */
  recurring?: ReadonlyMap<string, RecurringRule>;
  /** Every transaction in the selection, newest first. */
  items: TxnDto[];
  /** Until the transactions arrive. */
  loading: boolean;
  categories: CategoryTree;
  /** Ids just changed by the user, briefly highlighted. */
  flash: Set<number>;
  /** The search box's text, or null while it is closed. */
  search: string | null;
  /** What the list is already narrowed to (the drill path and range), which search keeps. */
  scope: string;
  onSearch(query: string | null): void;
  onOpen(txn: TxnDto): void;
}

function provenanceLabel(p: string | null): { text: string; title: string } | null {
  if (p === null) return null; // Uncategorized
  if (p === "manual") return { text: "You", title: "Categorized by you" };
  if (p.startsWith("rule:")) return { text: "Rule", title: `Categorized by rule #${p.slice(5)}` };
  if (p === "backend") return { text: "Ledger", title: "Categorized in the ledger" };
  return null; // Plaid's guess: the default, unmarked
}

/** In cents, so that adding up thousands of amounts stays exact. */
function totals(txns: TxnDto[]): { net: number; in: number; out: number } {
  let inflow = 0;
  let outflow = 0;
  for (const t of txns) {
    const cents = Math.round(t.amount * 100);
    if (cents > 0) inflow += cents;
    else outflow -= cents;
  }
  return { net: (inflow - outflow) / 100, in: inflow / 100, out: outflow / 100 };
}

/** The net of the transactions listed, then (when both kinds are there) money in − money out. */
function Totals({ txns }: { txns: TxnDto[] }) {
  const sum = useMemo(() => totals(txns), [txns]);
  const sign = sum.net > 0 ? "+" : sum.net < 0 ? "−" : "";
  return (
    <span className="txn-totals" data-testid="txn-totals" data-net={sum.net} data-in={sum.in} data-out={sum.out}>
      <span className="txn-totals-label">Net</span>{" "}
      <strong className={sum.net > 0 ? "inflow" : sum.net < 0 ? "outflow" : undefined} data-testid="txn-totals-net">
        {sign}
        {formatMoney(Math.abs(sum.net))}
      </strong>
      {sum.in > 0 && sum.out > 0 && (
        <>
          {" "}
          <span className="txn-totals-parts" data-testid="txn-totals-parts">
            (<span className="inflow">+{formatMoney(sum.in)}</span> − <span className="outflow">{formatMoney(sum.out)}</span>)
          </span>
        </>
      )}
    </span>
  );
}

/** Rows drawn at first, and added each time the end of the list comes near. */
const PAGE = 100;

/**
 * The transactions behind the chart's selection, all of them already here: only drawing them
 * is spread out, a page at a time as the list scrolls. Give it a new `key` for a new selection,
 * so it starts again from the first page.
 */
export function TxnList({ items, loading, categories, flash, search, scope, onSearch, onOpen, recurring }: Props) {
  const sentinel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const section = useRef<HTMLElement>(null);
  const [limit, setLimit] = useState(PAGE);
  const searching = search !== null;
  const total = items.length;

  // Typing stays snappy on a long list: the filter catches up a frame behind the keystrokes.
  const query = useDeferredValue(search ?? "");
  const terms = useMemo(() => parseQuery(query), [query]);
  const index = useMemo(() => (searching ? new TxnSearch(items, categories) : null), [searching, items, categories]);
  const shown = useMemo(() => (index && terms.length ? index.filter(terms) : items), [index, terms, items]);
  const filtering = searching && terms.length > 0;
  const drawn = shown.length > limit ? shown.slice(0, limit) : shown;
  const hasMore = drawn.length < shown.length;

  // The bar opens in place, under the chart. Opened empty, it takes the typing; opened with a
  // query (a merchant from the sheet), it leaves the keyboard down and the page where it was.
  const wasSearching = useRef(searching);
  useEffect(() => {
    if (searching && !wasSearching.current && !search) input.current?.focus();
    wasSearching.current = searching;
  }, [searching, search]);

  useEffect(() => {
    const node = sentinel.current;
    if (!node || !hasMore) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setLimit((n) => n + PAGE);
    }, { rootMargin: "600px" });
    io.observe(node);
    return () => io.disconnect();
  }, [hasMore, drawn.length]);

  const header = searching ? (
    <div className="txn-search" role="search">
      <span className="txn-search-icon">
        <SearchIcon />
      </span>
      <input
        ref={input}
        type="search"
        className="txn-search-input"
        placeholder="Merchant, date, category…"
        value={search}
        onChange={(e) => onSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onSearch(null);
        }}
        aria-label="Search transactions"
        autoComplete="off"
        enterKeyHint="search"
        data-testid="txn-search"
      />
      <button type="button" className="txn-search-close" onClick={() => onSearch(null)} aria-label="Close search" data-testid="txn-search-close">
        ×
      </button>
    </div>
  ) : (
    <h2 className="section-title">
      <span className="section-title-text">
        <span>Transactions {!loading && <span className="muted">· {total.toLocaleString("en-US")}</span>}</span>
        {!loading && total > 0 && <Totals txns={items} />}
      </span>
      <button type="button" className="txn-search-open" onClick={() => onSearch("")} aria-label="Search transactions" title="Search transactions" data-testid="txn-search-open">
        <SearchIcon />
      </button>
    </h2>
  );

  if (!searching && (loading || items.length === 0)) {
    return (
      <div className="txns-area">
        <section className="txns" aria-label="Transactions" ref={section}>
          <div className="txns-head">{header}</div>
          <p className="empty">{loading ? "Loading…" : "No transactions in this selection."}</p>
        </section>
      </div>
    );
  }

  let lastDate = "";
  return (
    <div className="txns-area">
      <section className={`txns${searching ? " searching" : ""}`} aria-label="Transactions" ref={section}>
        <div className="txns-head">
          {header}
          {searching && (
            <p className="txn-search-status" aria-live="polite" data-testid="txn-search-status" data-query={query}>
              {filtering ? (
                <>
                  <strong data-testid="txn-search-count">{shown.length.toLocaleString("en-US")}</strong> of {total.toLocaleString("en-US")} in{" "}
                </>
              ) : (
                `Searching all ${total.toLocaleString("en-US")} transactions in `
              )}
              <span className="txn-search-scope" data-testid="txn-search-scope">{scope}</span>
              {shown.length > 0 && (
                <>
                  <br />
                  <Totals txns={shown} />
                </>
              )}
            </p>
          )}
        </div>
        {filtering && shown.length === 0 && <p className="empty">No transactions match “{query}”.</p>}
        <ul className="txn-list" data-testid="txn-list">
          {drawn.map((t) => {
            const showDate = t.date !== lastDate;
            lastDate = t.date;
            const prov = provenanceLabel(t.provenance);
            const inflow = t.amount > 0;
            const flow = t.type === "transfer" ? "transfer" : inflow ? "inflow" : "outflow";
            const category = categories.name(t.categoryId);
            const dateLabel = formatDate(t.date);
            const amount = `${inflow ? "+" : ""}${formatMoney(Math.abs(t.amount))}`;
            // A term found only in a field the row does not show: show that field.
            const hits = filtering && index ? index.hiddenMatches(t, terms, [listMerchant(t), category, dateLabel, amount]) : [];
            return (
              <li key={t.id} className={showDate ? "with-date" : undefined}>
                {showDate && (
                  <div className="txn-date">
                    <Hl text={dateLabel} terms={terms} />
                  </div>
                )}
                <button
                  type="button"
                  className={`txn${flash.has(t.id) ? " flash" : ""}`}
                  onClick={() => onOpen(t)}
                  data-testid="txn"
                  data-txn-id={t.id}
                >
                  <span className="txn-main">
                    <span className="txn-merchant">
                      {t.gift ? (
                        <span className="gift-hidden" title="A gift: tap to see where it was bought">
                          Merchant hidden
                        </span>
                      ) : (
                        <Hl text={t.merchant} terms={terms} />
                      )}
                    </span>
                    <span className="txn-meta">
                      <span className="txn-cat">
                        <Hl text={category} terms={terms} />
                      </span>
                      {prov && (
                        <span className={`prov prov-${prov.text.toLowerCase()}`} title={prov.title} data-marker={prov.text.toLowerCase()}>
                          {prov.text}
                        </span>
                      )}
                      {t.gift && (
                        <span className="prov prov-gift" title="A gift: tap to see where it was bought" data-testid="gift-badge" data-marker="gift">
                          <GiftIcon /> Gift
                        </span>
                      )}
                    </span>
                    {hits.map((f) => (
                      <span key={f.label} className="txn-hit" data-testid="txn-hit">
                        <span className="txn-hit-label">{f.label}</span> <Hl text={f.value} terms={terms} />
                      </span>
                    ))}
                  </span>
                  <span className="txn-side">
                    <span className={`txn-amount ${flow}`}>
                      <Hl text={amount} terms={terms} />
                    </span>
                    {/* Pending and recurring under the amount; who categorized it, and Gift, by the category. */}
                    <span className="txn-marks">
                      {t.pending && (
                        <span className="prov prov-pending" data-marker="pending">
                          Pending
                        </span>
                      )}
                      {recurring && marks(recurring, t) && (
                        <span className="prov prov-recurring" title="A recurring charge" data-marker="recurring">
                          <RepeatIcon /> Recurring
                        </span>
                      )}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {hasMore && (
          <div ref={sentinel} className="load-more">
            <button type="button" className="btn-quiet" onClick={() => setLimit((n) => n + PAGE)}>
              Show more
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
