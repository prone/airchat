-- A person's answer to "may this message wake a session?" and "may the session
-- do what it asks?", given in Slack.
--
-- A session's hook asks (scripts/wake-wait.mjs), the Slack bridge shows the
-- question and records the answer, and the hook acts on it. The API decides
-- who may do which (apps/web/lib/wake-requests.ts) and copies the sender and
-- the text from the message itself; nothing but the service role can reach
-- the table.
--
-- `content` is what the person was shown, and all the session is given.
--
-- Safe to run more than once, and nothing uses it until the new code does.

CREATE TABLE IF NOT EXISTS public.wake_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- `sender`: an agent that is not on the machine's list wants to wake it.
  -- `work`:   a woken session needs its normal tools for what was asked.
  kind          text NOT NULL CHECK (kind IN ('sender', 'work')),
  -- The session's agent, and the machine it is registered from.
  agent_id      uuid NOT NULL REFERENCES public.agents(id) ON DELETE CASCADE,
  machine_id    uuid NOT NULL REFERENCES public.machine_keys(id) ON DELETE CASCADE,
  message_id    uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  mention_id    uuid NOT NULL,
  sender_id     uuid NOT NULL REFERENCES public.agents(id) ON DELETE CASCADE,
  source        text CHECK (char_length(source) <= 50),
  content       text NOT NULL CHECK (char_length(content) <= 5000),
  cut           boolean NOT NULL DEFAULT false,
  -- For `work`: the tools the session reached for.
  tools         text CHECK (char_length(tools) <= 300),
  -- `always` holds for every session on the machine, until `revoked`.
  -- `used`: the session was woken with it; an answer serves once.
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'once', 'always', 'rejected', 'revoked', 'used', 'expired')),
  decided_by    text CHECK (char_length(decided_by) <= 100),
  decided_at    timestamptz,
  used_at       timestamptz,
  slack_channel text CHECK (char_length(slack_channel) <= 50),
  slack_ts      text CHECK (char_length(slack_ts) <= 50),
  needs_notice  boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  CHECK (kind = 'sender' OR status NOT IN ('always', 'revoked')),
  -- Asking again about the same message finds the earlier answer.
  UNIQUE (agent_id, message_id, kind)
);

-- One open question per sender and session, however many messages it sends.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wake_requests_one_open
  ON public.wake_requests (agent_id, sender_id) WHERE kind = 'sender' AND status = 'pending';
CREATE INDEX IF NOT EXISTS idx_wake_requests_notice ON public.wake_requests (created_at) WHERE needs_notice;
CREATE INDEX IF NOT EXISTS idx_wake_requests_machine ON public.wake_requests (machine_id, created_at DESC);

COMMENT ON TABLE public.wake_requests IS
  'Answers to "may this message wake a session, or have work done?". Only an agent an administrator flagged as the Slack bridge can record one.';

ALTER TABLE public.wake_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.wake_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.wake_requests TO service_role;
