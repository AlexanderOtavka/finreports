# Categories, merchants and gifts as a projection

A transaction's category, merchant and gift, and the category tree itself, are not stored as
decided. They are projected from two inputs, each with exactly one writer:

- **imports** (`txn_import`): what the backend reports, written only by sync;
- **the decision log** (`decision_event`, append-only): every decision, made here or in the
  backend.

Everything else is derived, and written only by the materializer. A sync and a rename, a delete
or a pick can commit in any order, or interleave, and end in the same state. No lock is needed.

```mermaid
flowchart LR
  subgraph backend[Firefly / Plaid]
    FF[(ledger)]
  end
  subgraph inputs[Inputs: one writer each]
    IMP["txn_import (sync)<br/>what the backend reports: amount, date, description,<br/>backend_category (+ from_plaid, ours), backend_merchant,<br/>source_merchant, rules_input_at, input_xid, replaces_txn_id"]
    LOG["decision_event (append-only)<br/>picks, renames, gifts · rule versions · backfills<br/>category create / rename / delete · backend edits<br/>migrated_state (014's snapshot of the old model)"]
  end
  subgraph derived[Derived: written only by the materializer]
    DER["txn_derived<br/>category, merchant, gift + provenance"]
    CAT["category, category_alias"]
    PS["projection_state<br/>(snapshot, folded catalog)"]
  end
  VIEW["txn (view) = import ⋈ derived<br/>what every reader reads"]
  WB["writeback<br/>(what we wrote, recorded before the PUT)"]
  PEND["category_ / merchant_writeback_pending (views)<br/>derived ≠ what the backend has"]

  FF -- "listChanges" --> SYNC[sync]
  SYNC -- "upsert" --> IMP
  SYNC -- "a change made there, not our echo<br/>(dated by the backend's updated_at)" --> LOG
  WB -. "echo?" .-> SYNC
  USER["people: pick, rename, gift,<br/>rules, create / rename / delete"] --> LOG
  IMP -- "NOTIFY on commit" --> MAT
  LOG -- "NOTIFY on commit" --> MAT
  MAT["materialize()<br/>fold(log) + project(import, decisions, catalog)<br/>only what changed since the last snapshot"]
  MAT --> DER & CAT & PS
  IMP --> VIEW
  DER --> VIEW
  VIEW --> PEND
  WB --> PEND
  PEND --> REC["reconciler (pushDirty)"]
  REC -- "record, then PUT" --> WB
  REC -- "setCategory / setMerchant" --> FF
```

## The inputs

**Imports.** Sync upserts what the backend reports and decides nothing. It keeps three facts it
used to throw away: whether the backend's category is the one its importer derived from Plaid's
(`backend_category_from_plaid`), whether it is one we wrote (`backend_category_ours`), and the
backend's own merchant with our echoes left out (`source_merchant`, what merchant rules match).
`rules_input_at` is when what rules look at last changed (import; a new description, amount,
account, date or type; a merchant or category change made in the backend). `replaces_txn_id`
links a posted transaction to its pending authorization.

**The log.** Every decision is an event, read back by the projection:

| Decision | Action | Written by |
| --- | --- | --- |
| A pick here | `recategorize` (`manual`) | the API |
| A merchant renamed here | `rename`, or `recategorize` with `payload.merchant` | the API |
| A gift marked or unmarked | `gift`, `ungift` | the API |
| A rule saved or deleted | `rule_create`, `rule_update`, `rule_delete` | the API |
| A rule applied to the past | `rule_backfill` (`payload`: what it set), `gift` with a rule | the API |
| A category created, renamed, deleted | `category_create`, `category_rename`, `category_delete` | the API, seeding, the materializer |
| A category or merchant changed in the backend | `backend_recategorize`, `backend_rename` | sync |
| The old model's state | `migrated_state` (one per transaction), `category_snapshot` | migration 014 |

A decision made in the backend is dated by the backend's `updated_at` (`effective_at`), clamped
to between when sync last saw the transaction and now. Times compare at microsecond precision.

**Echoes.** The reconciler records every write in `writeback` before it sends it. When sync sees
a category or merchant come back that matches a write it has not seen back yet, it is our own
echo: it records it as seen, and logs nothing.

## The projection

`project(import, decisions, catalog)` is pure (`src/server/projection/project.ts`), and so is
`foldCatalog(log)` (`catalog.ts`). Each field is the newest decision in force, falling back to
the rules and then to what the backend reports:

**Merchant** (first: category and gift rules match on it)

1. The newest of: a rename here (`manual`), a change in the backend (`edited`), a backfill of a
   merchant rule (`rule:<id>`, never over `manual`).
2. The newest merchant rule as it stood at `rules_input_at`, matching the transaction as the
   backend has it (never a transfer).
3. The backend's merchant (`backend`).

**Category**

1. The newest explicit decision: a pick here (`manual`) or a change in the backend (`backend`).
2. A backfill (`rule:<id>`) newer than the last change of the rule inputs.
3. The backend's own category, if it is neither Plaid's nor ours (`backend`).
4. The newest matching category rule as it stood when the rule inputs last changed:
   `rules_input_at`, or a newer merchant decision.
5. Plaid's category, mapped onto the tree (`plaid`).

**Gift**

1. The newest mark or unmark by hand (`manual`, `manual:off`).
2. A gift rule's mark, from a backfill or from the newest gift rule matching at
   `rules_input_at`. It holds until the rule is saved again in a version that no longer
   matches. Deleting the rule keeps it.
3. For a posted transaction, the gift of the pending one it replaces, however it was marked.

A posted transaction also inherits its pending one's category picks and backfills.

Categories resolve through deletions (`replacedBy`) and backend names through renames and
deletions (former names) at projection time, which is what makes the order of commits
irrelevant. A decision whose category resolves to nothing falls through to the next step.

### Rule semantics: as before

A rule change does **not** re-categorize transactions it already reached. Rules apply as they
stood when a transaction's rule inputs last changed, and reaching older ones takes a backfill,
which is logged per transaction. Defining this by time keeps it a pure function of the inputs,
so a rebuild gives the incremental result. The UI's "apply to past" switch exists for exactly
this choice.

### Decisions taken

- **The newest decision wins** between here and the backend, for categories and merchants. A
  backfill no longer overrides a backend edit made after it.
- **Firefly edits are in the log** (`backend_recategorize`, `backend_rename`), not just on the
  import row. That keeps an audit trail, and gives the ML export the backend's decisions too.
- **Implicit categories give way.** A name the backend uses that nothing knows still becomes a
  top-level category, logged by the materializer as `system:backend`. If a person then creates
  a category with that name, or renames one to it, the implicit one is archived and replaced by
  theirs. That makes "sync brings an unknown name" racing "someone renames a category to it"
  end the same in every order (tested). Only a category nobody has renamed and that has no
  subcategories gives way.

### Behaviour changes from before

- A backfill no longer overrides a backend edit newer than it. Neither does a pending local
  merchant rename: before, a merchant waiting to be written always beat the backend's.
- A rule-set category whose inputs change, with no rule matching any more, falls back to
  Plaid's category instead of keeping the stale rule category.
- A gift rule's mark is looked at again when the transaction's inputs change. Before, a mark,
  once made, stayed until the rule was edited. A posted transaction still keeps its pending
  one's mark.
- Unmarking gifts because a gift rule was edited is derived. No more `ungift` events are
  logged for it; the count is still returned.
- Deleting a category logs one `category_delete`, not one event per transaction moved.
- `backend_category` and `backend_merchant` only ever hold what the backend reported, so after
  a write-back they update at the next sync.
- Merchant rules match the backend's own merchant, ignoring echoes. Before, after a write-back
  they matched the name we had written.
- The decision export leaves out the system's entries (`system:*`).

## The materializer

`src/server/projection/materialize.ts` is the only writer of `txn_derived`, `category` and
`category_alias`.

- **Explicit.** Every writer calls it once its transaction commits (`commitAndProject`), so it
  reads its own writes. `ProjectionService` runs it when another process commits: the inputs'
  triggers `NOTIFY finreports_projection`, and it also runs every minute in case a notification
  was missed. Runs are serialized by an advisory lock; queued runs for the same database are
  shared.
- **Incremental, without gaps.** A run takes a snapshot and diffs it against the last run's
  with `pg_visible_in_snapshot` on the writers' `xid8`. A transaction that took a lower id but
  committed later is not missed (tested). It re-projects the transactions with new decisions,
  new or changed imports, posted heirs of those, and whatever the catalog diff touches.
- **Incremental catalog.** New catalog events are folded onto the stored catalog. If one
  committed out of id order, the whole catalog is folded again (tested).
- **Separate output.** Derived values live in `txn_derived`, so the materializer never waits on
  a row lock sync holds. `txn` is a view over both, so readers didn't change.
- **Observable.** `GET /api/status` has `projection`: runs, failures, the last run's duration,
  how much it projected and changed, and when the projection was last brought up to date (by
  any process). Runs slower than 2 s are logged.

### At 100,000 transactions

`npm run bench` (in `nix develop`). 2,000 merchants, 60 rules and 5,000 picks; one run:

| Write | ms | Projected | Changed |
| --- | ---: | ---: | ---: |
| full rebuild | 6328 | 100000 | 0 |
| nothing new | 25 | 0 | 0 |
| a pick (end to end) | 33 | 1 | 1 |
| a sync updating 1,000 imports | 296 | 1000 | 24 |
| a sync inserting 1,000 imports | 242 | 1000 | 1000 |
| a rule saved, not backfilled | 42 | 0 | 0 |
| a rule saved, backfilled (48 transactions) | 1860 | 48 | 48 |
| a rename (of a category with 10,156 transactions) | 30 | 0 | 0 |
| a delete into another (10,156 transactions) | 1067 | 15123 | 10156 |

The backfill's time is in finding its candidates, which loads every transaction and matches
them in JavaScript, as before. The projection's part is small. Incremental and rebuilt results
are compared at the end, and are equal.

## Migration 014

One transaction. If it fails, it rolls back and the app doesn't start.

1. `txn` becomes `txn_import`; the derived columns move to `txn_derived`, and `txn` becomes the
   view. `report_txn` is recreated over the view.
2. Each transaction's state as the old model left it is logged as one `migrated_state`, dated
   when it was last decided (the newest of its last sync, category change and logged decision).
   So are the category tree, the former names and every rule's versions (`category_snapshot`).
   Events logged before 014 (schema 1–3) are superseded by these, so the migrated projection is
   the old state by construction. A person's choice (`manual`, `backend`, `edited`) holds for
   good. A rule's or Plaid's holds until the transaction's inputs next change, as the old
   `needs_rules` did.
3. `backend_dirty` and `merchant_dirty` become the `*_writeback_pending` views.

The migration test builds a database at 013 with rows in every state the old model could leave
them in, and runs the dry run on it: no differences.

**Dry run against production.** `scripts/check-event-sourced-migration.sh` takes a read-only dump
of `finance_reports`, as the 007–010 check did, restores it into a throwaway PostgreSQL,
migrates, projects, rebuilds, and reports what differs. It prints counts and transaction ids
only, never what a transaction says. `npm run dry-run -- --copy` does the same on any copy.

**Going back** after deploying needs a backup from before it. The old code can't read the new
schema.

## Still open

- **The production dry run** needs to be run by someone who can `exec` into the database pod.
- **Rules are in two places**: the `rule` tables, which assign ids and serve the rules list, and
  the log, which the projection reads. They are written in the same transaction. Deriving the
  tables from the log too would remove the duplicate.
- **A backfill's candidate search** scans every transaction (1.9 s at 100k). It could use the
  projection's inputs in SQL, or an index on the description key.
- **A full rebuild** takes about 6 s at 100k transactions. That's fine for a recovery tool, but
  it shouldn't run at startup.

## Files

- `migrations/014_event_sourced_categories.sql`
- `src/server/projection/`: `catalog.ts` and `project.ts` (pure), `materialize.ts`,
  `dry-run.ts`, `time.ts`
- Writers: `sync.ts` (imports, backend edits, the reconciler), `actions.ts`, `rules.ts`,
  `categories.ts`, `category-delete.ts`. They only append to the log or write imports.
- Tests:
  - `test/fold.test.ts`: the pure fold and projection.
  - `test/event-sourced.test.ts`: races in three orders, including an implicit category's;
    newest-wins for categories and merchants; echoes; out-of-order commits; the catalog
    refold; NOTIFY; and incremental against a rebuild after a long mixed scenario.
  - `test/migrations.test.ts`: the 014 dry run on a fixture.
  - `test/bench.test.ts`: the load test.
