-- Recurring charges: rent, bills, subscriptions, memberships. A transaction marked recurring
-- counts in the reports as usual; the reports also show what the recurring ones cost on
-- average over the range. A person marks one by hand, or a recurring rule does: a merchant,
-- and how often it charges (`{"then": {"recurring": {"cadence": "monthly"}}}`). The cadence
-- lives in the rule, not on each transaction, so changing it is one new rule version.
--
-- Like a gift (008), one column says whether a transaction is recurring and why:
-- `recurring_source` is null when nothing marked it, `manual` when a person marked it,
-- `manual:off` when a person took the mark off (rules leave both alone), or `rule:<id>` when a
-- recurring rule marked it. `recurring` is derived from it, so the two cannot disagree.
ALTER TABLE txn ADD COLUMN recurring_source text
  CHECK (recurring_source ~ '^(manual|manual:off|rule:[0-9]+)$');
ALTER TABLE txn ADD COLUMN recurring boolean
  GENERATED ALWAYS AS (recurring_source IS NOT NULL AND recurring_source <> 'manual:off') STORED;

-- The decision log records marking a charge recurring and taking the mark off by hand. A
-- constraint only: no row changes, so the append-only triggers have nothing to refuse.
ALTER TABLE decision_event
  DROP CONSTRAINT decision_event_action_check,
  ADD CONSTRAINT decision_event_action_check CHECK (action IN
    ('recategorize', 'rename', 'gift', 'ungift', 'recurring', 'unrecurring',
     'rule_create', 'rule_update', 'rule_delete', 'rule_backfill'));
