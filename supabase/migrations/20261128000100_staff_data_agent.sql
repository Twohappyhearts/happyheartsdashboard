-- ============================================================================
-- Data assistant for the research team (dashboard: AI Data Assistant).
--
-- The assistant writes its own SQL. Every statement runs as the role agent_reader:
--   * SELECT only, on the tables and views of schema public. New tables are included
--     automatically: the grants are re-synced whenever the schema changes
--     (agent_private.sync_grants, called before every query).
--   * Never: columns that identify a person or hold free text that someone wrote
--     (agent_private.column_hidden), vectors, and a few internal tables
--     (agent_private.table_hidden). Edit those two functions to change what is hidden.
--   * In a read-only transaction, with the caller's identity cleared (auth.uid() is null),
--     and a row limit.
-- The dashboard server validates every statement first (one SELECT, allowed tables and
-- functions) and writes an audit_log row per query.
-- ============================================================================

-- 1. Conversations: the education assistant, or the research team's data assistant ------
ALTER TABLE public.agent_conversations
    ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'assistant';
ALTER TABLE public.agent_conversations DROP CONSTRAINT IF EXISTS agent_conversations_mode_check;
ALTER TABLE public.agent_conversations
    ADD CONSTRAINT agent_conversations_mode_check CHECK (mode IN ('assistant', 'data'));
COMMENT ON COLUMN public.agent_conversations.mode IS
    'assistant = the education assistant (patients; staff preview) | data = the research team''s data assistant';

-- The AI Conversations review page lists education-assistant conversations only.
CREATE OR REPLACE FUNCTION public.staff_ai_conversations(p_search text DEFAULT NULL::text, p_role text DEFAULT NULL::text, p_before_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_before_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50)
 RETURNS TABLE(id uuid, title text, activity_at timestamp with time zone, user_id uuid, role text, full_name text, username text, display_id text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
    with q as (
        select case
            when nullif(btrim(p_search), '') is null then null
            else '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        end as pattern
    )
    select c.id,
           c.title,
           coalesce(c.last_message_at, c.created_at) as activity_at,
           c.user_id,
           r.role,
           p.full_name,
           p.username,
           p.display_id
    from public.agent_conversations c
    left join public.account_roles r on r.user_id = c.user_id
    left join public.profiles p on p.id = c.user_id
    cross join q
    where not c.deleted
      and c.mode = 'assistant'
      and exists (select 1 from public.agent_messages m where m.conversation_id = c.id and not m.deleted)
      and (p_role is null or r.role = p_role)
      and (
          q.pattern is null
          or c.title ilike q.pattern
          or p.full_name ilike q.pattern
          or p.username ilike q.pattern
          or p.display_id ilike q.pattern
      )
      and (
          p_before_at is null
          or (coalesce(c.last_message_at, c.created_at), c.id) < (p_before_at, coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid))
      )
    order by coalesce(c.last_message_at, c.created_at) desc, c.id desc
    limit least(greatest(coalesce(p_limit, 50), 1), 100);
$function$;

-- 2. The reader role -----------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_reader') THEN
        -- Reads every row (staff see all participants); RLS is for app users.
        CREATE ROLE agent_reader NOLOGIN BYPASSRLS;
    END IF;
END $$;
-- Lets this migration hand the query function to agent_reader (not inherited).
GRANT agent_reader TO postgres WITH INHERIT FALSE, SET TRUE;

CREATE SCHEMA IF NOT EXISTS agent_private;
REVOKE ALL ON SCHEMA agent_private FROM PUBLIC;

CREATE TABLE IF NOT EXISTS agent_private.sync_state (
    id          INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    fingerprint TEXT NOT NULL,
    synced_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- What the data assistant never reads -------------------------------------------------------
-- Whole tables (secrets, conversation summaries).
CREATE OR REPLACE FUNCTION agent_private.table_hidden(p_table name)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
    select p_table in ('ai_identities', 'agent_summaries');
$$;

-- Columns: identity (names, contact details), free text someone wrote (messages, comments,
-- notes, AI conversation text), secrets, and search vectors. Matched by name, so a new
-- table's columns with these names are hidden too.
CREATE OR REPLACE FUNCTION agent_private.column_hidden(p_table name, p_column name, p_type name)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
    select p_type in ('vector', 'tsvector', 'bytea')
        or p_column in ('full_name', 'display_id', 'phone', 'text_number', 'address',
                        'content', 'message', 'comment', 'notes', 'summary', 'parts', 'details',
                        'reason', 'last_error', 'embedding_text', 'state')
        or p_column ~* '(email|password|token|secret)'
        or p_column ~* '_key$'
        or (p_table = 'agent_conversations' and p_column = 'title');
$$;

-- Re-grants SELECT on every table and view in public (allowed columns only) when the
-- schema or the rules above changed. Cheap when nothing changed (one catalog read).
CREATE OR REPLACE FUNCTION agent_private.sync_grants(p_force boolean DEFAULT false)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_fp   TEXT;
    v_old  TEXT;
    v_cols TEXT;
    r      RECORD;
BEGIN
    SELECT md5(coalesce(string_agg(c.relname || '.' || a.attname || ':' || t.typname, ',' ORDER BY c.relname, a.attnum), '')
               || md5(pg_get_functiondef('agent_private.column_hidden(name,name,name)'::regprocedure))
               || md5(pg_get_functiondef('agent_private.table_hidden(name)'::regprocedure)))
      INTO v_fp
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      JOIN pg_type t ON t.oid = a.atttypid
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f');

    SELECT s.fingerprint INTO v_old FROM agent_private.sync_state s WHERE s.id = 1;
    IF NOT p_force AND v_old IS NOT DISTINCT FROM v_fp THEN
        RETURN false;
    END IF;

    -- One sync at a time (concurrent GRANTs on one table can fail).
    PERFORM pg_advisory_xact_lock(hashtext('agent_private.sync_grants'));
    SELECT s.fingerprint INTO v_old FROM agent_private.sync_state s WHERE s.id = 1;
    IF NOT p_force AND v_old IS NOT DISTINCT FROM v_fp THEN
        RETURN false;
    END IF;

    FOR r IN
        SELECT c.oid, c.relname
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    LOOP
        -- Also revokes any column grants.
        EXECUTE format('REVOKE ALL ON public.%I FROM agent_reader', r.relname);
        CONTINUE WHEN agent_private.table_hidden(r.relname);
        SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
          INTO v_cols
          FROM pg_attribute a
          JOIN pg_type t ON t.oid = a.atttypid
         WHERE a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
           AND NOT agent_private.column_hidden(r.relname, a.attname, t.typname);
        IF v_cols IS NOT NULL THEN
            EXECUTE format('GRANT SELECT (%s) ON public.%I TO agent_reader', v_cols, r.relname);
        END IF;
    END LOOP;

    INSERT INTO agent_private.sync_state (id, fingerprint, synced_at)
    VALUES (1, v_fp, now())
    ON CONFLICT (id) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, synced_at = now();
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION agent_private.table_hidden(name) FROM PUBLIC;
REVOKE ALL ON FUNCTION agent_private.column_hidden(name, name, name) FROM PUBLIC;
REVOKE ALL ON FUNCTION agent_private.sync_grants(boolean) FROM PUBLIC;

-- Runs one statement as agent_reader. Owned by agent_reader (SECURITY DEFINER), so the
-- statement has exactly agent_reader's privileges.
CREATE OR REPLACE FUNCTION agent_private.run_query(p_sql TEXT, p_limit INTEGER)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rows json;
BEGIN
    -- From here on nothing can write: no INSERT/UPDATE/DELETE/DDL, no pg_net requests,
    -- no sequences.
    PERFORM set_config('transaction_read_only', 'on', true);
    -- And nothing runs as the staff member: auth.uid() is null for the statement.
    PERFORM set_config('request.jwt.claims', '', true);
    PERFORM set_config('request.jwt.claim.sub', '', true);
    -- As a subquery: a data-modifying WITH is not allowed there either. The newline ends a
    -- trailing "--" comment.
    EXECUTE format(
        'select coalesce(json_agg(q), ''[]''::json) from (select * from (%s%s) s limit %s) q',
        p_sql, E'\n', p_limit
    ) INTO v_rows;
    RETURN v_rows;
END;
$$;
REVOKE ALL ON FUNCTION agent_private.run_query(TEXT, INTEGER) FROM PUBLIC;
-- Hand it over, and let the new owner grant the one caller: public.staff_agent_query
-- (owned by postgres). agent_reader keeps no rights on the schema afterwards.
GRANT USAGE, CREATE ON SCHEMA agent_private TO agent_reader;
ALTER FUNCTION agent_private.run_query(TEXT, INTEGER) OWNER TO agent_reader;
SET LOCAL ROLE agent_reader;
GRANT EXECUTE ON FUNCTION agent_private.run_query(TEXT, INTEGER) TO postgres;
RESET ROLE;
REVOKE USAGE, CREATE ON SCHEMA agent_private FROM agent_reader;

-- 3. API for the dashboard server (called with the staff member's session) ------------------
CREATE OR REPLACE FUNCTION public.staff_agent_query(p_sql TEXT, p_limit INTEGER DEFAULT 500)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.is_active_staff() THEN
        RAISE EXCEPTION 'Only the research team can run data queries.' USING ERRCODE = '42501';
    END IF;
    IF p_sql IS NULL OR btrim(p_sql) = '' OR char_length(p_sql) > 20000 THEN
        RAISE EXCEPTION 'Invalid query.' USING ERRCODE = '22023';
    END IF;
    PERFORM agent_private.sync_grants(false);
    RETURN agent_private.run_query(p_sql, least(greatest(coalesce(p_limit, 500), 1), 1000));
END;
$$;
REVOKE ALL ON FUNCTION public.staff_agent_query(TEXT, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_agent_query(TEXT, INTEGER) TO authenticated;

-- What the assistant can read: tables, columns (and the hidden ones), foreign keys and the
-- value lists of CHECK constraints. Read by the server for the instructions.
CREATE OR REPLACE FUNCTION public.staff_agent_schema()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.is_active_staff() THEN
        RAISE EXCEPTION 'Only the research team can see the data schema.' USING ERRCODE = '42501';
    END IF;
    PERFORM agent_private.sync_grants(false);
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object(
            'table', c.relname,
            'kind', CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END,
            'comment', obj_description(c.oid, 'pg_class'),
            'rows', CASE WHEN c.relkind IN ('r', 'p', 'm') THEN greatest(c.reltuples, 0)::bigint END,
            'columns', (
                SELECT jsonb_agg(jsonb_build_object(
                           'name', a.attname,
                           'type', format_type(a.atttypid, a.atttypmod),
                           'comment', col_description(c.oid, a.attnum)) ORDER BY a.attnum)
                  FROM pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                   AND has_column_privilege('agent_reader', c.oid, a.attnum, 'SELECT')),
            'hidden', (
                SELECT jsonb_agg(a.attname ORDER BY a.attnum)
                  FROM pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                   AND NOT has_column_privilege('agent_reader', c.oid, a.attnum, 'SELECT')),
            'references', (
                SELECT jsonb_agg(jsonb_build_object(
                           'columns', (SELECT jsonb_agg(a.attname ORDER BY x.ord)
                                         FROM unnest(k.conkey) WITH ORDINALITY AS x(attnum, ord)
                                         JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.attnum),
                           'table', rn.nspname || '.' || rc.relname,
                           'ref_columns', (SELECT jsonb_agg(a.attname ORDER BY x.ord)
                                             FROM unnest(k.confkey) WITH ORDINALITY AS x(attnum, ord)
                                             JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = x.attnum)))
                  FROM pg_constraint k
                  JOIN pg_class rc ON rc.oid = k.confrelid
                  JOIN pg_namespace rn ON rn.oid = rc.relnamespace
                 WHERE k.conrelid = c.oid AND k.contype = 'f'),
            'checks', (
                SELECT jsonb_agg(pg_get_constraintdef(k.oid))
                  FROM pg_constraint k
                 WHERE k.conrelid = c.oid AND k.contype = 'c'
                   AND pg_get_constraintdef(k.oid) LIKE '%ARRAY[%')
        ) ORDER BY c.relname)
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
           AND EXISTS (
               SELECT 1 FROM pg_attribute a
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                  AND has_column_privilege('agent_reader', c.oid, a.attnum, 'SELECT'))
    ), '[]'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION public.staff_agent_schema() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_agent_schema() TO authenticated;

SELECT agent_private.sync_grants(true);
