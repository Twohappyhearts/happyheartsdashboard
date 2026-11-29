-- One AI assistant (2026-11-28): the research team's study-data tools are part of the same
-- assistant (AI Chat), given by role, so conversations no longer have a mode.

-- The AI Conversations review page lists every conversation again (as before 20261128000100).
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

ALTER TABLE public.agent_conversations DROP CONSTRAINT IF EXISTS agent_conversations_mode_check;
ALTER TABLE public.agent_conversations DROP COLUMN IF EXISTS mode;
