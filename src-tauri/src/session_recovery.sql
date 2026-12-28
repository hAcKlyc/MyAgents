-- Reservations are local to the affected IDs. Neither a failed import nor
-- an interrupted delete authorizes a new writer to reuse the same pathname.
CREATE TABLE IF NOT EXISTS unresolved_sessions (
    id TEXT PRIMARY KEY COLLATE NOCASE NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS reserve_unresolved_session BEFORE INSERT ON sessions
WHEN EXISTS (SELECT 1 FROM unresolved_sessions WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'Session history needs recovery'); END;

-- Keep the two-column pending_removals contract readable by 0.6.4.
CREATE TABLE IF NOT EXISTS removal_evidence (
    id TEXT PRIMARY KEY COLLATE NOCASE NOT NULL,
    files TEXT NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS forget_removal_evidence AFTER DELETE ON pending_removals
BEGIN DELETE FROM removal_evidence WHERE id=OLD.id; END;
