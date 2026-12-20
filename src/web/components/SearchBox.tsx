import { useEffect, useRef } from "react";
import { SearchIcon } from "./search-parts.js";

/**
 * The search, with the range and the accounts: what the Search button opens into, in its
 * place. It narrows the chart and the list together.
 */
export function SearchBox({ query, onChange }: { query: string; onChange(query: string | null): void }) {
  const input = useRef<HTMLInputElement>(null);
  // Opened empty, it takes the typing; opened with a query (a merchant from the sheet), it
  // leaves the keyboard down.
  useEffect(() => {
    if (!query) input.current?.focus();
    // Only on opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="search-box" role="search" data-testid="search-box">
      <span className="search-icon">
        <SearchIcon />
      </span>
      <input
        ref={input}
        type="search"
        className="search-input"
        placeholder="Merchant, date, category, >$20…"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onChange(null);
        }}
        aria-label="Search the chart and transactions"
        autoComplete="off"
        enterKeyHint="search"
        data-testid="search-input"
      />
      <button type="button" className="search-clear" onClick={() => onChange(null)} aria-label="Clear the search" title="Clear the search" data-testid="search-clear">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
          <path d="M3.5 3.5 12.5 12.5M12.5 3.5 3.5 12.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}

interface StatusProps {
  /** The query the counts are for: the search catches up a frame behind the typing. */
  applied: string;
  /** Whether the query has anything to look for (not just spaces or a lone `>`). */
  searching: boolean;
  /** The transactions in the selection that match, and all of them. */
  matched: number;
  total: number;
  /** What the search is within: the drill level (the range is on the chart). */
  scope: string;
}

/**
 * How much of the selection matches, for a screen reader only: on screen, the transactions'
 * count and the chart already say it, and a line under the filters would push the page down.
 */
export function SearchStatus({ applied, searching, matched, total, scope }: StatusProps) {
  return (
    <p className="search-status visually-hidden" aria-live="polite" data-testid="search-status" data-query={applied}>
      {searching ? (
        <>
          <strong data-testid="search-count">{matched.toLocaleString("en-US")}</strong> of {total.toLocaleString("en-US")} in{" "}
        </>
      ) : (
        `Searching all ${total.toLocaleString("en-US")} in `
      )}
      <span className="search-scope" data-testid="search-scope">{scope}</span>
    </p>
  );
}
