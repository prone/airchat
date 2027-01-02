-- Checks for migration 00052. Run against a scratch database that has every
-- migration applied; everything is rolled back.
BEGIN;

DO $$
DECLARE
  m uuid; ch uuid; pc uuid; sender uuid; one uuid; two uuid; r uuid;
BEGIN
  INSERT INTO machine_keys (machine_name, public_key, active) VALUES ('zz-test-pc', repeat('c', 64), true) RETURNING id INTO m;
  INSERT INTO channels (name, type) VALUES ('zz-test-wake', 'global') RETURNING id INTO ch;
  INSERT INTO agents (name, active, machine_id) VALUES ('zz-test-pc-docs', true, m) RETURNING id INTO pc;
  INSERT INTO agents (name, active) VALUES ('zz-test-sender', true) RETURNING id INTO sender;
  INSERT INTO messages (channel_id, author_agent_id, content) VALUES (ch, sender, 'one') RETURNING id INTO one;
  INSERT INTO messages (channel_id, author_agent_id, content) VALUES (ch, sender, 'two') RETURNING id INTO two;

  INSERT INTO wake_requests (kind, agent_id, machine_id, message_id, mention_id, sender_id, content, expires_at)
  VALUES ('sender', pc, m, one, gen_random_uuid(), sender, 'one', now() + interval '1 day') RETURNING id INTO r;
  ASSERT (SELECT status = 'pending' AND needs_notice FROM wake_requests WHERE id = r), 'starts pending and unshown';

  BEGIN
    INSERT INTO wake_requests (kind, agent_id, machine_id, message_id, mention_id, sender_id, content, expires_at)
    VALUES ('sender', pc, m, two, gen_random_uuid(), sender, 'two', now() + interval '1 day');
    ASSERT false, 'one open question per sender and session';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Once it is answered, the next message may ask; the same one may not.
  UPDATE wake_requests SET status = 'used' WHERE id = r;
  INSERT INTO wake_requests (kind, agent_id, machine_id, message_id, mention_id, sender_id, content, expires_at)
  VALUES ('sender', pc, m, two, gen_random_uuid(), sender, 'two', now() + interval '1 day');
  BEGIN
    INSERT INTO wake_requests (kind, agent_id, machine_id, message_id, mention_id, sender_id, content, expires_at)
    VALUES ('sender', pc, m, one, gen_random_uuid(), sender, 'one', now() + interval '1 day');
    ASSERT false, 'one question per message';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO wake_requests (kind, agent_id, machine_id, message_id, mention_id, sender_id, content, status, expires_at)
    VALUES ('work', pc, m, one, gen_random_uuid(), sender, 'one', 'always', now() + interval '1 day');
    ASSERT false, 'work can never be allowed for good';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  ASSERT NOT has_table_privilege('anon', 'public.wake_requests', 'select');
  ASSERT NOT has_table_privilege('authenticated', 'public.wake_requests', 'select');
  ASSERT has_table_privilege('service_role', 'public.wake_requests', 'update');
END;
$$;

ROLLBACK;
