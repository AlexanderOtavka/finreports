import { useMemo, useRef, useState } from "react";
import { formatDate, formatMoney, formatMoneyShort } from "../format.js";
import { CADENCES, seriesOf, type Cadence, type RecurringRule, type RecurringSeries, type RecurringSpend } from "../recurring.js";
import { Amount, confidenceLabel } from "./builder-parts.js";
import { useSheet } from "./sheet.js";

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * Two arrows chasing each other round a loop. The arrowheads end the upright strokes, so the
 * bars are the drawing's top and bottom: the bottom one can sit on a line of text's baseline.
 * The viewBox is cropped to the ink (round caps included).
 */
export function RepeatIcon() {
  return (
    <svg className="repeat-icon" viewBox="1.15 5.15 21.7 13.7" width="16" height="10" aria-hidden="true" focusable="false">
      <path
        d="M2 9l3-3 3 3M5 6v10a2 2 0 0 0 2 2h6M22 15l-3 3-3-3M19 18V8a2 2 0 0 0-2-2h-6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The usual payment: "$17.99", or "~$112" for one that moves around. */
const usual = (s: RecurringSeries) => (s.varies ? `~${formatMoneyShort(s.typical)}` : formatMoney(s.typical));

/**
 * The last twelve months as a strip, a tick for every charge: steady ticks are a bill, gaps
 * and clumps are not.
 */
function Strip({ series, today }: { series: RecurringSeries; today: string }) {
  const end = Date.parse(`${today}T00:00:00Z`);
  const start = end - 365 * 86_400_000;
  const x = (iso: string) => ((Date.parse(`${iso}T00:00:00Z`) - start) / (end - start)) * 100;
  const max = Math.max(...series.txns.map((t) => -t.amount));
  return (
    <svg className="rec-strip" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <line x1="0" x2="100" y1="11.5" y2="11.5" className="rec-strip-base" />
      {series.txns
        .filter((t) => t.date >= new Date(start).toISOString().slice(0, 10))
        .map((t) => {
          const h = 3 + (series.varies ? (-t.amount / max) * 8 : 8);
          return <rect key={t.id} x={x(t.date) - 0.5} y={11.5 - h} width="1" height={h} rx="0.5" className="rec-strip-tick" />;
        })}
    </svg>
  );
}

// --- The Rules tab's section ---------------------------------------------------------------

interface SectionProps {
  suggestions: RecurringSeries[];
  marked: Array<{ rule: RecurringRule; series: RecurringSeries | null }>;
  today: string;
  /** "All" shows a few suggestions; the Recurring filter shows them all. */
  collapsed: boolean;
  onOpen(subject: RecurringSubject): void;
}

export type RecurringSubject = { series: RecurringSeries; rule: RecurringRule | null };

export function RecurringSection({ suggestions, marked, today, collapsed, onOpen }: SectionProps) {
  const [more, setMore] = useState(false);
  const shown = collapsed && !more ? suggestions.slice(0, 3) : suggestions;
  const perMonth = marked.reduce((s, m) => s + (m.series && !m.series.lapsed ? m.series.perMonth : 0), 0);
  return (
    <section className="card rules-section" aria-labelledby="recurring-head" data-testid="recurring-section">
      <header className="rules-section-head">
        <h2 id="recurring-head">
          <RepeatIcon /> Recurring
        </h2>
        <span className="muted">
          {marked.length > 0 ? (
            <>
              {marked.length.toLocaleString("en-US")} marked · <strong className="rec-head-total">≈{formatMoneyShort(perMonth)}/mo</strong>
            </>
          ) : (
            "Bills, subscriptions, memberships"
          )}
        </span>
      </header>

      {suggestions.length > 0 && (
        <>
          <h3 className="rec-subhead">
            Looks recurring <span className="muted">· {suggestions.length}</span>
          </h3>
          <ul className="builder-list" data-testid="recurring-suggestions">
            {shown.map((s) => (
              <li key={s.key}>
                <button type="button" className="builder-group" onClick={() => onOpen({ series: s, rule: null })} data-testid="recurring-suggestion">
                  <span className="builder-group-head">
                    <span className="builder-group-label">{s.label}</span>
                    <span className="builder-group-total outflow">{usual(s)}</span>
                  </span>
                  <span className="builder-group-meta">
                    {CADENCES[s.cadence].label} · {plural(s.txns.length, "charge")} since {formatDate(s.first)}
                  </span>
                  <Strip series={s} today={today} />
                  <span className="builder-match">
                    <span className="builder-arrow" aria-hidden="true">→</span>
                    <span>Mark recurring</span>
                    <span className="muted"> · ≈{formatMoneyShort(s.perMonth)}/mo</span>
                    <span className={`confidence confidence-${confidenceLabel(s.confidence)}`} title="How steady the dates and amounts are">
                      {Math.round(s.confidence * 100)}%
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {collapsed && suggestions.length > 3 && (
            <div className="load-more">
              <button type="button" className="btn-quiet" onClick={() => setMore((m) => !m)}>
                {more ? "Show fewer" : `${suggestions.length - 3} more`}
              </button>
            </div>
          )}
        </>
      )}

      {marked.length > 0 && (
        <>
          <h3 className="rec-subhead">Marked recurring</h3>
          <ul className="builder-list" data-testid="recurring-marked">
            {marked.map(({ rule, series }) => (
              <li key={rule.id}>
                <button
                  type="button"
                  className="builder-group"
                  disabled={!series}
                  onClick={() => series && onOpen({ series, rule })}
                  data-testid="recurring-rule"
                >
                  <span className="builder-group-head">
                    <span className="builder-group-label">{rule.label}</span>
                    <span className="builder-group-total">{series ? `≈${formatMoneyShort(series.perMonth)}/mo` : "—"}</span>
                  </span>
                  <span className="builder-group-meta">
                    When the merchant is “{rule.label}” · {CADENCES[rule.cadence].label.toLowerCase()}
                  </span>
                  <span className="builder-group-tags">
                    <span className="prov prov-recurring">
                      <RepeatIcon /> Recurring {series ? series.txns.length : 0}
                    </span>
                    {series && (series.lapsed ? <span className="prov">No charge since {formatDate(series.last)}</span> : <span className="muted rec-next">Next ≈ {formatDate(series.next)}</span>)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {suggestions.length === 0 && marked.length === 0 && <p className="empty">Nothing looks recurring yet.</p>}
    </section>
  );
}

// --- The sheet ------------------------------------------------------------------------------

interface SheetProps {
  subject: RecurringSubject;
  today: string;
  onClose(): void;
  onSave(cadence: Cadence): void;
  onRemove(): void;
}

export function RecurringSheet({ subject, today, onClose, onSave, onRemove }: SheetProps) {
  const sheet = useRef<HTMLDivElement>(null);
  useSheet(sheet, onClose);
  const { rule } = subject;
  const [cadence, setCadence] = useState<Cadence>(rule?.cadence ?? subject.series.cadence);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // At the cadence picked, what a month of it costs.
  const series = useMemo(
    () => (cadence === subject.series.cadence ? subject.series : (seriesOf(subject.series.key, subject.series.txns, today, cadence) ?? subject.series)),
    [cadence, subject.series, today],
  );
  const recent = [...series.txns].reverse().slice(0, 6);
  // A bar a payment: a rent paid in two is one bar, its whole.
  const bars = series.payments.slice(-12);
  const max = Math.max(...bars.map((p) => p.amount));
  const edited = !rule || cadence !== rule.cadence;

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
        data-testid="recurring-sheet"
      >
        <div className="sheet-handle" aria-hidden="true" />
        <header className="sheet-header">
          <div className="sheet-title-row">
            <h2 id="sheet-title" className="sheet-merchant">
              <span className="sheet-merchant-text">{series.label}</span>
            </h2>
          </div>
          <p className="sheet-sub">
            Marks every charge from this merchant <span className="prov prov-recurring"><RepeatIcon /> Recurring</span>, the past ones and each new
            one as it comes in. The reports show what it costs on average over the range.
          </p>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="sheet-body">
          <section aria-labelledby="rec-cadence-label">
            <h3 className="sheet-section" id="rec-cadence-label">
              How often
            </h3>
            <div className="rec-cadences" role="radiogroup" aria-labelledby="rec-cadence-label">
              {(Object.keys(CADENCES) as Cadence[]).map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={cadence === c}
                  className={`chip${cadence === c ? " selected" : ""}`}
                  onClick={() => setCadence(c)}
                >
                  {CADENCES[c].label}
                </button>
              ))}
            </div>
            <p className="sheet-hint">
              {cadence === subject.series.cadence ? (
                <>
                  Detected from {plural(subject.series.txns.length, "charge")}, {Math.round(subject.series.confidence * 100)}% sure
                </>
              ) : (
                <>Detected as {CADENCES[subject.series.cadence].label.toLowerCase()}</>
              )}
            </p>
          </section>

          <section aria-labelledby="rec-cost-label">
            <h3 className="sheet-section" id="rec-cost-label">
              What it costs
            </h3>
            <div className="rec-stats">
              <div>
                <span className="rec-stat">{usual(series)}</span>
                <span className="muted">{series.varies ? "usual payment, varies" : "each payment"}</span>
              </div>
              <div>
                <span className="rec-stat">≈{formatMoneyShort(series.perMonth)}</span>
                <span className="muted">a month</span>
              </div>
              <div>
                <span className="rec-stat">{series.lapsed ? "—" : formatDate(series.next)}</span>
                <span className="muted">{series.lapsed ? `none since ${formatDate(series.last)}` : "due, about"}</span>
              </div>
            </div>
            <div className="rec-bars" aria-hidden="true">
              {bars.map((p) => (
                <span key={p.txns[0]!.id} className="rec-bar" style={{ height: `${Math.max(8, (p.amount / max) * 100)}%` }} title={`${formatDate(p.date)} ${formatMoney(p.amount)}`} />
              ))}
            </div>
            <div className="rec-bars-axis muted" aria-hidden="true">
              <span>{formatDate(bars[0]!.date)}</span>
              <span>{formatDate(bars.at(-1)!.date)}</span>
            </div>
          </section>

          <section aria-labelledby="rec-charges-label" className="sheet-applied">
            <h3 className="sheet-section" id="rec-charges-label">
              {rule ? "Marked" : "Would mark"} {plural(series.txns.length, "charge")}
            </h3>
            <ul className="sheet-txns">
              {recent.map((x) => (
                <li key={x.id}>
                  <span className="sheet-txn-main">
                    <span className="mono">{x.description}</span>
                    <span className="muted">
                      {formatDate(x.date)}
                      {x.accountName ? ` · ${x.accountName}` : ""}
                    </span>
                  </span>
                  <Amount value={x.amount} />
                </li>
              ))}
            </ul>
            {series.txns.length > recent.length && <p className="sheet-note">and {plural(series.txns.length - recent.length, "earlier one")}</p>}
          </section>
        </div>

        <footer className="sheet-footer">
          <div className="rule-preview" aria-live="polite">
            {rule ? (
              <span className="muted">When the merchant is “{rule.label}”</span>
            ) : (
              <span>
                Marks <strong>{series.txns.length}</strong> charges already in, and the next ones
              </span>
            )}
          </div>
          <button type="button" className="btn-primary" disabled={!edited} onClick={() => onSave(cadence)} data-testid="recurring-save">
            {rule ? (edited ? "Save" : "No changes") : "Mark recurring"}
          </button>
          {rule && (
            <button type="button" className="btn-quiet btn-danger" onClick={() => (confirmRemove ? onRemove() : setConfirmRemove(true))}>
              {confirmRemove ? "Tap again to stop marking it" : "Not recurring"}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

// --- The reports' card -----------------------------------------------------------------------

interface CardProps {
  items: RecurringSpend[];
  /** Everything the selection spent, for the share that is recurring. */
  spent: number;
  scope: string;
  onPick(item: RecurringSpend): void;
}

const COLLAPSED = 5;

/** Under the chart: what the marked recurring charges in the selection cost on average. */
export function RecurringCard({ items, spent, scope, onPick }: CardProps) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  const perMonth = items.reduce((s, i) => s + i.perMonth, 0);
  const total = items.reduce((s, i) => s + i.total, 0);
  const share = spent > 0 ? Math.round((total / spent) * 100) : 0;
  const shown = all ? items : items.slice(0, COLLAPSED);
  return (
    <section className="card rec-card" aria-labelledby="rec-card-head" data-testid="recurring-card">
      <header className="rec-card-head">
        <div>
          <h2 id="rec-card-head">
            <RepeatIcon /> Recurring
          </h2>
          <span className="muted rec-card-scope">{scope}</span>
        </div>
        <div className="rec-card-total">
          <strong>{formatMoneyShort(perMonth)}</strong>
          <span className="muted">avg / month</span>
        </div>
      </header>
      <div className="rec-share" aria-label={`${share}% of spending is recurring`}>
        <div className="rec-share-bar">
          <span style={{ width: `${Math.min(100, share)}%` }} />
        </div>
        <span className="muted">
          {formatMoneyShort(total)} of {formatMoneyShort(spent)} spent · <strong>{share}%</strong>
        </span>
      </div>
      <ul className="ranked rec-list">
        {shown.map((i) => (
          <li key={i.rule.id}>
            <button type="button" className="rec-row" onClick={() => onPick(i)} data-testid="recurring-row">
              <span className="rec-row-main">
                <span className="ranked-label">{i.label}</span>
                <span className="muted rec-row-meta">
                  {CADENCES[i.rule.cadence].label} ·{" "}
                  {i.count > 0 ? `${plural(i.count, "payment")} · avg ${formatMoney(i.perCharge)}` : `none in range · usually ${formatMoney(i.perCharge)}`}
                </span>
              </span>
              <span className="rec-row-value">
                <span className="ranked-value">{formatMoney(i.perMonth)}</span>
                <span className="muted">/mo</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {items.length > COLLAPSED && (
        <button type="button" className="btn-quiet show-all" onClick={() => setAll((a) => !a)}>
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      )}
    </section>
  );
}
