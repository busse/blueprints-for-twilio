-- The running figures of each conversation that hasn't ended.
--
-- Each text usually arrives as its own webhook, so the meter's figures wait
-- here between two texts. The row goes when the receipt is written, in the
-- same transaction. `version` goes up by 1 with every save, and a save
-- names the version it read, so two overlapping texts can't erase each
-- other's figures (src/open-conversations.ts). The figures are counts,
-- times, and the model's name: no message text and no phone number.

CREATE TABLE open_conversations (
  conversation_id  TEXT NOT NULL PRIMARY KEY CHECK (length(conversation_id) BETWEEN 1 AND 128),
  version          INTEGER NOT NULL CHECK (version >= 1),
  figures          TEXT NOT NULL CHECK (json_valid(figures))
) WITHOUT ROWID;
