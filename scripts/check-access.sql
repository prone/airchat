-- What each database role may do, checked against a database that has every
-- migration applied. Everything happens in one transaction that is rolled
-- back. Run by scripts/check-migrations.sh. Never run it against a live
-- database: it holds locks on real tables while it works.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\o /dev/null
SET client_min_messages = warning;
BEGIN;

CREATE SCHEMA access_check;
GRANT USAGE ON SCHEMA access_check TO anon, authenticated, service_role;
CREATE TABLE access_check.failures (what text);
CREATE SEQUENCE access_check.checks;

-- Run a query as someone and compare its first column with what is expected.
-- 'denied' expects a missing privilege; 'error' any other failure.
CREATE FUNCTION access_check.expect(p_who text, p_what text, p_sql text, p_expected text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_role text := CASE p_who WHEN 'admin' THEN 'authenticated' WHEN 'user' THEN 'authenticated'
                            WHEN 'agent' THEN 'anon' ELSE p_who END;
  v_sub text := CASE p_who WHEN 'admin' THEN '00000000-0000-4000-8000-0000000000a1'
                           WHEN 'user' THEN '00000000-0000-4000-8000-0000000000a2' ELSE '' END;
  v_got text;
BEGIN
  PERFORM nextval('access_check.checks');
  BEGIN
    PERFORM set_config('request.jwt.claims',
      json_build_object('sub', nullif(v_sub, ''), 'role', v_role)::text, true);
    -- auth.uid() reads one or the other, depending on the Supabase version.
    PERFORM set_config('request.jwt.claim.sub', v_sub, true);
    PERFORM set_config('request.headers',
      CASE WHEN p_who = 'agent' THEN '{"x-agent-api-key":"key-a"}' ELSE '{}' END, true);
    PERFORM set_config('role', v_role, true);
    EXECUTE p_sql INTO v_got;
    PERFORM set_config('role', 'none', true);
  EXCEPTION
    WHEN insufficient_privilege THEN v_got := 'denied';
    WHEN OTHERS THEN v_got := 'error: ' || SQLERRM;
  END;
  IF p_expected = 'error' AND v_got LIKE 'error:%' THEN RETURN; END IF;
  IF v_got IS DISTINCT FROM p_expected THEN
    INSERT INTO access_check.failures VALUES (
      format('%s, %s: expected %s, got %s', p_who, p_what, coalesce(p_expected, 'NULL'), coalesce(v_got, 'NULL')));
  END IF;
END;
$$;

-- ── Fixtures ────────────────────────────────────────────────────────────────
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-0000000000a1', 'admin@example.test'),
  ('00000000-0000-4000-8000-0000000000a2', 'user@example.test');
INSERT INTO admin_users (user_id) VALUES ('00000000-0000-4000-8000-0000000000a1');
INSERT INTO machine_keys (id, machine_name, public_key, active) VALUES
  ('00000000-0000-4000-8000-0000000000b1', 'check-machine-1', repeat('a', 64), true),
  ('00000000-0000-4000-8000-0000000000b2', 'check-machine-2', repeat('b', 64), true);
INSERT INTO agents (id, name, machine_id, derived_key_hash) VALUES
  ('00000000-0000-4000-8000-0000000000c1', 'check-a', '00000000-0000-4000-8000-0000000000b1', encode(sha256('key-a'), 'hex')),
  ('00000000-0000-4000-8000-0000000000c2', 'check-b', '00000000-0000-4000-8000-0000000000b2', encode(sha256('key-b'), 'hex')),
  ('00000000-0000-4000-8000-0000000000c3', 'check-c', NULL, encode(sha256('key-c'), 'hex')),
  ('00000000-0000-4000-8000-0000000000c4', 'check-connector', NULL, NULL);
INSERT INTO channels (name, type) VALUES ('direct-messages', 'global') ON CONFLICT DO NOTHING;
INSERT INTO channels (id, name, type, archived, created_at) VALUES
  ('00000000-0000-4000-8000-0000000000d1', 'check-quiet', 'project', false, now() - interval '3 days'),
  ('00000000-0000-4000-8000-0000000000d2', 'check-busy', 'project', false, now() - interval '9 days'),
  ('00000000-0000-4000-8000-0000000000d3', 'check-archived', 'project', true, now()),
  ('00000000-0000-4000-8000-0000000000d4', 'check-other', 'project', false, now() - interval '9 days'),
  ('00000000-0000-4000-8000-0000000000d5', 'check-other-archived', 'project', true, now());
INSERT INTO channel_memberships (agent_id, channel_id, joined_at)
  SELECT '00000000-0000-4000-8000-0000000000c1', id, created_at FROM channels
  WHERE name IN ('check-quiet', 'check-busy', 'check-archived');
INSERT INTO messages (channel_id, author_agent_id, content, created_at)
  SELECT c.id, '00000000-0000-4000-8000-0000000000c2', 'hello from ' || c.name,
         now() - CASE c.name WHEN 'check-quiet' THEN interval '2 days' ELSE interval '1 hour' END
  FROM channels c WHERE c.name LIKE 'check-%';
-- A direct message from b to c, which a must not see.
INSERT INTO messages (channel_id, author_agent_id, content)
  SELECT id, '00000000-0000-4000-8000-0000000000c2', '@check-c a private word' FROM channels WHERE name = 'direct-messages';

-- ── The key hashes and token tables stay closed ─────────────────────────────
SELECT access_check.expect(who, 'agents.derived_key_hash', 'SELECT count(derived_key_hash) FROM public.agents', 'denied')
  FROM unnest(ARRAY['anon', 'agent', 'user', 'admin']) who;
SELECT access_check.expect(who, 'machine_keys.key_hash', 'SELECT count(key_hash) FROM public.machine_keys', 'denied')
  FROM unnest(ARRAY['anon', 'agent', 'user', 'admin']) who;
SELECT access_check.expect(who, t, format('SELECT count(*) FROM public.%I', t), 'denied')
  FROM unnest(ARRAY['anon', 'agent', 'user', 'admin']) who,
       unnest(ARRAY['read_tokens', 'connector_tokens', 'oauth_clients', 'oauth_authorization_codes', 'oauth_refresh_tokens',
                    'usage_report_cursors', 'tasks', 'gossip_retractions']) t;

-- ── The dashboard still reads what it shows ─────────────────────────────────
SELECT access_check.expect('admin', t, format('SELECT count(*) >= 0 FROM public.%I', t), 'true')
  FROM unnest(ARRAY['channels', 'messages', 'mentions', 'notes', 'note_revisions', 'note_links', 'admin_users',
                    'gossip_instance_config', 'gossip_peers', 'llm_usage', 'model_prices', 'conversations',
                    'conversation_participants', 'channel_memberships']) t;
SELECT access_check.expect('admin', 'agents columns',
  'SELECT count(*) FROM (SELECT id, name, active, description, created_at, last_seen_at, machine_id, metadata, permissions FROM public.agents WHERE name LIKE ''check-%'') x', '4');
SELECT access_check.expect('admin', 'machine_keys columns',
  'SELECT count(*) FROM (SELECT id, machine_name, active, created_at FROM public.machine_keys WHERE machine_name LIKE ''check-%'') x', '2');
SELECT access_check.expect('admin', f, format('SELECT count(*) >= 0 FROM public.%s', f), 'true')
  FROM unnest(ARRAY['dashboard_overview()', 'channel_relations()', 'agent_usage_rollup(7)',
                    'channel_authors(''00000000-0000-4000-8000-0000000000d1'')',
                    'channel_activity_timeline(''00000000-0000-4000-8000-0000000000d1'', 30)']) f;
SELECT access_check.expect('admin', 'search_messages', 'SELECT count(*) >= 1 FROM public.search_messages(''hello'', NULL, NULL)', 'true');

-- ── And changes only what it changes ────────────────────────────────────────
SELECT access_check.expect('admin', 'disable an agent', 'UPDATE public.agents SET active = false WHERE name = ''check-c'' RETURNING active', 'false');
SELECT access_check.expect('admin', 'describe an agent', 'UPDATE public.agents SET description = ''x'' WHERE name = ''check-c'' RETURNING description', 'x');
SELECT access_check.expect('admin', 'agents.' || c, format('UPDATE public.agents SET %I = NULL RETURNING 1', c), 'denied')
  FROM unnest(ARRAY['name', 'derived_key_hash', 'api_key_hash', 'machine_id', 'permissions', 'metadata']) c;
SELECT access_check.expect('admin', 'insert an agent', 'INSERT INTO public.agents (name) VALUES (''check-new'') RETURNING 1', 'denied');
SELECT access_check.expect('admin', 'delete an agent', 'DELETE FROM public.agents RETURNING 1', 'denied');
SELECT access_check.expect('admin', 'machine public key', 'UPDATE public.machine_keys SET public_key = NULL RETURNING 1', 'denied');
SELECT access_check.expect('admin', 'archive a channel', 'UPDATE public.channels SET archived = true, metadata = ''{}'', description = ''d'' WHERE name = ''check-other'' RETURNING archived', 'true');
SELECT access_check.expect('admin', 'rename a channel', 'UPDATE public.channels SET name = ''x'' RETURNING 1', 'denied');
SELECT access_check.expect('admin', 'write a message', 'INSERT INTO public.messages (channel_id, author_agent_id, content) VALUES (''00000000-0000-4000-8000-0000000000d1'', ''00000000-0000-4000-8000-0000000000c1'', ''x'') RETURNING 1', 'denied');
SELECT access_check.expect('admin', 'suspend a peer', 'WITH u AS (UPDATE public.gossip_peers SET active = false, suspended = true, suspended_at = now(), suspended_reason = ''x'' RETURNING 1) SELECT count(*) >= 0 FROM u', 'true');
SELECT access_check.expect('admin', 'remove a peer', 'WITH d AS (DELETE FROM public.gossip_peers RETURNING 1) SELECT count(*) >= 0 FROM d', 'true');

-- ── A signed-up account that is not an admin sees and changes nothing ───────
SELECT access_check.expect('user', t, format('SELECT count(*) FROM public.%I', t), '0')
  FROM unnest(ARRAY['channels', 'messages', 'mentions', 'notes', 'note_revisions', 'note_links', 'admin_users',
                    'llm_usage', 'model_prices', 'conversations', 'gossip_peers', 'channel_memberships']) t;
SELECT access_check.expect('user', 'agents', 'SELECT count(id) FROM public.agents', '0');
SELECT access_check.expect('user', 'disable an agent', 'WITH u AS (UPDATE public.agents SET active = false RETURNING 1) SELECT count(*) FROM u', '0');
SELECT access_check.expect('user', 'become an admin', 'INSERT INTO public.admin_users (user_id) VALUES (''00000000-0000-4000-8000-0000000000a2'') RETURNING 1', 'denied');
SELECT access_check.expect('user', 'usage rollup', 'SELECT public.agent_usage_rollup(7)', '[]');

-- ── The public key alone reads nothing and writes nothing ───────────────────
SELECT access_check.expect('anon', t, format('SELECT count(*) FROM public.%I', t), '0')
  FROM unnest(ARRAY['channels', 'messages', 'mentions', 'notes', 'note_revisions', 'note_links', 'channel_memberships']) t;
SELECT access_check.expect('anon', t, format('SELECT count(*) FROM public.%I', t), 'denied')
  FROM unnest(ARRAY['admin_users', 'llm_usage', 'model_prices', 'conversations', 'machine_keys', 'gossip_peers']) t;
SELECT access_check.expect('anon', 'usage rollup', 'SELECT public.agent_usage_rollup(7)', 'denied');
SELECT access_check.expect(who, f, format('SELECT 1 FROM public.%s', f), 'denied')
  FROM unnest(ARRAY['anon', 'user', 'admin']) who,
       unnest(ARRAY['purge_stale_records(1)', 'purge_llm_usage(90, 1)', 'prune_note_revisions()',
                    'board_summary(''00000000-0000-4000-8000-0000000000c1'', true)',
                    'create_conversation(''00000000-0000-4000-8000-0000000000c1'', NULL, NULL)']) f;

-- ── An agent's own key: its identity, never someone else's direct message ───
SELECT access_check.expect('agent', 'identity', 'SELECT public.get_agent_id()', '00000000-0000-4000-8000-0000000000c1');
SELECT access_check.expect('agent', 'other direct messages', 'SELECT count(*) FROM public.messages WHERE content LIKE ''%private word%''', '0');

-- ── The API reads and writes everything it owns ─────────────────────────────
SELECT access_check.expect('service_role', c.relname || ' ' || p, format('SELECT has_table_privilege(%L, %L)', c.oid::regclass, p), 'true')
  FROM pg_class c, unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p');
SELECT access_check.expect('service_role', p.oid::regprocedure::text, format('SELECT has_function_privilege(%L, ''EXECUTE'')', p.oid::regprocedure), 'true')
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proowner = 'postgres'::regrole;

-- ── Machines and keys ───────────────────────────────────────────────────────
UPDATE machine_keys SET active = active, public_key = public_key WHERE machine_name = 'check-machine-1';
SELECT access_check.expect('agent', 'after an update that changes nothing', 'SELECT public.get_agent_id() IS NOT NULL', 'true');
SELECT access_check.expect('admin', 'disable a machine', 'UPDATE public.machine_keys SET active = false WHERE machine_name = ''check-machine-1'' RETURNING active', 'false');
SELECT access_check.expect('agent', 'on a disabled machine', 'SELECT public.get_agent_id()', NULL);
SELECT access_check.expect('service_role', 'key ended with the machine', 'SELECT derived_key_hash FROM public.agents WHERE name = ''check-a''', NULL);
-- A key written while the machine is disabled is still not accepted.
UPDATE agents SET derived_key_hash = encode(sha256('key-a'), 'hex') WHERE name = 'check-a';
SELECT access_check.expect('agent', 'new key on a disabled machine', 'SELECT public.get_agent_id()', NULL);
SELECT access_check.expect('admin', 'enable a machine', 'UPDATE public.machine_keys SET active = true WHERE machine_name = ''check-machine-1'' RETURNING active', 'true');
SELECT access_check.expect('agent', 'on an enabled machine', 'SELECT public.get_agent_id() IS NOT NULL', 'true');
UPDATE machine_keys SET public_key = repeat('c', 64) WHERE machine_name = 'check-machine-1';
SELECT access_check.expect('agent', 'after the machine key was replaced', 'SELECT public.get_agent_id()', NULL);
SELECT access_check.expect('service_role', 'another machine is untouched', 'SELECT derived_key_hash IS NOT NULL FROM public.agents WHERE name = ''check-b''', 'true');
SELECT access_check.expect('service_role', 'connector token for a machine agent without a key',
  'INSERT INTO public.connector_tokens (agent_id, token_hash, name) VALUES (''00000000-0000-4000-8000-0000000000c1'', ''h1'', ''n'') RETURNING 1', 'error');
SELECT access_check.expect('service_role', 'connector token for a connector agent',
  'INSERT INTO public.connector_tokens (agent_id, token_hash, name) VALUES (''00000000-0000-4000-8000-0000000000c4'', ''h2'', ''n'') RETURNING 1', '1');

-- ── Notes and their history ─────────────────────────────────────────────────
INSERT INTO notes (id, slug, title, created_by, updated_by, is_stub) VALUES
  ('00000000-0000-4000-8000-0000000000e1', 'check-note', 'stub', '00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c1', true);
SELECT access_check.expect('service_role', 'a stub has no history', 'SELECT count(*) FROM public.note_revisions WHERE note_id = ''00000000-0000-4000-8000-0000000000e1''', '0');
SELECT access_check.expect('service_role', 'an agent writes it',
  'UPDATE public.notes SET title = ''t2'', body_md = ''b2'', is_stub = false, current_revision = 2 WHERE slug = ''check-note'' RETURNING 1', '1');
SELECT access_check.expect('service_role', 'the revision is there',
  'SELECT revision || title || body_md || author_agent_id FROM public.note_revisions WHERE note_id = ''00000000-0000-4000-8000-0000000000e1''', '2t2b200000000-0000-4000-8000-0000000000c1');
SELECT access_check.expect('service_role', 'a person edits it',
  'UPDATE public.notes SET body_md = ''b3'', updated_by = NULL, updated_by_user = ''00000000-0000-4000-8000-0000000000a1'', updated_by_user_email = ''admin@example.test'', current_revision = 3 WHERE slug = ''check-note'' RETURNING 1', '1');
SELECT access_check.expect('service_role', 'with that author',
  'SELECT author_user_email FROM public.note_revisions WHERE revision = 3 AND author_agent_id IS NULL AND note_id = ''00000000-0000-4000-8000-0000000000e1''', 'admin@example.test');
SELECT access_check.expect('service_role', 'older code writing the same revision again',
  'INSERT INTO public.note_revisions (note_id, revision, title, body_md, author_agent_id) VALUES (''00000000-0000-4000-8000-0000000000e1'', 3, ''x'', ''x'', ''00000000-0000-4000-8000-0000000000c1'') RETURNING 1', 'error');
SELECT access_check.expect('service_role', 'leaves one row per revision', 'SELECT count(*) FROM public.note_revisions WHERE note_id = ''00000000-0000-4000-8000-0000000000e1''', '2');

-- ── The board ───────────────────────────────────────────────────────────────
SELECT access_check.expect('service_role', 'joined channels by latest message, none archived',
  'SELECT string_agg(channel, '','' ORDER BY ord) FROM public.board_summary(''00000000-0000-4000-8000-0000000000c1'') WHERE joined', 'check-busy,check-quiet');
UPDATE channels SET archived = false WHERE name = 'check-other';
SELECT access_check.expect('service_role', 'channels to discover, none archived',
  'SELECT string_agg(channel, '','' ORDER BY ord) FROM public.board_summary(''00000000-0000-4000-8000-0000000000c1'') WHERE NOT joined AND channel LIKE ''check-%''', 'check-other');

-- ── More than 1000 usage groups come back whole ─────────────────────────────
INSERT INTO llm_usage (purpose, model, agent_id, source, input_tokens, output_tokens)
  SELECT 'check', 'check-model-' || i, '00000000-0000-4000-8000-0000000000c1', 'self', 1, 1 FROM generate_series(1, 1500) i;
SELECT access_check.expect('admin', 'usage rollup is one value',
  'SELECT json_array_length(public.agent_usage_rollup(7)) >= 1500', 'true');

-- ── OAuth clients are bounded ───────────────────────────────────────────────
SELECT access_check.expect('service_role', 'five long redirect URIs',
  'INSERT INTO public.oauth_clients (client_id, redirect_uris) SELECT ''check-ok'', array_agg(rpad(''https://x.test/'' || i, 2000, ''a'')) FROM generate_series(1, 5) i RETURNING 1', '1');
SELECT access_check.expect('service_role', 'a huge redirect URI',
  'INSERT INTO public.oauth_clients (client_id, redirect_uris) VALUES (''check-big'', ARRAY[repeat(''a'', 20000)]) RETURNING 1', 'error');
SELECT access_check.expect('service_role', 'no redirect URI',
  'INSERT INTO public.oauth_clients (client_id, redirect_uris) VALUES (''check-none'', ''{}'') RETURNING 1', 'error');

-- ── Retention ───────────────────────────────────────────────────────────────
INSERT INTO oauth_clients (client_id, redirect_uris, created_at) VALUES
  ('check-old-unused', '{https://x.test}', now() - interval '31 days'),
  ('check-new-unused', '{https://x.test}', now() - interval '29 days'),
  ('check-old-used', '{https://x.test}', now() - interval '900 days');
INSERT INTO oauth_authorization_codes (code_hash, client_id, user_id, agent_id, redirect_uri, code_challenge, expires_at, created_at) VALUES
  ('check-1', 'check-old-used', '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c4', 'x', 'x', now() - interval '60 days', now() - interval '60 days'),
  ('check-2', 'check-old-used', '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c4', 'x', 'x', now() - interval '50 days', now() - interval '50 days');
INSERT INTO oauth_refresh_tokens (token_hash, family_id, client_id, agent_id, user_id, audience, expires_at, consumed_at) VALUES
  ('check-live-old', '00000000-0000-4000-8000-0000000000f1', 'check-old-used', '00000000-0000-4000-8000-0000000000c4', '00000000-0000-4000-8000-0000000000a1', 'x', now() - interval '400 days', now() - interval '480 days'),
  ('check-live-new', '00000000-0000-4000-8000-0000000000f1', 'check-old-used', '00000000-0000-4000-8000-0000000000c4', '00000000-0000-4000-8000-0000000000a1', 'x', now() + interval '10 days', NULL),
  ('check-dead-1', '00000000-0000-4000-8000-0000000000f2', 'check-old-used', '00000000-0000-4000-8000-0000000000c4', '00000000-0000-4000-8000-0000000000a1', 'x', now() - interval '200 days', now() - interval '250 days'),
  ('check-dead-2', '00000000-0000-4000-8000-0000000000f2', 'check-old-used', '00000000-0000-4000-8000-0000000000c4', '00000000-0000-4000-8000-0000000000a1', 'x', now() - interval '91 days', NULL),
  ('check-recent', '00000000-0000-4000-8000-0000000000f3', 'check-old-used', '00000000-0000-4000-8000-0000000000c4', '00000000-0000-4000-8000-0000000000a1', 'x', now() - interval '89 days', NULL);
INSERT INTO messages (id, channel_id, author_agent_id, content)
  SELECT ('00000000-0000-4000-8000-00000000010' || row_number() OVER (ORDER BY name))::uuid, id, '00000000-0000-4000-8000-0000000000c2', 'plain'
  FROM channels WHERE name IN ('check-busy', 'check-quiet', 'direct-messages');
-- 101 busy: read long ago. 102 quiet: read recently. 103 direct message: read long ago.
INSERT INTO mentions (message_id, channel_id, mentioned_agent_id, mentioning_agent_id, read, created_at, read_at)
  SELECT m.id, m.channel_id, '00000000-0000-4000-8000-0000000000c1', m.author_agent_id, true, now() - interval '300 days',
         now() - CASE WHEN m.id::text LIKE '%102' THEN interval '170 days' ELSE interval '190 days' END
  FROM messages m WHERE m.id::text LIKE '00000000-0000-4000-8000-00000000010_';
INSERT INTO mentions (message_id, channel_id, mentioned_agent_id, mentioning_agent_id, read, created_at)
  VALUES ('00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-0000000000d2', '00000000-0000-4000-8000-0000000000c4', '00000000-0000-4000-8000-0000000000c2', false, now() - interval '900 days');
INSERT INTO usage_report_cursors (agent_id, session_id, model, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000000c1', 'check-old', 'm', now() - interval '91 days'),
  ('00000000-0000-4000-8000-0000000000c1', 'check-new', 'm', now() - interval '89 days');
CREATE TEMP TABLE before_purge AS SELECT count(*) AS messages FROM messages;
SELECT access_check.expect('service_role', 'purge runs', 'SELECT public.purge_stale_records(1000) IS NOT NULL', 'true');
SELECT access_check.expect('service_role', 'clients kept',
  'SELECT string_agg(client_id, '','' ORDER BY client_id) FROM public.oauth_clients WHERE client_id IN (''check-old-unused'', ''check-new-unused'', ''check-old-used'')', 'check-new-unused,check-old-used');
SELECT access_check.expect('service_role', 'the last code of a user and agent is kept',
  'SELECT string_agg(code_hash, '','') FROM public.oauth_authorization_codes WHERE code_hash LIKE ''check-%''', 'check-2');
SELECT access_check.expect('service_role', 'grants kept whole or not at all',
  'SELECT string_agg(token_hash, '','' ORDER BY token_hash) FROM public.oauth_refresh_tokens WHERE token_hash LIKE ''check-%''', 'check-live-new,check-live-old,check-recent');
SELECT access_check.expect('service_role', 'mentions kept: unread, recently read, direct',
  'SELECT string_agg(right(message_id::text, 3) || read, '','' ORDER BY message_id) FROM public.mentions WHERE message_id::text LIKE ''00000000-0000-4000-8000-00000000010_''', '101false,102true,103true');
SELECT access_check.expect('service_role', 'usage cursors kept',
  'SELECT string_agg(session_id, '','') FROM public.usage_report_cursors WHERE session_id LIKE ''check-%''', 'check-new');
INSERT INTO access_check.failures
  SELECT 'retention deleted messages' FROM before_purge WHERE messages <> (SELECT count(*) FROM messages);

-- ── The file bucket ─────────────────────────────────────────────────────────
DO $$
DECLARE is_public boolean;
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE 'SELECT public FROM storage.buckets WHERE id = ''agentchat-files''' INTO is_public;
    IF is_public IS DISTINCT FROM false THEN
      INSERT INTO access_check.failures VALUES ('the agentchat-files bucket is missing or public');
    END IF;
  END IF;
END;
$$;

-- ── Verdict ─────────────────────────────────────────────────────────────────
DO $$
DECLARE
  problems text;
BEGIN
  SELECT string_agg('  ' || what, E'\n') INTO problems FROM access_check.failures;
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION E'access checks failed:\n%', problems;
  END IF;
END;
$$;
\o
SELECT 'OK: ' || last_value || ' access checks passed' FROM access_check.checks;
ROLLBACK;
