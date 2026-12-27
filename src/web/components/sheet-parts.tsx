import { createContext, useContext, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type { CategoryDto, CategoryUsageDto, DeleteCategoryResponse } from "../../shared/api.js";
import type { CategoryKind } from "../../shared/taxonomy.js";
import type { NewCategory } from "../api.js";
import type { CategoryTree } from "../categories.js";

/**
 * Changes to the categories, made on the server and then in the tree, for every category page
 * under it (the transaction's, a rule's). Without them, the pages only pick.
 */
export interface CategoryActionsValue {
  create(input: NewCategory): Promise<CategoryDto>;
  rename(id: string, name: string): Promise<CategoryDto>;
  /** What deleting it would move. */
  usage(id: string, signal?: AbortSignal): Promise<CategoryUsageDto>;
  /** Deletes it and its subcategories, sending what is in them to `replacementId` (or none). */
  remove(id: string, replacementId: string | null): Promise<DeleteCategoryResponse>;
}
export const CategoryActions = createContext<CategoryActionsValue | null>(null);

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
export const PLUS = "M8 3v10M3 8h10";
export const TRASH = "M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4";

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

/** Spending categories first: they are what gets recategorized. */
const KIND_ORDER = { expense: 0, income: 1, transfer: 2 } as const;
const KIND_LABELS: Array<[CategoryKind, string]> = [
  ["expense", "Spending"],
  ["income", "Income"],
  ["transfer", "Transfer"],
];
/** How many parents the search offers to add a new name under, at a tap. */
const QUICK_PARENTS = 3;

interface Draft {
  name: string;
  /** Where it goes: a top-level category, or null for top-level itself. */
  parentId: string | null;
  kind: CategoryKind;
}

/**
 * The category's page: search; or what it is now, the suggestions, then every category. A
 * search that names no category offers to add it, under the top-level categories it found, or
 * anywhere (the form), and the new category is picked at once.
 */
export function CategoryPage({ categories, selected, current, quick, plaid, categoryColor, onPick }: CategoryPageProps) {
  const actions = useContext(CategoryActions);
  const create = actions?.create;
  const [query, setQuery] = useState("");
  /** Tapping a category edits it (rename, delete) instead of picking it. */
  const [editMode, setEditMode] = useState(false);
  const [managing, setManaging] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const results = useMemo(() => categories.search(query), [categories, query]);
  const tops = sortedTops(categories);
  const liveQuick = quick.filter((id) => categories.live(id));

  // In sentence case, as the tree's names are ("pet" → "Pet"); the form can change it.
  const name = query.trim().replace(/^\p{Ll}/u, (ch) => ch.toUpperCase());
  const exact = categories.named(name);
  // The top-level categories of what the search found: the likely homes of a new name.
  const homes = [...new Set(results.map((c) => c.parentId ?? c.id))]
    .map((id) => categories.byId.get(id)!)
    .filter(Boolean)
    .slice(0, QUICK_PARENTS);

  const add = async (input: Draft) => {
    if (!create || busy) return;
    setBusy(true);
    setError(null);
    try {
      const made = await create({ name: input.name.trim(), parentId: input.parentId, ...(input.parentId ? {} : { kind: input.kind }) });
      setDraft(null);
      onPick(made.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const row = (c: CategoryDto, sub = false) => (
    <button
      key={c.id}
      type="button"
      role="option"
      aria-selected={!editMode && selected === c.id}
      className={`ts-list-row${sub ? " sub" : ""}${!editMode && selected === c.id ? " selected" : ""}`}
      onClick={() => (editMode ? setManaging(c.id) : onPick(c.id))}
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
      {editMode ? (
        <Icon d={PENCIL} size={14} className="ts-list-end ts-edit-icon" />
      ) : (
        selected === c.id && <Icon d={CHECK} size={16} className="ts-list-end ts-check" />
      )}
    </button>
  );

  const managed = managing && categories.live(managing) ? categories.byId.get(managing)! : null;
  if (managed && actions) {
    return (
      <CategoryManage
        key={managed.id}
        category={managed}
        categories={categories}
        categoryColor={categoryColor}
        actions={actions}
        onDone={(deleted) => {
          setManaging(null);
          // The one picked is gone: where its transactions went instead.
          if (deleted?.replacementId && selected && deleted.removed.includes(selected)) onPick(deleted.replacementId);
        }}
      />
    );
  }

  /** A row that adds something: a plus where the dot would be. */
  const addRow = (key: string, label: ReactNode, onClick: () => void, testId: string, parent?: string) => (
    <button key={key} type="button" className="ts-list-row ts-add-row" onClick={onClick} disabled={busy} data-testid={testId} data-parent-id={parent}>
      <span className="ts-add-icon" aria-hidden="true">
        <Icon d={PLUS} size={14} />
      </span>
      <span className="ts-text ts-list-text">{label}</span>
    </button>
  );

  if (draft) {
    const draftName = draft.name.trim();
    const taken = categories.named(draftName);
    const parent = draft.parentId ? categories.byId.get(draft.parentId) : undefined;
    const submit = (e: FormEvent) => {
      e.preventDefault();
      if (draftName && !taken) void add(draft);
    };
    const parentRow = (c: CategoryDto | null) => {
      const id = c?.id ?? null;
      const on = draft.parentId === id;
      return (
        <button
          key={id ?? ""}
          type="button"
          role="radio"
          aria-checked={on}
          className={`ts-list-row${on ? " selected" : ""}`}
          onClick={() => setDraft({ ...draft, parentId: id })}
          data-testid="new-category-parent"
          data-parent-id={id ?? ""}
        >
          {c ? <CategoryDot id={c.id} categories={categories} categoryColor={categoryColor} /> : <span className="ts-dot ts-dot-none" aria-hidden="true" />}
          <span className="ts-text ts-list-text">
            <span className="ts-list-name">{c ? c.name : "Nothing: a top-level category"}</span>
          </span>
          {on && <Icon d={CHECK} size={16} className="ts-list-end ts-check" />}
        </button>
      );
    };
    return (
      <form className="ts-page ts-new-category" onSubmit={submit} data-testid="category-editor">
        <span className="ts-label">New category</span>
        <input
          type="text"
          className="search ts-input"
          value={draft.name}
          onChange={(e) => {
            setDraft({ ...draft, name: e.target.value });
            setError(null);
          }}
          placeholder="Name"
          aria-label="New category's name"
          maxLength={80}
          autoComplete="off"
          enterKeyHint="done"
          autoFocus
          data-testid="new-category-name"
        />
        {taken && (
          <p className="sheet-hint" data-testid="new-category-taken">
            There is a {categories.path(taken.id)} already ·{" "}
            <button type="button" className="link-button" onClick={() => onPick(taken.id)}>
              Pick it
            </button>
          </p>
        )}
        {!draft.parentId && (
          <>
            <span className="ts-label">Counts as</span>
            <div className="ts-segmented" role="radiogroup" aria-label="Counts as">
              {KIND_LABELS.map(([kind, label]) => (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={draft.kind === kind}
                  className={draft.kind === kind ? "selected" : undefined}
                  onClick={() => setDraft({ ...draft, kind })}
                  data-testid={`new-category-kind-${kind}`}
                >
                  <span className="ts-text">{label}</span>
                </button>
              ))}
            </div>
          </>
        )}
        <span className="ts-label">Inside</span>
        <div className="ts-list" role="radiogroup" aria-label="Inside">
          {parentRow(null)}
          {tops.map((c) => parentRow(c))}
        </div>
        <div className="ts-new-category-actions">
          {error && (
            <p className="error ts-new-category-error" role="alert" data-testid="new-category-error">
              {error}
            </p>
          )}
          <button type="button" className="link-button ts-new-category-cancel" onClick={() => (setDraft(null), setError(null))} data-testid="new-category-cancel">
            <span className="ts-text">Cancel</span>
          </button>
          <button type="submit" className="btn-primary ts-primary" disabled={!draftName || !!taken || busy} data-testid="new-category-save">
            <span className="ts-text">
              {busy ? "Adding…" : draftName ? `Add ${draftName}${parent ? ` to ${parent.name}` : ""}` : "Add category"}
            </span>
          </button>
        </div>
      </form>
    );
  }

  const openForm = (initial: Partial<Draft> = {}) => {
    setError(null);
    setDraft({ name: name, parentId: null, kind: "expense", ...initial });
  };

  return (
    <div className="ts-page" data-testid="category-editor">
      <input
        type="search"
        className="search ts-input"
        placeholder={editMode ? "Search categories to edit" : create ? "Search or add a category" : "Search categories"}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setError(null);
        }}
        aria-label="Search categories"
        data-testid="category-search"
      />
      {query ? (
        <>
          {(results.length > 0 || !create || exact) && (
            <div className="ts-list" role="listbox" aria-label="Categories found">
              {results.length > 0 ? results.map((c) => row(c)) : <p className="empty">No category matches “{query}”.</p>}
            </div>
          )}
          {create && !editMode && name && !exact && (
            <>
              <span className="ts-label">Add “{name}”</span>
              <div className="ts-list" data-testid="add-category">
                {homes.map((h) =>
                  addRow(
                    h.id,
                    <>
                      <span className="ts-list-name">{name}</span> <span className="ts-list-parent">in {h.name}</span>
                    </>,
                    () => void add({ name, parentId: h.id, kind: h.kind }),
                    "add-category-in",
                    h.id,
                  ),
                )}
                {addRow("elsewhere", homes.length > 0 ? "Somewhere else…" : <>Add <span className="ts-list-name">{name}</span>…</>, () => openForm(), "add-category-elsewhere")}
              </div>
              {error && (
                <p className="error ts-new-category-error" role="alert" data-testid="new-category-error">
                  {error}
                </p>
              )}
            </>
          )}
        </>
      ) : (
        <>
          {editMode && (
            <p className="sheet-hint" data-testid="category-edit-hint">
              Tap a category to rename it or delete it.
            </p>
          )}
          {!editMode && current && categories.live(current.id) && (
            <>
              <span className="ts-label">
                Now{current.note && <span className="ts-label-note"> · {current.note}</span>}
              </span>
              <div className="ts-list">{row(categories.byId.get(current.id)!)}</div>
            </>
          )}
          {!editMode && liveQuick.length > 0 && (
            <>
              <span className="ts-label">Suggested</span>
              <div className="ts-list" role="listbox" aria-label="Suggested categories">
                {liveQuick.map((id) => row(categories.byId.get(id)!))}
              </div>
            </>
          )}
          {!editMode && plaid && (
            <p className="sheet-hint">
              Plaid guessed <strong>{plaid}</strong>
            </p>
          )}
          <div className="ts-label-row">
            <span className="ts-label">{editMode ? "Edit categories" : "All categories"}</span>
            {actions && (
              <button type="button" className="link-button ts-label-action" onClick={() => setEditMode(!editMode)} data-testid="category-edit-mode">
                <span className="ts-text">{editMode ? "Done" : "Edit"}</span>
              </button>
            )}
          </div>
          <div className="ts-list" role="listbox" aria-label="All categories" data-testid="all-categories">
            {tops.map((top) => (
              <div key={top.id} className="ts-list-group">
                {row(top)}
                {(categories.children.get(top.id) ?? []).map((c) => row(c, true))}
              </div>
            ))}
          </div>
          {create && !editMode && (
            <div className="ts-list ts-add-list">{addRow("new", "New category or subcategory", () => openForm(), "new-category")}</div>
          )}
        </>
      )}
    </div>
  );
}

/** The top-level categories, spending first. */
function sortedTops(categories: CategoryTree): CategoryDto[] {
  return [...categories.tops].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.sort - b.sort);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

interface ManageProps {
  category: CategoryDto;
  categories: CategoryTree;
  categoryColor?(topId: string): string | null;
  actions: CategoryActionsValue;
  /** With what was deleted, when it was. */
  onDone(deleted?: DeleteCategoryResponse): void;
}

/**
 * A category's own page, from the category page's Edit: its name, to change, and deleting it.
 * Its id stays through a rename, so the rules that set it and the transactions in it follow.
 */
function CategoryManage({ category, categories, categoryColor, actions, onDone }: ManageProps) {
  const [name, setName] = useState(category.name);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();
  const taken = categories.named(trimmed, category.id);
  const parent = category.parentId ? categories.byId.get(category.parentId) : undefined;
  const subs = categories.children.get(category.id) ?? [];

  if (deleting) {
    return <CategoryDelete category={category} categories={categories} categoryColor={categoryColor} actions={actions} onCancel={() => setDeleting(false)} onDone={onDone} />;
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!trimmed || taken || trimmed === category.name || busy) return;
    setBusy(true);
    setError(null);
    try {
      await actions.rename(category.id, trimmed);
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <form className="ts-page ts-new-category" onSubmit={submit} data-testid="category-manage">
      <span className="ts-label">Name</span>
      <input
        type="text"
        className="search ts-input"
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          setError(null);
        }}
        aria-label="Category name"
        maxLength={80}
        autoComplete="off"
        enterKeyHint="done"
        data-testid="category-rename"
      />
      {taken ? (
        <p className="sheet-hint" data-testid="category-rename-taken">
          There is a {categories.path(taken.id)} already.
        </p>
      ) : (
        <p className="sheet-hint">
          {parent ? (
            <>
              In <CategoryDot id={parent.id} categories={categories} categoryColor={categoryColor} /> {parent.name}.{" "}
            </>
          ) : subs.length > 0 ? (
            `${plural(subs.length, "subcategory", "subcategories")}. `
          ) : null}
          Its rules and transactions stay with it under the new name, and what you or a rule filed here is renamed in the ledger too.
        </p>
      )}
      <div className="ts-actions">
        <button type="button" className="ts-action ts-danger" onClick={() => setDeleting(true)} data-testid="category-delete">
          <Icon d={TRASH} size={14} />
          <span className="ts-text">Delete {category.name}…</span>
        </button>
      </div>
      <div className="ts-new-category-actions">
        {error && (
          <p className="error ts-new-category-error" role="alert" data-testid="category-manage-error">
            {error}
          </p>
        )}
        <button type="button" className="link-button ts-new-category-cancel" onClick={() => onDone()} data-testid="category-manage-cancel">
          <span className="ts-text">Cancel</span>
        </button>
        <button
          type="submit"
          className="btn-primary ts-primary"
          disabled={!trimmed || !!taken || trimmed === category.name || busy}
          data-testid="category-rename-save"
        >
          <span className="ts-text">{busy ? "Renaming…" : trimmed && trimmed !== category.name ? `Rename to ${trimmed}` : "Rename"}</span>
        </button>
      </div>
    </form>
  );
}

/**
 * Deleting a category: where what is in it goes. Its transactions move there now, its rules set
 * that one instead, and what Plaid or the ledger would put in it later goes there too: a rule,
 * of sorts, for the transactions to come. Or nowhere: uncategorized.
 */
function CategoryDelete({ category, categories, categoryColor, actions, onCancel, onDone }: ManageProps & { onCancel(): void }) {
  const gone = useMemo(() => categories.family(category.id), [categories, category.id]);
  // A subcategory's parent is the likely home; a top-level category's, a choice to make.
  const [target, setTarget] = useState<string | null | undefined>(category.parentId ?? undefined);
  const [query, setQuery] = useState("");
  const [usage, setUsage] = useState<CategoryUsageDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    actions
      .usage(category.id, ctl.signal)
      .then(setUsage)
      .catch((err: Error) => {
        if (!ctl.signal.aborted) setError(err.message);
      });
    return () => ctl.abort();
  }, [actions, category.id]);

  const found = useMemo(() => categories.search(query).filter((c) => !gone.has(c.id)), [categories, query, gone]);
  const subs = (categories.children.get(category.id) ?? []).length;
  const targetName = target === undefined ? null : target === null ? "Uncategorized" : categories.name(target);

  const remove = async () => {
    if (target === undefined || busy) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await actions.remove(category.id, target));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const choice = (c: CategoryDto | null, sub = false) => {
    const id = c?.id ?? null;
    const on = target === id;
    return (
      <button
        key={id ?? ""}
        type="button"
        role="radio"
        aria-checked={on}
        className={`ts-list-row${sub ? " sub" : ""}${on ? " selected" : ""}`}
        onClick={() => setTarget(id)}
        data-testid="delete-target"
        data-category-id={id ?? ""}
      >
        {!sub && (c ? <CategoryDot id={c.id} categories={categories} categoryColor={categoryColor} /> : <span className="ts-dot ts-dot-none" aria-hidden="true" />)}
        <span className="ts-text ts-list-text">
          <span className="ts-list-name">{c ? c.name : "Nowhere: leave them uncategorized"}</span>
          {c?.parentId && !sub && (
            <>
              {" "}
              <span className="ts-list-parent">{categories.name(c.parentId)}</span>
            </>
          )}
        </span>
        {on && <Icon d={CHECK} size={16} className="ts-list-end ts-check" />}
      </button>
    );
  };

  return (
    <div className="ts-page ts-new-category" data-testid="category-delete-page">
      <span className="ts-label">Delete {category.name}</span>
      <p className="ts-delete-summary" data-testid="category-usage">
        {usage
          ? `${plural(usage.txns, "transaction")} and ${plural(usage.rules, "rule")} are in ${category.name}${subs > 0 ? ` and its ${plural(subs, "subcategory", "subcategories")}, which go with it` : ""}.`
          : error
            ? null
            : "Counting what is in it…"}
      </p>
      <span className="ts-label">Send them to</span>
      <p className="sheet-hint ts-delete-hint">
        Its transactions move there now, and its rules set it instead. From then on, what Plaid or the ledger would have put in{" "}
        {category.name} goes there too.
      </p>
      <input
        type="search"
        className="search ts-input"
        placeholder="Search categories"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="Search where to send them"
        data-testid="delete-target-search"
      />
      <div className="ts-list" role="radiogroup" aria-label="Send them to">
        {query ? (
          found.length > 0 ? (
            found.map((c) => choice(c))
          ) : (
            <p className="empty">No category matches “{query}”.</p>
          )
        ) : (
          <>
            {choice(null)}
            {sortedTops(categories)
              .filter((t) => !gone.has(t.id))
              .map((top) => (
                <div key={top.id} className="ts-list-group">
                  {choice(top)}
                  {(categories.children.get(top.id) ?? []).filter((c) => !gone.has(c.id)).map((c) => choice(c, true))}
                </div>
              ))}
          </>
        )}
      </div>
      <div className="ts-new-category-actions">
        {error && (
          <p className="error ts-new-category-error" role="alert" data-testid="category-delete-error">
            {error}
          </p>
        )}
        <button type="button" className="link-button ts-new-category-cancel" onClick={onCancel} data-testid="category-delete-cancel">
          <span className="ts-text">Cancel</span>
        </button>
        <button type="button" className="btn-primary ts-primary ts-destructive" disabled={target === undefined || busy} onClick={() => void remove()} data-testid="category-delete-confirm">
          <span className="ts-text">{busy ? "Deleting…" : targetName ? `Delete, send to ${targetName}` : "Pick where they go"}</span>
        </button>
      </div>
    </div>
  );
}
