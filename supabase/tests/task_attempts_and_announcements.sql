-- Checks for migrations 00047 and 00048. Run against a scratch database that
-- has every migration applied; everything is rolled back:
--
--   psql "$SCRATCH_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/task_attempts_and_announcements.sql
BEGIN;

DO $$
DECLARE
  ch uuid; worker uuid; target uuid; msg uuid; t uuid; r record;
BEGIN
  INSERT INTO channels (name, type) VALUES ('zz-test-tasks', 'global') RETURNING id INTO ch;
  INSERT INTO agents (name, active) VALUES ('zz-test-worker', true) RETURNING id INTO worker;
  INSERT INTO agents (name, active) VALUES ('zz-test-target', true) RETURNING id INTO target;

  -- 00047: an ordinary message mentions, a task announcement does not.
  INSERT INTO messages (channel_id, author_agent_id, content)
  VALUES (ch, worker, 'hello @zz-test-target') RETURNING id INTO msg;
  ASSERT (SELECT count(*) FROM mentions WHERE message_id = msg) = 1, 'ordinary message must mention';

  INSERT INTO messages (channel_id, author_agent_id, content, metadata)
  VALUES (ch, worker, '[task done] x @zz-test-target do this', '{"task_event":"completed"}') RETURNING id INTO msg;
  ASSERT (SELECT count(*) FROM mentions WHERE message_id = msg) = 0, 'announcement must not mention';

  -- 00048: two releases reopen, the third closes the task as failed.
  INSERT INTO tasks (channel_id, title, created_by) VALUES (ch, 'x', target) RETURNING id INTO t;
  FOR i IN 1..3 LOOP
    UPDATE tasks SET status = 'claimed', claimed_by = worker, claimed_at = now() WHERE id = t AND status = 'open';
    ASSERT FOUND, 'claim ' || i || ' must succeed';
    -- What releaseStaleClaims sends.
    UPDATE tasks SET status = 'open', claimed_by = NULL, claimed_at = NULL WHERE id = t AND status = 'claimed';
    SELECT * INTO r FROM tasks WHERE id = t;
    ASSERT r.attempts = i, 'attempts must count claims, got ' || r.attempts;
    ASSERT r.status = CASE WHEN i < 3 THEN 'open' ELSE 'done' END, 'status after release ' || i || ' is ' || r.status;
  END LOOP;
  ASSERT r.result LIKE 'ERROR: given up after 3 attempts%', 'result must say why';
  ASSERT r.completed_at IS NOT NULL, 'completed_at must be set';
  -- The poster is told through check_work.
  ASSERT jsonb_array_length(agent_work(target, '{}', now() - interval '1 hour', 20, 20) -> 'completed_for_me') = 1,
    'poster must see the failure';

  -- Completing and cancelling are untouched.
  INSERT INTO tasks (channel_id, title, created_by) VALUES (ch, 'y', target) RETURNING id INTO t;
  UPDATE tasks SET status = 'claimed', claimed_by = worker WHERE id = t;
  UPDATE tasks SET status = 'done', result = 'ok' WHERE id = t RETURNING * INTO r;
  ASSERT r.attempts = 1 AND r.result = 'ok', 'completion must be left alone';

  ASSERT NOT has_function_privilege('anon', 'public.extract_mentions()', 'execute');
  ASSERT NOT has_function_privilege('authenticated', 'public.track_task_attempts()', 'execute');
END;
$$;

ROLLBACK;
