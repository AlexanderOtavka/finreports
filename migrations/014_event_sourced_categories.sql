-- Categories, merchants and gifts become a projection of two disjoint inputs (see
-- docs/event-sourced-categories.md):
--
-- - imports: what the backend reports, written only by sync. `txn` becomes `txn_import`, and
--   keeps only what the backend said (plus the few columns below that sync knows and did not
--   keep).
-- - the decision log: `decision_event`, append-only as before, now read back. It gains the
--   category catalog (create, rename, delete) and the changes made in the backend.
--
-- What used to be decided in place (a transaction's category, merchant and gift, and the
-- category tree) is materialized output, written only by the materializer
-- (src/server/projection/materialize.ts): `txn_derived`, `category` and `category_alias`.
-- `txn` is a view joining an import to its derived row, so readers are unchanged.

-- ---- The log --------------------------------------------------------------------------------

-- `payload` carries what the fixed columns cannot (a category's name and parent, the backend's
-- category or merchant, what a backfill set). `effective_at` is when a decision was made, where
-- that is not when it was logged (an edit in the backend, seen at the next sync); newest decision
-- wins by it. `xid` is the writing transaction, so the materializer can find what committed
-- since its last run without missing a transaction that committed out of id order. Columns and a
-- constraint only: a table rewrite fires no row triggers, so the append-only triggers have
-- nothing to refuse.
ALTER TABLE decision_event
  ADD COLUMN payload jsonb,
  ADD COLUMN effective_at timestamptz,
  ADD COLUMN xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  ALTER COLUMN schema_version SET DEFAULT 4,
  DROP CONSTRAINT decision_event_action_check,
  ADD CONSTRAINT decision_event_action_check CHECK (action IN
    ('recategorize', 'rename', 'gift', 'ungift', 'recurring', 'unrecurring',
     'rule_create', 'rule_update', 'rule_delete', 'rule_backfill',
     'category_create', 'category_rename', 'category_delete', 'category_snapshot',
     'backend_recategorize', 'backend_rename', 'migrated_state'));
CREATE INDEX decision_event_xid_idx ON decision_event (xid);
CREATE INDEX decision_event_catalog_idx ON decision_event (id)
  WHERE action IN
    ('category_create', 'category_rename', 'category_delete', 'category_snapshot', 'rule_create', 'rule_update', 'rule_delete');
CREATE INDEX decision_event_at_idx ON decision_event ((coalesce(effective_at, occurred_at))) WHERE txn_id IS NOT NULL;

-- A committed write to either input wakes every materializer (other replicas too). Statement
-- level, and Postgres folds a transaction's identical notifications into one, delivered on commit.
CREATE FUNCTION notify_projection() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('finreports_projection', '');
  RETURN NULL;
END;
$$;
CREATE TRIGGER decision_event_notify AFTER INSERT ON decision_event
  FOR EACH STATEMENT EXECUTE FUNCTION notify_projection();

-- ---- Imports ----------------------------------------------------------------------------------

DROP VIEW report_txn;
ALTER TABLE txn RENAME TO txn_import;
ALTER INDEX txn_pkey RENAME TO txn_import_pkey;

ALTER TABLE txn_import
  -- `backend_category` is the one the backend's importer derived from Plaid's.
  ADD COLUMN backend_category_from_plaid boolean NOT NULL DEFAULT false,
  -- `backend_category` is one we wrote: not the backend's own choice.
  ADD COLUMN backend_category_ours boolean NOT NULL DEFAULT false,
  -- The backend's own merchant, the echoes of what we wrote left out: what merchant rules match.
  -- (`backend_merchant` is what the backend has now.)
  ADD COLUMN source_merchant text,
  -- When what rules look at last changed (new, or a new description, amount, account, date,
  -- type, merchant or backend category): rules apply as they stood then.
  ADD COLUMN rules_input_at timestamptz NOT NULL DEFAULT now(),
  -- The transaction that last changed the import (see decision_event.xid).
  ADD COLUMN input_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  -- The pending transaction this posted one replaces: it inherits the decisions made on it.
  ADD COLUMN replaces_txn_id bigint,
  -- The newest write-backs (writeback.id) the backend has been seen to have.
  ADD COLUMN category_writeback_seen bigint NOT NULL DEFAULT 0,
  ADD COLUMN merchant_writeback_seen bigint NOT NULL DEFAULT 0;

-- When each transaction's state was last decided: the newest of its last sync, its category's
-- last change and its last logged decision. Its migrated state (below) is dated then, and so
-- are its rule inputs, so a rule saved from now on reaches it only by a backfill, as before.
WITH last_decision AS (
  SELECT i.id, max(e.occurred_at) AS at
  FROM txn_import i LEFT JOIN decision_event e ON e.txn_id = i.id
  GROUP BY i.id
)
UPDATE txn_import t SET
  rules_input_at = greatest(t.synced_at, t.category_set_at, d.at, t.first_seen_at),
  source_merchant = t.backend_merchant,
  -- A label with no source here, or Plaid's, is the importer's; a backend source is its own;
  -- anything else is ours (written by the write-through), or soon will be.
  backend_category_from_plaid = t.backend_category IS NOT NULL AND coalesce(t.category_provenance, 'plaid') = 'plaid',
  backend_category_ours = t.backend_category IS NOT NULL AND coalesce(t.category_provenance = 'manual' OR t.category_provenance LIKE 'rule:%', false)
FROM last_decision d
WHERE d.id = t.id;

-- A posted transaction and the pending one it replaced share an external group in no backend we
-- know, so no existing row says which it replaced: from here on, sync records it.

-- ---- Derived ----------------------------------------------------------------------------------

CREATE TABLE txn_derived (
  txn_id              bigint PRIMARY KEY REFERENCES txn_import (id) ON DELETE CASCADE,
  category_id         text REFERENCES category (id),
  category_provenance text CHECK (category_provenance ~ '^(plaid|backend|manual|rule:[0-9]+)$'),
  category_set_at     timestamptz,
  merchant            text,
  merchant_key        text NOT NULL,
  merchant_provenance text NOT NULL CHECK (merchant_provenance ~ '^(backend|edited|manual|rule:[0-9]+)$'),
  gift_source         text CHECK (gift_source ~ '^(manual|manual:off|rule:[0-9]+)$'),
  gift                boolean GENERATED ALWAYS AS (gift_source IS NOT NULL AND gift_source <> 'manual:off') STORED,
  projected_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT txn_derived_category_presence_check CHECK ((category_provenance IS NULL) = (category_id IS NULL))
);
CREATE INDEX txn_derived_category_idx ON txn_derived (category_id);
CREATE INDEX txn_derived_merchant_key_idx ON txn_derived (merchant_key);
CREATE INDEX txn_derived_gift_source_idx ON txn_derived (gift_source) WHERE gift_source LIKE 'rule:%';

INSERT INTO txn_derived (txn_id, category_id, category_provenance, category_set_at, merchant, merchant_key,
  merchant_provenance, gift_source)
SELECT id, category_id, category_provenance, category_set_at, merchant, merchant_key, merchant_provenance, gift_source
FROM txn_import;

-- What the old model kept only in mutable columns goes into the log, so that a fold of the log
-- alone gives it back. One event per transaction: its state as it stands, dated as above. The
-- projection starts from it (decisions logged before it are superseded by it), so the migrated
-- projection is the old state by construction.
INSERT INTO decision_event (actor, action, txn_id, payload, effective_at, schema_version)
SELECT 'system:migration', 'migrated_state', id, jsonb_build_object(
    'categoryId', category_id, 'categoryProvenance', category_provenance,
    'merchant', merchant, 'merchantProvenance', merchant_provenance,
    'giftSource', gift_source),
  rules_input_at, 4
FROM txn_import ORDER BY id;

-- And the catalog: the category tree as it stands (names, parents, deleted ones and their
-- replacements, the earlier names) and every rule's versions, as one snapshot. A new database
-- has none: seeding logs the taxonomy.
INSERT INTO decision_event (actor, action, payload, schema_version)
SELECT 'system:migration', 'category_snapshot', jsonb_build_object(
    'categories', (SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'parentId', parent_id, 'name', name, 'kind', kind, 'sort', sort,
        'plaidPrimary', plaid_primary, 'plaidDetailed', plaid_detailed,
        'archived', archived, 'replacedBy', replaced_by) ORDER BY updated_at, id) FROM category),
    'aliases', coalesce((SELECT jsonb_agg(jsonb_build_object('name', name, 'categoryId', category_id) ORDER BY created_at)
                        FROM category_alias), '[]'::jsonb),
    'rules', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', r.id,
        'deletedAt', to_char(r.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'versions', (SELECT jsonb_agg(jsonb_build_object(
            'version', v.version, 'definition', v.definition,
            'at', to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ORDER BY v.version)
          FROM rule_version v WHERE v.rule_id = r.id)) ORDER BY r.id) FROM rule r), '[]'::jsonb)),
  4
WHERE EXISTS (SELECT 1 FROM category) OR EXISTS (SELECT 1 FROM rule);

-- The derived columns leave the import. (Their constraints and indexes go with them.)
ALTER TABLE txn_import
  DROP COLUMN category_id,
  DROP COLUMN category_provenance,
  DROP COLUMN category_set_at,
  DROP COLUMN merchant_dirty,
  DROP COLUMN merchant,
  DROP COLUMN merchant_key,
  DROP COLUMN merchant_provenance,
  DROP COLUMN gift,
  DROP COLUMN gift_source,
  DROP COLUMN backend_dirty,
  DROP COLUMN needs_rules;
CREATE INDEX txn_import_input_xid_idx ON txn_import (input_xid);
CREATE INDEX txn_import_rules_input_at_idx ON txn_import (rules_input_at);
CREATE INDEX txn_import_replaces_idx ON txn_import (replaces_txn_id) WHERE replaces_txn_id IS NOT NULL;
CREATE INDEX txn_import_backend_category_idx ON txn_import (lower(backend_category));
CREATE INDEX txn_import_plaid_primary_idx ON txn_import (plaid_primary);
CREATE TRIGGER txn_import_notify AFTER INSERT OR UPDATE ON txn_import
  FOR EACH STATEMENT EXECUTE FUNCTION notify_projection();

-- What readers see: an import and what was derived from it. Until the materializer has seen a
-- new import (moments), it has no category, and the backend's merchant.
CREATE VIEW txn AS
SELECT i.*,
  d.category_id,
  d.category_provenance,
  d.category_set_at,
  CASE WHEN d.txn_id IS NULL THEN i.backend_merchant ELSE d.merchant END AS merchant,
  coalesce(d.merchant_key, '') AS merchant_key,
  coalesce(d.merchant_provenance, 'backend') AS merchant_provenance,
  d.gift_source,
  coalesce(d.gift, false) AS gift
FROM txn_import i
LEFT JOIN txn_derived d ON d.txn_id = i.id;

-- As before (004), over the view.
CREATE VIEW report_txn AS
SELECT
  t.id,
  t.date,
  t.amount::float8 AS amount,
  t.currency,
  t.type,
  t.pending,
  t.merchant,
  t.description,
  t.account_name,
  t.category_id,
  t.category_provenance AS provenance,
  coalesce(top.id, 'uncategorized') AS top_id,
  coalesce(top.name, 'Uncategorized') AS top_name,
  coalesce(c.id, 'uncategorized') AS leaf_id,
  CASE
    WHEN c.id IS NULL THEN 'Uncategorized'
    WHEN c.parent_id IS NULL THEN c.name || ' (unspecified)'
    ELSE c.name
  END AS leaf_name,
  coalesce(c.kind, 'expense') AS kind,
  CASE
    WHEN t.type = 'transfer' THEN 0
    WHEN coalesce(c.kind, 'expense') = 'expense' THEN -t.amount::float8
    ELSE 0
  END AS spend,
  t.merchant_key,
  t.account_id
FROM txn t
LEFT JOIN category c ON c.id = t.category_id
LEFT JOIN category top ON top.id = coalesce(c.parent_id, c.id)
WHERE t.deleted_at IS NULL;

-- ---- Write-back -------------------------------------------------------------------------------

-- What we wrote to the backend, recorded before the write is sent: so that sync can tell the
-- echo of our own write from an edit made in the backend, and the reconciler what the backend
-- has now. Written only by the reconciler.
CREATE TABLE writeback (
  id         bigserial PRIMARY KEY,
  txn_id     bigint NOT NULL REFERENCES txn_import (id) ON DELETE CASCADE,
  field      text NOT NULL CHECK (field IN ('category', 'merchant')),
  value      text NOT NULL,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX writeback_txn_idx ON writeback (txn_id, field, id);

-- `backend_dirty` and `merchant_dirty` are derived: a category or merchant chosen here (by a
-- person or a rule) that is not what the backend has, or what we last wrote to it and it has
-- not reported back since.
CREATE VIEW category_writeback_pending AS
SELECT t.id AS txn_id, t.backend, t.external_id, t.category_id, c.name
FROM txn t
JOIN category c ON c.id = t.category_id
WHERE t.deleted_at IS NULL
  AND (t.category_provenance = 'manual' OR t.category_provenance LIKE 'rule:%')
  AND c.name IS DISTINCT FROM coalesce(
    (SELECT w.value FROM writeback w
     WHERE w.txn_id = t.id AND w.field = 'category' AND w.status = 'done' AND w.id > t.category_writeback_seen
     ORDER BY w.id DESC LIMIT 1),
    t.backend_category);

CREATE VIEW merchant_writeback_pending AS
SELECT t.id AS txn_id, t.backend, t.external_id, t.merchant AS name
FROM txn t
WHERE t.deleted_at IS NULL AND t.merchant IS NOT NULL
  AND (t.merchant_provenance = 'manual' OR t.merchant_provenance LIKE 'rule:%')
  AND t.merchant IS DISTINCT FROM coalesce(
    (SELECT w.value FROM writeback w
     WHERE w.txn_id = t.id AND w.field = 'merchant' AND w.status = 'done' AND w.id > t.merchant_writeback_seen
     ORDER BY w.id DESC LIMIT 1),
    t.backend_merchant);

-- ---- The materializer's bookmark --------------------------------------------------------------

-- The snapshot it last brought the projection up to, and the catalog (categories, names, rule
-- versions) folded as of it, with the newest catalog event folded in.
CREATE TABLE projection_state (
  name            text PRIMARY KEY,
  snapshot        text,
  catalog         jsonb,
  catalog_last_id bigint NOT NULL DEFAULT 0,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
INSERT INTO projection_state (name) VALUES ('categories');
