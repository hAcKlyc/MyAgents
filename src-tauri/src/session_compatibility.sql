-- The host records the first compatibility snapshot when it activates the index.
CREATE TABLE IF NOT EXISTS session_compatibility (
    id INTEGER PRIMARY KEY CHECK(id=1),
    stamp TEXT NOT NULL,
    digest TEXT NOT NULL,
    exported_seq INTEGER NOT NULL
) STRICT;

-- Compatibility imports must not revive an ID after its files are gone.
-- Only the importer consults this history. Normal births still use pending_removals.
CREATE TABLE IF NOT EXISTS deleted_sessions (
    id TEXT PRIMARY KEY COLLATE NOCASE NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS remember_deleted_session AFTER DELETE ON sessions
BEGIN
    INSERT OR IGNORE INTO deleted_sessions(id) VALUES(OLD.id);
END;
