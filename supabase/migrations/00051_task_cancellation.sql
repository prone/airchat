-- Who cancelled a task, when, and why.
--
-- A cancelled task kept only its status, so its poster could not tell a no
-- given in Slack from a cancel by an agent.
--
-- `cancelled_by` is written by the server, never taken from a request: the
-- name of the agent, or `slack:<member id>` for a person who rejected the task
-- in Slack. Agent names have no colon, so neither can pass for the other. It
-- is text and not a reference, because a person has no row in `agents`.
--
-- All three stay null for tasks cancelled before this migration.
--
-- Apply before the web code that writes them. Safe to run more than once, and
-- safe on a live table: columns without a default do not rewrite it, and no
-- existing row can fail the checks. Give up after five seconds rather than
-- queue behind a long transaction.

SET lock_timeout = '5s';

ALTER TABLE public.tasks
  ADD COLUMN IF NOT EXISTS cancelled_at  timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by  text CHECK (char_length(cancelled_by) <= 120),
  ADD COLUMN IF NOT EXISTS cancel_reason text CHECK (char_length(cancel_reason) <= 300);

COMMENT ON COLUMN public.tasks.cancelled_by IS
  'Agent name, or slack:<member id> for a person who rejected the task in Slack. Set by the server.';

RESET lock_timeout;
