PRAGMA application_id = 1296124233;
PRAGMA user_version = 1;
CREATE TABLE catalog (
    id INTEGER PRIMARY KEY CHECK(id=1),
    store_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK(seq BETWEEN 0 AND 9007199254740991),
    last_delete INTEGER NOT NULL CHECK(last_delete BETWEEN 0 AND seq)
) STRICT;
CREATE TABLE sessions (
    id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 1 AND 99 AND id NOT GLOB '*[^a-zA-Z0-9-]*'),
    body TEXT NOT NULL CHECK(json_valid(body) AND json_type(body)='object' AND json_extract(body,'$.id') IS id),
    rev INTEGER NOT NULL CHECK(rev BETWEEN 1 AND 9007199254740991)
) STRICT;
CREATE INDEX sessions_rev ON sessions(rev);
CREATE INDEX sessions_project ON sessions(json_extract(body,'$.projectId'),json_extract(body,'$.lastActiveAt') DESC);
CREATE INDEX sessions_task ON sessions(json_extract(body,'$.cronTaskId')) WHERE json_extract(body,'$.cronTaskId') IS NOT NULL;
CREATE INDEX sessions_pins ON sessions(json_extract(body,'$.pinnedAt')) WHERE json_type(body,'$.pinnedAt')='text';
CREATE INDEX sessions_tags ON sessions(id) WHERE json_type(body,'$.userTags')='array';

-- IDs name files on case-insensitive volumes, too. An interrupted cleanup
-- reserves that name until its old files have been removed.
CREATE UNIQUE INDEX sessions_file_name ON sessions(id COLLATE NOCASE);
CREATE TABLE pending_removals (
    id TEXT PRIMARY KEY COLLATE NOCASE NOT NULL,
    scope TEXT NOT NULL CHECK(scope IN ('legacy','v2','fork','all'))
) STRICT;
CREATE TRIGGER reserve_session_file_name BEFORE INSERT ON sessions
WHEN EXISTS (SELECT 1 FROM pending_removals WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'Session deletion still pending'); END;
