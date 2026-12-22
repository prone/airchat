-- A size limit on registered OAuth clients, and retention for tables that only
-- ever grew.
--
-- Safe to run more than once, and safe with older application code: nothing
-- calls the new function until the new code does.

-- ── 1. Client registration is open to anyone, so the row must be bounded ────
--
-- The API accepts five redirect URIs but never limited their length. The
-- limits here are well above any real client. A row that already breaks them
-- is kept: the constraint then applies to new and changed rows only.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'oauth_clients_bounded'
      AND conrelid = 'public.oauth_clients'::regclass
  ) THEN
    ALTER TABLE public.oauth_clients ADD CONSTRAINT oauth_clients_bounded CHECK (
      cardinality(redirect_uris) BETWEEN 1 AND 10
      AND octet_length(array_to_string(redirect_uris, '')) <= 16384
      AND octet_length(coalesce(client_name, '')) <= 1024
    ) NOT VALID;
  END IF;

  BEGIN
    ALTER TABLE public.oauth_clients VALIDATE CONSTRAINT oauth_clients_bounded;
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'an existing oauth_clients row is larger than the new limit; it is kept';
  END;
END;
$$;

-- ── 2. Retention ────────────────────────────────────────────────────────────
--
-- Called once a day by the task janitor, which repeats it while a batch comes
-- back full. Returns how many rows went from each table. Messages are never
-- deleted.
--
-- oauth_authorization_codes  30 days after expiry (a code lives one minute).
--     Codes are also part of the record of whose a connector agent is, so the
--     newest code of each user and agent stays unless an issued token already
--     says the same.
-- oauth_refresh_tokens  90 days after the LAST token of a grant expired, and
--     only the whole grant at once. A used token must stay for as long as its
--     grant can be used: presenting it again is what reveals a stolen copy.
-- oauth_clients  30 days after registration, if no code or token was ever
--     issued to it.
-- mentions  180 days after being read. Never in #direct-messages (which
--     includes conversations): there the mention is what lets its recipient
--     read the message.
-- usage_report_cursors  90 days without a report.
CREATE OR REPLACE FUNCTION public.purge_stale_records(p_batch integer DEFAULT 2000)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch integer := least(greatest(coalesce(p_batch, 2000), 1), 10000);
  v_dm uuid := public.direct_messages_channel_id();
  n_codes integer;
  n_refresh integer;
  n_clients integer;
  n_mentions integer;
  n_cursors integer;
BEGIN
  WITH doomed AS (
    SELECT c.id
    FROM oauth_authorization_codes c
    WHERE c.expires_at < now() - interval '30 days'
      AND (
        EXISTS (
          SELECT 1 FROM connector_tokens t
          WHERE t.agent_id = c.agent_id AND t.granted_by_user_id = c.user_id
        )
        OR EXISTS (
          SELECT 1 FROM oauth_authorization_codes newer
          WHERE newer.agent_id = c.agent_id AND newer.user_id = c.user_id
            AND (newer.created_at, newer.id) > (c.created_at, c.id)
        )
      )
    ORDER BY c.expires_at
    LIMIT v_batch
  )
  DELETE FROM oauth_authorization_codes c USING doomed d WHERE c.id = d.id;
  GET DIAGNOSTICS n_codes = ROW_COUNT;

  -- Whole grants, so a batch may run over by the length of one grant's chain
  -- times the number of grants taken.
  WITH dead AS (
    SELECT r.family_id
    FROM oauth_refresh_tokens r
    GROUP BY r.family_id
    HAVING max(r.expires_at) < now() - interval '90 days'
    LIMIT v_batch
  )
  DELETE FROM oauth_refresh_tokens r USING dead d WHERE r.family_id = d.family_id;
  GET DIAGNOSTICS n_refresh = ROW_COUNT;

  WITH doomed AS (
    SELECT o.id
    FROM oauth_clients o
    WHERE greatest(o.created_at, o.last_used_at) < now() - interval '30 days'
      AND NOT EXISTS (SELECT 1 FROM oauth_authorization_codes c WHERE c.client_id = o.client_id)
      AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens r WHERE r.client_id = o.client_id)
      AND NOT EXISTS (SELECT 1 FROM connector_tokens t WHERE t.client_id = o.client_id)
    ORDER BY o.created_at
    LIMIT v_batch
  )
  DELETE FROM oauth_clients o USING doomed d WHERE o.id = d.id;
  GET DIAGNOSTICS n_clients = ROW_COUNT;

  WITH doomed AS (
    SELECT m.id
    FROM mentions m
    WHERE m.read = true
      AND coalesce(m.read_at, m.created_at) < now() - interval '180 days'
      AND m.channel_id IS DISTINCT FROM v_dm
    LIMIT v_batch
  )
  DELETE FROM mentions m USING doomed d WHERE m.id = d.id;
  GET DIAGNOSTICS n_mentions = ROW_COUNT;

  WITH doomed AS (
    SELECT u.agent_id, u.session_id, u.model
    FROM usage_report_cursors u
    WHERE u.updated_at < now() - interval '90 days'
    LIMIT v_batch
  )
  DELETE FROM usage_report_cursors u USING doomed d
  WHERE u.agent_id = d.agent_id AND u.session_id = d.session_id AND u.model = d.model
    -- A report that arrived since the row was picked keeps its cursor.
    AND u.updated_at < now() - interval '90 days';
  GET DIAGNOSTICS n_cursors = ROW_COUNT;

  RETURN jsonb_build_object(
    'oauth_authorization_codes', n_codes,
    'oauth_refresh_tokens', n_refresh,
    'oauth_clients', n_clients,
    'mentions', n_mentions,
    'usage_report_cursors', n_cursors
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.purge_stale_records(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_stale_records(integer) TO service_role;

NOTIFY pgrst, 'reload schema';
