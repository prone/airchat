-- Checks for migration 00051. Run against a scratch database that has every
-- migration applied; everything is rolled back:
--
--   psql "$SCRATCH_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/task_cancellation.sql
BEGIN;

DO $$
DECLARE
  ch uuid; poster uuid; t uuid; r record;
BEGIN
  INSERT INTO channels (name, type) VALUES ('zz-test-cancel', 'global') RETURNING id INTO ch;
  INSERT INTO agents (name, active) VALUES ('zz-test-poster', true) RETURNING id INTO poster;
  INSERT INTO tasks (channel_id, title, created_by) VALUES (ch, 'x', poster) RETURNING id INTO t;

  -- What web code from before the migration sends must still work.
  UPDATE tasks SET status = 'cancelled' WHERE id = t RETURNING * INTO r;
  ASSERT r.cancelled_by IS NULL AND r.cancelled_at IS NULL, 'an old cancel records nothing';

  UPDATE tasks SET cancelled_at = now(), cancelled_by = 'slack:U012AB3CD', cancel_reason = repeat('x', 300) WHERE id = t;
  ASSERT FOUND, 'a full record must be accepted';

  BEGIN
    UPDATE tasks SET cancel_reason = repeat('x', 301) WHERE id = t;
    ASSERT false, 'a longer reason must be refused';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;

ROLLBACK;
