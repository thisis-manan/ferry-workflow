ALTER TABLE task
  ADD COLUMN input jsonb NOT NULL DEFAULT '{}'::jsonb;
