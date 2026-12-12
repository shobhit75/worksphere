-- Double-entry ledger (capstone). Invariants are enforced by the DATABASE so no code path can break them:
--   * entries and transactions are immutable (append-only; corrections are new reversing transactions)
--   * every transaction nets to zero (checked at COMMIT by a deferred constraint trigger)
--   * balances are maintained by a trigger from the entries, and a customer account cannot be overdrawn
--     except by a reversal (money the provider took back must be recorded even if it was already spent)
--   * a provider event id is processed at most once (payment_events primary key)
--   * a client idempotency key maps to at most one transaction; a transaction can be reversed at most once
CREATE TABLE IF NOT EXISTS ledger_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind TEXT NOT NULL CHECK (kind IN ('customer','settlement')),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  balance_minor BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, name),
  UNIQUE (id, organisation_id)
);

CREATE TABLE IF NOT EXISTS ledger_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id UUID NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('transfer','deposit','reversal')),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  request_sha256 TEXT NOT NULL,
  external_ref TEXT,
  reverses_id UUID REFERENCES ledger_transactions(id),
  memo TEXT NOT NULL DEFAULT '' CHECK (length(memo) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, idempotency_key),
  UNIQUE (reverses_id),
  UNIQUE (id, organisation_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_tx_external ON ledger_transactions (organisation_id, external_ref) WHERE external_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS ledger_entries (
  id BIGSERIAL PRIMARY KEY,
  transaction_id UUID NOT NULL,
  organisation_id UUID NOT NULL,
  account_id UUID NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor <> 0),
  FOREIGN KEY (transaction_id, organisation_id) REFERENCES ledger_transactions (id, organisation_id),
  FOREIGN KEY (account_id, organisation_id) REFERENCES ledger_accounts (id, organisation_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_tx ON ledger_entries (transaction_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_account ON ledger_entries (account_id);

CREATE TABLE IF NOT EXISTS payment_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  organisation_id UUID,
  type TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processed','failed')),
  transaction_id UUID REFERENCES ledger_transactions(id),
  error TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, event_id)
);

CREATE OR REPLACE FUNCTION ledger_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger rows are append-only; post a reversing transaction instead' USING ERRCODE = '42501';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS ledger_entries_immutable ON ledger_entries;
CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION ledger_immutable();
DROP TRIGGER IF EXISTS ledger_tx_immutable ON ledger_transactions;
CREATE TRIGGER ledger_tx_immutable BEFORE UPDATE OR DELETE ON ledger_transactions FOR EACH ROW EXECUTE FUNCTION ledger_immutable();
DROP TRIGGER IF EXISTS ledger_entries_no_truncate ON ledger_entries;
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION ledger_immutable();

-- Maintains the cached balance from entries. The UPDATE takes the account row lock, so concurrent transfers touching
-- the same account serialise here and each one sees the previous one's committed balance (no lost update, no double spend).
CREATE OR REPLACE FUNCTION ledger_apply_entry() RETURNS trigger AS $$
DECLARE nb BIGINT; k TEXT; tx_kind TEXT;
BEGIN
  UPDATE ledger_accounts SET balance_minor = balance_minor + NEW.amount_minor
   WHERE id = NEW.account_id AND organisation_id = NEW.organisation_id
   RETURNING balance_minor, kind INTO nb, k;
  IF nb < 0 AND k = 'customer' THEN
    SELECT kind INTO tx_kind FROM ledger_transactions WHERE id = NEW.transaction_id;
    IF tx_kind <> 'reversal' THEN
      RAISE EXCEPTION 'insufficient_funds' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS ledger_entries_apply ON ledger_entries;
CREATE TRIGGER ledger_entries_apply AFTER INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION ledger_apply_entry();

-- A transaction must net to zero and keep one currency; verified when the transaction COMMITS, so a partial write
-- (crash, exception, bug between the two entries) can never become visible.
CREATE OR REPLACE FUNCTION ledger_check_balanced() RETURNS trigger AS $$
DECLARE s BIGINT; c INT;
BEGIN
  SELECT COALESCE(sum(e.amount_minor),0), count(DISTINCT a.currency) INTO s, c
    FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE e.transaction_id = NEW.transaction_id;
  IF s <> 0 THEN RAISE EXCEPTION 'unbalanced transaction %: entries sum to %', NEW.transaction_id, s USING ERRCODE = '23514'; END IF;
  IF c > 1 THEN RAISE EXCEPTION 'transaction % mixes currencies', NEW.transaction_id USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS ledger_entries_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();
