-- What was done about a report, shown beside it on the dashboard (plan §6).
--
-- The note typed beside "Mark handled" only ever reached `moderation_log`, which does
-- not say which report a row is about, so nothing could show it again. Nullable: a
-- report handled before this column existed has no note, and one handled without
-- typing a note has none either.
ALTER TABLE reports ADD COLUMN handled_note TEXT;
