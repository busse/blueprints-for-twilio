-- One receipt per conversation, in SQLite through Cloudflare D1.
--
-- A receipt is written once and never changed. Three triggers refuse every
-- UPDATE, every DELETE, and a second INSERT for the same conversation, so
-- re-estimating under another price list version can only ever be a read. The
-- INSERT trigger is there for INSERT OR REPLACE, which removes the old row
-- without running a DELETE trigger. WITHOUT ROWID leaves the conversation id
-- as the only key, so there's no hidden row number to replace a receipt by.
-- The CHECKs hold the same rules as checkUsage in src/costs.ts: whole
-- numbers of 0 or more, and NULL only where the meter may leave a figure
-- unmeasured.

CREATE TABLE receipts (
  conversation_id           TEXT NOT NULL PRIMARY KEY CHECK (length(conversation_id) BETWEEN 1 AND 128),
  appointment_id            TEXT,
  channel                   TEXT NOT NULL CHECK (channel = 'sms'),
  outcome                   TEXT NOT NULL CHECK (outcome IN ('confirmed', 'rescheduled', 'cancelled', 'handed_to_person', 'no_action')),
  started_at                TEXT NOT NULL,
  ended_at                  TEXT NOT NULL CHECK (ended_at >= started_at),
  turns                     INTEGER NOT NULL CHECK (turns >= 1),
  model_ms                  INTEGER NOT NULL CHECK (model_ms >= 0),
  model_name                TEXT NOT NULL,
  input_tokens              INTEGER NOT NULL CHECK (input_tokens >= 0),
  cache_read_tokens         INTEGER CHECK (cache_read_tokens >= 0),
  cache_write_tokens        INTEGER CHECK (cache_write_tokens >= 0),
  output_tokens             INTEGER NOT NULL CHECK (output_tokens >= 0),
  outbound_segments         INTEGER NOT NULL CHECK (outbound_segments >= 0),
  inbound_segments          INTEGER CHECK (inbound_segments >= 0),
  orchestrator_characters   INTEGER CHECK (orchestrator_characters >= 0),
  memory_recalls            INTEGER CHECK (memory_recalls >= 0),
  -- The estimate as recorded, under the version in effect when the conversation ended.
  price_list_version        TEXT NOT NULL,
  estimated_cost_micro_usd  INTEGER NOT NULL CHECK (estimated_cost_micro_usd >= 0),
  cost_partial              INTEGER NOT NULL CHECK (cost_partial IN (0, 1)),
  cost_lines                TEXT NOT NULL CHECK (json_valid(cost_lines))
) WITHOUT ROWID;

CREATE INDEX receipts_ended_at ON receipts (ended_at);

CREATE TRIGGER receipts_never_replaced BEFORE INSERT ON receipts
WHEN EXISTS (SELECT 1 FROM receipts WHERE conversation_id = NEW.conversation_id)
BEGIN
  SELECT RAISE(ABORT, 'a receipt for this conversation is already written');
END;

CREATE TRIGGER receipts_never_updated BEFORE UPDATE ON receipts
BEGIN
  SELECT RAISE(ABORT, 'receipts are written once and never changed');
END;

CREATE TRIGGER receipts_never_deleted BEFORE DELETE ON receipts
BEGIN
  SELECT RAISE(ABORT, 'receipts are written once and never deleted');
END;
