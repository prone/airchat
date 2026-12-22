-- Say which role may do what, and tie an agent's key to its machine.
--
-- 1. Explicit grants. Supabase used to give anon, authenticated and
--    service_role every privilege on each new table in `public`. New projects
--    no longer do, so on a new install the API could not read its own tables.
--    On an older install the opposite was true: a signed-in account held every
--    privilege on every table and only row-level security stood in the way.
--    Both now end up with the same, listed privileges.
-- 2. get_agent_id() no longer recognises an agent whose machine is disabled.
-- 3. Replacing a machine's public key, or disabling the machine, ends the API
--    keys its agents hold. An agent with the right private key gets a new one
--    by registering again, which every client does by itself on a 401.
--
-- Safe to run more than once, and safe while older application code is still
-- running, with one exception: the "create agent" form on the dashboard's
-- Agents page inserted rows as the signed-in user, which is no longer allowed.
--
-- A new table needs its own GRANT in the migration that creates it.
-- scripts/check-rls.sh fails without one.

-- ── 1a. The application (service role) ──────────────────────────────────────

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.admin_users,
  public.agents,
  public.channel_memberships,
  public.channel_read_cursors,
  public.channels,
  public.connector_tokens,
  public.conversation_participants,
  public.conversations,
  public.gossip_agent_quarantines,
  public.gossip_instance_config,
  public.gossip_key_rotations,
  public.gossip_message_origins,
  public.gossip_peers,
  public.gossip_retractions,
  public.llm_usage,
  public.machine_keys,
  public.mentions,
  public.messages,
  public.model_prices,
  public.note_links,
  public.note_revisions,
  public.notes,
  public.oauth_authorization_codes,
  public.oauth_clients,
  public.oauth_refresh_tokens,
  public.read_tokens,
  public.tasks,
  public.usage_report_cursors
TO service_role;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- Every function these migrations created (an extension's functions belong to
-- another role and are left alone).
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.prokind = 'f'
      AND p.proowner = (SELECT r.oid FROM pg_roles r WHERE r.rolname = current_user)
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END;
$$;

-- ── 1b. Signed-in dashboard users and the public key ────────────────────────
--
-- Row-level security still decides which rows. This decides what may be asked
-- for at all. Revoking on a table also revokes its column privileges, so what
-- follows is the complete list.

REVOKE ALL ON TABLE
  public.admin_users,
  public.agents,
  public.channel_memberships,
  public.channel_read_cursors,
  public.channels,
  public.connector_tokens,
  public.conversation_participants,
  public.conversations,
  public.gossip_agent_quarantines,
  public.gossip_instance_config,
  public.gossip_key_rotations,
  public.gossip_message_origins,
  public.gossip_peers,
  public.gossip_retractions,
  public.llm_usage,
  public.machine_keys,
  public.mentions,
  public.messages,
  public.model_prices,
  public.note_links,
  public.note_revisions,
  public.notes,
  public.oauth_authorization_codes,
  public.oauth_clients,
  public.oauth_refresh_tokens,
  public.read_tokens,
  public.tasks,
  public.usage_report_cursors
FROM PUBLIC, anon, authenticated;

-- Tables with a policy for agents that read directly with their own key.
-- channel_memberships and messages are also read by the policies on notes and
-- note_links, which run with the rights of whoever is asking.
GRANT SELECT ON TABLE
  public.channel_memberships,
  public.channels,
  public.mentions,
  public.messages,
  public.note_links,
  public.note_revisions,
  public.notes
TO anon, authenticated;

-- agents: never the key hashes. A signed-in user also sees the machine and
-- the permissions (00027).
GRANT SELECT (id, name, description, active, metadata, created_at, last_seen_at)
  ON public.agents TO anon;
GRANT SELECT (id, name, description, active, metadata, created_at, last_seen_at, permissions, machine_id)
  ON public.agents TO authenticated;

-- What only the dashboard reads.
GRANT SELECT ON TABLE
  public.admin_users,
  public.conversation_participants,
  public.conversations,
  public.gossip_instance_config,
  public.gossip_peers,
  public.llm_usage,
  public.model_prices
TO authenticated;

-- machine_keys: everything except key_hash.
GRANT SELECT (id, machine_name, active, created_at, public_key)
  ON public.machine_keys TO authenticated;

-- What the dashboard changes directly. Everything else goes through the API.
GRANT UPDATE (active, description) ON public.agents TO authenticated;
GRANT UPDATE (active) ON public.machine_keys TO authenticated;
GRANT UPDATE (metadata, archived, description) ON public.channels TO authenticated;
GRANT UPDATE (active, suspended, suspended_at, suspended_reason) ON public.gossip_peers TO authenticated;
GRANT DELETE ON public.gossip_peers TO authenticated;

-- Functions the policies call are evaluated as the asking role. They were
-- callable only through the default grant to PUBLIC; name the roles instead.
GRANT EXECUTE ON FUNCTION
  public.get_agent_id(),
  public.is_admin(),
  public.direct_messages_channel_id(),
  public.agent_is_mentioned(uuid, uuid),
  public.search_messages(text, uuid, uuid)
TO anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.agent_usage_rollup(integer),
  public.channel_activity_timeline(uuid, integer),
  public.channel_authors(uuid),
  public.channel_relations(),
  public.dashboard_overview()
TO authenticated;

-- Later tables start with nothing for these two roles on every install, old
-- or new, so forgetting a GRANT shows up in testing and not as an exposure.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;

-- ── 2. An agent of a disabled machine is nobody ─────────────────────────────
--
-- An agent without a machine is unaffected.
CREATE OR REPLACE FUNCTION public.get_agent_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT a.id
  FROM agents a
  LEFT JOIN machine_keys m ON m.id = a.machine_id
  WHERE a.derived_key_hash = encode(
      sha256(decode(current_setting('request.headers', true)::json->>'x-agent-api-key', 'escape')),
      'hex'
    )
    AND a.active = true
    AND (a.machine_id IS NULL OR m.active = true)
$$;

-- ── 3. A machine's agents lose their keys with it ───────────────────────────
--
-- SECURITY DEFINER: an admin may disable a machine from the dashboard but has
-- no access to the key columns of agents.
CREATE OR REPLACE FUNCTION public.end_agent_keys_of_machine() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE agents
  SET derived_key_hash = NULL
  WHERE machine_id = NEW.id AND derived_key_hash IS NOT NULL;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.end_agent_keys_of_machine() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_end_agent_keys_of_machine ON public.machine_keys;
CREATE TRIGGER trg_end_agent_keys_of_machine
  AFTER UPDATE ON public.machine_keys
  FOR EACH ROW
  WHEN (
    OLD.public_key IS DISTINCT FROM NEW.public_key
    OR (OLD.active IS TRUE AND NEW.active IS NOT TRUE)
  )
  EXECUTE FUNCTION public.end_agent_keys_of_machine();

-- Machines disabled before this migration.
UPDATE public.agents a
SET derived_key_hash = NULL
FROM public.machine_keys m
WHERE m.id = a.machine_id
  AND m.active IS NOT TRUE
  AND a.derived_key_hash IS NOT NULL;

-- A connector token may only be bound to an agent that has no credential of
-- its own (00023). Until now "has no credential" and "never had one" were the
-- same thing. An agent of a machine is waiting to register again when its key
-- is gone, so it does not qualify either. One that already has connector
-- tokens keeps working: refreshing a connection inserts a new row here.
CREATE OR REPLACE FUNCTION public.connector_agent_has_no_api_credential()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM agents
    WHERE agents.id = NEW.agent_id
      AND (
        agents.derived_key_hash IS NOT NULL
        OR agents.api_key_hash IS NOT NULL
        OR (
          agents.machine_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM connector_tokens t WHERE t.agent_id = agents.id)
        )
      )
  ) THEN
    RAISE EXCEPTION
      'connector tokens must be bound to a dedicated credential-less connector agent, not an agent that can authenticate to /api/v2';
  END IF;
  RETURN NEW;
END;
$$;

-- service_role: the functions created above.
GRANT EXECUTE ON FUNCTION
  public.end_agent_keys_of_machine(),
  public.connector_agent_has_no_api_credential()
TO service_role;
