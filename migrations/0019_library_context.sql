-- Additive: cover images, and the text around a highlight so it can be found again.
ALTER TABLE articles ADD COLUMN cover_url TEXT;
ALTER TABLE highlights ADD COLUMN prefix TEXT NOT NULL DEFAULT '';
ALTER TABLE highlights ADD COLUMN suffix TEXT NOT NULL DEFAULT '';
