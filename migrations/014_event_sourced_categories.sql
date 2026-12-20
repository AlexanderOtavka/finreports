-- Categories become a projection of two disjoint inputs (prototype; see
-- docs/event-sourced-categories.md):
--
-- - imports: what the backend reports, written only by sync. These are `txn`'s backend columns
--   (date, amount, description, account, merchant as reported, Plaid's category, and
--   `backend_category`, the backend's category name, which is now only ever what the backend
--   reported), plus the few added below.
-- - the decision log: `decision_event`, append-only as before, now read back. It gains the
--   category catalog (create, rename, delete) and category changes made in the backend.
--
-- `txn.category_id` / `category_provenance` / `category_set_at`, `category` and
-- `category_alias` become materialized output, written only by the materializer
-- (src/server/projection/materialize.ts). Nothing else writes them.

-- The log. `payload` carries what the fixed columns cannot (a category's name and parent, the
-- backend's category name). `effective_at` is when a decision was made, where that is not when
-- it was logged (an edit in the backend, seen at the next sync); newest decision wins by it.
-- `xid` is the writing transaction, so the materializer can find what committed since its last
-- run without missing a transaction that committed out of id order. Columns and a constraint
-- only: a table rewrite fires no row triggers, so the append-only triggers have nothing to refuse.
ALTER TABLE decision_event
  ADD COLUMN payload jsonb,
  ADD COLUMN effective_at timestamptz,
  ADD COLUMN xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  DROP CONSTRAINT decision_event_action_check,
  ADD CONSTRAINT decision_event_action_check CHECK (action IN
    ('recategorize', 'rename', 'gift', 'ungift', 'recurring', 'unrecurring',
     'rule_create', 'rule_update', 'rule_delete', 'rule_backfill',
     'category_create', 'category_rename', 'category_delete', 'category_snapshot',
     'backend_recategorize'));
CREATE INDEX decision_event_xid_idx ON decision_event (xid);
CREATE INDEX decision_event_catalog_idx ON decision_event (id)
  WHERE action IN
    ('category_create', 'category_rename', 'category_delete', 'category_snapshot', 'rule_create', 'rule_update', 'rule_delete');

-- Imports gain what the projection needs and sync knew but did not keep.
ALTER TABLE txn
  -- `backend_category` is the one the backend's importer derived from Plaid's, untouched since.
  ADD COLUMN backend_category_from_plaid boolean NOT NULL DEFAULT false,
  -- When what rules look at last changed (new, or a new description, amount, account or
  -- merchant): rules are applied as they stood then.
  ADD COLUMN rules_input_at timestamptz NOT NULL DEFAULT now(),
  -- The transaction that last changed an input (see decision_event.xid).
  ADD COLUMN input_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  -- The pending transaction this posted one replaces: it inherits the decisions made on it.
  ADD COLUMN replaces_txn_id bigint,
  -- The newest write-back (category_writeback.id) the backend has been seen to have.
  ADD COLUMN writeback_seen bigint NOT NULL DEFAULT 0;
UPDATE txn SET
  backend_category_from_plaid = coalesce(category_provenance = 'plaid', false),
  rules_input_at = coalesce(category_set_at, first_seen_at);
CREATE INDEX txn_input_xid_idx ON txn (input_xid);
CREATE INDEX txn_rules_input_at_idx ON txn (rules_input_at);
CREATE INDEX txn_replaces_idx ON txn (replaces_txn_id) WHERE replaces_txn_id IS NOT NULL;
CREATE INDEX txn_backend_category_idx ON txn (lower(backend_category));

-- What we wrote to the backend, recorded before the write is sent: so that sync can tell the
-- echo of our own write from an edit made in the backend, and the reconciler what the backend
-- has now. Written only by the reconciler.
CREATE TABLE category_writeback (
  id         bigserial PRIMARY KEY,
  txn_id     bigint NOT NULL REFERENCES txn (id) ON DELETE CASCADE,
  name       text NOT NULL,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX category_writeback_txn_idx ON category_writeback (txn_id, id);

-- `backend_dirty` is derived: a category chosen here (by a person or a rule) whose name is not
-- what the backend has, or what we last wrote to it and it has not reported back since.
ALTER TABLE txn DROP COLUMN backend_dirty;
CREATE VIEW category_writeback_pending AS
SELECT t.id AS txn_id, t.backend, t.external_id, t.category_id, c.name
FROM txn t
JOIN category c ON c.id = t.category_id
WHERE t.deleted_at IS NULL
  AND (t.category_provenance = 'manual' OR t.category_provenance LIKE 'rule:%')
  AND c.name IS DISTINCT FROM coalesce(
    (SELECT w.name FROM category_writeback w
     WHERE w.txn_id = t.id AND w.status = 'done' AND w.id > t.writeback_seen
     ORDER BY w.id DESC LIMIT 1),
    t.backend_category);

-- The materializer's bookmark: the snapshot it last brought the projection up to, and the
-- catalog (categories, names, rule versions) folded as of it.
CREATE TABLE projection_state (
  name       text PRIMARY KEY,
  snapshot   text,
  catalog    jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO projection_state (name) VALUES ('categories');

-- What the old model kept only in mutable tables goes into the log, so that a fold of the log
-- alone gives it back:
--
-- - the category tree as it stands (names, parents, deleted ones and their replacements, and
--   the earlier names), as one snapshot. A new database has none: seeding logs the taxonomy.
INSERT INTO decision_event (actor, action, payload, schema_version)
SELECT 'system:migration', 'category_snapshot', jsonb_build_object(
    'categories', (SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'parentId', parent_id, 'name', name, 'kind', kind, 'sort', sort,
        'plaidPrimary', plaid_primary, 'plaidDetailed', plaid_detailed,
        'archived', archived, 'replacedBy', replaced_by) ORDER BY updated_at, id) FROM category),
    'aliases', coalesce((SELECT jsonb_agg(jsonb_build_object('name', name, 'categoryId', category_id) ORDER BY created_at)
                        FROM category_alias), '[]'::jsonb)),
  4
WHERE EXISTS (SELECT 1 FROM category);

-- - categories changed in the backend: the backend's decision, as of when it was seen.
INSERT INTO decision_event (actor, action, txn_id, payload, effective_at, schema_version)
SELECT 'system:migration', 'backend_recategorize', id,
  jsonb_build_object('name', backend_category, 'fromPlaid', false), category_set_at, 4
FROM txn WHERE category_provenance = 'backend' AND backend_category IS NOT NULL;
