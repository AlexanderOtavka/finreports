-- Renaming and deleting categories.
--
-- A deleted category is archived, not removed: transactions, rules and the decision log may
-- still name its id. `replaced_by` is where what would have gone to it goes instead (a Plaid
-- category that maps to it, a backend category of its name); null sends it nowhere
-- (uncategorized). Only an archived category is replaced.
ALTER TABLE category
  ADD COLUMN replaced_by text REFERENCES category (id),
  ADD CONSTRAINT category_replaced_by_check CHECK (replaced_by IS NULL OR archived),
  ADD CONSTRAINT category_replaced_by_self_check CHECK (replaced_by IS DISTINCT FROM id);

-- Names are unique among the categories in use: a deleted category's name can be used again.
DROP INDEX category_name_key;
CREATE UNIQUE INDEX category_name_key ON category (lower(name)) WHERE NOT archived;

-- A renamed category's earlier names. The backend still has them on the transactions it
-- categorized itself (a flat backend stores only the name), and may keep using them (its own
-- rules), so they keep mapping to the category instead of coming back as new ones.
CREATE TABLE category_alias (
  name        text NOT NULL CHECK (btrim(name) <> ''),
  category_id text NOT NULL REFERENCES category (id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX category_alias_name_key ON category_alias (lower(name));

-- The decision log records the transactions a deleted category's went to. A constraint only:
-- no row changes, so the append-only triggers have nothing to refuse.
ALTER TABLE decision_event
  DROP CONSTRAINT decision_event_action_check,
  ADD CONSTRAINT decision_event_action_check CHECK (action IN
    ('recategorize', 'rename', 'gift', 'ungift', 'recurring', 'unrecurring',
     'rule_create', 'rule_update', 'rule_delete', 'rule_backfill', 'category_delete'));
