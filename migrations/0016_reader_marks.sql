-- Highlights, their notes, and one saved reading place per note.
CREATE TABLE reader_marks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  note_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('highlight', 'place')),
  start INTEGER NOT NULL CHECK (start >= 0),
  quote TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX reader_marks_note_idx ON reader_marks(note_id, start);
CREATE UNIQUE INDEX reader_marks_place_idx ON reader_marks(note_id) WHERE kind = 'place';
