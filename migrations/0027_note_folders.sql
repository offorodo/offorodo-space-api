-- Note folders and hand-arranged order, so they follow the account across devices.
-- NULL means never set; a folder of '' means taken out of its folder.
ALTER TABLE files ADD COLUMN note_folder TEXT;
ALTER TABLE files ADD COLUMN note_sort INTEGER;
