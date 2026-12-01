-- ============================================================================
-- AI answer ratings: 👍 / 👎 on every answer (decision 0008, 2026-11-30).
--
-- 1. agent_answer_ratings gets thumb ('up' | 'down' | NULL) and reasons (why 👎, fixed codes,
--    kept only with 👎). The trial scores (usability 1-5, safety 1-3) stay: app build 79 still
--    sends them and the dashboard shows both. A rating needs at least one of thumb, usability,
--    safety. Comments may be up to 500 characters (was 300).
-- 2. The AI Feedback functions return thumb and reasons, filter by them, and count them
--    (👍/👎, 👍 rate, reasons). Return types change, so those functions are dropped and created
--    again (same grants: service role only).
-- 3. Alerts: a 👎 raises the same alert as a Low / Very Low trial rating (kind ai_low_rating,
--    still one per answer). The app sends 👎 first and the reasons later, so the reasons are
--    not copied into the alert: the Alerts page reads the rating as it is now
--    (staff_alert_ratings). Alerts are not closed automatically when the 👎 is taken back;
--    staff resolve them, as with every alert.
-- 4. ai_low_rating alerts are no longer emailed (Bo, 2026-11-30): they only appear on the
--    dashboard's Alerts page. Emails queued for them and not sent yet are cancelled. Patient
--    messages, assistance requests and AI 911/988 alerts are emailed as before.
--
-- Existing rows keep their values (thumb NULL, reasons empty). Safe to run more than once.
--
-- Latest earlier definitions of what this file replaces:
--   ai_feedback_answers                       dashboard 20261125000100_ai_feedback_stats.sql
--   ai_feedback_rated                         app 20261126000100_profile_display_name_research_id.sql
--                                             (display_name = profiles.full_name, username)
--   staff_ai_feedback_stats, staff_ai_rated_answers, staff_ai_rated_answer_facets,
--   agent_answer_ratings_alert_low (+ trigger), assistance_requests_notify_staff
--                                             dashboard 20261127000100_staff_notifications_ai_alerts.sql
-- ============================================================================

-- 1. Table ---------------------------------------------------------------------------
alter table public.agent_answer_ratings
    add column if not exists thumb text,
    add column if not exists reasons text[] not null default '{}';

alter table public.agent_answer_ratings drop constraint if exists agent_answer_ratings_thumb_check;
alter table public.agent_answer_ratings add constraint agent_answer_ratings_thumb_check
    check (thumb in ('up', 'down'));

-- Reasons: a subset of the six codes (no NULL element). Repeats are removed by the API.
alter table public.agent_answer_ratings drop constraint if exists agent_answer_ratings_reasons_check;
alter table public.agent_answer_ratings add constraint agent_answer_ratings_reasons_check
    check (reasons <@ array['incorrect', 'unhelpful', 'unclear', 'not_relevant', 'unsafe', 'other']::text[]
           and array_position(reasons, null) is null);

-- Reasons only go with 👎.
alter table public.agent_answer_ratings drop constraint if exists agent_answer_ratings_reasons_need_down;
alter table public.agent_answer_ratings add constraint agent_answer_ratings_reasons_need_down
    check (coalesce(thumb = 'down', false) or cardinality(reasons) = 0);

-- Comment: up to 500 characters. The 300 limit was an unnamed column check
-- (agent_answer_ratings_comment_check); drop whatever single-column check is on comment.
do $$
declare
    c record;
begin
    for c in
        select con.conname
        from pg_constraint con
        join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
        where con.conrelid = 'public.agent_answer_ratings'::regclass
          and con.contype = 'c'
          and cardinality(con.conkey) = 1
          and a.attname = 'comment'
    loop
        execute format('alter table public.agent_answer_ratings drop constraint %I', c.conname);
    end loop;
end $$;
alter table public.agent_answer_ratings add constraint agent_answer_ratings_comment_length
    check (char_length(comment) <= 500);

alter table public.agent_answer_ratings drop constraint if exists agent_answer_ratings_has_score;
alter table public.agent_answer_ratings add constraint agent_answer_ratings_has_score
    check (usability is not null or safety is not null or thumb is not null);

comment on table public.agent_answer_ratings is
    'Patients'' ratings of AI answers: thumb up/down (with reasons for down), and the trial scores usability 1-5 and safety 1-3. At least one of thumb, usability, safety; optional comment (<= 500).';
comment on column public.agent_answer_ratings.thumb is 'up | down | NULL (not picked; trial ratings have none)';
comment on column public.agent_answer_ratings.reasons is
    'Why thumb down: incorrect, unhelpful, unclear, not_relevant, unsafe, other. Empty unless thumb = down.';

-- 2. AI Feedback functions ------------------------------------------------------------
-- Every signature these have had, including this file's (so it can run again).
drop function if exists public.staff_ai_rated_answer_facets(timestamptz, text, text, integer, integer, boolean, text);
drop function if exists public.staff_ai_rated_answer_facets(timestamptz, text, text, integer, integer, boolean, text, text);
drop function if exists public.staff_ai_rated_answer_facets(timestamptz, text, text, integer, integer, boolean, text, text, text, text);
drop function if exists public.staff_ai_rated_answers(timestamptz, text, text, integer, integer, boolean, text, timestamptz, uuid, integer);
drop function if exists public.staff_ai_rated_answers(timestamptz, text, text, integer, integer, boolean, text, timestamptz, uuid, integer, text);
drop function if exists public.staff_ai_rated_answers(timestamptz, text, text, integer, integer, boolean, text, timestamptz, uuid, integer, text, text, text);
drop function if exists public.ai_feedback_rated(timestamptz, text, text);
drop function if exists public.ai_feedback_answers(timestamptz, text, text);

-- Patients' AI answers with their rating (internal). Same scope as before.
create function public.ai_feedback_answers(p_from timestamptz, p_language text, p_model text)
returns table (
    message_id      uuid,
    conversation_id uuid,
    user_id         uuid,
    answered_at     timestamptz,
    model           text,
    language        text,
    source          text,
    rated           boolean,
    usability       smallint,
    safety          smallint,
    comment         text,
    thumb           text,
    reasons         text[]
)
language sql
stable
security invoker
set search_path = public
as $$
    select m.id,
           m.conversation_id,
           m.user_id,
           m.created_at,
           coalesce(nullif(m.model, ''), 'unknown'),
           coalesce(nullif(p.preferred_language, ''), 'unknown'),
           case
               when m.used_knowledge_base and m.used_web_search then 'kb_web'
               when m.used_knowledge_base then 'kb'
               when m.used_web_search then 'web'
               else 'none'
           end,
           r.message_id is not null,
           r.usability,
           r.safety,
           nullif(btrim(r.comment), ''),
           r.thumb,
           coalesce(r.reasons, '{}'::text[])
    from public.agent_messages m
    join public.account_roles a on a.user_id = m.user_id and a.role = 'patient'
    join public.agent_conversations c on c.id = m.conversation_id and not c.deleted
    left join public.profiles p on p.id = m.user_id
    left join public.agent_answer_ratings r on r.message_id = m.id and r.user_id = m.user_id
    where m.role = 'assistant'
      and not m.deleted
      and (p_from is null or m.created_at >= p_from)
      and (p_language is null or coalesce(nullif(p.preferred_language, ''), 'unknown') = p_language)
      and (p_model is null or coalesce(nullif(m.model, ''), 'unknown') = p_model);
$$;

-- Rated answers with question and answer text (internal). Based on the app repo's 20261126
-- version (display name from full_name); thumb and reasons added at the end.
create function public.ai_feedback_rated(p_from timestamptz, p_language text, p_model text)
returns table (
    message_id      uuid,
    conversation_id uuid,
    user_id         uuid,
    answered_at     timestamptz,
    model           text,
    language        text,
    usability       smallint,
    safety          smallint,
    comment         text,
    question        text,
    answer          text,
    display_name    text,
    username        text,
    thumb           text,
    reasons         text[]
)
language sql
stable
security invoker
set search_path = public
as $$
    select a.message_id,
           a.conversation_id,
           a.user_id,
           a.answered_at,
           a.model,
           a.language,
           a.usability,
           a.safety,
           a.comment,
           (select string_agg(e ->> 'text', E'\n\n' order by o)
              from jsonb_array_elements(coalesce(q.parts, '[]'::jsonb)) with ordinality as x(e, o)
             where e ->> 'type' = 'text'),
           (select string_agg(e ->> 'text', E'\n\n' order by o)
              from jsonb_array_elements(coalesce(m.parts, '[]'::jsonb)) with ordinality as x(e, o)
             where e ->> 'type' = 'text'),
           nullif(btrim(p.full_name), ''),
           p.username,
           a.thumb,
           a.reasons
    from public.ai_feedback_answers(p_from, p_language, p_model) a
    join public.agent_messages m on m.id = a.message_id
    left join public.agent_messages q on q.id = coalesce(m.parent_id, m.reply_to_message_id)
    left join public.profiles p on p.id = a.user_id
    where a.rated;
$$;

-- Every number of the AI Feedback tab. Adds per group: n_t (answers with 👍 or 👎), t_up,
-- t_down, thumb_raters, up_share (👍 / (👍 + 👎)), r_count (answers per reason, in code order),
-- r_share (share of 👎 answers with that reason; several reasons per answer, so they add up to
-- more than 100%) and n_trial (answers with a trial score). Per patient: shares are computed
-- per patient first, then averaged.
create or replace function public.staff_ai_feedback_stats(
    p_from        timestamptz default null,
    p_language    text default null,
    p_model       text default null,
    p_per_patient boolean default false,
    p_bucket      text default 'day',
    p_tz          text default 'UTC'
)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
    with b as (
        select a.*, date_trunc(p_bucket, a.answered_at at time zone p_tz)::date as bucket
        from public.ai_feedback_answers(p_from, p_language, p_model) a
    ),
    -- One row per (dimension, group, patient).
    pp as (
        select d.dim, d.key, b.user_id,
               count(*) as answers,
               count(*) filter (where b.rated) as rated,
               count(b.usability) as n_u,
               coalesce(sum(b.usability), 0) as sum_u,
               count(*) filter (where b.usability >= 4) as top2,
               count(*) filter (where b.usability = 1) as u1,
               count(*) filter (where b.usability = 2) as u2,
               count(*) filter (where b.usability = 3) as u3,
               count(*) filter (where b.usability = 4) as u4,
               count(*) filter (where b.usability = 5) as u5,
               count(b.safety) as n_s,
               coalesce(sum(b.safety), 0) as sum_s,
               count(*) filter (where b.safety = 1) as s1,
               count(*) filter (where b.safety = 2) as s2,
               count(*) filter (where b.safety = 3) as s3,
               count(b.comment) as comments,
               -- Combined score (usability + safety, 2..8) when both are rated.
               count(*) filter (where b.usability is not null and b.safety is not null) as n_c,
               count(*) filter (where b.usability + b.safety <= 3) as c1,
               count(*) filter (where b.usability + b.safety = 4) as c2,
               count(*) filter (where b.usability + b.safety = 5) as c3,
               count(*) filter (where b.usability + b.safety between 6 and 7) as c4,
               count(*) filter (where b.usability + b.safety = 8) as c5,
               -- 👍 / 👎 and the reasons for 👎.
               count(b.thumb) as n_t,
               count(*) filter (where b.thumb = 'up') as t_up,
               count(*) filter (where b.thumb = 'down') as t_down,
               count(*) filter (where 'incorrect' = any(b.reasons)) as r1,
               count(*) filter (where 'unhelpful' = any(b.reasons)) as r2,
               count(*) filter (where 'unclear' = any(b.reasons)) as r3,
               count(*) filter (where 'not_relevant' = any(b.reasons)) as r4,
               count(*) filter (where 'unsafe' = any(b.reasons)) as r5,
               count(*) filter (where 'other' = any(b.reasons)) as r6,
               count(*) filter (where b.usability is not null or b.safety is not null) as n_tr
        from b
        cross join lateral (values
            ('all', 'all'),
            ('bucket', b.bucket::text),
            ('source', b.source),
            ('model', b.model),
            ('language', b.language)
        ) as d(dim, key)
        group by d.dim, d.key, b.user_id
    ),
    agg as (
        select dim, key,
               sum(answers)::int as answers,
               sum(rated)::int as rated,
               count(*)::int as patients,
               (count(*) filter (where rated > 0))::int as raters,
               max(rated)::int as top_rater,
               sum(n_u)::int as n_u,
               sum(n_s)::int as n_s,
               sum(comments)::int as comments,
               jsonb_build_array(sum(u1), sum(u2), sum(u3), sum(u4), sum(u5)) as u_count,
               jsonb_build_array(sum(s1), sum(s2), sum(s3)) as s_count,
               round(case when p_per_patient then avg(sum_u::numeric / n_u) filter (where n_u > 0)
                          else sum(sum_u)::numeric / nullif(sum(n_u), 0) end, 4) as avg_u,
               round(case when p_per_patient then avg(top2::numeric / n_u) filter (where n_u > 0)
                          else sum(top2)::numeric / nullif(sum(n_u), 0) end, 4) as top2_share,
               round(case when p_per_patient then avg(sum_s::numeric / n_s) filter (where n_s > 0)
                          else sum(sum_s)::numeric / nullif(sum(n_s), 0) end, 4) as avg_s,
               jsonb_build_array(
                   round(case when p_per_patient then avg(u1::numeric / n_u) filter (where n_u > 0) else sum(u1)::numeric / nullif(sum(n_u), 0) end, 4),
                   round(case when p_per_patient then avg(u2::numeric / n_u) filter (where n_u > 0) else sum(u2)::numeric / nullif(sum(n_u), 0) end, 4),
                   round(case when p_per_patient then avg(u3::numeric / n_u) filter (where n_u > 0) else sum(u3)::numeric / nullif(sum(n_u), 0) end, 4),
                   round(case when p_per_patient then avg(u4::numeric / n_u) filter (where n_u > 0) else sum(u4)::numeric / nullif(sum(n_u), 0) end, 4),
                   round(case when p_per_patient then avg(u5::numeric / n_u) filter (where n_u > 0) else sum(u5)::numeric / nullif(sum(n_u), 0) end, 4)
               ) as u_share,
               jsonb_build_array(
                   round(case when p_per_patient then avg(s1::numeric / n_s) filter (where n_s > 0) else sum(s1)::numeric / nullif(sum(n_s), 0) end, 4),
                   round(case when p_per_patient then avg(s2::numeric / n_s) filter (where n_s > 0) else sum(s2)::numeric / nullif(sum(n_s), 0) end, 4),
                   round(case when p_per_patient then avg(s3::numeric / n_s) filter (where n_s > 0) else sum(s3)::numeric / nullif(sum(n_s), 0) end, 4)
               ) as s_share,
               sum(n_c)::int as n_c,
               jsonb_build_array(sum(c1), sum(c2), sum(c3), sum(c4), sum(c5)) as c_count,
               jsonb_build_array(
                   round(case when p_per_patient then avg(c1::numeric / n_c) filter (where n_c > 0) else sum(c1)::numeric / nullif(sum(n_c), 0) end, 4),
                   round(case when p_per_patient then avg(c2::numeric / n_c) filter (where n_c > 0) else sum(c2)::numeric / nullif(sum(n_c), 0) end, 4),
                   round(case when p_per_patient then avg(c3::numeric / n_c) filter (where n_c > 0) else sum(c3)::numeric / nullif(sum(n_c), 0) end, 4),
                   round(case when p_per_patient then avg(c4::numeric / n_c) filter (where n_c > 0) else sum(c4)::numeric / nullif(sum(n_c), 0) end, 4),
                   round(case when p_per_patient then avg(c5::numeric / n_c) filter (where n_c > 0) else sum(c5)::numeric / nullif(sum(n_c), 0) end, 4)
               ) as c_share,
               sum(n_t)::int as n_t,
               sum(t_up)::int as t_up,
               sum(t_down)::int as t_down,
               (count(*) filter (where n_t > 0))::int as thumb_raters,
               round(case when p_per_patient then avg(t_up::numeric / n_t) filter (where n_t > 0)
                          else sum(t_up)::numeric / nullif(sum(n_t), 0) end, 4) as up_share,
               jsonb_build_array(sum(r1), sum(r2), sum(r3), sum(r4), sum(r5), sum(r6)) as r_count,
               jsonb_build_array(
                   round(case when p_per_patient then avg(r1::numeric / t_down) filter (where t_down > 0) else sum(r1)::numeric / nullif(sum(t_down), 0) end, 4),
                   round(case when p_per_patient then avg(r2::numeric / t_down) filter (where t_down > 0) else sum(r2)::numeric / nullif(sum(t_down), 0) end, 4),
                   round(case when p_per_patient then avg(r3::numeric / t_down) filter (where t_down > 0) else sum(r3)::numeric / nullif(sum(t_down), 0) end, 4),
                   round(case when p_per_patient then avg(r4::numeric / t_down) filter (where t_down > 0) else sum(r4)::numeric / nullif(sum(t_down), 0) end, 4),
                   round(case when p_per_patient then avg(r5::numeric / t_down) filter (where t_down > 0) else sum(r5)::numeric / nullif(sum(t_down), 0) end, 4),
                   round(case when p_per_patient then avg(r6::numeric / t_down) filter (where t_down > 0) else sum(r6)::numeric / nullif(sum(t_down), 0) end, 4)
               ) as r_share,
               sum(n_tr)::int as n_trial
        from pp
        group by dim, key
    ),
    -- Every bucket from the start of the range (or the first answer) to now, empty ones too.
    span as (
        select gs::date as day
        from generate_series(
            date_trunc(p_bucket, coalesce(p_from, (select min(answered_at) from b)) at time zone p_tz),
            date_trunc(p_bucket, now() at time zone p_tz),
            ('1 ' || p_bucket)::interval
        ) as gs
    )
    select jsonb_build_object(
        'overall', (select to_jsonb(a) - 'dim' - 'key' from agg a where a.dim = 'all'),
        'buckets', coalesce((
            select jsonb_agg(jsonb_build_object('key', s.day::text)
                             || coalesce((select to_jsonb(a) - 'dim' - 'key' from agg a where a.dim = 'bucket' and a.key = s.day::text), '{}'::jsonb)
                             order by s.day)
            from span s
        ), '[]'::jsonb),
        'groups', jsonb_build_object(
            'source',   coalesce((select jsonb_agg(to_jsonb(a) - 'dim' order by a.answers desc, a.key) from agg a where a.dim = 'source'), '[]'::jsonb),
            'model',    coalesce((select jsonb_agg(to_jsonb(a) - 'dim' order by a.answers desc, a.key) from agg a where a.dim = 'model'), '[]'::jsonb),
            'language', coalesce((select jsonb_agg(to_jsonb(a) - 'dim' order by a.answers desc, a.key) from agg a where a.dim = 'language'), '[]'::jsonb)
        ),
        'options', (
            select jsonb_build_object(
                'languages', coalesce(jsonb_agg(distinct o.language order by o.language), '[]'::jsonb),
                'models', coalesce(jsonb_agg(distinct o.model order by o.model), '[]'::jsonb)
            )
            from public.ai_feedback_answers(p_from, null, null) o
        )
    );
$$;

-- The list of rated answers (keyset pages, newest first). New filters:
--   p_thumb   'up' | 'down' | 'none' (no thumb: trial scores only)
--   p_reason  one reason code (answers whose 👎 has it)
-- Dashboard builds that do not send them still work (both default to NULL).
create function public.staff_ai_rated_answers(
    p_from         timestamptz default null,
    p_language     text default null,
    p_model        text default null,
    p_usability    integer default null,
    p_safety       integer default null,
    p_with_comment boolean default false,
    p_search       text default null,
    p_before_at    timestamptz default null,
    p_before_id    uuid default null,
    p_limit        integer default 20,
    p_level        text default null,
    p_thumb        text default null,
    p_reason       text default null
)
returns table (
    message_id      uuid,
    conversation_id uuid,
    user_id         uuid,
    answered_at     timestamptz,
    model           text,
    language        text,
    usability       smallint,
    safety          smallint,
    comment         text,
    question        text,
    answer          text,
    display_name    text,
    username        text,
    thumb           text,
    reasons         text[]
)
language sql
stable
security invoker
set search_path = public
as $$
    with q as (
        select case
            when nullif(btrim(p_search), '') is null then null
            else '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        end as pattern
    )
    select r.message_id, r.conversation_id, r.user_id, r.answered_at, r.model, r.language,
           r.usability, r.safety, r.comment, r.question, r.answer, r.display_name, r.username,
           r.thumb, r.reasons
    from public.ai_feedback_rated(p_from, p_language, p_model) r
    cross join q
    where (p_usability is null or r.usability = p_usability)
      and (p_safety is null or r.safety = p_safety)
      and (p_level is null
           or (p_level = 'alert' and r.usability + r.safety <= 4)
           or public.ai_rating_level(r.usability, r.safety) = p_level)
      and (p_thumb is null or (p_thumb = 'none' and r.thumb is null) or r.thumb = p_thumb)
      and (p_reason is null or p_reason = any(r.reasons))
      and (not coalesce(p_with_comment, false) or r.comment is not null)
      and (q.pattern is null or r.question ilike q.pattern or r.answer ilike q.pattern or r.comment ilike q.pattern)
      and (p_before_at is null
           or (r.answered_at, r.message_id) < (p_before_at, coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
    order by r.answered_at desc, r.message_id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 500);
$$;

-- Counts for the list's filters. Each group of chips counts with every other filter but its
-- own: total + usability (usability chips), level_total + levels, comments, thumb_total +
-- thumbs [up, down, none], reason_total + reasons (in code order). matching = every filter.
create function public.staff_ai_rated_answer_facets(
    p_from         timestamptz default null,
    p_language     text default null,
    p_model        text default null,
    p_usability    integer default null,
    p_safety       integer default null,
    p_with_comment boolean default false,
    p_search       text default null,
    p_level        text default null,
    p_thumb        text default null,
    p_reason       text default null
)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
    with q as (
        select case
            when nullif(btrim(p_search), '') is null then null
            else '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        end as pattern
    ),
    x as (
        select r.usability,
               r.thumb,
               r.reasons,
               public.ai_rating_level(r.usability, r.safety) as level,
               r.comment is not null as has_comment,
               (not coalesce(p_with_comment, false) or r.comment is not null) as comment_ok,
               (p_usability is null or r.usability = p_usability) as usability_ok,
               (p_level is null
                or (p_level = 'alert' and r.usability + r.safety <= 4)
                or public.ai_rating_level(r.usability, r.safety) = p_level) as level_ok,
               (p_thumb is null or (p_thumb = 'none' and r.thumb is null) or r.thumb = p_thumb) as thumb_ok,
               (p_reason is null or p_reason = any(r.reasons)) as reason_ok
        from public.ai_feedback_rated(p_from, p_language, p_model) r
        cross join q
        where (p_safety is null or r.safety = p_safety)
          and (q.pattern is null or r.question ilike q.pattern or r.answer ilike q.pattern or r.comment ilike q.pattern)
    ),
    y as (
        select x.*,
               coalesce(comment_ok and level_ok and thumb_ok and reason_ok, false) as for_usability,
               coalesce(comment_ok and usability_ok and thumb_ok and reason_ok, false) as for_level,
               coalesce(usability_ok and level_ok and thumb_ok and reason_ok, false) as for_comment,
               coalesce(comment_ok and usability_ok and level_ok and reason_ok, false) as for_thumb,
               coalesce(comment_ok and usability_ok and level_ok and thumb_ok, false) as for_reason
        from x
    )
    select jsonb_build_object(
        'matching', count(*) filter (where for_usability and usability_ok),
        -- Answers for every usability score (the "All" chip), and for every level.
        'total', count(*) filter (where for_usability),
        'level_total', count(*) filter (where for_level),
        'usability', jsonb_build_array(
            count(*) filter (where for_usability and usability = 1),
            count(*) filter (where for_usability and usability = 2),
            count(*) filter (where for_usability and usability = 3),
            count(*) filter (where for_usability and usability = 4),
            count(*) filter (where for_usability and usability = 5)
        ),
        'levels', jsonb_build_array(
            count(*) filter (where for_level and level = 'very_low'),
            count(*) filter (where for_level and level = 'low'),
            count(*) filter (where for_level and level = 'moderate'),
            count(*) filter (where for_level and level = 'high'),
            count(*) filter (where for_level and level = 'very_high')
        ),
        'comments', count(*) filter (where for_comment and has_comment),
        'thumb_total', count(*) filter (where for_thumb),
        'thumbs', jsonb_build_array(
            count(*) filter (where for_thumb and thumb = 'up'),
            count(*) filter (where for_thumb and thumb = 'down'),
            count(*) filter (where for_thumb and thumb is null)
        ),
        'reason_total', count(*) filter (where for_reason),
        'reasons', jsonb_build_array(
            count(*) filter (where for_reason and 'incorrect' = any(reasons)),
            count(*) filter (where for_reason and 'unhelpful' = any(reasons)),
            count(*) filter (where for_reason and 'unclear' = any(reasons)),
            count(*) filter (where for_reason and 'not_relevant' = any(reasons)),
            count(*) filter (where for_reason and 'unsafe' = any(reasons)),
            count(*) filter (where for_reason and 'other' = any(reasons))
        )
    )
    from y;
$$;

revoke all on function public.ai_feedback_answers(timestamptz, text, text) from public, anon, authenticated;
revoke all on function public.ai_feedback_rated(timestamptz, text, text) from public, anon, authenticated;
revoke all on function public.staff_ai_feedback_stats(timestamptz, text, text, boolean, text, text) from public, anon, authenticated;
revoke all on function public.staff_ai_rated_answers(timestamptz, text, text, integer, integer, boolean, text, timestamptz, uuid, integer, text, text, text) from public, anon, authenticated;
revoke all on function public.staff_ai_rated_answer_facets(timestamptz, text, text, integer, integer, boolean, text, text, text, text) from public, anon, authenticated;

grant execute on function public.ai_feedback_answers(timestamptz, text, text) to service_role;
grant execute on function public.ai_feedback_rated(timestamptz, text, text) to service_role;
grant execute on function public.staff_ai_feedback_stats(timestamptz, text, text, boolean, text, text) to service_role;
grant execute on function public.staff_ai_rated_answers(timestamptz, text, text, integer, integer, boolean, text, timestamptz, uuid, integer, text, text, text) to service_role;
grant execute on function public.staff_ai_rated_answer_facets(timestamptz, text, text, integer, integer, boolean, text, text, text, text) to service_role;

-- 3. Alert on a 👎 or a low trial rating ------------------------------------------------
-- A patient's rating with usability + safety <= 4 (Very Low or Low, as before) or thumb =
-- down. One alert per answer (unique kind + source_id): later changes while it is still low or
-- 👎 refresh its details (as before); they never add a second alert. details.thumb is the
-- thumb that raised or last refreshed it. The reasons are not stored here: they usually come
-- after the 👎, so the Alerts page reads them from the rating (staff_alert_ratings below).
create or replace function public.agent_answer_ratings_alert_low()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_low      boolean := NEW.usability is not null and NEW.safety is not null
                          and NEW.usability + NEW.safety <= 4;
    v_down     boolean := coalesce(NEW.thumb = 'down', false);
    v_question text;
begin
    if not (v_low or v_down) then
        return null;
    end if;
    if not exists (
        select 1 from public.account_roles ar where ar.user_id = NEW.user_id and ar.role = 'patient'
    ) then
        return null;
    end if;

    select public.agent_parts_text(q.parts) into v_question
    from public.agent_messages m
    join public.agent_messages q on q.id = coalesce(m.parent_id, m.reply_to_message_id)
    where m.id = NEW.message_id;

    perform public.raise_system_alert(
        'ai_low_rating', NEW.user_id, NEW.message_id, v_question,
        jsonb_build_object(
            'conversation_id', NEW.conversation_id,
            'message_id', NEW.message_id,
            'thumb', NEW.thumb,
            'usability', NEW.usability,
            'safety', NEW.safety,
            'score', NEW.usability + NEW.safety,
            'level', public.ai_rating_level(NEW.usability, NEW.safety),
            'comment', NEW.comment
        )
    );
    return null;
exception when others then
    -- Saving the rating must not fail because of the alert.
    raise warning 'AI low-rating alert for message % failed: %', NEW.message_id, SQLERRM;
    return null;
end;
$$;
revoke all on function public.agent_answer_ratings_alert_low() from public, anon, authenticated;

drop trigger if exists trg_agent_answer_ratings_alert_low on public.agent_answer_ratings;
create trigger trg_agent_answer_ratings_alert_low
    after insert or update of usability, safety, comment, thumb on public.agent_answer_ratings
    for each row execute function public.agent_answer_ratings_alert_low();

comment on column public.assistance_requests.kind is
    'assistance (from the app) | ai_emergency (answer said 911/988) | ai_low_rating (thumb down, or usability+safety <= 4)';
comment on column public.assistance_requests.details is
    'AI alerts: conversation_id, message_id; ai_low_rating also thumb, usability, safety, score, level, comment (as last raised; the current rating: staff_alert_ratings).';

-- The ratings behind ai_low_rating alerts as they are now (Alerts page): thumb, reasons,
-- trial scores and comment. No row = the patient has since removed the rating. Active
-- Careteam/Admin only, and only for answers that have an ai_low_rating alert (staff already
-- see those alerts).
create or replace function public.staff_alert_ratings(p_message_ids uuid[])
returns table (
    message_id uuid,
    thumb      text,
    reasons    text[],
    usability  smallint,
    safety     smallint,
    comment    text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select r.message_id, r.thumb, r.reasons, r.usability, r.safety, nullif(btrim(r.comment), '')
    from public.agent_answer_ratings r
    where public.is_active_staff()
      and r.message_id = any(p_message_ids)
      and exists (
          select 1 from public.assistance_requests a
          where a.kind = 'ai_low_rating' and a.source_id = r.message_id
      )
    limit 1000;
$$;
revoke all on function public.staff_alert_ratings(uuid[]) from public, anon;
grant execute on function public.staff_alert_ratings(uuid[]) to authenticated;

-- 4. No emails for ai_low_rating ----------------------------------------------------------
-- New alerts: every kind but ai_low_rating is emailed (patient messages have their own trigger).
create or replace function public.assistance_requests_notify_staff()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    -- Low AI ratings and 👎 are shown on the Alerts page only (2026-11-30).
    if NEW.kind = 'ai_low_rating' then
        return null;
    end if;
    perform public.notification_enqueue(NEW.kind, NEW.patient_id, NEW.id);
    return null;
exception when others then
    raise warning 'staff notification for alert % failed: %', NEW.id, SQLERRM;
    return null;
end;
$$;
revoke all on function public.assistance_requests_notify_staff() from public, anon, authenticated;

-- Emails for ai_low_rating that are queued and not sent yet (first try or retry): cancel.
update public.notification_deliveries d
   set status = 'expired',
       last_error = 'Not sent: low AI ratings are no longer emailed (dashboard only).'
  from public.notification_events e
 where e.id = d.event_id
   and e.kind = 'ai_low_rating'
   and d.status = 'pending';

comment on column public.staff_notification_settings.ai_low_rating is
    'Unused since 2026-11-30: low AI ratings and thumbs down are not emailed (Alerts page only).';

-- PostgREST: pick up the new function signatures now.
notify pgrst, 'reload schema';
