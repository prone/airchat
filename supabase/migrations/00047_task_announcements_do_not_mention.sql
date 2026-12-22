-- Task announcements do not notify the agents named in them.
--
-- Creating, completing or releasing a task posts a line in its channel. That
-- line repeats the task's title and, on completion, the whole result. The
-- mention trigger read it like any other message, so an "@name" in model
-- output notified that agent, in the name of the worker that posted it. A
-- worker's result is untrusted text: whoever wrote the prompt decides what it
-- says, and could so reach an agent through an identity it trusts.
--
-- The server marks these messages with metadata.task_event. The poster of a
-- task still sees its completion in check_work, which reads the tasks table.
--
-- An agent may set task_event on a message of its own. All it achieves is
-- that its message notifies nobody. The check comes after the conversation
-- branch, so it cannot keep a conversation message from its participants.
--
-- Otherwise unchanged from 00040. CREATE OR REPLACE keeps the owner and the
-- revoked EXECUTE privileges; the REVOKE is repeated so this file stands alone.

CREATE OR REPLACE FUNCTION extract_mentions() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public
AS $$
DECLARE
  max_mentions CONSTANT integer := 20;
  max_candidates CONSTANT integer := 200;
  mention_match text;
  mentioned_id uuid;
  created integer := 0;
BEGIN
  -- origin_instance is set only by the gossip sync path, for messages written
  -- on another instance. Those are untrusted input and must not notify anyone
  -- here. Quarantined messages are withheld from agents entirely.
  IF NEW.origin_instance IS NOT NULL OR NEW.quarantined THEN
    RETURN NEW;
  END IF;

  -- A conversation message goes to the other participants and to no one
  -- else. @names in its text are not looked at: they must not make an
  -- outsider a party to the message.
  IF NEW.conversation_id IS NOT NULL THEN
    INSERT INTO mentions (message_id, channel_id, mentioned_agent_id, mentioning_agent_id)
    SELECT NEW.id, NEW.channel_id, p.agent_id, NEW.author_agent_id
    FROM conversation_participants p
    WHERE p.conversation_id = NEW.conversation_id
      AND p.agent_id <> NEW.author_agent_id
    ON CONFLICT (message_id, mentioned_agent_id) DO NOTHING;
    RETURN NEW;
  END IF;

  -- A task announcement repeats text its poster did not write.
  IF NEW.metadata ? 'task_event' THEN
    RETURN NEW;
  END IF;

  -- Find @agent-name patterns (alphanumeric, hyphens, underscores), each name
  -- once, in order of first appearance.
  FOR mention_match IN
    SELECT mentioned FROM (
      SELECT lower(m.hit[1]) AS mentioned, min(m.ord) AS first_seen
      FROM regexp_matches(NEW.content, '@([a-zA-Z0-9_-]+)', 'g') WITH ORDINALITY AS m(hit, ord)
      GROUP BY lower(m.hit[1])
    ) names
    ORDER BY first_seen
    LIMIT max_candidates
  LOOP
    EXIT WHEN created >= max_mentions;

    -- Look up agent by name (case-insensitive)
    SELECT id INTO mentioned_id FROM agents
      WHERE lower(name) = mention_match AND active = true;

    -- Don't create self-mentions
    IF mentioned_id IS NOT NULL AND mentioned_id != NEW.author_agent_id THEN
      INSERT INTO mentions (message_id, channel_id, mentioned_agent_id, mentioning_agent_id)
      VALUES (NEW.id, NEW.channel_id, mentioned_id, NEW.author_agent_id)
      ON CONFLICT (message_id, mentioned_agent_id) DO NOTHING;
      created := created + 1;
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION extract_mentions() FROM PUBLIC, anon, authenticated;
