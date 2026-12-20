import { useCallback, useRef, useState, type ReactNode } from "react";
import { useDismiss } from "../dismiss.js";
import type { AccountDto } from "../../shared/api.js";

interface Props {
  accounts: AccountDto[];
  /** The checked account ids, or null for all of them. */
  selected: string[] | null;
  onChange(selected: string[] | null): void;
  /** The other filters (the range bar), on the button's line while there is room for both. */
  children: ReactNode;
  /** After the button, on the same line: the filter's. */
  after?: ReactNode;
  /** Another popover over the content under the filters (the range menu). */
  popover?: ReactNode;
}

/**
 * Which accounts the reports count: all by default, or any non-empty subset. Picking every
 * account again goes back to "all" (null), so a new account shows up without asking.
 */
export function AccountFilter({ accounts, selected, onChange, children, after, popover }: Props) {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  useDismiss(open, useCallback(() => setOpen(false), []), toggleRef, listRef);
  if (accounts.length < 2)
    return (
      <div className="filters" data-dismiss-pass>
        {children}
        {after}
        {popover}
      </div>
    );

  const checked = new Set(selected ?? accounts.map((a) => a.id));
  const set = (ids: Set<string>) => onChange(ids.size === accounts.length ? null : accounts.filter((a) => ids.has(a.id)).map((a) => a.id));
  const toggle = (id: string) => {
    const next = new Set(checked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (next.size > 0) set(next);
  };

  const summary =
    selected === null
      ? "All accounts"
      : checked.size === 1
        ? (accounts.find((a) => checked.has(a.id))?.name ?? "1 account")
        : `${checked.size} of ${accounts.length} accounts`;

  return (
    <>
      <div className="filters" data-dismiss-pass>
        {children}
        <button
          type="button"
          ref={toggleRef}
          className={`chip account-chip${selected ? " selected" : ""}`}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          aria-label={summary}
          title={summary}
          data-testid="accounts-toggle"
        >
          <svg className="chip-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
            <rect x="1.75" y="3.25" width="12.5" height="9.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M1.75 6.5h12.5" stroke="currentColor" strokeWidth="1.5" />
            <path d="M4.5 10h2.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <span className="chip-words chip-text">{summary}</span>
          {/* On a phone, where the words are hidden: how many are checked. */}
          {selected && <span className="chip-text account-count">{checked.size}</span>}
          <svg className="chip-icon chip-caret" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
            <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        {after}
        {popover}
      {open && (
        <ul ref={listRef} className="popover account-list" role="group" aria-label="Accounts" data-testid="accounts">
          <li>
            <label>
              <input type="checkbox" checked={selected === null} disabled={selected === null} onChange={() => onChange(null)} />
              <span className="account-name">All accounts</span>
            </label>
          </li>
          {accounts.map((a) => (
            <li key={a.id}>
              <label>
                <input
                  type="checkbox"
                  checked={checked.has(a.id)}
                  // At least one account stays checked.
                  disabled={checked.size === 1 && checked.has(a.id)}
                  onChange={() => toggle(a.id)}
                  data-testid="account-checkbox"
                  data-account={a.id}
                />
                <span className="account-name">{a.name}</span>
              </label>
              <button type="button" className="btn-quiet account-only" onClick={() => set(new Set([a.id]))} aria-label={`Only ${a.name}`}>
                only
              </button>
            </li>
          ))}
        </ul>
      )}
      </div>
    </>
  );
}
