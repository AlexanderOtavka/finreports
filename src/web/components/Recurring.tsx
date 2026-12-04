import { useMemo, useRef, useState } from "react";
import type { TxnDto } from "../../shared/api.js";
import { formatDate, formatMoney, formatMoneyShort } from "../format.js";
import {
  AMOUNT_BAND,
  CADENCES,
  dueAfter,
  guessCadence,
  isCharge,
  markedBy,
  seriesOf,
  type Cadence,
  type CheckIn,
  type RecurringRule,
  type RecurringSeries,
  type RecurringSettings,
  type RecurringSpend,
} from "../recurring.js";
import { Amount, confidenceLabel } from "./builder-parts.js";
import { useSheet } from "./sheet.js";

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const CADENCE_KEYS = Object.keys(CADENCES) as Cadence[];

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

/** The usual charge: "$17.99", or "~$112" for one that moves around. */
const usual = (s: RecurringSeries) => (s.varies ? `~${formatMoneyShort(s.typical)}` : formatMoney(s.typical));

/** The charges due after the last one, up to `today`, that never came. */
function missed(series: RecurringSeries, today: string): string[] {
  const out: string[] = [];
  for (let n = 1, due = series.next; due < today && n <= 12; due = dueAfter(series.last, series.cadence, ++n)) out.push(due);
  return out;
}

/**
 * The last twelve months as a strip, a tick for every charge: steady ticks are a bill, gaps
 * and clumps are not. `misses`: charges that were due and never came, drawn dashed.
 */
function Strip({ series, today, misses = [] }: { series: RecurringSeries; today: string; misses?: string[] }) {
  const end = Date.parse(`${today}T00:00:00Z`);
  const start = end - 365 * 86_400_000;
  const x = (iso: string) => ((Date.parse(`${iso}T00:00:00Z`) - start) / (end - start)) * 100;
  const max = Math.max(...series.txns.map((t) => -t.amount));
  const since = new Date(start).toISOString().slice(0, 10);
  return (
    <svg className="rec-strip" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <line x1="0" x2="100" y1="11.5" y2="11.5" className="rec-strip-base" />
      {series.txns
        .filter((t) => t.date >= since)
        .map((t) => {
          const h = 3 + (series.varies ? (-t.amount / max) * 8 : 8);
          return <rect key={t.id} x={x(t.date) - 0.5} y={11.5 - h} width="1" height={h} rx="0.5" className="rec-strip-tick" />;
        })}
      {misses
        .filter((d) => d >= since)
        .map((d) => (
          <rect key={d} x={x(d) - 0.5} y="0.5" width="1" height="11" rx="0.5" className="rec-strip-miss" />
        ))}
    </svg>
  );
}

// --- Check-ins: a question and its answers, a tap each -------------------------------------

export type CheckAnswer = "yes" | "no" | "other";

const KIND_LABEL: Record<CheckIn["kind"], string> = { overdue: "Overdue", renamed: "Renamed?", restarted: "Charged again", maybe: "Maybe" };

/** One check-in, as a question with its answers. */
function CheckInItem({ check, today, onAnswer }: { check: CheckIn; today: string; onAnswer(check: CheckIn, answer: CheckAnswer): void }) {
  const answer = (a: CheckAnswer) => () => onAnswer(check, a);
  const button = (label: string, a: CheckAnswer, go = false) => (
    <button type="button" className={`chip${go ? " check-go" : ""}`} onClick={answer(a)} data-testid={`check-${a}`}>
      {label}
    </button>
  );
  const head = (label: string, amount: string) => (
    <div className="check-head">
      <span className="check-title">
        <span className={`check-kind check-kind-${check.kind}`}>{KIND_LABEL[check.kind]}</span>
        {label}
      </span>
      <span className="outflow">{amount}</span>
    </div>
  );
  switch (check.kind) {
    case "overdue":
      return (
        <>
          {head(check.rule.label, usual(check.series))}
          <p className="check-q">
            No charge since <strong>{formatDate(check.series.last)}</strong>; one was due {formatDate(check.series.next)}. Stopped?
          </p>
          <Strip series={check.series} today={today} misses={missed(check.series, today)} />
          <div className="check-actions">
            {button(`Ended ${formatDate(check.series.last)}`, "yes", true)}
            {button("Still going", "no")}
          </div>
        </>
      );
    case "renamed":
      return (
        <>
          {head(check.rule.label, usual(check.series))}
          <p className="check-q">
            Stopped {formatDate(check.series.last)}, and <strong>{check.to.label}</strong> started {formatDate(check.to.first)} at {usual(check.to)}. Same bill?
          </p>
          <div className="check-actions">
            {button("Same bill", "yes", true)}
            {button("No", "no")}
          </div>
        </>
      );
    case "restarted":
      return (
        <>
          {head(check.rule.label, formatMoney(-check.charge.amount))}
          <p className="check-q">
            Ended {formatDate(check.rule.endedOn!)}, and charged again <strong>{formatDate(check.charge.date)}</strong>. Started again?
          </p>
          <div className="check-actions">
            {button("Started again", "yes", true)}
            {button("No, a one-off", "no")}
          </div>
        </>
      );
    case "maybe": {
      const gaps = check.series.txns.slice(1).map((t, i) => Math.round((Date.parse(t.date) - Date.parse(check.series.txns[i]!.date)) / 86_400_000));
      return (
        <>
          {head(check.series.label, usual(check.series))}
          <p className="check-q">
            {plural(check.series.txns.length, "charge")} since {formatDate(check.series.first)}, every {Math.min(...gaps)}–{Math.max(...gaps)} days. Recurring?
          </p>
          <Strip series={check.series} today={today} />
          <div className="check-actions">
            {button(`Yes, ${CADENCES[check.series.cadence].label.toLowerCase()}`, "yes", true)}
            {button("Other…", "other")}
            {button("No", "no")}
          </div>
        </>
      );
    }
  }
}

export function CheckInList({ checks, today, onAnswer }: { checks: CheckIn[]; today: string; onAnswer(check: CheckIn, answer: CheckAnswer): void }) {
  return (
    <ul className="check-list" data-testid="recurring-checks">
      {checks.map((c) => (
        <li key={c.id} data-testid="recurring-check" data-kind={c.kind}>
          <CheckInItem check={c} today={today} onAnswer={onAnswer} />
        </li>
      ))}
    </ul>
  );
}

// --- The Rules tab's section ---------------------------------------------------------------

/** `series`: the charges it marks; `all`: every charge from its merchants, for its sheet. */
export type MarkedRule = { rule: RecurringRule; series: RecurringSeries | null; all: RecurringSeries | null };

interface SectionProps {
  suggestions: RecurringSeries[];
  marked: MarkedRule[];
  checks: CheckIn[];
  today: string;
  /** "All" shows a few suggestions; the Recurring filter shows them all. */
  collapsed: boolean;
  onOpen(rule: RecurringRule | null, series: RecurringSeries): void;
  onAnswer(check: CheckIn, answer: CheckAnswer): void;
  onAdd(): void;
}

function MarkedRow({ rule, series, all, onOpen }: MarkedRule & { onOpen(rule: RecurringRule, series: RecurringSeries): void }) {
  const ended = Boolean(rule.endedOn);
  return (
    <li className={ended ? "rec-ended" : undefined}>
      <button type="button" className="builder-group" disabled={!all} onClick={() => all && onOpen(rule, all)} data-testid="recurring-rule">
        <span className="builder-group-head">
          <span className="builder-group-label">{rule.label}</span>
          <span className="builder-group-total">{series ? `≈${formatMoneyShort(series.perMonth)}/mo` : "—"}</span>
        </span>
        <span className="builder-group-meta">
          {ended && series ? (
            <>
              {CADENCES[rule.cadence].label} · {formatDate(series.first)} – {formatDate(rule.endedOn!)}
            </>
          ) : (
            <>
              When the merchant is “{rule.label}”{rule.aliases?.length ? ` or ${plural(rule.aliases.length, "other name")}` : ""} · {CADENCES[rule.cadence].label.toLowerCase()}
              {rule.amount ? ` · about ${formatMoneyShort(rule.amount)}` : ""}
            </>
          )}
        </span>
        <span className="builder-group-tags">
          <span className="prov prov-recurring">
            <RepeatIcon /> Recurring {series ? series.txns.length : 0}
          </span>
          {rule.manual && <span className="prov prov-you">Set by you</span>}
          {ended ? (
            <span className="prov">Ended {formatDate(rule.endedOn!)}</span>
          ) : (
            series && (series.lapsed ? <span className="prov">No charge since {formatDate(series.last)}</span> : <span className="muted rec-next">Next ≈ {formatDate(series.next)}</span>)
          )}
        </span>
      </button>
    </li>
  );
}

export function RecurringSection({ suggestions, marked, checks, today, collapsed, onOpen, onAnswer, onAdd }: SectionProps) {
  const [more, setMore] = useState(false);
  const shown = collapsed && !more ? suggestions.slice(0, 3) : suggestions;
  const going = marked.filter((m) => !m.rule.endedOn);
  const ended = marked.filter((m) => m.rule.endedOn);
  const perMonth = going.reduce((s, m) => s + (m.series && !m.series.lapsed ? m.series.perMonth : 0), 0);
  return (
    <section className="card rules-section" aria-labelledby="recurring-head" data-testid="recurring-section">
      <header className="rules-section-head">
        <h2 id="recurring-head">
          <RepeatIcon /> Recurring
        </h2>
        <span className="rules-head-end">
          <span className="muted">
            {going.length > 0 ? (
              <>
                {going.length.toLocaleString("en-US")} marked · <strong className="rec-head-total">≈{formatMoneyShort(perMonth)}/mo</strong>
              </>
            ) : (
              "Bills, subscriptions, memberships"
            )}
          </span>
          <button type="button" className="link-button rec-add" onClick={onAdd} data-testid="recurring-add">
            + Add
          </button>
        </span>
      </header>

      {checks.length > 0 && (
        <>
          <h3 className="rec-subhead">
            To check <span className="muted">· {checks.length}</span>
          </h3>
          <CheckInList checks={checks} today={today} onAnswer={onAnswer} />
        </>
      )}

      {suggestions.length > 0 && (
        <>
          <h3 className="rec-subhead">
            Looks recurring <span className="muted">· {suggestions.length}</span>
          </h3>
          <ul className="builder-list" data-testid="recurring-suggestions">
            {shown.map((s) => (
              <li key={s.key}>
                <button type="button" className="builder-group" onClick={() => onOpen(null, s)} data-testid="recurring-suggestion">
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

      {going.length > 0 && (
        <>
          <h3 className="rec-subhead">Marked recurring</h3>
          <ul className="builder-list" data-testid="recurring-marked">
            {going.map((m) => (
              <MarkedRow key={m.rule.id} {...m} onOpen={onOpen} />
            ))}
          </ul>
        </>
      )}

      {ended.length > 0 && (
        <>
          <h3 className="rec-subhead">
            Ended <span className="muted">· {ended.length}</span>
          </h3>
          <ul className="builder-list" data-testid="recurring-ended">
            {ended.map((m) => (
              <MarkedRow key={m.rule.id} {...m} onOpen={onOpen} />
            ))}
          </ul>
        </>
      )}

      {suggestions.length === 0 && marked.length === 0 && checks.length === 0 && <p className="empty">Nothing looks recurring yet.</p>}
    </section>
  );
}

// --- Adding one by hand ---------------------------------------------------------------------

interface AddProps {
  txns: readonly TxnDto[];
  /** Merchant keys already marked: not offered. */
  marked: ReadonlyMap<string, RecurringRule>;
  today: string;
  onClose(): void;
  onPick(series: RecurringSeries): void;
}

/** Every merchant charged, for a bill the detector missed: the most charged first. */
export function AddRecurringSheet({ txns, marked, today, onClose, onPick }: AddProps) {
  const sheet = useRef<HTMLDivElement>(null);
  useSheet(sheet, onClose);
  const [query, setQuery] = useState("");
  const merchants = useMemo(() => {
    const byKey = new Map<string, TxnDto[]>();
    for (const t of txns) if (isCharge(t) && !marked.has(t.merchantKey)) (byKey.get(t.merchantKey) ?? byKey.set(t.merchantKey, []).get(t.merchantKey)!).push(t);
    return [...byKey]
      .map(([key, charges]) => seriesOf(key, charges, today, guessCadence(charges))!)
      .sort((a, b) => b.txns.length - a.txns.length || b.typical - a.typical);
  }, [txns, marked, today]);
  const q = query.trim().toLowerCase();
  // Names that start with it first, then a word that does, then the rest; the most charged first in each.
  const rank = (label: string) => {
    const l = label.toLowerCase();
    return l.startsWith(q) ? 0 : l.split(/[^a-z0-9]+/).some((w) => w.startsWith(q)) ? 1 : 2;
  };
  const shown = (
    q
      ? merchants
          .filter((m) => m.label.toLowerCase().includes(q) || m.key.includes(q))
          .map((m) => ({ m, r: rank(m.label) }))
          .sort((a, b) => a.r - b.r)
          .map(({ m }) => m)
      : merchants
  ).slice(0, 8);
  return (
    <div className="sheet-backdrop" onClick={onClose} data-testid="sheet-backdrop">
      <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title" ref={sheet} tabIndex={-1} onClick={(e) => e.stopPropagation()} data-testid="recurring-add-sheet">
        <div className="sheet-handle" aria-hidden="true" />
        <header className="sheet-header">
          <div className="sheet-title-row">
            <h2 id="sheet-title">Add a recurring charge</h2>
          </div>
          <p className="sheet-sub">For a bill the app didn't spot: too few charges, or too uneven.</p>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="sheet-body">
          <h3 className="sheet-section">Merchant</h3>
          <input
            className="search sheet-input"
            type="search"
            placeholder="Search merchants"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
            data-testid="recurring-add-search"
          />
          {shown.length === 0 ? (
            <p className="sheet-note">No charges from a merchant like “{query}”.</p>
          ) : (
            <ul className="rec-picks">
              {shown.map((s) => {
                const dates = s.txns.map((t) => t.date);
                const gaps = dates.slice(1).map((d, i) => Math.round((Date.parse(d) - Date.parse(dates[i]!)) / 86_400_000));
                return (
                  <li key={s.key}>
                    <button type="button" className="rec-pick" onClick={() => onPick(s)} data-testid="recurring-add-pick">
                      <span className="rec-pick-main">
                        <strong>{s.label}</strong>
                        <span className="muted">
                          {s.txns.length === 1
                            ? `1 charge · ${formatDate(s.first)}`
                            : `${plural(s.txns.length, "charge")} since ${formatDate(s.first)}${gaps.length > 1 ? ` · every ${Math.min(...gaps)}–${Math.max(...gaps)} days` : ""}`}
                        </span>
                        <Strip series={s} today={today} />
                      </span>
                      <span className="outflow">{usual(s)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

// --- The sheet ------------------------------------------------------------------------------

/** A merchant to mark, or a rule to change. `series`: all its charges, whatever the rule's end and amount. */
export type RecurringSubject = { series: RecurringSeries; rule: RecurringRule | null; manual?: boolean };

interface SheetProps {
  subject: RecurringSubject;
  today: string;
  onClose(): void;
  onSave(settings: RecurringSettings): void;
  onRemove(): void;
}

/** Twelve months to `today`: for each, whether the bill charged, was due and didn't, or had ended. */
function months(series: RecurringSeries, settings: RecurringSettings, today: string) {
  const [y, m] = today.split("-").map(Number) as [number, number];
  const list = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 12 + i, 1));
    return d.toISOString().slice(0, 7);
  });
  const charged = new Map<string, "hit" | "off">();
  for (const t of series.txns) {
    const month = t.date.slice(0, 7);
    if (markedBy(settings, t)) charged.set(month, "hit");
    else if (!charged.has(month)) charged.set(month, "off");
  }
  // When a charge was due, at the cadence, from the first one to the end (or today).
  const due = new Set<string>();
  const until = settings.endedOn ?? today;
  for (let n = 1, d = dueAfter(series.first, settings.cadence); d <= until && n < 400; d = dueAfter(series.first, settings.cadence, ++n)) due.add(d.slice(0, 7));
  return list.map((month) => {
    const state =
      charged.get(month) === "hit"
        ? "hit"
        : charged.get(month) === "off"
          ? "off"
          : settings.endedOn && month > settings.endedOn.slice(0, 7)
            ? "ended"
            : due.has(month) && `${month}-31` > series.first && `${month}-01` <= today
              ? "miss"
              : "none";
    return { month, state };
  });
}

const LEGEND = { hit: "Charged", miss: "Due, none came", off: "Not marked", ended: "After it ended" } as const;
const STATE_LABEL = { hit: "charged", miss: "due, no charge", off: "a charge it doesn't mark", ended: "after it ended", none: "nothing due" } as const;

export function RecurringSheet({ subject, today, onClose, onSave, onRemove }: SheetProps) {
  const sheet = useRef<HTMLDivElement>(null);
  useSheet(sheet, onClose);
  const { rule, series: all } = subject;
  const [cadence, setCadence] = useState<Cadence>(rule?.cadence ?? all.cadence);
  const [endedOn, setEndedOn] = useState<string | null>(rule?.endedOn ?? null);
  const [amount, setAmount] = useState<number | null>(rule?.amount ?? null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const settings: RecurringSettings = { cadence, endedOn, amount };
  // What it marks, with the settings picked: its charges, and what a month of them costs.
  const series = useMemo(
    () => seriesOf(all.key, all.txns.filter((t) => markedBy({ endedOn, amount }, t)), today, cadence),
    [all, today, cadence, endedOn, amount],
  );
  const shown = series ? { ...series, label: rule?.label ?? all.label } : null;
  const recent = shown ? [...shown.txns].reverse().slice(0, 6) : [];
  const max = Math.max(...all.txns.map((t) => -t.amount));
  const bars = shown?.txns.slice(-12) ?? [];
  const left = all.txns.length - (shown?.txns.length ?? 0);
  const outOfBand = amount ? all.txns.filter((t) => !markedBy({ amount }, t)).length : 0;
  const edited = !rule || cadence !== rule.cadence || endedOn !== (rule.endedOn ?? null) || amount !== (rule.amount ?? null);
  const dates = [...new Set(all.txns.map((t) => t.date))].reverse();
  const band = rule?.amount ?? all.typical;
  const cal = months(all, settings, today);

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
              <span className="sheet-merchant-text">{rule?.label ?? all.label}</span>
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
          <section aria-labelledby="rec-months-label">
            <h3 className="sheet-section" id="rec-months-label">
              Month by month
            </h3>
            <ol className="rec-months" data-testid="recurring-months">
              {cal.map(({ month, state }) => (
                <li key={month} title={`${month}: ${STATE_LABEL[state as keyof typeof STATE_LABEL]}`} data-state={state}>
                  <i className={`rec-dot rec-dot-${state}`} />
                  {new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-US", { month: "narrow", timeZone: "UTC" })}
                </li>
              ))}
            </ol>
            <p className="rec-legend muted">
              {(["hit", "miss", "off", "ended"] as const)
                .filter((state) => cal.some((c) => c.state === state))
                .map((state) => (
                  <span key={state}>
                    <i className={`rec-dot rec-dot-${state}`} /> {LEGEND[state]}
                  </span>
                ))}
            </p>
          </section>

          <section aria-labelledby="rec-cadence-label">
            <h3 className="sheet-section" id="rec-cadence-label">
              How often
            </h3>
            <div className="rec-cadences" role="radiogroup" aria-labelledby="rec-cadence-label">
              {CADENCE_KEYS.map((c) => (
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
              {subject.manual || all.confidence < 0.6 ? (
                <>The dates don't have to line up: every charge is marked. The cadence sets what a month costs, and when one is due.</>
              ) : cadence === all.cadence ? (
                <>
                  Detected from {plural(all.txns.length, "charge")}, {Math.round(all.confidence * 100)}% sure
                </>
              ) : (
                <>Detected as {CADENCES[all.cadence].label.toLowerCase()}</>
              )}
            </p>
          </section>

          <section aria-labelledby="rec-runs-label">
            <h3 className="sheet-section" id="rec-runs-label">
              Runs
            </h3>
            <div className="range-bar rec-seg" role="radiogroup" aria-labelledby="rec-runs-label">
              <button type="button" role="radio" aria-checked={!endedOn} className={`chip${!endedOn ? " selected" : ""}`} onClick={() => setEndedOn(null)}>
                Still going
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={Boolean(endedOn)}
                className={`chip${endedOn ? " selected" : ""}`}
                onClick={() => setEndedOn(endedOn ?? all.last)}
                data-testid="recurring-ended"
              >
                Ended
              </button>
            </div>
            {endedOn ? (
              <>
                <label className="rec-field">
                  <span>Last charge</span>
                  <select value={endedOn} onChange={(e) => setEndedOn(e.target.value)} data-testid="recurring-ended-on">
                    {dates.map((d) => (
                      <option key={d} value={d}>
                        {formatDate(d)}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="sheet-hint">
                  Expects nothing after it: the reports stop counting it{left > 0 && !amount ? `, and ${plural(left, "later charge")} aren't marked` : ""}. A new charge asks whether it started again.
                </p>
              </>
            ) : (
              shown?.lapsed && <p className="sheet-hint">No charge since {formatDate(shown.last)}. Ended?</p>
            )}
          </section>

          <section aria-labelledby="rec-amount-label">
            <h3 className="sheet-section" id="rec-amount-label">
              Amount
            </h3>
            <div className="range-bar rec-seg" role="radiogroup" aria-labelledby="rec-amount-label">
              <button type="button" role="radio" aria-checked={!amount} className={`chip${!amount ? " selected" : ""}`} onClick={() => setAmount(null)}>
                Any amount
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={Boolean(amount)}
                className={`chip${amount ? " selected" : ""}`}
                onClick={() => setAmount(band)}
                data-testid="recurring-amount"
              >
                About {formatMoneyShort(band)}
              </button>
            </div>
            <p className="sheet-hint">
              {amount
                ? outOfBand > 0
                  ? `Leaves out ${plural(outOfBand, "charge")} more than ${Math.round(AMOUNT_BAND * 100)}% away from ${formatMoneyShort(amount)}.`
                  : `Every charge so far is within ${Math.round(AMOUNT_BAND * 100)}% of ${formatMoneyShort(amount)}.`
                : "For a merchant that also sells one-offs, mark only charges near the usual one."}
            </p>
          </section>

          {shown && (
            <section aria-labelledby="rec-cost-label">
              <h3 className="sheet-section" id="rec-cost-label">
                What it costs
              </h3>
              <div className="rec-stats">
                <div>
                  <span className="rec-stat">{usual(shown)}</span>
                  <span className="muted">{shown.varies ? "usual charge, varies" : "each charge"}</span>
                </div>
                <div>
                  <span className="rec-stat">≈{formatMoneyShort(shown.perMonth)}</span>
                  <span className="muted">a month</span>
                </div>
                <div>
                  <span className="rec-stat">{endedOn || shown.lapsed ? "—" : formatDate(shown.next)}</span>
                  <span className="muted">{endedOn ? `ended ${formatDate(endedOn)}` : shown.lapsed ? `none since ${formatDate(shown.last)}` : "due, about"}</span>
                </div>
              </div>
              <div className="rec-bars" aria-hidden="true">
                {bars.map((t) => (
                  <span key={t.id} className="rec-bar" style={{ height: `${Math.max(8, (-t.amount / max) * 100)}%` }} title={`${formatDate(t.date)} ${formatMoney(-t.amount)}`} />
                ))}
              </div>
              <div className="rec-bars-axis muted" aria-hidden="true">
                <span>{formatDate(bars[0]!.date)}</span>
                <span>{formatDate(bars.at(-1)!.date)}</span>
              </div>
            </section>
          )}

          <section aria-labelledby="rec-charges-label" className="sheet-applied">
            <h3 className="sheet-section" id="rec-charges-label">
              {rule ? "Marks" : "Would mark"} {plural(shown?.txns.length ?? 0, "charge")}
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
            {shown && shown.txns.length > recent.length && <p className="sheet-note">and {plural(shown.txns.length - recent.length, "earlier one")}</p>}
          </section>
        </div>

        <footer className="sheet-footer">
          <div className="rule-preview" aria-live="polite">
            {rule ? (
              <span className="muted">
                {rule.label} · {CADENCES[cadence].label.toLowerCase()}
                {endedOn && shown ? ` · ${formatDate(shown.first)} – ${formatDate(endedOn)}` : ""} · <strong>{shown?.txns.length ?? 0}</strong> charges
              </span>
            ) : (
              <span>
                Marks <strong>{shown?.txns.length ?? 0}</strong> charges already in{endedOn ? "" : ", and the next ones"}
              </span>
            )}
          </div>
          <button type="button" className="btn-primary" disabled={!edited || !shown} onClick={() => onSave(settings)} data-testid="recurring-save">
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

/** Where a recurring sheet starts: the merchant picker, or a merchant or rule. */
export type RecurringStart = { kind: "add" } | ({ kind: "edit" } & RecurringSubject);

interface FlowProps {
  start: RecurringStart;
  txns: readonly TxnDto[];
  marked: ReadonlyMap<string, RecurringRule>;
  today: string;
  onClose(): void;
  onSave(series: RecurringSeries, settings: RecurringSettings, manual: boolean): void;
  onRemove(rule: RecurringRule): void;
}

/** The picker, then the sheet for the merchant picked; or the sheet alone. */
export function RecurringFlow({ start, txns, marked, today, onClose, onSave, onRemove }: FlowProps) {
  const [subject, setSubject] = useState<RecurringSubject | null>(start.kind === "edit" ? start : null);
  if (!subject) return <AddRecurringSheet txns={txns} marked={marked} today={today} onClose={onClose} onPick={(series) => setSubject({ series, rule: null, manual: true })} />;
  return (
    <RecurringSheet
      key={subject.series.key}
      subject={subject}
      today={today}
      onClose={onClose}
      onSave={(settings) => onSave(subject.series, settings, Boolean(subject.manual ?? subject.rule?.manual))}
      onRemove={() => subject.rule && onRemove(subject.rule)}
    />
  );
}

// --- In a transaction's sheet ---------------------------------------------------------------

interface ToggleProps {
  /** The rule marking the transaction's merchant, if one does. */
  rule: RecurringRule | null;
  /** The merchant's charges. */
  charges: readonly TxnDto[];
  merchantKey: string;
  label: string;
  today: string;
  /** On, with a cadence: what the sheet saves; null: not recurring. */
  value: Cadence | null;
  onChange(value: Cadence | null): void;
}

/** "Recurring", and how often: mark the merchant from any of its charges. */
export function RecurringToggle({ rule, charges, merchantKey, label, today, value, onChange }: ToggleProps) {
  const detected = useMemo(() => seriesOf(merchantKey, [...charges], today), [merchantKey, charges, today]);
  const guess = rule?.cadence ?? detected?.cadence ?? guessCadence(charges);
  const series = useMemo(() => (value ? seriesOf(merchantKey, charges.filter((t) => !rule || markedBy(rule, t)), today, value) : null), [value, merchantKey, charges, rule, today]);
  const count = new Set(charges.map((t) => t.date)).size;
  return (
    <section aria-labelledby="sheet-recurring-label" className="sheet-recurring">
      <label className="toggle-row">
        <span className="toggle-text">
          <span className="sheet-section" id="sheet-recurring-label">
            <span className="rec-toggle-icon">
              <RepeatIcon />
            </span>
            Recurring
          </span>
          <span className="sheet-hint">
            {rule
              ? `Marked ${CADENCES[rule.cadence].label.toLowerCase()}${rule.manual ? ", by you" : ""}`
              : detected
                ? `Looks ${CADENCES[detected.cadence].label.toLowerCase()}, from ${plural(count, "charge")}`
                : count < 3
                  ? `Only ${plural(count, "charge")} so far: too few to spot on its own`
                  : "Its charges come too unevenly to spot on their own"}
          </span>
        </span>
        <input type="checkbox" role="switch" className="switch" checked={value !== null} onChange={(e) => onChange(e.target.checked ? guess : null)} data-testid="recurring-toggle" />
      </label>
      {value && (
        <>
          <div className="rec-cadences" role="radiogroup" aria-label="How often">
            {CADENCE_KEYS.map((c) => (
              <button key={c} type="button" role="radio" aria-checked={value === c} className={`chip${value === c ? " selected" : ""}`} onClick={() => onChange(c)}>
                {CADENCES[c].label}
              </button>
            ))}
          </div>
          {series && (
            <p className="rec-callout">
              Marks <strong>every {label} charge</strong>, this one and each new one. <strong>≈{formatMoneyShort(series.perMonth)}/mo</strong>
              {rule?.endedOn ? (
                <> · ended {formatDate(rule.endedOn)}</>
              ) : (
                <>
                  {" "}
                  · next due ≈ <strong>{formatDate(series.next)}</strong>
                </>
              )}
            </p>
          )}
        </>
      )}
    </section>
  );
}

// --- The reports' card -----------------------------------------------------------------------

interface CardProps {
  items: RecurringSpend[];
  /** Everything the selection spent, for the share that is recurring. */
  spent: number;
  scope: string;
  /** Questions about the marked charges: one that is overdue, one that charged again. */
  checks: CheckIn[];
  today: string;
  onPick(item: RecurringSpend): void;
  onAnswer(check: CheckIn, answer: CheckAnswer): void;
  onAdd(): void;
}

const COLLAPSED = 5;

/** Under the chart: what the marked recurring charges in the selection cost on average. */
export function RecurringCard({ items, spent, scope, checks, today, onPick, onAnswer, onAdd }: CardProps) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  const perMonth = items.reduce((s, i) => s + i.perMonth, 0);
  const total = items.reduce((s, i) => s + i.total, 0);
  const share = spent > 0 ? Math.round((total / spent) * 100) : 0;
  const shown = all ? items : items.slice(0, COLLAPSED);
  // About the charges in the card only, one at a time: the Rules tab has the rest.
  const ids = new Set(items.map((i) => i.rule.id));
  const ask = checks.find((c) => c.kind !== "maybe" && ids.has(c.rule.id));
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
      {ask && (
        <div className="rec-card-check">
          <CheckInList checks={[ask]} today={today} onAnswer={onAnswer} />
        </div>
      )}
      <ul className="ranked rec-list">
        {shown.map((i) => (
          <li key={i.rule.id}>
            <button type="button" className="rec-row" onClick={() => onPick(i)} data-testid="recurring-row">
              <span className="rec-row-main">
                <span className="ranked-label">{i.label}</span>
                <span className="muted rec-row-meta">
                  {CADENCES[i.rule.cadence].label} ·{" "}
                  {i.count > 0 ? `${plural(i.count, "charge")} · avg ${formatMoney(i.perCharge)}` : `none in range · usually ${formatMoney(i.perCharge)}`}
                  {i.rule.endedOn ? ` · ended ${formatDate(i.rule.endedOn)}` : ""}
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
      <div className="rec-card-foot">
        <span className="muted">A bill missing?</span>
        <button type="button" className="link-button" onClick={onAdd} data-testid="recurring-card-add">
          + Add
        </button>
      </div>
    </section>
  );
}
