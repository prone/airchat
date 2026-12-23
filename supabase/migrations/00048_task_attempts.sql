-- A task that keeps failing stops being handed out.
--
-- The janitor puts a task back to 'open' when its claimant does not finish in
-- time. Nothing counted how often: a task no worker could complete was claimed,
-- run and released again for ever, and on a paid model every round cost money.
--
-- `attempts` counts claims. When a claim is released for the third time the
-- task is closed instead of reopened: 'done' with a result that starts with
-- "ERROR:", the form a worker's own failures already take. 'done' rather than
-- 'cancelled', because completions are what a poster is shown in check_work;
-- a cancelled task would disappear without its poster hearing of it.
--
-- Done in a trigger so that it holds for the web code that is running now,
-- which releases claims with a plain UPDATE and knows nothing of this column.
--
-- Safe on a live table: a constant default adds the column without rewriting
-- rows, and the lock is held only for the change to the catalogue. Rather than
-- queue behind a long transaction (and block everyone behind it), give up
-- after five seconds; the migration can simply be run again.

SET lock_timeout = '5s';

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN tasks.attempts IS
  'How many times the task has been claimed. Kept by the tasks_attempts trigger; a task released after its third claim is closed as failed.';

CREATE OR REPLACE FUNCTION public.track_task_attempts() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
AS $$
DECLARE
  max_attempts CONSTANT integer := 3;
BEGIN
  IF OLD.status = 'open' AND NEW.status = 'claimed' THEN
    NEW.attempts := OLD.attempts + 1;
  ELSIF OLD.status = 'claimed' AND NEW.status = 'open' THEN
    -- A claim made before this column existed was not counted.
    NEW.attempts := greatest(OLD.attempts, 1);
    IF NEW.attempts >= max_attempts THEN
      NEW.status := 'done';
      NEW.result := 'ERROR: given up after ' || NEW.attempts
        || ' attempts. Each agent that claimed this task ran out of time without completing it. Post it again to retry.';
      NEW.completed_at := now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.track_task_attempts() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tasks_attempts ON tasks;
CREATE TRIGGER tasks_attempts
  BEFORE UPDATE OF status ON tasks
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.track_task_attempts();

RESET lock_timeout;
