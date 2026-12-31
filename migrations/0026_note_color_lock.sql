-- Note colour and PIN lock, so they follow the account across devices.
-- NULL means never set; '' means cleared.
ALTER TABLE files ADD COLUMN note_color TEXT;
ALTER TABLE files ADD COLUMN note_lock_salt TEXT;
ALTER TABLE files ADD COLUMN note_lock_hash TEXT;
