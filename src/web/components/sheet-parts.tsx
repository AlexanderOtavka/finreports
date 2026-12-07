import { useMemo, useState, type ReactNode } from "react";
import type { CategoryDto } from "../../shared/api.js";
import type { CategoryTree } from "../categories.js";

/**
 * The pieces the sheets share (transaction, rule, recurring): read first, edit second. A title
 * that says what it is, label and value rows, grouped lists, and editors as pages of their own.
 */

export const Icon = ({ d, size = 14, className }: { d: string; size?: number; className?: string }) => (
  <svg className={`ts-icon${className ? ` ${className}` : ""}`} viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
    <path d={d} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
export const CHEVRON = "m6 3 5 5-5 5";
export const BACK = "M10 3 5 8l5 5";
export const PENCIL = "M11.2 2.3a1.5 1.5 0 0 1 2.1 2.1L5.6 12.1 2.5 13l.9-3.1z";
export const EXTERNAL = "M9 2h5v5M14 2 7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5";
export const FUNNEL = "M2 3h12L9.5 8.5V13l-3 1.5V8.5z";
export const CLOSE = "M4 4l8 8M12 4l-8 8";
export const CHECK = "M3 8.5 6.5 12 13 4.5";

/** A label and its value, one row of a sheet's details. */
export const Detail = ({ label, children, mono = false, testId }: { label: ReactNode; children: ReactNode; mono?: boolean; testId?: string }) => (
  <div className="ts-detail" data-testid={testId}>
    <dt>{label}</dt>
    <dd className={mono ? "mono" : undefined}>{children}</dd>
  </div>
);

export const CloseButton = ({ onClose }: { onClose(): void }) => (
  <button type="button" className="ts-close" onClick={onClose} aria-label="Close">
    <Icon d={CLOSE} size={16} />
  </button>
);

/** An editor's page: back, and its title. */
export const PageHead = ({ title, onBack }: { title: string; onBack(): void }) => (
  <header className="ts-page-head">
    <button type="button" className="ts-back" onClick={onBack} data-testid="editor-back">
      <Icon d={BACK} size={16} /> <span className="ts-text">Back</span>
    </button>
    <h2 id="sheet-title" className="ts-page-title">
      {title}
    </h2>
  </header>
);

/** A category's chart color, as a dot. */
export function CategoryDot({ id, categories, categoryColor }: { id: string | null; categories: CategoryTree; categoryColor?(topId: string): string | null }) {
  const c = id ? categories.byId.get(id) : undefined;
  const color = c ? categoryColor?.(c.parentId ?? c.id) : null;
  return <span className="ts-dot" style={color ? { background: color } : undefined} aria-hidden="true" />;
}

/** The category as a pill: its name and parent, tapped to change it. */
export function CategoryPill({
  id,
  categories,
  categoryColor,
  changed,
  placeholder = "Pick a category",
  onClick,
}: {
  id: string | null;
  categories: CategoryTree;
  categoryColor?(topId: string): string | null;
  changed: boolean;
  placeholder?: string;
  onClick(): void;
}) {
  const parent = id ? categories.parentName(id) : null;
  return (
    <button type="button" className={`ts-pill${changed ? " changed" : ""}${id ? "" : " empty"}`} onClick={onClick} data-testid="edit-category">
      <CategoryDot id={id} categories={categories} categoryColor={categoryColor} />
      <span className="ts-text ts-pill-text">
        <span className="ts-pill-name">{id ? categories.name(id) : placeholder}</span>
        {parent && (
          <>
            {" "}
            <span className="ts-pill-parent">{parent}</span>
          </>
        )}
      </span>
      <Icon d={CHEVRON} size={12} className="ts-chevron" />
    </button>
  );
}

interface CategoryPageProps {
  categories: CategoryTree;
  /** The one checked. */
  selected: string | null;
  /** What it is now, and who set it. */
  current?: { id: string; note?: string | null } | null;
  /** The categories worth a tap first. */
  quick: readonly string[];
  /** Plaid's guess, when it differs. */
  plaid?: string | null;
  categoryColor?(topId: string): string | null;
  onPick(id: string): void;
}

/** The category's page: search; or what it is now, the suggestions, then every category. */
export function CategoryPage({ categories, selected, current, quick, plaid, categoryColor, onPick }: CategoryPageProps) {
  const [query, setQuery] = useState("");
  const results = useMemo(() => categories.search(query), [categories, query]);
  // Spending categories first: they are what gets recategorized.
  const kindOrder = { expense: 0, income: 1, transfer: 2 } as const;
  const tops = [...categories.tops].sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.sort - b.sort);

  const row = (c: CategoryDto, sub = false) => (
    <button
      key={c.id}
      type="button"
      role="option"
      aria-selected={selected === c.id}
      className={`ts-list-row${sub ? " sub" : ""}${selected === c.id ? " selected" : ""}`}
      onClick={() => onPick(c.id)}
      data-category-id={c.id}
    >
      {!sub && <CategoryDot id={c.id} categories={categories} categoryColor={categoryColor} />}
      <span className="ts-text ts-list-text">
        <span className="ts-list-name">{c.name}</span>
        {c.parentId && !sub && (
          <>
            {" "}
            <span className="ts-list-parent">{categories.name(c.parentId)}</span>
          </>
        )}
      </span>
      {selected === c.id && <Icon d={CHECK} size={16} className="ts-list-end ts-check" />}
    </button>
  );

  return (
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
          {results.length > 0 ? results.map((c) => row(c)) : <p className="empty">No category matches “{query}”.</p>}
        </div>
      ) : (
        <>
          {current && categories.byId.has(current.id) && (
            <>
              <span className="ts-label">
                Now{current.note && <span className="ts-label-note"> · {current.note}</span>}
              </span>
              <div className="ts-list">{row(categories.byId.get(current.id)!)}</div>
            </>
          )}
          {quick.length > 0 && (
            <>
              <span className="ts-label">Suggested</span>
              <div className="ts-list" role="listbox" aria-label="Suggested categories">
                {quick.map((id) => row(categories.byId.get(id)!))}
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
                {row(top)}
                {(categories.children.get(top.id) ?? []).map((c) => row(c, true))}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
