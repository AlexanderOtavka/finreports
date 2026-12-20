# Prototype: categories as a projection of imports and a decision log

Status: prototype on branch `t3/event-sourced-categories`, stacked on #68. Not proposed for merge as is.

## The model

Two inputs, each with one writer, and one derived state written only by the materializer:

```mermaid
flowchart LR
  subgraph backend[Firefly / Plaid]
    FF[(ledger)]
  end
  subgraph inputs[Inputs]
    IMP["imports<br/>txn backend columns:<br/>amount, date, description, merchant,<br/>plaid_*, backend_category (+ from_plaid),<br/>rules_input_at, input_xid, replaces_txn_id"]
    LOG["decision_event (append-only)<br/>category_create / rename / delete / snapshot<br/>recategorize (pick) · rule_create / update / delete<br/>rule_backfill (per txn) · backend_recategorize"]
  end
  subgraph derived[Derived: written only by the materializer]
    CAT["category, category_alias"]
    TXC["txn.category_id, category_provenance"]
    PS["projection_state<br/>(snapshot + folded catalog)"]
  end
  WB["category_writeback<br/>(what we wrote, recorded before the PUT)"]
  VIEW["category_writeback_pending (view)<br/>= derived name ≠ backend's"]

  FF -- "listChanges" --> SYNC[sync]
  SYNC -- "upsert raw facts" --> IMP
  SYNC -- "a non-echo category change<br/>(timestamped with backend updated_at)" --> LOG
  WB -. "echo check" .-> SYNC
  USER[user actions:<br/>pick, create, rename, delete, rules] --> LOG
  LOG --> MAT["materialize()<br/>fold(log) + project(import, decisions, catalog)<br/>only what changed since the last snapshot"]
  IMP --> MAT
  MAT --> CAT & TXC & PS
  TXC --> VIEW
  CAT --> VIEW
  WB --> VIEW
  VIEW --> REC["reconciler (pushDirty)"]
  REC -- "record, then PUT" --> WB
  REC -- "setCategory" --> FF
```

- **Imports**: sync upserts what the backend reports into `txn`'s backend columns. It looks up no
  category. `backend_category` now only ever holds what the backend reported, never what we wrote.
- **Log**: `decision_event`, which before this was audit-only, is now read back. It gains `payload`,
  `effective_at` and `xid`, plus actions for the catalog and for backend edits. Sync appends
  `backend_recategorize` when the backend's category changed and the change isn't the echo of a
  write we recorded in `category_writeback`.
- **Fold** (`src/server/projection/catalog.ts`, pure): the log becomes the category tree, the
  former names (aliases plus deleted categories' names, newest claim wins), `replacedBy`, and
  every rule's versions with their times. An event the current catalog can't apply as written
  (a create of a live name, a rename onto one) is skipped deterministically.
- **Projection** (`src/server/projection/project.ts`, pure), in order:
  1. The newest explicit decision: a pick here (`manual`) or a backend edit (`backend`), newest by
     effective time.
  2. A backfill newer than the transaction's last rule-input change.
  3. A non-Plaid backend label.
  4. The newest matching rule *as it stood at `rules_input_at`*.
  5. Plaid's category.

  Every id resolves through `replacedBy` and every name through the former names at projection
  time. A decision that resolves to nothing (its category was deleted with no replacement) falls
  through to the next step.
- **Materializer** (`src/server/projection/materialize.ts`): `inTransaction` calls it after every
  commit, so writers read their own writes. A run takes a snapshot and diffs it against the last
  run's with `pg_visible_in_snapshot` on the writers' `xid8`. A transaction that took a lower id
  but committed later is therefore not missed (tested), with no gap-prone id cursor. It re-projects:
  - transactions with new decisions;
  - transactions with new or changed imports;
  - posted transactions that replaced either of those;
  - transactions touched by the catalog diff: ids or names that now resolve elsewhere, and imports
    whose `rules_input_at` is on or after a new rule version.

  Only the materializer's own runs are serialized, by an advisory lock. Sync and user actions
  never wait on it or on each other. That makes #68's lock unnecessary: a delete or rename racing
  a sync gives the same state in every commit order, including a delete committed inside the
  sync's open transaction (tested).
- **Write-back** is a reconciler over a view. It writes a transaction's category when the category
  was chosen here (`manual` or `rule:N`) and its name differs from what the backend has, or from
  what we last wrote successfully and haven't seen back yet. The write is recorded before the PUT,
  so a sync that sees it come back knows it for an echo. `backend_dirty` is gone: it's that view.

### Rule semantics: same as today

A rule change does **not** re-categorize transactions it already reached. Rules apply as they
stood when a transaction's rule inputs last changed (`rules_input_at`: import, new description,
amount, account, date or merchant, or a change of the backend's label). To reach older ones you
backfill, and a backfill is logged per transaction as `rule_backfill`, as before.

I kept this because the alternative (always apply the current rules) silently rewrites history
whenever a rule is edited, and the UI's "apply to past" switch exists for that choice. Defining
it by time keeps it a pure function of the data, so a full rebuild agrees with the incremental
result. The cost is that the projection needs each rule's version history, which the log
already has.

Small deviations from today, all deliberate:

- A backfill no longer overrides a backend edit that is *newer* than it. Newest wins.
- A rule-set category whose inputs change and which no rule matches any more falls back to
  Plaid's category instead of keeping the stale rule category.
- Deleting a category logs one `category_delete` decision, not one per transaction moved.
  `rewriting` and `moved` are counts, not writes.

## What worked

- **Order independence came cheaply.** Resolving at projection time instead of at write time
  removed the race entirely; nothing needed a lock. The interleaved test is exactly #68's bug,
  and it passes.
- **Newest-wins between a pick and a backend edit is easy once both are timestamped decisions.**
  Echo detection with a recorded-before-PUT write table works, including when a failed push
  leaves the backend edit in place and the next sync sees it late (tested).
- **The `xid8` snapshot diff** gives incremental processing without the outbox-gap problem. It
  costs a few lines of SQL.
- **The existing API and PWA work unchanged.** All 211 existing tests still pass after fixture
  updates, and smoke passes on phone, desktop and installed. 21 new tests cover the pure fold and
  projection (12) and the DB behaviour (9). A full rebuild after a long mixed scenario (syncs,
  picks, backfills, backend edits, rename, two deletes, a new category) changes nothing.
- **The migration converts current state to log events**: a `category_snapshot`, plus
  `backend_recategorize` for rows that were `backend`. Projecting it gives back the same
  categories (tested on a small fixture).

## What didn't, or is only half done

- **Merchants and gifts are still mutable `txn` columns.** Rules match on the merchant, so the
  projection reads the *current* merchant. Every merchant write therefore has to bump
  `input_xid` and `rules_input_at`: a coupling to remove by moving merchants into the same model.
- **Catalog-level work isn't incremental.** Each run refolds every catalog event (categories and
  rule versions: hundreds) and diffs the result against the stored catalog. Transactions are
  incremental; the catalog isn't. That's fine at this size. A snapshot plus "refold only when an
  event arrives out of id order" would fix it.
- **Implicit categories are order dependent.** A backend name nothing knows becomes a category,
  as before, now logged by the materializer as a `system:backend` decision. If a sync brings an
  unknown name "Espresso" and a rename to "Espresso" races it, the winner depends on which the
  materializer sees first. The race test deliberately avoids this case. Options: stop
  auto-creating and leave the transaction uncategorized with a suggestion, or let a rename absorb
  an implicit category of the same name.
- **Materializer latency is on the write path.** The PWA posts a pick in the background and then
  reloads, so a slow materialize shows up as a stale list. Smoke caught exactly this: a
  key-order bug made each run rewrite ~120 category rows. It's fixed and covered by a test, but
  writes should stay O(changed).
- **Calling it from `inTransaction` is implicit.** Every transaction, logins included, triggers a
  run (cheap when nothing changed). In production, run it explicitly from the writers, or from
  `LISTEN/NOTIFY`.
- **Timestamps**: backend edits are dated by the backend's `updated_at` (clamped to now). That
  can postdate the category edit itself if another field changed later, and it trusts the
  backend's clock. Times are compared at millisecond precision.
- **The export now includes catalog events** (seeding included). Tests and smoke filter
  `system:*` actors. The ML consumer needs the same filter, or the export should drop them.

## Open questions

1. Should Firefly edits live in the log (as built, per the design) or only on the import row as
   `category_changed_at`? The import row would keep the log purely "decisions made here" and
   make sync write only imports, but it loses the audit history of backend edits.
2. Should a backfill beat a newer backend edit? Today it did. Here, newest wins.
3. How should implicit categories behave? See above.
4. Should `decision_event`'s legacy per-txn snapshot columns stay the ML export format, or should
   the export become a view over the log?
5. How should the projection's output leave the database: columns on `txn` (as here, for
   compatibility) or a separate `txn_category` table, so that sync and the materializer never
   take row locks on the same rows?

## Estimate to productionize

About 2–3 weeks of focused work:

| Work | Time |
| --- | --- |
| Merchants and gifts in the same model, so rules read projected inputs | 4–5 days |
| Explicit materialize calls, a background loop or `LISTEN/NOTIFY`, metrics | 1–2 days |
| Incremental catalog fold, projected-output table, load test at 100k txns | 2–3 days |
| Migration dry run against a production copy, diffing old vs projected state, with a report | 2 days |
| Decisions on the open questions, plus the export format | 1–2 days |
| Hardening: microsecond timestamps, implicit-category policy, docs | 2 days |

## Files

- `migrations/014_event_sourced_categories.sql`
- `src/server/projection/{catalog,project,materialize}.ts`
- Writers changed: `sync.ts` (imports and backend edits only, reconciler), `actions.ts`,
  `categories.ts`, `category-delete.ts`, `rules.ts` (no category writes)
- Tests: `test/fold.test.ts` (pure), `test/event-sourced.test.ts` (race in three orders,
  newest-wins, out-of-order commit, incremental = rebuild), plus a migration test in
  `test/migrations.test.ts`
