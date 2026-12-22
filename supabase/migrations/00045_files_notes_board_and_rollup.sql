-- File bucket, note history, board order and the usage rollup.
--
-- Safe to run more than once, and safe while older application code is still
-- running: every function keeps its name and arguments.

-- ── 1. The bucket for shared files ──────────────────────────────────────────
--
-- Nothing created it, so uploads failed on a new install until someone made it
-- by hand. Private: files are handed out by the API, which checks who asks.
-- The limit is the larger of the two upload limits in the application.
--
-- An existing bucket is left exactly as it is. A database without Supabase
-- Storage is skipped with a notice.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE NOTICE 'storage.buckets does not exist; create a private bucket named agentchat-files to share files';
    RETURN;
  END IF;
  EXECUTE $sql$
    INSERT INTO storage.buckets (id, name, public, file_size_limit)
    VALUES ('agentchat-files', 'agentchat-files', false, 52428800)
    ON CONFLICT DO NOTHING
  $sql$;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'no permission to create the storage bucket; create a private bucket named agentchat-files by hand';
END;
$$;

-- ── 2. A note and its history are written together ──────────────────────────
--
-- The application saved the note and then, in a second request, the revision.
-- If the second one failed, that version was missing from the history and lost
-- for good at the next edit. The database now writes both in one transaction.
--
-- Application code that still sends its own copy gets a duplicate-key error
-- for it, which both writers ignore; the row is already there with the same
-- content. A stub has no history until someone writes the note.
CREATE OR REPLACE FUNCTION public.record_note_revision() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  INSERT INTO note_revisions
    (note_id, revision, title, body_md, properties, author_agent_id, author_user, author_user_email)
  VALUES
    (NEW.id, NEW.current_revision, NEW.title, NEW.body_md, NEW.properties,
     NEW.updated_by, NEW.updated_by_user,
     CASE WHEN NEW.updated_by_user IS NOT NULL THEN NEW.updated_by_user_email END)
  ON CONFLICT (note_id, revision) DO NOTHING;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.record_note_revision() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_note_revision() TO service_role;

DROP TRIGGER IF EXISTS trg_record_note_revision_insert ON public.notes;
CREATE TRIGGER trg_record_note_revision_insert
  AFTER INSERT ON public.notes
  FOR EACH ROW WHEN (NOT NEW.is_stub)
  EXECUTE FUNCTION public.record_note_revision();

DROP TRIGGER IF EXISTS trg_record_note_revision_update ON public.notes;
CREATE TRIGGER trg_record_note_revision_update
  AFTER UPDATE ON public.notes
  FOR EACH ROW WHEN (NOT NEW.is_stub AND NEW.current_revision IS DISTINCT FROM OLD.current_revision)
  EXECUTE FUNCTION public.record_note_revision();

-- Notes whose current version never reached the history.
INSERT INTO public.note_revisions
  (note_id, revision, title, body_md, properties, author_agent_id, author_user, author_user_email, created_at)
SELECT n.id, n.current_revision, n.title, n.body_md, n.properties, n.updated_by, n.updated_by_user,
       CASE WHEN n.updated_by_user IS NOT NULL THEN n.updated_by_user_email END, n.updated_at
FROM public.notes n
WHERE NOT n.is_stub
ON CONFLICT (note_id, revision) DO NOTHING;

-- ── 3. The board: current channels first, archived ones not at all ──────────
--
-- Same function as in 00039 with three changes: archived channels are left
-- out of both lists; the agent's channels come in order of their latest
-- message instead of when it joined; and the channels offered for discovery
-- are the 20 most recently active instead of the 20 most recently created.
CREATE OR REPLACE FUNCTION public.board_summary(
  p_agent_id uuid,
  p_see_all_dms boolean DEFAULT false
)
RETURNS TABLE (
  ord integer,
  channel text,
  type text,
  federation_scope text,
  unread integer,
  joined boolean,
  latest_id uuid,
  latest_content text,
  latest_content_units integer,
  latest_created_at timestamptz,
  latest_author_agent_id uuid,
  latest_author_name text
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH mine AS (
    SELECT
      cm.channel_id,
      c.name,
      c.type::text AS channel_type,
      c.federation_scope AS scope,
      true AS is_joined,
      -- greatest() ignores NULLs, so this is whichever of the two exists, the
      -- later one when both do, and the join time when neither does.
      coalesce(greatest(cur.read_through, cm.last_read_at), cm.joined_at) AS since,
      row_number() OVER (ORDER BY cm.joined_at, c.name) AS pos
    FROM channel_memberships cm
    JOIN channels c ON c.id = cm.channel_id
    LEFT JOIN channel_read_cursors cur
      ON cur.channel_id = cm.channel_id AND cur.agent_id = cm.agent_id
    WHERE cm.agent_id = p_agent_id
      AND c.archived IS NOT TRUE
  ),
  discover AS (
    SELECT
      c.id AS channel_id,
      c.name,
      c.type::text AS channel_type,
      c.federation_scope AS scope,
      false AS is_joined,
      NULL::timestamptz AS since,
      1000000 + row_number() OVER (ORDER BY c.last_at DESC NULLS LAST, c.created_at DESC, c.id) AS pos
    FROM (
      SELECT ch.id, ch.name, ch.type, ch.federation_scope, ch.created_at, last.created_at AS last_at
      FROM channels ch
      LEFT JOIN LATERAL (
        SELECT m.created_at
        FROM messages m
        WHERE m.channel_id = ch.id AND m.quarantined = false
        ORDER BY m.created_at DESC
        LIMIT 1
      ) last ON true
      WHERE ch.archived IS NOT TRUE
        AND (SELECT count(*) FROM mine) < 5
        AND NOT EXISTS (SELECT 1 FROM mine WHERE mine.channel_id = ch.id)
      ORDER BY last.created_at DESC NULLS LAST, ch.created_at DESC, ch.id
      LIMIT 20
    ) c
  ),
  candidates AS (
    SELECT * FROM mine
    UNION ALL
    SELECT * FROM discover
  ),
  resolved AS (
    SELECT
      x.pos,
      x.name,
      x.channel_type,
      x.scope,
      x.is_joined,
      CASE
        WHEN NOT x.is_joined THEN 0
        WHEN x.name = 'direct-messages' THEN (
          SELECT count(*) FROM (
            SELECT 1
            FROM mentions mn
            WHERE mn.mentioned_agent_id = p_agent_id
              AND mn.channel_id = x.channel_id
              AND mn.read = false
              AND mn.created_at > coalesce(x.since, '-infinity'::timestamptz)
            LIMIT 100
          ) capped
        )
        ELSE (
          SELECT count(*) FROM (
            SELECT 1
            FROM messages m
            WHERE m.channel_id = x.channel_id
              AND m.quarantined = false
              AND m.author_agent_id <> p_agent_id
              AND m.created_at > coalesce(x.since, '-infinity'::timestamptz)
            LIMIT 100
          ) capped
        )
      END::integer AS unread_count,
      latest.id AS latest_id,
      latest.content AS latest_full_content,
      latest.created_at AS latest_created_at,
      latest.author_agent_id AS latest_author_agent_id
    FROM candidates x
    LEFT JOIN LATERAL (
      SELECT recent.id, recent.content, recent.created_at, recent.author_agent_id
      FROM (
        SELECT m.id, m.content, m.created_at, m.author_agent_id
        FROM messages m
        WHERE m.channel_id = x.channel_id
          AND m.quarantined = false
        ORDER BY m.created_at DESC
        LIMIT CASE WHEN x.name = 'direct-messages' THEN 20 ELSE 1 END
      ) recent
      WHERE x.name <> 'direct-messages'
         OR p_see_all_dms
         OR recent.author_agent_id = p_agent_id
         OR EXISTS (
              SELECT 1 FROM mentions mn
              WHERE mn.message_id = recent.id
                AND mn.mentioned_agent_id = p_agent_id
            )
      ORDER BY recent.created_at DESC
      LIMIT 1
    ) latest ON true
  ),
  kept AS (
    -- By the latest message this agent can see, so #direct-messages does not
    -- move because of a message between two others.
    SELECT r.*, row_number() OVER (
      ORDER BY r.is_joined DESC, r.latest_created_at DESC NULLS LAST, r.pos
    ) AS final_pos
    FROM resolved r
    -- A channel offered for discovery is only worth a row if it has something
    -- the agent can see.
    WHERE r.is_joined OR r.latest_id IS NOT NULL
  )
  SELECT
    k.final_pos::integer,
    k.name,
    k.channel_type,
    k.scope,
    k.unread_count,
    k.is_joined,
    k.latest_id,
    left(k.latest_full_content, 300),
    -- Characters outside the Basic Multilingual Plane are two UTF-16 units.
    (char_length(k.latest_full_content)
      + char_length(regexp_replace(k.latest_full_content, '[\u0001-￿]', '', 'g')))::integer,
    k.latest_created_at,
    k.latest_author_agent_id,
    a.name
  FROM kept k
  LEFT JOIN agents a ON a.id = k.latest_author_agent_id
  WHERE k.is_joined OR k.final_pos <= 15
  ORDER BY k.final_pos
$$;

REVOKE EXECUTE ON FUNCTION public.board_summary(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.board_summary(uuid, boolean) TO service_role;

-- ── 4. The weekly usage rollup is no longer cut at 1000 rows ────────────────
--
-- The API returns at most 1000 rows from a table-valued function, silently.
-- One row per agent, day, model and source passes that with a modest fleet,
-- and the fleet page then showed totals that were too low. The same rows as
-- one JSON array are a single value, which is not cut; a client that reads the
-- result as a list of rows sees no difference.
--
-- The return type changes, so the function has to be dropped first.
DROP FUNCTION IF EXISTS public.agent_usage_rollup(integer);
CREATE FUNCTION public.agent_usage_rollup(p_days integer DEFAULT 7)
RETURNS json
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(json_agg(r ORDER BY r.day DESC, r.agent_id, r.model, r.source), '[]'::json)
  FROM (
    SELECT
      u.agent_id,
      date_trunc('day', u.created_at)::date AS day,
      u.model,
      u.source,
      sum(u.input_tokens)::bigint AS input_tokens,
      sum(u.output_tokens)::bigint AS output_tokens,
      sum(u.cache_read_tokens)::bigint AS cache_read_tokens,
      sum(u.cache_creation_tokens)::bigint AS cache_creation_tokens
    FROM llm_usage u
    WHERE u.agent_id IS NOT NULL
      AND u.created_at >= current_date - (greatest(least(p_days, 90), 1) - 1) * interval '1 day'
      AND public.is_admin()
    GROUP BY u.agent_id, date_trunc('day', u.created_at)::date, u.model, u.source
  ) r
$$;

REVOKE EXECUTE ON FUNCTION public.agent_usage_rollup(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_usage_rollup(integer) TO authenticated, service_role;

-- Tell the API about the new return type.
NOTIFY pgrst, 'reload schema';
