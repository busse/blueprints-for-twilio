-- Lets three usage figures be unknown in a receipts table made by 0.1.0.
--
-- 0.1.0 required input_tokens, output_tokens, and outbound_segments. A
-- conversation that was already open when metering began doesn't have them,
-- so its receipt was refused. SQLite can't drop a NOT NULL, so this builds
-- the table again, copies every receipt, and puts back the index and the
-- three triggers. Dropping a table runs no DELETE trigger. In a new database
-- it changes nothing. If you changed the table in 0001_receipts.sql, make
-- the same changes here.

CREATE TABLE receipts_rebuilt (
  conversation_id           TEXT NOT NULL PRIMARY KEY CHECK (length(conversation_id) BETWEEN 1 AND 128),
  appointment_id            TEXT,
  channel                   TEXT NOT NULL CHECK (channel = 'sms'),
  outcome                   TEXT NOT NULL CHECK (outcome IN ('confirmed', 'rescheduled', 'cancelled', 'handed_to_person', 'no_action')),
  started_at                TEXT NOT NULL,
  ended_at                  TEXT NOT NULL CHECK (ended_at >= started_at),
  turns                     INTEGER NOT NULL CHECK (turns >= 1),
  model_ms                  INTEGER NOT NULL CHECK (model_ms >= 0),
  model_name                TEXT NOT NULL,
  input_tokens              INTEGER CHECK (input_tokens >= 0),
  cache_read_tokens         INTEGER CHECK (cache_read_tokens >= 0),
  cache_write_tokens        INTEGER CHECK (cache_write_tokens >= 0),
  output_tokens             INTEGER CHECK (output_tokens >= 0),
  outbound_segments         INTEGER CHECK (outbound_segments >= 0),
  inbound_segments          INTEGER CHECK (inbound_segments >= 0),
  orchestrator_characters   INTEGER CHECK (orchestrator_characters >= 0),
  memory_recalls            INTEGER CHECK (memory_recalls >= 0),
  -- The estimate as recorded, under the version in effect when the conversation ended.
  price_list_version        TEXT NOT NULL,
  estimated_cost_micro_usd  INTEGER NOT NULL CHECK (estimated_cost_micro_usd >= 0),
  cost_partial              INTEGER NOT NULL CHECK (cost_partial IN (0, 1)),
  cost_lines                TEXT NOT NULL CHECK (json_valid(cost_lines))
) WITHOUT ROWID;

INSERT INTO receipts_rebuilt (
  conversation_id, appointment_id, channel, outcome, started_at, ended_at,
  turns, model_ms, model_name, input_tokens, cache_read_tokens, cache_write_tokens,
  output_tokens, outbound_segments, inbound_segments, orchestrator_characters, memory_recalls, price_list_version,
  estimated_cost_micro_usd, cost_partial, cost_lines
)
SELECT
  conversation_id, appointment_id, channel, outcome, started_at, ended_at,
  turns, model_ms, model_name, input_tokens, cache_read_tokens, cache_write_tokens,
  output_tokens, outbound_segments, inbound_segments, orchestrator_characters, memory_recalls, price_list_version,
  estimated_cost_micro_usd, cost_partial, cost_lines
FROM receipts;

DROP TABLE receipts;

ALTER TABLE receipts_rebuilt RENAME TO receipts;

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
