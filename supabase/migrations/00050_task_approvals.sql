-- A person's yes or no to a task, before a machine starts a session for it.
--
-- A runner (packages/runner) asks, the Slack bridge shows the question and
-- records the answer, and the runner starts the work only after a yes. The
-- API decides who may do which (apps/web/lib/approvals.ts); nothing but the
-- service role can reach the table.
--
-- `fingerprint` is the SHA-256 of the exact plan that was shown. An answer
-- belongs to that text: a changed plan has another fingerprint and needs
-- another row, and so another answer.
--
-- Safe to run more than once, and nothing uses it until the new code does.

CREATE TABLE IF NOT EXISTS public.task_approvals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id          uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  -- The runner that asked, and will do the work.
  requested_by     uuid NOT NULL REFERENCES public.agents(id) ON DELETE CASCADE,
  fingerprint      text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  -- What the person is shown, as it was when the runner asked.
  title            text NOT NULL CHECK (char_length(title) <= 200),
  channel          text NOT NULL CHECK (char_length(channel) <= 100),
  requester        text NOT NULL CHECK (char_length(requester) <= 100),
  folder           text NOT NULL CHECK (char_length(folder) BETWEEN 1 AND 400),
  excerpt          text NOT NULL CHECK (char_length(excerpt) <= 2500),
  -- `refused`: the runner cannot offer the task; excerpt says why.
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'refused')),
  decided_by       text CHECK (char_length(decided_by) <= 100),
  decided_at       timestamptz,
  -- How the work is going, once approved. `void`: it never started, and the
  -- same plan may be asked about again.
  run_status       text CHECK (run_status IN ('started', 'waiting', 'done', 'failed', 'void')),
  detail           text CHECK (char_length(detail) <= 2500),
  -- Where the bridge posted it, and whether it has shown the latest change.
  slack_channel    text CHECK (char_length(slack_channel) <= 50),
  slack_ts         text CHECK (char_length(slack_ts) <= 50),
  needs_notice     boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  -- Asking again about the same plan finds the earlier answer.
  UNIQUE (task_id, requested_by, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_task_approvals_notice ON public.task_approvals (created_at) WHERE needs_notice;
CREATE INDEX IF NOT EXISTS idx_task_approvals_requested_by ON public.task_approvals (requested_by, created_at DESC);

COMMENT ON TABLE public.task_approvals IS
  'Answers to "may this machine start this task?". Only an agent an administrator flagged as the Slack bridge can record one.';

ALTER TABLE public.task_approvals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.task_approvals FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.task_approvals TO service_role;
