import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { OTHER_KEY } from "../reports/category-drilldown.js";
import { findReport, REPORTS } from "../reports/index.js";
import { inScope, projection, runReport, selection, toReportTxn } from "../reports/run.js";
import type { ReportTxn } from "../reports/types.js";
import type { RangePreset } from "../reports/types.js";
import type { AccountDto, CategoryDto, RecategorizeRequest, TxnDto, UiContext } from "../shared/api.js";
import { withGift } from "../shared/gift.js";
import { merchantKey } from "../shared/merchant.js";
import { ruleDefinitionSchema, type RuleDefinition } from "../shared/rules.js";
import { api, ApiError, isOffline, login, type NewCategory, type ReportQuery } from "./api.js";
import { CategoryTree } from "./categories.js";
import { AccountFilter } from "./components/AccountFilter.js";
import { DateInput } from "./components/DateInput.js";
import { Chart } from "./components/Chart.js";
import { TxnSheet } from "./components/TxnSheet.js";
import { SearchBox, SearchStatus } from "./components/SearchBox.js";
import { Hl, SearchIcon } from "./components/search-parts.js";
import { RulesBuilder } from "./components/RulesBuilder.js";
import { RecurringCard, RecurringFlow, type CheckAnswer, type RecurringStart } from "./components/Recurring.js";
import { TabIcon } from "./components/TabIcon.js";
import { CategoryActions, type CategoryActionsValue } from "./components/sheet-parts.js";
import {
  chargesOf,
  checkIns,
  detectRecurring,
  marks,
  recurringSpend,
  ruleIndex,
  seriesForRule,
  seriesOf,
  snoozeUntil,
  stillDueThisMonth,
  SUGGEST_AT,
  useCheckAnswers,
  useRecurringRules,
  CADENCES,
  isCharge,
  type CheckIn,
  type RecurringRule,
  type RecurringSeries,
  type RecurringSettings,
} from "./recurring.js";
import { TxnList } from "./components/TxnList.js";
import { applyRule, fillGroups, upsertRule, useLedger, type Change, type LedgerState } from "./ledger.js";
import { useDismiss } from "./dismiss.js";
import { formatDate, formatMoneyShort, formatRange, formatRangeShort, dataAsOf, formatSyncTime, isPreset, presetRange, rangeAsOf, RANGE_LABELS, RANGE_NAMES, RANGE_TITLES } from "./format.js";
import { clearSnapshot, loadSnapshot, saveSnapshot, type Snapshot } from "./store.js";
import { useUpdateReady } from "./sw-client.js";
import { ruleTitle } from "./rules-text.js";
import { chartTheme, useDarkMode, useMediaQuery } from "./theme.js";
import { parseQuery, TxnSearch } from "./search.js";

// ---------------------------------------------------------------------------------------
// URL state: the report, range and drill path live in the query string, so reload, share and
// the back button (one step up the drill-down) all work. A preset range is kept as its name
// (`range=30d`), so the link still means "the last 30 days" tomorrow; only a custom range is
// kept as dates (`from`, `to`).
//
// The rules builder is a tab like the reports (`r=rules-builder`), with no range or drill path.
//
// The account filter (`accounts=a,b`, absent for all) is read from the URL only when the page
// loads: from then on it sticks, through report tabs, links between reports, and the back
// button, until it is changed with the filter itself.
//
// The search (`q=coffee+>5`, the syntax of `search.ts`) narrows the chart and the list
// together. Like the account filter it sticks, through tabs, ranges, drills, links between
// reports and the back button, until it is cleared; unlike it, it is kept in the URL as it is
// typed, and an empty one is not kept at all.

interface ViewState extends ReportQuery {
  /** The preset the dates come from, or null for a custom range. */
  range: RangePreset | null;
  /** The search's text; "" while its box is open and empty, null while it is closed. */
  q: string | null;
}

const presetView = (range: RangePreset) => ({ range, ...presetRange(range) });

/** The rules builder's place among the report tabs. */
const BUILDER = "rules-builder";

function readUrl(): ViewState {
  const params = new URLSearchParams(window.location.search);
  const accounts = params.has("accounts") ? (params.get("accounts") ?? "").split(",").filter(Boolean).map(decodeURIComponent) : null;
  const q = params.get("q") || null;
  if (params.get("r") === BUILDER) return { reportId: BUILDER, ...presetView(REPORTS[0]!.defaultRange), path: [], accounts, q };
  const report = findReport(params.get("r") ?? "") ?? REPORTS[0]!;
  const valid = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const range = params.get("range");
  const from = valid(params.get("from"));
  const to = valid(params.get("to"));
  // A preset the report does not offer (90 days, from the category report, on the monthly one)
  // opens the report's own.
  const dates = isPreset(range) && report.ranges.includes(range) ? presetView(range) : from && to ? { range: null, from, to } : presetView(report.defaultRange);
  return {
    reportId: report.id,
    ...dates,
    path: (params.get("p") ?? "").split("/").filter(Boolean).map(decodeURIComponent),
    accounts,
    q,
  };
}

function writeUrl(v: ViewState, push: boolean) {
  const builder = v.reportId === BUILDER;
  const params = new URLSearchParams({ r: v.reportId, ...(builder ? {} : v.range ? { range: v.range } : { from: v.from, to: v.to }) });
  if (v.path.length) params.set("p", v.path.map(encodeURIComponent).join("/"));
  if (v.accounts) params.set("accounts", v.accounts.map(encodeURIComponent).join(","));
  if (v.q?.trim()) params.set("q", v.q);
  const url = `${window.location.pathname}?${params}`;
  if (push) window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
}

// ---------------------------------------------------------------------------------------

/**
 * Next to the title while the data on screen is not the server's latest. Signed out, the
 * button at the end of the bar says it instead: it turns into "Log in".
 */
/** The app's mark, the icon's donut, beside its name in the top bar. */
function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="8" fill="#141b2d" />
      <g fill="none" strokeWidth="5" transform="rotate(-90 16 16)">
        <circle cx="16" cy="16" r="9" stroke="#3987e5" strokeDasharray="23.8 56.5" />
        <circle cx="16" cy="16" r="9" stroke="#eb6834" strokeDasharray="14.7 56.5" strokeDashoffset="-23.8" />
        <circle cx="16" cy="16" r="9" stroke="#1baf7a" strokeDasharray="10.2 56.5" strokeDashoffset="-38.5" />
        <circle cx="16" cy="16" r="9" stroke="#eda100" strokeDasharray="7.8 56.5" strokeDashoffset="-48.7" />
      </g>
    </svg>
  );
}

function CalendarIcon() {
  return (
    <svg className="chip-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <rect x="2" y="3" width="12" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M2 6.5h12M5.5 1.75v2.5M10.5 1.75v2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function CaretIcon() {
  return (
    <svg className="chip-icon chip-caret" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
      <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** The ranges on the bar, where the report has them; the rest are under the calendar. */
const PINNED_RANGES: RangePreset[] = ["30d", "12m"];

function SyncStatus({ state, fetchedAt, onRetry }: { state: Exclude<SyncState, "fresh" | "signed-out">; fetchedAt: number | null; onRetry(): void }) {
  // The time is left out where the top bar is narrow; the title still has it.
  const asOf = fetchedAt ? <span className="sync-time"> · {formatSyncTime(fetchedAt)}</span> : null;
  const title = (what: string) => (fetchedAt ? `${what}; showing data from ${formatSyncTime(fetchedAt)}` : what);
  return (
    <span className={`sync-status ${state}`} role="status" data-testid="sync-status" data-state={state}>
      {state === "updating" ? (
        "Updating…"
      ) : state === "offline" ? (
        <button type="button" onClick={onRetry} title={title("Offline: try again")}>
          Offline{asOf}
        </button>
      ) : (
        <button type="button" onClick={onRetry} title={title("Could not update: try again")}>
          Not updated{asOf}
        </button>
      )}
    </span>
  );
}

/** Ranked rows shown before "Show all", so the transactions start near the fold on a phone. */
const COLLAPSED_ROWS = 5;

/** After a drill from further down the page, bring the chart back into view. */
function revealChart() {
  const card = document.querySelector(".chart-card");
  if (card && card.getBoundingClientRect().top < 0) card.scrollIntoView({ block: "start" });
}

/** Back in the app after this long, the data is refreshed. */
const STALE_AFTER_MS = 5 * 60_000;

/**
 * How the data on screen relates to the server's: just fetched (`fresh`), or the last copy
 * kept on this device while a refresh runs (`updating`) or after one failed for want of a
 * network (`offline`) or of a session (`signed-out`), or for another reason (`error`).
 */
type SyncState = "updating" | "fresh" | "offline" | "signed-out" | "error";

interface Toast {
  id: number;
  text: string;
  error?: boolean;
  /** Puts back what the toast reports. */
  undo?: () => void;
}

export function App() {
  const [session, setSession] = useState<Snapshot["session"] | null>(null);
  const [categories, setCategories] = useState<CategoryTree | null>(null);
  const [categoryOrder, setCategoryOrder] = useState<string[]>([]);
  const [accounts, setAccounts] = useState<AccountDto[]>([]);
  const [fatal, setFatal] = useState<string | null>(null);
  const [urlView, setView] = useState<ViewState>(readUrl);
  const [builderError, setBuilderError] = useState<string | null>(null);
  /** When the data on screen came from the server, and how it stands now. */
  const [sync, setSync] = useState<{ state: SyncState; fetchedAt: number | null }>({ state: "updating", fetchedAt: null });
  const [openTxn, setOpenTxn] = useState<TxnDto | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [flash, setFlash] = useState<Set<number>>(new Set());
  const [showAllRows, setShowAllRows] = useState(false);
  /** The calendar's menu: the ranges besides 30 days and a year, and custom dates. */
  const [rangeMenuOpen, setRangeMenuOpen] = useState(false);
  const rangeMoreRef = useRef<HTMLButtonElement>(null);
  const rangeMenuRef = useRef<HTMLDivElement>(null);
  useDismiss(rangeMenuOpen, useCallback(() => setRangeMenuOpen(false), []), rangeMoreRef, rangeMenuRef);
  /** After logging out: whether the server ended the session too (it may be out of reach). */
  const [loggedOut, setLoggedOut] = useState<{ serverEnded: boolean } | null>(null);
  const dark = useDarkMode();
  const updateReady = useUpdateReady();
  const [updateDismissed, setUpdateDismissed] = useState(false);

  // A preset ends on the day of the data on screen, not today: data kept on this device (opened
  // offline, or before the refresh comes back) knows nothing after it was fetched, so a range
  // through today would end in days it has not loaded, short. The server's answer moves it on.
  const asOf = dataAsOf(sync.fetchedAt);
  const view = useMemo(() => rangeAsOf(urlView, asOf), [urlView, asOf]);

  const report = findReport(view.reportId) ?? REPORTS[0]!;
  // Where there is room (the words come back on the buttons there too), every range is on the
  // bar and the calendar is for custom dates; on a phone, only the two in daily use.
  const roomy = useMediaQuery("(min-width: 600px)");
  const pinned = roomy ? report.ranges : report.ranges.filter((p) => PINNED_RANGES.includes(p));
  const others = report.ranges.filter((p) => !pinned.includes(p));
  const onBuilder = view.reportId === BUILDER;

  // --- Changes: shown at once, saved in the background, undone if the server refuses -------

  const settledTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revalidate = useRef<() => void>(() => undefined);
  const ledger = useLedger(
    (label, err) => setToast({ id: Date.now(), text: `Not saved, undone: ${label} (${err.message})`, error: true }),
    () => {
      // Once the queue is empty, and stays so a moment, the server's own answers.
      if (settledTimer.current) clearTimeout(settledTimer.current);
      settledTimer.current = setTimeout(() => revalidate.current(), 800);
    },
  );
  const { commit, tempId, resolved, keyOf, receive, stamp, busy, server } = ledger;
  /** Every transaction, null until they arrive. The chart and the list are computed from them. */
  const txns = ledger.state.txns;

  // --- Data: the copy kept on this device at once, then the server's ----------------------

  /**
   * Categories made, renamed (the category) or deleted (null) here: kept through a refresh that
   * set off before the server had them.
   */
  const categoryEdits = useRef<Map<string, CategoryDto | null>>(new Map());
  const withEdits = (tree: CategoryTree): CategoryTree => {
    const gone = new Set<string>();
    for (const [id, c] of categoryEdits.current) {
      if (c) tree = tree.with(c);
      else gone.add(id);
    }
    return gone.size > 0 ? tree.without(gone) : tree;
  };
  const show = useCallback((snap: Snapshot) => {
    setCategoryOrder(snap.categoryOrder);
    setAccounts(snap.accounts);
    setSession(snap.session);
    setCategories(withEdits(new CategoryTree(snap.categories)));
    // withEdits reads a ref only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Resolves once the kept copy is on screen, or known not to exist. */
  const kept = useRef<Promise<Snapshot | null> | null>(null);
  const fetchedAt = useRef<number | null>(null);
  const refreshing = useRef(false);
  /** The transactions last kept on this device. */
  const savedTxns = useRef<TxnDto[] | null>(null);
  /** Once logged out, nothing is fetched or kept again. */
  const loggedOutRef = useRef(false);

  const refresh = useCallback(async () => {
    if (refreshing.current || loggedOutRef.current) return;
    refreshing.current = true;
    setSync((s) => ({ ...s, state: "updating" }));
    try {
      const since = stamp();
      const { session: { csrfToken: _, ...s }, ...data } = await api.snapshot();
      fetchedAt.current = Date.now();
      show({ ...data, session: s, fetchedAt: fetchedAt.current });
      // A change the server took meanwhile is not in these; the refresh after it will be.
      receive({ txns: data.txns }, since);
      setSync({ state: "fresh", fetchedAt: fetchedAt.current });
    } catch (err) {
      // Nothing to show without the server: log in, or say what went wrong.
      if (!fetchedAt.current && !(await kept.current)) {
        if (err instanceof ApiError && err.status === 401) login();
        else setFatal((err as Error).message);
        return;
      }
      const state = isOffline(err) ? "offline" : err instanceof ApiError && err.status === 401 ? "signed-out" : "error";
      setSync((s) => ({ ...s, state }));
    } finally {
      refreshing.current = false;
    }
  }, [show, stamp, receive]);

  useEffect(() => {
    kept.current = loadSnapshot()
      .catch(() => null)
      .then((snap) => {
        // The server may have answered first.
        if (!snap || fetchedAt.current) return snap;
        show(snap);
        receive({ txns: snap.txns });
        savedTxns.current = snap.txns; // already kept
        setSync((s) => (s.fetchedAt ? s : { ...s, fetchedAt: snap.fetchedAt }));
        return snap;
      });
    void refresh();
    // Again when the network is back, and when the app comes back to the front a while later
    // (an installed app is resumed, not reloaded).
    const onOnline = () => void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - (fetchedAt.current ?? 0) > STALE_AFTER_MS) void refresh();
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [show, refresh, receive]);

  // Keep the server's data for next time: after a refresh, and after a change it took.
  const serverTxns = ledger.confirmed.txns;
  useEffect(() => {
    const kept = serverTxns;
    if (loggedOutRef.current || !kept || !categories || !session || !sync.fetchedAt || sync.state === "updating" || kept === savedTxns.current) return;
    savedTxns.current = kept;
    saveSnapshot({ session, categories: categories.all, categoryOrder, accounts, txns: kept, fetchedAt: sync.fetchedAt }).catch(() => undefined);
  }, [serverTxns, categories, session, categoryOrder, accounts, sync]);

  // The rules tab's data: loaded the first time it opens, kept, and refreshed quietly after.
  const loadRules = useCallback(() => {
    const since = stamp();
    setBuilderError(null);
    Promise.all([api.rulesBuilder(), api.rules()])
      .then(([builder, rules]) => {
        if (!receive({ builder, rules }, since) && !server().builder) loadRules();
      })
      .catch((err: Error) => {
        if (!server().builder) setBuilderError(isOffline(err) ? "The rules need the server, and you're offline." : err.message);
      });
  }, [stamp, receive, server]);
  useEffect(() => {
    if (onBuilder && !busy()) loadRules();
  }, [onBuilder, busy, loadRules]);

  revalidate.current = () => {
    if (busy() || loggedOutRef.current) return;
    const since = stamp();
    const withRules = server().builder !== null;
    Promise.all([api.transactions(), withRules ? api.rulesBuilder() : null, withRules ? api.rules() : null])
      .then(([fresh, builder, rules]) => receive({ txns: fresh, ...(builder && rules ? { builder, rules } : {}) }, since))
      // The next refresh tries again.
      .catch(() => undefined);
  };

  const currentView = useRef(view);
  currentView.current = view;
  useEffect(() => {
    writeUrl(view, false);
    const onPop = () => {
      // Back and forward move through reports, ranges and drill paths, not the accounts or the search.
      const next = { ...readUrl(), accounts: currentView.current.accounts, q: currentView.current.q };
      writeUrl(next, false);
      setView(next);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // Only on mount: later changes go through navigate().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const navigate = useCallback((next: ViewState, push = true) => {
    writeUrl(next, push);
    setView(next);
    setShowAllRows(false);
  }, []);

  // Accounts the link names that no longer exist are dropped; none left, or every one, is all.
  useEffect(() => {
    if (!accounts.length || !view.accounts) return;
    const known = accounts.filter((a) => view.accounts!.includes(a.id)).map((a) => a.id);
    const next = known.length === 0 || known.length === accounts.length ? null : known;
    if (JSON.stringify(next) !== JSON.stringify(view.accounts)) navigate({ ...view, accounts: next }, false);
  }, [accounts, view, navigate]);

  // The range menu closes on a preset (picked, a report tab's default, or reached with the back
  // button); custom dates keep it open, to change them.
  useEffect(() => {
    if (view.range) setRangeMenuOpen(false);
  }, [view.range]);

  // The chart and the list, from scratch on every change of the view (report, range, accounts,
  // drill path) or of the transactions: no request, and nothing kept from the last view.
  // Behind the change that is shown at once: a new chart may take a moment, without holding up
  // the screen.
  const reportSource = useDeferredValue(txns);
  const reportTxns = useMemo(
    () => (reportSource && categories ? reportSource.map((t) => toReportTxn(t, categories.byId)) : null),
    [reportSource, categories],
  );
  // The search: every transaction it matches, of all time (the projection looks back a year),
  // which is then the reports' input. Typing stays snappy: it catches up a frame behind.
  const filterQuery = useDeferredValue(view.q ?? "");
  const terms = useMemo(() => parseQuery(filterQuery), [filterQuery]);
  const filtering = terms.length > 0;
  const filterIndex = useMemo(
    () => (filtering && reportTxns && categories ? new TxnSearch(reportTxns, categories) : null),
    [filtering, reportTxns, categories],
  );
  const matched = useMemo(() => (filterIndex ? (filterIndex.filter(terms) as ReportTxn[]) : null), [filterIndex, terms]);
  const source = matched ?? reportTxns;
  const hiddenMatches = useCallback((t: TxnDto, visible: string[]) => filterIndex?.hiddenMatches(t, terms, visible) ?? [], [filterIndex, terms]);

  const { data, listTxns, selected } = useMemo(() => {
    if (!reportTxns || !source) return { data: null, listTxns: [], selected: 0 };
    const all = inScope(report, reportTxns, view);
    const scoped = matched ? inScope(report, matched, view) : all;
    const data = { ...runReport(report, scoped, view.path, all), projection: projection(report, source, view, asOf, matched !== null) };
    const listTxns = selection(report, scoped, view.path);
    return { data, listTxns, selected: matched ? selection(report, all, view.path).length : listTxns.length };
  }, [report, reportTxns, source, matched, view, asOf]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.error ? 6000 : 4000);
    return () => clearTimeout(t);
  }, [toast]);

  // --- Drilling --------------------------------------------------------------------------

  const selectedKey = data && !data.canDrill ? (view.path[data.level] ?? null) : null;

  const onSelect = useCallback(
    (key: string) => {
      if (!data || key === OTHER_KEY) {
        if (key === OTHER_KEY) setShowAllRows(true);
        return;
      }
      const link = report.link?.(key, view);
      if (link) {
        // Same dates: keep the preset in the link.
        navigate({ ...link, accounts: view.accounts, q: view.q, range: link.from === view.from && link.to === view.to ? view.range : null });
        window.scrollTo({ top: 0 });
        return;
      }
      const base = view.path.slice(0, data.level);
      if (!data.canDrill && view.path[data.level] === key) {
        navigate({ ...view, path: base }); // tap the selected slice again: clear the selection
      } else {
        navigate({ ...view, path: [...base, key] });
      }
      revealChart();
    },
    [data, view, navigate, report],
  );

  const theme = useMemo(() => chartTheme(dark, categoryOrder), [dark, categoryOrder]);

  // --- Recurring (prototype: the rules live in this browser) ------------------------------

  const recurringRules = useRecurringRules();
  const checkAnswers = useCheckAnswers();
  const recurringByKey = useMemo(() => ruleIndex(recurringRules.rules), [recurringRules.rules]);
  const recurringTab = useMemo(() => {
    const all = txns ?? [];
    const suggestions = detectRecurring(all, asOf).filter((s) => !recurringByKey.has(s.key) && !s.lapsed && s.confidence >= SUGGEST_AT);
    const marked = recurringRules.rules
      .map((rule) => {
        const charges = chargesOf(rule, all);
        const every = seriesOf(rule.merchantKey, charges, asOf, rule.cadence);
        return { rule, series: seriesForRule(rule, charges, asOf), all: every && { ...every, label: rule.label } };
      })
      .sort((a, b) => (b.series?.perMonth ?? 0) - (a.series?.perMonth ?? 0));
    const checks = checkIns(all, recurringRules.rules, asOf, checkAnswers.answers, new Set(suggestions.map((s) => s.key)));
    return { suggestions, marked, checks };
  }, [txns, asOf, recurringByKey, recurringRules.rules, checkAnswers.answers]);
  /** Where the report's recurring sheets are: the merchant picker, or a merchant. */
  const [recurringOpen, setRecurringOpen] = useState<RecurringStart | null>(null);
  const saveRecurring = useCallback(
    (series: RecurringSeries, settings: RecurringSettings, manual: boolean) => {
      recurringRules.save({ merchantKey: series.key, label: series.label, ...settings, manual });
      setToast({ id: Date.now(), text: `${series.label} → recurring${settings.endedOn ? " (ended)" : ""}` });
    },
    [recurringRules],
  );
  const removeRecurring = useCallback(
    (rule: RecurringRule) => {
      recurringRules.remove(rule.id);
      setToast({ id: Date.now(), text: `${rule.label}: not recurring`, undo: () => recurringRules.save(rule) });
    },
    [recurringRules],
  );
  /** A check-in's answer: a tap, and a toast to take it back. */
  const answerCheck = useCallback(
    (check: CheckIn, answer: Exclude<CheckAnswer, "other">) => {
      const { answer: note, unanswer } = checkAnswers;
      const toast = (text: string, undo: () => void) => setToast({ id: Date.now(), text, undo });
      switch (check.kind) {
        case "overdue":
          if (answer === "yes") {
            recurringRules.update(check.rule.id, { endedOn: check.series.last });
            toast(`${check.rule.label} ended ${formatDate(check.series.last)}; the charges before stay recurring`, () => recurringRules.update(check.rule.id, { endedOn: null }));
          } else {
            note(check.id, snoozeUntil(check.rule.cadence, asOf));
            toast(`${check.rule.label}: asks again ${formatDate(snoozeUntil(check.rule.cadence, asOf))} if no charge comes`, () => unanswer(check.id));
          }
          return;
        case "renamed":
          if (answer === "yes") {
            const aliases = check.rule.aliases ?? [];
            recurringRules.update(check.rule.id, { aliases: [...aliases, check.to.key] });
            toast(`${check.to.label} is ${check.rule.label} now · ${check.to.txns.length} more marked`, () => recurringRules.update(check.rule.id, { aliases }));
          } else {
            note(check.id);
            toast(`${check.to.label} is another merchant`, () => unanswer(check.id));
          }
          return;
        case "restarted":
          if (answer === "yes") {
            const endedOn = check.rule.endedOn;
            recurringRules.update(check.rule.id, { endedOn: null });
            toast(`${check.rule.label} started again`, () => recurringRules.update(check.rule.id, { endedOn }));
          } else {
            note(check.id);
            toast(`${check.rule.label}: a one-off, not marked`, () => unanswer(check.id));
          }
          return;
        case "maybe":
          if (answer === "yes") {
            const { series } = check;
            recurringRules.save({ merchantKey: series.key, label: series.label, cadence: series.cadence, manual: true });
            toast(`${series.label} → recurring · ${series.txns.length} charges marked`, () => recurringRules.removeKey(series.key));
          } else {
            note(check.id);
            toast(`${check.series.label}: not recurring`, () => unanswer(check.id));
          }
      }
    },
    [recurringRules, checkAnswers, asOf],
  );
  /** The selection without its start date: what the marked charges did before the range. */
  const recurringHistory = useMemo(
    () => (source && recurringByKey.size > 0 ? selection(report, inScope(report, source, { ...view, from: "0000-01-01" }), view.path) : []),
    [report, source, recurringByKey, view],
  );
  const recurringItems = useMemo(
    () => recurringSpend(listTxns, recurringHistory, recurringByKey, view.from, view.to),
    [listTxns, recurringHistory, recurringByKey, view.from, view.to],
  );
  /**
   * The monthly chart, with what the marked recurring charges cost each month as a line. The
   * month in progress (when the range reaches today) is an estimate: what has landed so far,
   * plus the charges still due by the month's end.
   */
  const recurringByMonth = useMemo(() => {
    if (report.id !== "monthly-trend" || recurringByKey.size === 0 || !reportTxns) return null;
    const months = new Map<string, number>();
    for (const t of listTxns) if (marks(recurringByKey, t) && t.spend > 0) months.set(t.date.slice(0, 7), (months.get(t.date.slice(0, 7)) ?? 0) + t.spend);
    if (view.to < asOf || view.from > asOf) return { months, current: null };
    const month = asOf.slice(0, 7);
    return { months, current: { month, value: (months.get(month) ?? 0) + stillDueThisMonth(recurringHistory, recurringByKey, asOf) } };
  }, [report, reportTxns, listTxns, recurringHistory, recurringByKey, view, asOf]);

  const option = useMemo(() => {
    const base = data ? report.chart(data, theme, selectedKey) : null;
    if (!base || !recurringByMonth || (recurringByMonth.months.size === 0 && !recurringByMonth.current?.value)) return base;
    const months = ((base.xAxis as { data: Array<{ key: string }> }).data ?? []).map((d) => d.key);
    const line = theme.dark ? "#f2c14e" : "#c98a00";
    const cents = (n: number) => Math.round(n * 100) / 100;
    // The month in progress, if the chart shows it: its point is the estimate, reached by a
    // dashed line from the month before (or a lone hollow point, when it is the only month).
    const { current } = recurringByMonth;
    const at = current ? months.indexOf(current.month) : -1;
    const style = { type: "line", symbol: "circle", symbolSize: 5, z: 5, emphasis: { disabled: true } };
    const projected =
      at >= 0
        ? [
            {
              ...style,
              id: "__recurring-estimate__",
              name: "Recurring (estimate)",
              data: months.map((m, i) => (i === at ? cents(current!.value) : i === at - 1 ? cents(recurringByMonth.months.get(m) ?? 0) : null)),
              showSymbol: true,
              lineStyle: { color: line, width: 2, type: [4, 3] },
              itemStyle: { color: theme.surface, borderColor: line, borderWidth: 1.5 },
            },
          ]
        : [];
    return {
      ...base,
      series: [
        ...(base.series as object[]),
        {
          ...style,
          id: "__recurring__",
          name: "Recurring",
          data: months.map((m, i) => (i === at ? null : cents(recurringByMonth.months.get(m) ?? 0))),
          lineStyle: { color: line, width: 2 },
          itemStyle: { color: line, borderColor: theme.surface, borderWidth: 1 },
        },
        ...projected,
      ],
    } as typeof base;
  }, [data, report, theme, selectedKey, recurringByMonth]);

  // --- Recategorizing --------------------------------------------------------------------

  const uiContext = useMemo(
    () => ({ reportId: report.id, drillPath: view.path, from: view.from, to: view.to }),
    [report.id, view],
  );

  /** Shows a change and queues it; returns the transactions it changes, for the list to flash. */
  const change = useCallback(
    (c: Change): Set<number> => {
      const before = ledger.state;
      const after = c.apply(before, (id) => id);
      const touched = new Set<number>();
      if (before.txns && after.txns && before.txns !== after.txns) after.txns.forEach((t, i) => t !== before.txns![i] && touched.add(t.id));
      commit(c);
      return touched;
    },
    [ledger.state, commit],
  );

  /** A rule saved, with the past changed if asked: the rule list, the transactions, the groups. */
  const withRule = (s: LedgerState, id: number, definition: RuleDefinition, past: boolean): LedgerState => ({
    rules: s.rules ? upsertRule(s.rules, id, definition) : s.rules,
    txns: past && s.txns ? applyRule(s.txns, id, definition) : s.txns,
    builder: past && s.builder ? fillGroups(s.builder, definition) : s.builder,
  });

  const flashFor = (touched: Set<number>) => {
    setFlash(touched);
    setTimeout(() => setFlash(new Set()), 1600);
  };

  const onSave = useCallback(
    (req: RecategorizeRequest) => {
      const txn = openTxn;
      if (!txn || !categories) return;
      setOpenTxn(null);
      const parsed = req.rule ? ruleDefinitionSchema.safeParse(req.rule.definition) : null;
      const rule = parsed?.success ? { temp: tempId(), definition: parsed.data, past: req.rule!.applyToPast } : null;
      const edit = (t: TxnDto): TxnDto => {
        const next = {
          ...t,
          ...(req.categoryId ? { categoryId: req.categoryId, provenance: "manual" } : {}),
          ...(req.merchant ? { merchant: req.merchant, merchantKey: merchantKey(req.merchant, t.description), merchantSource: "manual" } : {}),
        };
        return req.gift !== undefined ? withGift(next, req.gift ? "manual" : "manual:off") : next;
      };
      const apply = (s: LedgerState, idOf: (id: number) => number): LedgerState => {
        const next = rule ? withRule(s, idOf(rule.temp), rule.definition, rule.past) : s;
        // The transaction itself is as it was, with what was set by hand.
        const own = s.txns?.find((t) => t.id === txn.id);
        return { ...next, txns: next.txns && own ? next.txns.map((t) => (t.id === txn.id ? edit(own) : t)) : next.txns };
      };
      const what = [
        req.merchant,
        req.categoryId ? categories.name(req.categoryId) : null,
        req.gift === true ? "gift" : req.gift === false ? "not a gift" : null,
      ]
        .filter(Boolean)
        .join(", ");
      const touched = change({
        label: txn.merchant,
        apply,
        async send(idOf) {
          const res = await api.recategorize(txn.id, req);
          if (rule && res.rule) resolved(rule.temp, res.rule.id);
          return (s, ids) => {
            const next = apply(s, ids);
            return { ...next, txns: next.txns?.map((t) => (t.id === res.txn.id ? res.txn : t)) ?? null };
          };
        },
      });
      touched.add(txn.id);
      flashFor(touched);
      const others = touched.size - 1;
      setToast({
        id: Date.now(),
        text: [what ? `${txn.merchant} → ${what}` : txn.merchant, rule ? (others > 0 ? `rule saved, ${others} more updated` : "rule saved") : ""].filter(Boolean).join(" · "),
      });
    },
    // withRule and flashFor only use setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [openTxn, categories, change, tempId, resolved],
  );

  const closeSheet = useCallback(() => setOpenTxn(null), []);

  // --- Categories, from any category page: made, renamed, deleted. On the server first. ------

  const categoryActions = useMemo<CategoryActionsValue>(
    () => ({
      async create(input: NewCategory) {
        const created = await api.createCategory(input);
        categoryEdits.current.set(created.id, created);
        setCategories((tree) => (tree ? tree.with(created) : tree));
        return created;
      },
      async rename(id: string, name: string) {
        const { category } = await api.renameCategory(id, name);
        categoryEdits.current.set(id, category);
        setCategories((tree) => (tree ? tree.with(category) : tree));
        setToast({ id: Date.now(), text: `Renamed to ${category.name}` });
        return category;
      },
      usage: (id: string, signal?: AbortSignal) => api.categoryUsage(id, signal),
      async remove(id: string, replacementId: string | null) {
        const name = categories?.name(id) ?? id;
        const res = await api.deleteCategory(id, replacementId, { ...uiContext, surface: "category-page" });
        const gone = new Set(res.removed);
        for (const c of gone) categoryEdits.current.set(c, null);
        // What the server moved, on screen at once; its own answer follows.
        const moved = (txns: TxnDto[] | null) =>
          txns?.map((t) =>
            t.categoryId && gone.has(t.categoryId)
              ? { ...t, categoryId: res.replacementId, provenance: res.replacementId ? t.provenance : null }
              : t,
          ) ?? null;
        change({ label: `Delete ${name}`, apply: (s) => ({ ...s, txns: moved(s.txns) }), send: async () => undefined });
        setOpenTxn((t) => (t ? (moved([t])?.[0] ?? t) : t));
        setCategories((tree) => (tree ? tree.without(gone) : tree));
        setToast({
          id: Date.now(),
          text: `Deleted ${name}${res.moved > 0 ? ` · ${res.moved.toLocaleString("en-US")} moved to ${res.replacementId ? (categories?.name(res.replacementId) ?? "") : "Uncategorized"}` : ""}`,
        });
        return res;
      },
    }),
    [categories, change, uiContext],
  );

  // From the rules tab: make a rule, change one, delete one.
  const createRule = useCallback(
    (definition: RuleDefinition, past: boolean, uiContext: UiContext): number => {
      const temp = tempId();
      const same = JSON.stringify(definition.when);
      const existing = ledger.state.rules?.find((r) => JSON.stringify((r.definition as RuleDefinition | null)?.when) === same);
      const name = ruleTitle(definition);
      const touched = change({
        label: `rule for ${name}`,
        apply: (s, idOf) => withRule(s, idOf(temp), definition, past),
        async send() {
          const res = await api.saveRule(definition, past, uiContext);
          resolved(temp, res.id);
        },
      });
      setToast({ id: Date.now(), text: `Rule saved: ${name}${touched.size > 0 ? ` · ${touched.size} updated` : ""}` });
      return existing ? keyOf(existing.id) : temp;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ledger.state.rules, change, tempId, resolved, keyOf],
  );

  const updateRule = useCallback(
    (id: number, definition: RuleDefinition, past: boolean, uiContext: UiContext) => {
      const name = ruleTitle(definition);
      const touched = change({
        label: `rule for ${name}`,
        apply: (s, idOf) => withRule(s, idOf(id), definition, past),
        send: async (idOf) => void (await api.updateRule(idOf(id), definition, past, uiContext)),
      });
      setToast({ id: Date.now(), text: `Rule saved: ${name}${touched.size > 0 ? ` · ${touched.size} updated` : ""}` });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [change],
  );

  const deleteRule = useCallback(
    (id: number) => {
      const found = ledger.state.rules?.find((r) => r.id === id);
      const parsed = found ? ruleDefinitionSchema.safeParse(found.definition) : null;
      const name = parsed?.success ? ruleTitle(parsed.data) : `#${id}`;
      change({
        label: `deleting the rule for ${name}`,
        apply: (s, idOf) => ({ ...s, rules: s.rules?.filter((r) => r.id !== idOf(id)) ?? null }),
        send: async (idOf) => void (await api.deleteRule(idOf(id))),
      });
      setToast({ id: Date.now(), text: `Rule deleted: ${name}` });
    },
    [ledger.state.rules, change],
  );

  // Log out: the server's session ends, and the copy of the data on this device goes, even when
  // the server is out of reach (its session then ends on its own once idle).
  const logOut = useCallback(async () => {
    loggedOutRef.current = true;
    let serverEnded = true;
    try {
      await api.logout();
    } catch (err) {
      serverEnded = err instanceof ApiError && err.status === 401;
    }
    await clearSnapshot().catch(() => undefined);
    setOpenTxn(null);
    receive({ txns: null, rules: null, builder: null });
    setLoggedOut({ serverEnded });
  }, [receive]);

  /** The search's text, or null to clear it (and close its box). */
  const setFilter = useCallback((q: string | null) => navigate({ ...currentView.current, q }, false), [navigate]);

  /** Searches for a quoted phrase (a merchant), and brings the chart into view. */
  const filterTo = useCallback(
    (phrase: string) => {
      setFilter(`"${phrase}"`);
      window.scrollTo({ top: 0, behavior: "smooth" });
    },
    [setFilter],
  );

  // The merchant in the sheet: that merchant's chart and transactions, within the current
  // range and drill path, which stay as they are.
  const searchMerchant = useCallback(
    (txn: TxnDto) => {
      setOpenTxn(null);
      filterTo(txn.merchant);
    },
    [filterTo],
  );

  // What sticks to the top, measured: the tabs (where they are on top, a phone's browser) as
  // --tabs-h, and the filters (range, accounts, search) under them as --controls-h. The
  // transactions' header sticks under both, and the page leaves room to scroll it up to them.
  const tabsRef = useRef<HTMLElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const measured = (ref: RefObject<HTMLElement | null>, prop: string) => () => {
    const node = ref.current;
    if (!node) return;
    const root = document.documentElement.style;
    const ro = new ResizeObserver(() => root.setProperty(prop, `${node.getBoundingClientRect().height}px`));
    ro.observe(node);
    return () => {
      ro.disconnect();
      root.removeProperty(prop);
    };
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(measured(tabsRef, "--tabs-h"), [fatal, loggedOut]);
  const onReports = !fatal && !loggedOut && view.reportId !== BUILDER;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(measured(controlsRef, "--controls-h"), [onReports]);

  // --- Rendering -------------------------------------------------------------------------

  if (loggedOut) {
    return (
      <main className="app">
        <div className="safe-top" aria-hidden="true" />
        <header className="topbar">
          <div className="navbar">
            <h1 className="brand">
              <a href="/reports/">
                <BrandMark />
                <span className="brand-name">
                  <b>Fin</b> <span className="brand-rest">reports</span>
                </span>
              </a>
            </h1>
          </div>
        </header>
        <section className="card logged-out" data-testid="logged-out">
          <h1>Logged out</h1>
          <p>Your transactions are no longer kept on this device.</p>
          {!loggedOut.serverEnded && (
            <p className="muted">The server could not be reached to end the session there; it ends on its own once idle.</p>
          )}
          <button type="button" className="btn-primary" onClick={login} data-testid="login-again">
            Log in again
          </button>
        </section>
      </main>
    );
  }

  if (fatal) {
    return (
      <main className="app">
        <p className="error">Could not load: {fatal}</p>
      </main>
    );
  }

  const rows = data ? (report.listRows ? report.listRows(data) : data.rows) : [];
  const total = data?.total ?? 0;
  const visibleRows = showAllRows ? rows : rows.slice(0, COLLAPSED_ROWS);
  /** What the chart and the list are narrowed to, besides the search. */
  const scope = `${data?.breadcrumbs.at(-1)?.label ?? report.rootLabel} · ${formatRange(view.from, view.to)}`;

  return (
    <CategoryActions.Provider value={categoryActions}>
    <main className="app">
      {session?.devBypass && (
        <div className="dev-ribbon" data-testid="dev-ribbon">
          <span>dev</span>
        </div>
      )}
      {/* The navbar scrolls away; this keeps the status bar's strip (an installed app's) opaque. */}
      <div className="safe-top" aria-hidden="true" data-testid="safe-top" />
      <header className="topbar" data-dismiss-pass>
        <div className="navbar">
          <h1 className="brand">
            <a href={view.accounts || view.q?.trim() ? `/reports/?${new URLSearchParams({ ...(view.accounts ? { accounts: view.accounts.map(encodeURIComponent).join(",") } : {}), ...(view.q?.trim() ? { q: view.q } : {}) })}` : "/reports/"}>
              <BrandMark />
              <span className="brand-name">
                <b>Fin</b> <span className="brand-rest">reports</span>
              </span>
            </a>
          </h1>
          {txns && sync.state !== "fresh" && sync.state !== "signed-out" && (
            <SyncStatus state={sync.state} fetchedAt={sync.fetchedAt} onRetry={() => void refresh()} />
          )}
          {session && session.navLinks.length > 0 && (
            <nav className="nav-links" aria-label="Other apps">
              {session.navLinks.map((l) => (
                <a
                  key={`${l.label}|${l.url}`}
                  href={l.url}
                  {...(l.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                  data-testid="nav-link"
                >
                  {l.label}
                </a>
              ))}
            </nav>
          )}
          {sync.state === "signed-out" ? (
            // The session is over: the data on screen stays, and this is the way to update it.
            <button
              type="button"
              className="account-button login"
              onClick={login}
              title={`Signed out: log in to update${sync.fetchedAt ? `; showing data from ${formatSyncTime(sync.fetchedAt)}` : ""}`}
              data-testid="login"
            >
              <span className="account-icon">
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
                  <path d="M10 2.5h2.5a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H10M5.5 11l3-3-3-3M8.5 8H2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="account-dot" aria-hidden="true" />
              </span>
              <span className="account-text">Log in</span>
            </button>
          ) : (
            <button type="button" className="account-button" onClick={() => void logOut()} title="Log out, and remove your data from this device" data-testid="logout">
              <span className="account-icon">
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
                  <path d="M6 2.5H3.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1H6M10.5 11 13.5 8l-3-3M13.5 8H6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              <span className="account-text">Log out</span>
            </button>
          )}
        </div>
      </header>
      <nav className="tabs" aria-label="Reports" ref={tabsRef} data-dismiss-pass>
          {REPORTS.map((r) => (
            <button
              key={r.id}
              type="button"
              className={`tab${!onBuilder && r.id === report.id ? " active" : ""}`}
              aria-current={!onBuilder && r.id === report.id ? "page" : undefined}
              onClick={() => {
                navigate({ reportId: r.id, ...presetView(r.defaultRange), path: [], accounts: view.accounts, q: view.q });
                window.scrollTo({ top: 0 });
              }}
              data-testid={`report-${r.id}`}
            >
              <TabIcon id={r.id} />
              <span className="tab-label">{r.shortTitle}</span>
            </button>
          ))}
          <button
            type="button"
            className={`tab${onBuilder ? " active" : ""}`}
            aria-current={onBuilder ? "page" : undefined}
            onClick={() => {
              navigate({ ...view, reportId: BUILDER, path: [] });
              window.scrollTo({ top: 0 });
            }}
            title="Fill in missing merchants and categories with rules"
            data-testid={`report-${BUILDER}`}
          >
            <TabIcon id={BUILDER} />
            <span className="tab-label">Rules</span>
          </button>
      </nav>

      <div className="page">
      {onBuilder ? (
        <div className="builder">
          {categories ? (
            <RulesBuilder
              categories={categories}
              categoryColor={theme.categoryColor}
              txns={txns}
              rules={ledger.state.rules}
              builder={ledger.state.builder}
              error={builderError}
              onRetry={loadRules}
              keyOf={keyOf}
              onCreate={createRule}
              onUpdate={updateRule}
              onDelete={deleteRule}
              recurring={{
                ...recurringTab,
                today: asOf,
                txns: txns ?? [],
                index: recurringByKey,
                onSave: saveRecurring,
                onRemove: removeRecurring,
                onAnswer: answerCheck,
              }}
            />
          ) : (
            <p className="empty">Loading…</p>
          )}
        </div>
      ) : (
      <>
      {/* The filters stick under the tabs: the range, the accounts, and the search. */}
      <div className="controls" ref={controlsRef} data-testid="controls">
      <AccountFilter
        accounts={accounts}
        selected={view.accounts}
        onChange={(next) => navigate({ ...view, accounts: next }, false)}
        after={
          view.q !== null ? (
            <SearchBox query={view.q} onChange={setFilter} />
          ) : (
            <button
              type="button"
              className="chip search-chip"
              onClick={() => setFilter("")}
              aria-label="Search the chart and transactions"
              title="Search the chart and transactions"
              data-testid="search-open"
            >
              <SearchIcon /> <span className="chip-words chip-text">Search</span>
            </button>
          )
        }
        popover={
          rangeMenuOpen && (
        <div ref={rangeMenuRef} className="popover range-menu" data-testid="range-menu">
          {others.length > 0 && (
          <ul role="group" aria-label="Other ranges">
            {others.map((p) => (
              <li key={p}>
                <button
                  type="button"
                  className={`menu-row${view.range === p ? " selected" : ""}`}
                  onClick={() => {
                    navigate({ ...view, ...presetView(p), path: [] }, false);
                    setRangeMenuOpen(false);
                  }}
                  aria-pressed={view.range === p}
                  title={RANGE_TITLES[p]}
                  data-testid={`range-${p}`}
                >
                  <span className="menu-row-text">{RANGE_NAMES[p]}</span>
                  <span className="menu-row-hint">{RANGE_LABELS[p]}</span>
                </button>
              </li>
            ))}
            <li>
              <button
                type="button"
                className={`menu-row${view.range ? "" : " selected"}`}
                // From here on the range is these dates, not a preset, and the URL says so.
                onClick={() => view.range && navigate({ ...view, range: null }, false)}
                aria-pressed={!view.range}
                data-testid="range-custom"
              >
                <span className="menu-row-text">Custom dates</span>
              </button>
            </li>
          </ul>
          )}
          {!view.range && (
            <div className="custom-range">
              <label>
                From
                <DateInput value={view.from} max={view.to} onCommit={(from) => navigate({ ...view, range: null, from, path: [] }, false)} />
              </label>
              <label>
                To
                <DateInput value={view.to} min={view.from} max={asOf} onCommit={(to) => navigate({ ...view, range: null, to, path: [] }, false)} />
              </label>
            </div>
          )}
        </div>
      )
        }
      >
      <div className="range-bar" role="group" aria-label="Date range">
        {pinned.map((p) => (
          <button
            key={p}
            type="button"
            className={`chip${view.range === p ? " selected" : ""}`}
            onClick={() => navigate({ ...view, ...presetView(p), path: [] }, false)}
            data-testid={`range-${p}`}
            title={RANGE_TITLES[p]}
            aria-label={RANGE_TITLES[p]}
          >
            <span className="chip-text">{RANGE_LABELS[p]}</span>
          </button>
        ))}
        <button
          type="button"
          ref={rangeMoreRef}
          className={`chip range-more${view.range && pinned.includes(view.range) ? "" : " selected"}`}
          onClick={() => {
            // With no other ranges to list, the calendar goes straight to custom dates.
            if (!rangeMenuOpen && !others.length && view.range) navigate({ ...view, range: null }, false);
            setRangeMenuOpen((o) => !o);
          }}
          aria-expanded={rangeMenuOpen}
          aria-label={
            !view.range
              ? `Custom dates: ${formatRange(view.from, view.to)}`
              : !pinned.includes(view.range)
                ? `Other ranges: ${RANGE_TITLES[view.range]}`
                : others.length
                  ? "Other ranges"
                  : "Custom dates"
          }
          title={others.length ? "Other ranges" : "Custom dates"}
          data-testid="range-more"
        >
          <CalendarIcon />
          {/* What it holds, so a glance says what is picked: another range, or the dates. */}
          {view.range ? (
            !pinned.includes(view.range) && <span className="chip-text">{RANGE_LABELS[view.range]}</span>
          ) : (
            <span className="chip-text range-dates" data-testid="range-more-dates">{formatRangeShort(view.from, view.to, asOf, !roomy)}</span>
          )}
          <CaretIcon />
        </button>
      </div>
      </AccountFilter>

      {view.q !== null && (
        <SearchStatus applied={filterQuery} searching={filtering} matched={listTxns.length} total={selected} scope={data?.breadcrumbs.at(-1)?.label ?? report.rootLabel} />
      )}
      </div>

      <div className="content">
      <section className={`card chart-card${filtering ? " searched" : ""}`} aria-busy={!data}>
        <div className="card-head">
          <nav className="crumbs" aria-label="Drill path" data-testid="breadcrumbs">
            {(data?.breadcrumbs ?? [{ key: null, label: report.rootLabel }]).map((b, i, all) => {
              const last = i === all.length - 1;
              return (
                <span key={`${i}-${b.key}`} className="crumb">
                  {last ? (
                    <span aria-current="location" className="crumb-current">{b.label}</span>
                  ) : (
                    <button type="button" className="crumb-link" onClick={() => navigate({ ...view, path: view.path.slice(0, i) })}>
                      {b.label}
                    </button>
                  )}
                  {!last && <span className="crumb-sep" aria-hidden="true">›</span>}
                </span>
              );
            })}
          </nav>
          <span className="range-label" data-testid="range-label" data-from={view.from} data-to={view.to}>
            {formatRange(view.from, view.to)}
          </span>
        </div>

        {option && data && data.rows.length > 0 ? (
          <Chart option={option} height={280} onSelect={onSelect} label={`${report.title}: ${data.breadcrumbs.map((b) => b.label).join(" › ")}`} />
        ) : data && filtering ? (
          // The search leaves this level empty: the path stays, and these are the ways out.
          <div className="chart-empty search-empty" data-testid="search-empty">
            <p>
              Nothing matches “{filterQuery.trim()}” in {data.breadcrumbs.at(-1)?.label ?? report.rootLabel}.
            </p>
            <div className="search-empty-actions">
              {view.path.length > 0 && (
                <button type="button" className="btn-quiet" onClick={() => navigate({ ...view, path: [] })} data-testid="search-empty-root">
                  Look in {report.rootLabel}
                </button>
              )}
              <button type="button" className="btn-quiet" onClick={() => setFilter(null)} data-testid="search-empty-clear">
                Clear search
              </button>
            </div>
          </div>
        ) : (
          <div className="chart-empty">{data ? "Nothing spent in this range." : "Loading…"}</div>
        )}

        {rows.length > 0 && (
          <>
            <ul className="ranked" data-testid="ranked">
              {visibleRows.map((r, i) => {
                const share = total > 0 ? Math.round((r.value / total) * 100) : 0;
                return (
                  <li key={r.key}>
                    <button
                      type="button"
                      className={`ranked-row${selectedKey === r.key ? " selected" : ""}`}
                      onClick={() => onSelect(r.key)}
                      data-key={r.key}
                      data-value={r.value}
                      data-testid="ranked-row"
                    >
                      <span className="swatch" style={{ background: data && report.rowColor ? report.rowColor(data, r, i, theme) : theme.colorFor(i) }} aria-hidden="true" />
                      <span className="ranked-label"><Hl text={report.rowLabel ? report.rowLabel(r) : r.label} terms={terms} /></span>
                      <span className="ranked-value">{formatMoneyShort(r.value)}</span>
                      <span className="ranked-share">{share}%</span>
                      {data?.canDrill && (
                        <svg className="chev" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
                          <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
            {rows.length > COLLAPSED_ROWS && (
              <button type="button" className="btn-quiet show-all" onClick={() => setShowAllRows((s) => !s)}>
                {showAllRows ? "Show fewer" : `Show all ${rows.length}`}
              </button>
            )}
          </>
        )}
      </section>

      <RecurringCard
        items={recurringItems}
        spent={total}
        scope={scope}
        checks={recurringTab.checks}
        today={asOf}
        onPick={(i) => filterTo(i.label)}
        onAnswer={(check, answer) => answer !== "other" && answerCheck(check, answer)}
        onAdd={() => setRecurringOpen({ kind: "add" })}
      />

      {categories && (
        <TxnList
          recurring={recurringByKey}
          // A new selection, or search, starts the list again from its first page.
          key={JSON.stringify([report.id, view.from, view.to, view.accounts, view.path, terms])}
          items={listTxns}
          total={selected}
          loading={!data}
          categories={categories}
          flash={flash}
          terms={terms}
          query={filterQuery}
          hiddenMatches={hiddenMatches}
          onOpen={setOpenTxn}
        />
      )}
      </div>
      </>
      )}
      </div>

      {openTxn && categories && (
        <TxnSheet
          txn={openTxn}
          categoryColor={theme.categoryColor}
          categories={categories}
          uiContext={uiContext}
          onClose={closeSheet}
          onSave={onSave}
          onSearchMerchant={searchMerchant}
          recurring={
            isCharge(openTxn)
              ? {
                  rule: recurringByKey.get(openTxn.merchantKey) ?? null,
                  charges: (txns ?? []).filter((t) => t.merchantKey === openTxn.merchantKey && isCharge(t)),
                  today: asOf,
                  onSave: (cadence) => {
                    const rule = recurringByKey.get(openTxn.merchantKey);
                    if (cadence === null) {
                      if (rule) removeRecurring(rule);
                    } else if (rule) recurringRules.update(rule.id, { cadence });
                    else {
                      recurringRules.save({ merchantKey: openTxn.merchantKey, label: openTxn.merchant, cadence, manual: true });
                      setToast({ id: Date.now(), text: `${openTxn.merchant} → recurring, ${CADENCES[cadence].label.toLowerCase()}` });
                    }
                  },
                }
              : undefined
          }
        />
      )}

      {recurringOpen && (
        <RecurringFlow
          start={recurringOpen}
          txns={txns ?? []}
          marked={recurringByKey}
          today={asOf}
          onClose={() => setRecurringOpen(null)}
          onSave={(series, settings, manual) => {
            saveRecurring(series, settings, manual);
            setRecurringOpen(null);
          }}
          onRemove={(rule) => {
            removeRecurring(rule);
            setRecurringOpen(null);
          }}
        />
      )}

      {updateReady && !updateDismissed && (
        <div className="update-banner" role="status" data-testid="update-banner">
          <span>New version available</span>
          <button type="button" className="update-reload" onClick={() => window.location.reload()} data-testid="update-reload">
            Reload
          </button>
          <button type="button" className="update-dismiss" onClick={() => setUpdateDismissed(true)} aria-label="Later">
            ×
          </button>
        </div>
      )}

      {toast && (
        <div className={`toast${toast.error ? " error" : ""}`} role="status" data-testid="toast" key={toast.id}>
          {toast.text}
          {toast.undo && (
            <button
              type="button"
              className="toast-undo"
              onClick={() => {
                toast.undo!();
                setToast(null);
              }}
              data-testid="toast-undo"
            >
              Undo
            </button>
          )}
        </div>
      )}
    </main>
    </CategoryActions.Provider>
  );
}
