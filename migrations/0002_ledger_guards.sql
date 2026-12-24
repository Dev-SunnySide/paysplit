-- Ledger integrity guards, enforced by the database itself.

-- 1. Every journal entry must balance (sum of debits = sum of credits, per currency)
--    by the time the transaction commits. Deferred so postings can be inserted one by one.
CREATE OR REPLACE FUNCTION ledger_assert_entry_balanced() RETURNS trigger AS $$
DECLARE
  imbalance bigint;
BEGIN
  SELECT COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END), 0)
    INTO imbalance
    FROM ledger_postings
   WHERE entry_id = NEW.entry_id;
  IF imbalance <> 0 THEN
    RAISE EXCEPTION 'unbalanced journal entry % (debits - credits = %)', NEW.entry_id, imbalance
      USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT COUNT(DISTINCT currency) FROM ledger_postings WHERE entry_id = NEW.entry_id) > 1 THEN
    RAISE EXCEPTION 'journal entry % mixes currencies', NEW.entry_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entry_balanced
  AFTER INSERT ON ledger_postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_entry_balanced();
--> statement-breakpoint

-- 2. Ledger history is append-only: corrections are new entries, never edits.
CREATE OR REPLACE FUNCTION ledger_forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER ledger_postings_immutable
  BEFORE UPDATE OR DELETE ON ledger_postings
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER journal_entries_immutable
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_mutation();
