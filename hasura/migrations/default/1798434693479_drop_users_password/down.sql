-- Irreversible for data: this restores the column definition only (nullable text, no default).
-- Any values the column held before the up migration are lost, so every row gets NULL.
ALTER TABLE public.users ADD COLUMN password text;
