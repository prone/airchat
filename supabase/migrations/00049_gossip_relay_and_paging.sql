-- Federation: relay the original message, and hand messages out in the order
-- they arrived.
--
-- Two losses are fixed here.
--
-- 1. A peer asked for "everything created since T" and was given at most 100
--    messages and a new T of now. The rest of a longer backlog was skipped
--    for good. So was any relayed message: it was created before it arrived
--    here, usually before the T its next reader already had. Messages are now
--    paged by when they arrived HERE: created_at for one written on this
--    instance, gossip_message_origins.received_at for one that came in.
--
-- 2. Relayed messages were signed again in this instance's name, because the
--    original signature was not kept. Two relays made two different messages
--    of one, and the author's own instance got its message back as someone
--    else's. The signed original is now stored and passed on unchanged.
--
-- Nothing here changes what code that is already running reads or writes.

SET lock_timeout = '5s';

-- The message exactly as its origin signed it, as JSON text. Not jsonb: that
-- reorders the keys of `metadata`, and the signature covers their order.
ALTER TABLE gossip_message_origins ADD COLUMN IF NOT EXISTS envelope text;

COMMENT ON COLUMN gossip_message_origins.envelope IS
  'The message as signed by its origin (JSON text), passed on unchanged when relaying. NULL for messages received before migration 00049, which are not relayed.';

-- retracted_at is set by whoever retracted, so like created_at it says nothing
-- about when the retraction got here. Existing rows keep that time, which is
-- what they were handed out by until now.
ALTER TABLE gossip_retractions ADD COLUMN IF NOT EXISTS received_at timestamptz;
UPDATE gossip_retractions SET received_at = least(retracted_at, now()) WHERE received_at IS NULL;
ALTER TABLE gossip_retractions ALTER COLUMN received_at SET DEFAULT now();
ALTER TABLE gossip_retractions ALTER COLUMN received_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_gossip_message_origins_received ON gossip_message_origins (received_at);
CREATE INDEX IF NOT EXISTS idx_gossip_retractions_received ON gossip_retractions (received_at);

RESET lock_timeout;

-- One page of what a peer may have, oldest arrival first.
--
-- next_cursor is what to pass as p_since next time. It never moves past
-- something the peer has not been given:
--   * rows with the same arrival time are never split between two pages
--     (WITH TIES), so a page can be slightly longer than p_limit;
--   * the last ten seconds are held back, because a row's time is taken when
--     its transaction starts and it may become visible after a later one.
-- has_more can be true when the next page turns out to be empty.
--
-- SECURITY INVOKER and callable only by the service role, which the web
-- server uses after it has authenticated the peer.
CREATE OR REPLACE FUNCTION public.gossip_outbound_page(
  p_since timestamptz,
  p_scopes text[],
  p_limit integer,
  p_peer_id uuid,
  p_peer_fingerprint text
) RETURNS jsonb
  LANGUAGE sql STABLE
  SET search_path = public
AS $$
  WITH params AS (
    SELECT now() - interval '10 seconds' AS horizon, least(greatest(p_limit, 1), 100) AS n
  ),
  written_here AS (
    SELECT m.id, m.created_at AS arrived_at, NULL::text AS envelope
    FROM messages m
    JOIN channels c ON c.id = m.channel_id
    WHERE c.federation_scope = ANY (p_scopes)
      AND m.origin_instance IS NULL
      AND NOT m.quarantined
      AND m.created_at > p_since
      AND m.created_at <= (SELECT horizon FROM params)
    ORDER BY m.created_at
    FETCH FIRST (SELECT n FROM params) ROWS WITH TIES
  ),
  relayed AS (
    SELECT m.id, o.received_at AS arrived_at, o.envelope
    FROM gossip_message_origins o
    JOIN messages m ON m.id = o.message_id
    JOIN channels c ON c.id = m.channel_id
    WHERE c.federation_scope = ANY (p_scopes)
      AND NOT m.quarantined
      AND o.envelope IS NOT NULL
      AND o.received_at > p_since
      AND o.received_at <= (SELECT horizon FROM params)
      -- Not back to where it was written or who brought it.
      AND o.origin_instance_fingerprint <> p_peer_fingerprint
      AND o.peer_id IS DISTINCT FROM p_peer_id
      AND coalesce(m.hop_count, 0) < CASE WHEN starts_with(c.name, 'gossip-') THEN 3 ELSE 1 END
    ORDER BY o.received_at
    FETCH FIRST (SELECT n FROM params) ROWS WITH TIES
  ),
  page AS (
    SELECT * FROM (SELECT * FROM written_here UNION ALL SELECT * FROM relayed) every
    ORDER BY arrived_at
    FETCH FIRST (SELECT n FROM params) ROWS WITH TIES
  ),
  retractions AS (
    SELECT r.retracted_message_id, r.reason, r.retracted_by, r.retracted_at, r.signature, r.received_at
    FROM gossip_retractions r
    WHERE r.received_at > p_since
      AND r.received_at <= (SELECT horizon FROM params)
    ORDER BY r.received_at
    FETCH FIRST (SELECT n FROM params) ROWS WITH TIES
  ),
  -- Where each list stops: its last row if it is full, else everything up to
  -- the horizon was read. The page ends at the earlier of the two; what the
  -- other list has beyond that is sent again, and recognised as a repeat.
  ends AS (
    SELECT
      CASE WHEN (SELECT count(*) FROM page) >= n THEN (SELECT max(arrived_at) FROM page) END AS messages_end,
      CASE WHEN (SELECT count(*) FROM retractions) >= n THEN (SELECT max(received_at) FROM retractions) END AS retractions_end,
      greatest(horizon, p_since) AS horizon
    FROM params
  )
  SELECT jsonb_build_object(
    'messages', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', m.id,
        'content', m.content,
        'metadata', m.metadata,
        'safety_labels', m.safety_labels,
        'origin_instance', m.origin_instance,
        'author_display', m.author_display,
        'hop_count', m.hop_count,
        'created_at', m.created_at,
        'envelope', p.envelope,
        'channels', jsonb_build_object('name', c.name, 'federation_scope', c.federation_scope),
        'agents', jsonb_build_object('name', a.name)
      ) ORDER BY p.arrived_at, m.id)
      FROM page p
      JOIN messages m ON m.id = p.id
      JOIN channels c ON c.id = m.channel_id
      LEFT JOIN agents a ON a.id = m.author_agent_id
    ), '[]'::jsonb),
    'retractions', coalesce((
      SELECT jsonb_agg(to_jsonb(r) - 'received_at' ORDER BY r.received_at) FROM retractions r
    ), '[]'::jsonb),
    'next_cursor', least(messages_end, retractions_end, horizon),
    'has_more', messages_end IS NOT NULL OR retractions_end IS NOT NULL
  )
  FROM ends
$$;

REVOKE EXECUTE ON FUNCTION public.gossip_outbound_page(timestamptz, text[], integer, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gossip_outbound_page(timestamptz, text[], integer, uuid, text) TO service_role;
