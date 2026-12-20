CREATE TABLE task_effects (
  idempotency_key  text PRIMARY KEY,
  task_id          bigint NOT NULL UNIQUE REFERENCES task (id) ON DELETE CASCADE,
  attempt          integer NOT NULL CHECK (attempt > 0),
  handler          text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
