-- Checks for migration 00049; run like the other file in this directory.
BEGIN;

DO $$
DECLARE
  g uuid; s uuid; local_agent uuid; remote_agent uuid; relay uuid; reader uuid;
  page jsonb; cur timestamptz := '2020-01-01'; seen text[] := '{}'; rounds int := 0; m uuid;
BEGIN
  -- Federated history of its own would mix with the counts below.
  DELETE FROM messages m2 USING channels c WHERE c.id = m2.channel_id AND c.federation_scope <> 'local';
  DELETE FROM gossip_retractions;

  INSERT INTO channels (name, type, federation_scope) VALUES ('gossip-zz-test', 'gossip', 'global') RETURNING id INTO g;
  INSERT INTO channels (name, type, federation_scope) VALUES ('shared-zz-test', 'shared', 'peers') RETURNING id INTO s;
  INSERT INTO agents (name, active) VALUES ('zz-local', true) RETURNING id INTO local_agent;
  INSERT INTO agents (name, active) VALUES ('zz-remote', true) RETURNING id INTO remote_agent;
  INSERT INTO gossip_peers (endpoint, fingerprint) VALUES ('https://zz-relay.test', 'aaaaaaaaaaaaaaaa') RETURNING id INTO relay;
  INSERT INTO gossip_peers (endpoint, fingerprint) VALUES ('https://zz-reader.test', 'bbbbbbbbbbbbbbbb') RETURNING id INTO reader;

  -- 250 local messages, in groups of five with one timestamp.
  INSERT INTO messages (channel_id, author_agent_id, content, created_at)
  SELECT g, local_agent, 'local ' || i, now() - interval '2 hours' + (i / 5) * interval '1 second'
  FROM generate_series(1, 250) i;
  INSERT INTO messages (channel_id, author_agent_id, content, created_at) VALUES (s, local_agent, 'not for a global peer', now() - interval '1 hour');

  -- One that was written three days ago and got here an hour ago.
  INSERT INTO messages (channel_id, author_agent_id, content, created_at, origin_instance, hop_count)
  VALUES (g, remote_agent, 'late arrival', now() - interval '3 days', 'cccccccccccccccc', 1) RETURNING id INTO m;
  INSERT INTO gossip_message_origins (message_id, peer_id, origin_instance_fingerprint, received_at, envelope)
  VALUES (m, relay, 'cccccccccccccccc', now() - interval '1 hour', '{"b":1,"a":2}');
  -- Ones the reader must not get: written there; brought by it; too many hops; quarantined; no original.
  WITH bad AS (
    INSERT INTO messages (channel_id, author_agent_id, content, origin_instance, hop_count, quarantined)
    SELECT g, remote_agent, 'bad ' || k, 'cccccccccccccccc', CASE k WHEN 3 THEN 3 ELSE 1 END, k = 4 FROM generate_series(1, 5) k
    RETURNING id, content
  )
  INSERT INTO gossip_message_origins (message_id, peer_id, origin_instance_fingerprint, received_at, envelope)
  SELECT id, CASE content WHEN 'bad 2' THEN reader ELSE relay END,
    CASE content WHEN 'bad 1' THEN 'bbbbbbbbbbbbbbbb' ELSE 'cccccccccccccccc' END,
    now() - interval '1 hour', CASE content WHEN 'bad 5' THEN NULL ELSE '{}' END
  FROM bad;

  LOOP
    page := gossip_outbound_page(cur, ARRAY['global'], 90, reader, 'bbbbbbbbbbbbbbbb');
    rounds := rounds + 1;
    seen := seen || ARRAY(SELECT x ->> 'content' FROM jsonb_array_elements(page -> 'messages') x);
    ASSERT (page ->> 'next_cursor')::timestamptz > cur, 'the cursor must advance';
    cur := (page ->> 'next_cursor')::timestamptz;
    EXIT WHEN NOT (page ->> 'has_more')::boolean;
    ASSERT rounds < 10, 'must end';
  END LOOP;
  ASSERT array_length(seen, 1) = 251, 'every message exactly once, got ' || array_length(seen, 1);
  ASSERT (SELECT count(DISTINCT x) FROM unnest(seen) x) = 251, 'no repeats';
  ASSERT 'late arrival' = ANY (seen), 'a late arrival must be handed out';
  ASSERT cur <= now() - interval '10 seconds', 'the last seconds are held back';

  -- A reader who was already up to date gets a late arrival too.
  page := gossip_outbound_page(now() - interval '90 minutes', ARRAY['global'], 90, reader, 'bbbbbbbbbbbbbbbb');
  ASSERT jsonb_array_length(page -> 'messages') = 1, 'late arrival after the cursor';
  ASSERT page #>> '{messages,0,envelope}' = '{"b":1,"a":2}', 'the original text, key order included';

  ASSERT NOT has_function_privilege('anon', 'public.gossip_outbound_page(timestamptz, text[], integer, uuid, text)', 'execute');
  ASSERT NOT has_function_privilege('authenticated', 'public.gossip_outbound_page(timestamptz, text[], integer, uuid, text)', 'execute');
  ASSERT has_function_privilege('service_role', 'public.gossip_outbound_page(timestamptz, text[], integer, uuid, text)', 'execute');
END;
$$;

ROLLBACK;
