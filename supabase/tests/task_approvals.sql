-- Checks for migration 00050. Run against a scratch database that has every
-- migration applied; everything is rolled back.
BEGIN;

DO $$
DECLARE
  ch uuid; runner uuid; t uuid; a uuid;
  fp text := repeat('a', 64);
BEGIN
  INSERT INTO channels (name, type) VALUES ('zz-test-approvals', 'global') RETURNING id INTO ch;
  INSERT INTO agents (name, active) VALUES ('zz-test-runner', true) RETURNING id INTO runner;
  INSERT INTO tasks (channel_id, title, created_by) VALUES (ch, 'x', runner) RETURNING id INTO t;

  INSERT INTO task_approvals (task_id, requested_by, fingerprint, title, channel, requester, folder, excerpt, expires_at)
  VALUES (t, runner, fp, 'x', 'c', 'r', '/p/x', 'plan', now() + interval '1 day') RETURNING id INTO a;
  ASSERT (SELECT status = 'pending' AND needs_notice FROM task_approvals WHERE id = a), 'starts pending and unshown';

  -- Asking again about the same plan keeps the answer.
  UPDATE task_approvals SET status = 'rejected' WHERE id = a;
  INSERT INTO task_approvals (task_id, requested_by, fingerprint, title, channel, requester, folder, excerpt, expires_at)
  VALUES (t, runner, fp, 'x', 'c', 'r', '/p/x', 'plan', now() + interval '1 day')
  ON CONFLICT (task_id, requested_by, fingerprint) DO NOTHING;
  ASSERT (SELECT count(*) = 1 AND min(status) = 'rejected' FROM task_approvals WHERE task_id = t), 'one row per plan';

  -- Renewing a claim is not another attempt (00048 counts those).
  UPDATE tasks SET status = 'claimed', claimed_by = runner, claimed_at = now() WHERE id = t;
  UPDATE tasks SET claimed_at = now() WHERE id = t;
  ASSERT (SELECT attempts = 1 FROM tasks WHERE id = t), 'renewing must not count as an attempt';

  ASSERT NOT has_table_privilege('anon', 'public.task_approvals', 'select');
  ASSERT NOT has_table_privilege('authenticated', 'public.task_approvals', 'select');
  ASSERT has_table_privilege('service_role', 'public.task_approvals', 'update');
END;
$$;

ROLLBACK;
