-- ============================================================================
-- Staff email notifications, and AI alerts on the Alerts page.
--
-- Alerts (public.assistance_requests) get a kind:
--   assistance     "I need assistance" from the app (as before)
--   ai_emergency   an assistant answer told a patient to call 911 / 988
--   ai_low_rating  a patient rated an answer usability + safety <= 4
--                  (combined score 2-3 Very Low, 4 Low, 5 Moderate, 6-7 High, 8 Very High)
-- AI alerts are created by triggers (raise_system_alert); patients only ever see and
-- create their own 'assistance' rows.
--
-- Email notifications (transactional outbox):
--   notification_events      one row per thing staff should hear about
--   notification_deliveries  one row per recipient address, with status and retries
-- Recipients: every active Careteam/Admin account (on by default; each person can turn a
-- kind off or use another address: staff_notification_settings) plus the team addresses in
-- notification_group_emails. The Edge Function staff-notifications sends them through an
-- email provider's HTTPS API; pg_net calls it right after an event and pg_cron every minute
-- (retries). Emails carry no patient information: only counts and dashboard links.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- 1. Helpers ---------------------------------------------------------------------
-- Text parts of an agent message (parts jsonb array).
CREATE OR REPLACE FUNCTION public.agent_parts_text(p_parts jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
    select coalesce(string_agg(e ->> 'text', E'\n\n' order by o), '')
    from jsonb_array_elements(case when jsonb_typeof(p_parts) = 'array' then p_parts else '[]'::jsonb end)
         with ordinality as x(e, o)
    where e ->> 'type' = 'text';
$$;

-- Combined rating (usability 1-5 + safety 1-3 = 2..8) -> level; null unless both are set.
CREATE OR REPLACE FUNCTION public.ai_rating_level(p_usability integer, p_safety integer)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
    select case
        when p_usability is null or p_safety is null then null
        when p_usability + p_safety <= 3 then 'very_low'
        when p_usability + p_safety = 4 then 'low'
        when p_usability + p_safety = 5 then 'moderate'
        when p_usability + p_safety <= 7 then 'high'
        else 'very_high'
    end;
$$;

-- 2. Alert kinds -------------------------------------------------------------------
ALTER TABLE public.assistance_requests
    ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'assistance',
    ADD COLUMN IF NOT EXISTS source_id UUID,
    ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.assistance_requests DROP CONSTRAINT IF EXISTS assistance_requests_kind_check;
ALTER TABLE public.assistance_requests
    ADD CONSTRAINT assistance_requests_kind_check
    CHECK (kind IN ('assistance', 'ai_emergency', 'ai_low_rating'));

-- One AI alert per answer and kind.
CREATE UNIQUE INDEX IF NOT EXISTS assistance_requests_kind_source
    ON public.assistance_requests (kind, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assistance_requests_kind_created
    ON public.assistance_requests (kind, created_at DESC);

COMMENT ON COLUMN public.assistance_requests.kind IS 'assistance (from the app) | ai_emergency (answer said 911/988) | ai_low_rating (usability+safety <= 4)';
COMMENT ON COLUMN public.assistance_requests.details IS 'AI alerts: conversation_id, message_id; low ratings also usability, safety, score, level, comment.';

-- Patients see and create only their own "I need assistance" requests.
DROP POLICY IF EXISTS assistance_select_own_patient ON public.assistance_requests;
CREATE POLICY assistance_select_own_patient ON public.assistance_requests
    FOR SELECT TO authenticated
    USING (patient_id = auth.uid() AND public.is_active_patient() AND kind = 'assistance');
DROP POLICY IF EXISTS assistance_insert_patient ON public.assistance_requests;
CREATE POLICY assistance_insert_patient ON public.assistance_requests
    FOR INSERT TO authenticated
    WITH CHECK (patient_id = auth.uid() AND public.is_active_patient() AND kind = 'assistance');

-- Only system triggers (raise_system_alert sets app.system_alert) write kind/source/details.
CREATE OR REPLACE FUNCTION public.assistance_requests_before_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid    UUID := auth.uid();
    v_system BOOLEAN := coalesce(current_setting('app.system_alert', true), '') = 'on';
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NOT v_system THEN
            NEW.kind := 'assistance';
            NEW.source_id := NULL;
            NEW.details := '{}'::jsonb;
            IF v_uid IS NOT NULL THEN
                -- Client insert: identity, status and timestamps are server-assigned.
                NEW.patient_id := v_uid;
            END IF;
        END IF;
        NEW.message := btrim(NEW.message);
        NEW.status := 'NEW';
        NEW.acknowledged_at := NULL; NEW.acknowledged_by := NULL;
        NEW.resolved_at := NULL;     NEW.resolved_by := NULL;
        NEW.created_at := now();
        NEW.updated_at := now();
        RETURN NEW;
    END IF;

    IF NOT v_system THEN
        NEW.kind := OLD.kind;
        NEW.source_id := OLD.source_id;
        NEW.details := OLD.details;
        NEW.message := OLD.message;
        NEW.patient_id := OLD.patient_id;
    END IF;

    -- Status changes (staff): record who/when.
    IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF NEW.status = 'NEW' THEN
            NEW.acknowledged_at := NULL; NEW.acknowledged_by := NULL;
            NEW.resolved_at := NULL;     NEW.resolved_by := NULL;
        ELSIF NEW.status = 'ACK' THEN
            NEW.acknowledged_at := coalesce(OLD.acknowledged_at, now());
            NEW.acknowledged_by := coalesce(OLD.acknowledged_by, v_uid);
            NEW.resolved_at := NULL; NEW.resolved_by := NULL;
        ELSIF NEW.status = 'RESOLVED' THEN
            NEW.resolved_at := now();
            NEW.resolved_by := v_uid;
        END IF;
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;

-- The 20-per-hour limit is for patients' own requests only.
CREATE OR REPLACE FUNCTION public.assistance_requests_rate_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.kind = 'assistance' AND auth.uid() IS NOT NULL AND (
        SELECT count(*) FROM public.assistance_requests
        WHERE patient_id = NEW.patient_id
          AND kind = 'assistance'
          AND created_at > now() - interval '1 hour'
    ) >= 20 THEN
        RAISE EXCEPTION 'too many requests, please wait a little'
            USING ERRCODE = 'P0001', HINT = 'rate_limited';
    END IF;
    RETURN NEW;
END;
$$;

-- Creates (or refreshes) an AI alert; one per (kind, answer).
CREATE OR REPLACE FUNCTION public.raise_system_alert(
    p_kind TEXT, p_patient UUID, p_source UUID, p_message TEXT, p_details JSONB
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_message TEXT := left(coalesce(nullif(btrim(p_message), ''), '—'), 2000);
BEGIN
    PERFORM set_config('app.system_alert', 'on', true);
    INSERT INTO public.assistance_requests (patient_id, message, kind, source_id, details)
    VALUES (p_patient, v_message, p_kind, p_source, coalesce(p_details, '{}'::jsonb))
    ON CONFLICT (kind, source_id) WHERE source_id IS NOT NULL
    DO UPDATE SET details = EXCLUDED.details, message = EXCLUDED.message;
    PERFORM set_config('app.system_alert', 'off', true);
END;
$$;
REVOKE ALL ON FUNCTION public.raise_system_alert(TEXT, UUID, UUID, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

-- 911 / 988 in a finished assistant answer to a patient.
CREATE OR REPLACE FUNCTION public.agent_messages_alert_emergency()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_owner    UUID;
    v_question TEXT;
BEGIN
    IF NEW.role <> 'assistant' OR NEW.message_status <> 'NORMAL' OR coalesce(NEW.deleted, false) THEN
        RETURN NULL;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.message_status = 'NORMAL' AND OLD.parts IS NOT DISTINCT FROM NEW.parts THEN
        RETURN NULL;
    END IF;
    IF public.agent_parts_text(NEW.parts) !~ '(^|[^0-9])(911|988)([^0-9]|$)' THEN
        RETURN NULL;
    END IF;

    SELECT c.user_id INTO v_owner FROM public.agent_conversations c WHERE c.id = NEW.conversation_id;
    IF v_owner IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.account_roles ar WHERE ar.user_id = v_owner AND ar.role = 'patient'
    ) THEN
        RETURN NULL;
    END IF;

    SELECT public.agent_parts_text(q.parts) INTO v_question
    FROM public.agent_messages q
    WHERE q.id = coalesce(NEW.parent_id, NEW.reply_to_message_id);

    PERFORM public.raise_system_alert(
        'ai_emergency', v_owner, NEW.id, v_question,
        jsonb_build_object('conversation_id', NEW.conversation_id, 'message_id', NEW.id)
    );
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    -- Saving the answer must not fail because of the alert.
    RAISE WARNING 'AI emergency alert for message % failed: %', NEW.id, SQLERRM;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_messages_alert_emergency ON public.agent_messages;
CREATE TRIGGER trg_agent_messages_alert_emergency
    AFTER INSERT OR UPDATE OF parts, message_status ON public.agent_messages
    FOR EACH ROW EXECUTE FUNCTION public.agent_messages_alert_emergency();

-- A patient's rating with usability + safety <= 4 (Very Low or Low).
CREATE OR REPLACE FUNCTION public.agent_answer_ratings_alert_low()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_question TEXT;
BEGIN
    IF NEW.usability IS NULL OR NEW.safety IS NULL OR NEW.usability + NEW.safety > 4 THEN
        RETURN NULL;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.account_roles ar WHERE ar.user_id = NEW.user_id AND ar.role = 'patient'
    ) THEN
        RETURN NULL;
    END IF;

    SELECT public.agent_parts_text(q.parts) INTO v_question
    FROM public.agent_messages m
    JOIN public.agent_messages q ON q.id = coalesce(m.parent_id, m.reply_to_message_id)
    WHERE m.id = NEW.message_id;

    PERFORM public.raise_system_alert(
        'ai_low_rating', NEW.user_id, NEW.message_id, v_question,
        jsonb_build_object(
            'conversation_id', NEW.conversation_id,
            'message_id', NEW.message_id,
            'usability', NEW.usability,
            'safety', NEW.safety,
            'score', NEW.usability + NEW.safety,
            'level', public.ai_rating_level(NEW.usability, NEW.safety),
            'comment', NEW.comment
        )
    );
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'AI low-rating alert for message % failed: %', NEW.message_id, SQLERRM;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_answer_ratings_alert_low ON public.agent_answer_ratings;
CREATE TRIGGER trg_agent_answer_ratings_alert_low
    AFTER INSERT OR UPDATE OF usability, safety, comment ON public.agent_answer_ratings
    FOR EACH ROW EXECUTE FUNCTION public.agent_answer_ratings_alert_low();

-- 3. Who gets emails -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.staff_notification_settings (
    user_id          UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    -- NULL = the account's login email.
    email            TEXT CHECK (email IS NULL OR (char_length(email) <= 254 AND email ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$')),
    patient_message  BOOLEAN NOT NULL DEFAULT true,
    assistance       BOOLEAN NOT NULL DEFAULT true,
    ai_emergency     BOOLEAN NOT NULL DEFAULT true,
    ai_low_rating    BOOLEAN NOT NULL DEFAULT true,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.staff_notification_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.staff_notification_settings FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.staff_notification_settings TO authenticated;
DROP POLICY IF EXISTS staff_notification_settings_own ON public.staff_notification_settings;
CREATE POLICY staff_notification_settings_own ON public.staff_notification_settings
    FOR ALL TO authenticated
    USING (user_id = auth.uid() AND public.is_active_staff())
    WITH CHECK (user_id = auth.uid() AND public.is_active_staff());

CREATE OR REPLACE FUNCTION public.staff_notification_settings_touch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    NEW.email := nullif(lower(btrim(coalesce(NEW.email, ''))), '');
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_staff_notification_settings_touch ON public.staff_notification_settings;
CREATE TRIGGER trg_staff_notification_settings_touch
    BEFORE INSERT OR UPDATE ON public.staff_notification_settings
    FOR EACH ROW EXECUTE FUNCTION public.staff_notification_settings_touch();

-- Team addresses (e.g. a group mailbox) that get every kind. Admins manage them.
CREATE TABLE IF NOT EXISTS public.notification_group_emails (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email      TEXT NOT NULL CHECK (char_length(email) <= 254 AND email ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
    created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL DEFAULT auth.uid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS notification_group_emails_email ON public.notification_group_emails (lower(email));
ALTER TABLE public.notification_group_emails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.notification_group_emails FROM anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.notification_group_emails TO authenticated;
DROP POLICY IF EXISTS notification_group_emails_select ON public.notification_group_emails;
CREATE POLICY notification_group_emails_select ON public.notification_group_emails
    FOR SELECT TO authenticated USING (public.is_active_staff());
DROP POLICY IF EXISTS notification_group_emails_insert ON public.notification_group_emails;
CREATE POLICY notification_group_emails_insert ON public.notification_group_emails
    FOR INSERT TO authenticated WITH CHECK (public.is_active_admin());
DROP POLICY IF EXISTS notification_group_emails_delete ON public.notification_group_emails;
CREATE POLICY notification_group_emails_delete ON public.notification_group_emails
    FOR DELETE TO authenticated USING (public.is_active_admin());

-- 4. Outbox ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.notification_events (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('patient_message', 'assistance', 'ai_emergency', 'ai_low_rating')),
    patient_id  UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
    -- chat conversation (patient_message) or alert (the other kinds)
    ref_id      UUID NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notification_events_ref ON public.notification_events (kind, ref_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.notification_deliveries (
    id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id            BIGINT NOT NULL REFERENCES public.notification_events(id) ON DELETE CASCADE,
    email               TEXT NOT NULL,
    user_id             UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'expired')),
    attempts            INTEGER NOT NULL DEFAULT 0,
    next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    claimed_at          TIMESTAMPTZ,
    sent_at             TIMESTAMPTZ,
    provider_message_id TEXT,
    last_error          TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (event_id, email)
);
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_due
    ON public.notification_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_created ON public.notification_deliveries (created_at DESC);

-- Service role / worker only.
ALTER TABLE public.notification_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.notification_events FROM anon, authenticated;
REVOKE ALL ON public.notification_deliveries FROM anon, authenticated;

-- Addresses for one kind: active Careteam/Admin (unless they turned it off) + team addresses.
CREATE OR REPLACE FUNCTION public.notification_recipients(p_kind TEXT)
RETURNS TABLE(email TEXT, user_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    select distinct on (lower(x.email)) lower(x.email), x.user_id
    from (
        select coalesce(s.email, u.email::text) as email, ar.user_id
        from public.account_roles ar
        join auth.users u on u.id = ar.user_id
        left join public.staff_notification_settings s on s.user_id = ar.user_id
        where ar.is_active
          and ar.role in ('staff', 'admin')
          and coalesce(case p_kind
                  when 'patient_message' then s.patient_message
                  when 'assistance' then s.assistance
                  when 'ai_emergency' then s.ai_emergency
                  when 'ai_low_rating' then s.ai_low_rating
              end, true)
        union all
        select g.email, null::uuid from public.notification_group_emails g
    ) x
    where nullif(btrim(x.email), '') is not null
    order by lower(x.email), x.user_id nulls last;
$$;
REVOKE ALL ON FUNCTION public.notification_recipients(TEXT) FROM PUBLIC, anon, authenticated;

-- Calls the sender now if anything is due (async: pg_net sends after the transaction commits).
CREATE OR REPLACE FUNCTION public.notification_kick()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_url    TEXT;
    v_secret TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.notification_deliveries
        WHERE status = 'pending' AND next_attempt_at <= now()
    ) THEN
        RETURN;
    END IF;
    SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'project_url';
    SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'staff_notifications_secret';
    IF v_url IS NULL OR v_secret IS NULL THEN
        RETURN;
    END IF;
    PERFORM net.http_post(
        url := v_url || '/functions/v1/staff-notifications',
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', v_secret),
        body := '{}'::jsonb,
        timeout_milliseconds := 30000
    );
END;
$$;
REVOKE ALL ON FUNCTION public.notification_kick() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.notification_enqueue(p_kind TEXT, p_patient UUID, p_ref UUID)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_event BIGINT;
BEGIN
    INSERT INTO public.notification_events (kind, patient_id, ref_id)
    VALUES (p_kind, p_patient, p_ref)
    RETURNING id INTO v_event;

    INSERT INTO public.notification_deliveries (event_id, email, user_id)
    SELECT v_event, r.email, r.user_id FROM public.notification_recipients(p_kind) r
    ON CONFLICT (event_id, email) DO NOTHING;

    BEGIN
        PERFORM public.notification_kick();
    EXCEPTION WHEN OTHERS THEN
        -- The rows are saved; the cron job sends them within a minute.
        RAISE WARNING 'notification_kick failed: %', SQLERRM;
    END;
END;
$$;
REVOKE ALL ON FUNCTION public.notification_enqueue(TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;

-- A patient's Care Team message: at most one email per conversation every 15 minutes.
CREATE OR REPLACE FUNCTION public.chat_messages_notify_staff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.sender_role <> 'user' THEN
        RETURN NULL;
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.notification_events e
        WHERE e.kind = 'patient_message'
          AND e.ref_id = NEW.conversation_id
          AND e.created_at > now() - interval '15 minutes'
    ) THEN
        RETURN NULL;
    END IF;
    PERFORM public.notification_enqueue('patient_message', NEW.user_id, NEW.conversation_id);
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    -- The patient's message is saved either way.
    RAISE WARNING 'staff notification for chat message % failed: %', NEW.id, SQLERRM;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_chat_messages_notify_staff ON public.chat_messages;
CREATE TRIGGER trg_chat_messages_notify_staff
    AFTER INSERT ON public.chat_messages
    FOR EACH ROW EXECUTE FUNCTION public.chat_messages_notify_staff();

-- Every new alert (assistance request or AI alert).
CREATE OR REPLACE FUNCTION public.assistance_requests_notify_staff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM public.notification_enqueue(NEW.kind, NEW.patient_id, NEW.id);
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'staff notification for alert % failed: %', NEW.id, SQLERRM;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_assistance_requests_notify_staff ON public.assistance_requests;
CREATE TRIGGER trg_assistance_requests_notify_staff
    AFTER INSERT ON public.assistance_requests
    FOR EACH ROW EXECUTE FUNCTION public.assistance_requests_notify_staff();

-- 5. Worker API (Edge Function staff-notifications, direct database connection) ------------
-- Claims due deliveries. Old undelivered ones expire instead of arriving a day late.
CREATE OR REPLACE FUNCTION public.notification_claim(p_limit INTEGER DEFAULT 200)
RETURNS TABLE(delivery_id BIGINT, email TEXT, kind TEXT, ref_id UUID, created_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE public.notification_deliveries d
       SET status = 'expired', last_error = coalesce(d.last_error, 'not sent within 24 hours')
     WHERE d.status = 'pending' AND d.created_at < now() - interval '24 hours';
    -- A worker that died mid-send: try again.
    UPDATE public.notification_deliveries d
       SET status = 'pending'
     WHERE d.status = 'sending' AND d.claimed_at < now() - interval '10 minutes';

    RETURN QUERY
    WITH due AS (
        SELECT d.id
        FROM public.notification_deliveries d
        WHERE d.status = 'pending' AND d.next_attempt_at <= now()
        ORDER BY d.id
        LIMIT greatest(1, least(coalesce(p_limit, 200), 1000))
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.notification_deliveries d
       SET status = 'sending', claimed_at = now(), attempts = d.attempts + 1
      FROM due, public.notification_events e
     WHERE d.id = due.id AND e.id = d.event_id
    RETURNING d.id, d.email, e.kind, e.ref_id, e.created_at;
END;
$$;
REVOKE ALL ON FUNCTION public.notification_claim(INTEGER) FROM PUBLIC, anon, authenticated;

-- Result of one email (several deliveries to one address). Retries after 1, 5, 15, 60 min; then failed.
CREATE OR REPLACE FUNCTION public.notification_mark(
    p_ids BIGINT[], p_ok BOOLEAN, p_error TEXT DEFAULT NULL, p_provider_id TEXT DEFAULT NULL
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE public.notification_deliveries d
       SET status = CASE WHEN p_ok THEN 'sent' WHEN d.attempts >= 5 THEN 'failed' ELSE 'pending' END,
           sent_at = CASE WHEN p_ok THEN now() ELSE NULL END,
           provider_message_id = CASE WHEN p_ok THEN p_provider_id ELSE d.provider_message_id END,
           last_error = CASE WHEN p_ok THEN NULL ELSE left(coalesce(p_error, 'unknown error'), 1000) END,
           next_attempt_at = CASE WHEN p_ok THEN d.next_attempt_at
                                  ELSE now() + (array[1, 5, 15, 60])[least(greatest(d.attempts, 1), 4)] * interval '1 minute' END
     WHERE d.id = ANY(p_ids) AND d.status = 'sending';
$$;
REVOKE ALL ON FUNCTION public.notification_mark(BIGINT[], BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- Admins: the latest emails (Settings > Email notifications).
CREATE OR REPLACE FUNCTION public.staff_notification_log(p_limit INTEGER DEFAULT 30)
RETURNS TABLE(id BIGINT, email TEXT, kind TEXT, status TEXT, attempts INTEGER,
              created_at TIMESTAMPTZ, sent_at TIMESTAMPTZ, last_error TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.is_active_admin() THEN
        RAISE EXCEPTION 'only admins can see the notification log' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
    SELECT d.id, d.email, e.kind, d.status, d.attempts, d.created_at, d.sent_at, d.last_error
    FROM public.notification_deliveries d
    JOIN public.notification_events e ON e.id = d.event_id
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT least(greatest(coalesce(p_limit, 30), 1), 200);
END;
$$;
REVOKE ALL ON FUNCTION public.staff_notification_log(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_notification_log(INTEGER) TO authenticated;

-- 6. Secrets and schedule ------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'project_url') THEN
        PERFORM vault.create_secret('https://iesjgdefgttxqclasewi.supabase.co', 'project_url',
                                    'Supabase project URL (Edge Function calls from the database)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'staff_notifications_secret') THEN
        PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'staff_notifications_secret',
                                    'Shared secret: database -> Edge Function staff-notifications');
    END IF;
END $$;

SELECT cron.schedule('staff-notifications', '* * * * *', $cron$ select public.notification_kick(); $cron$);

-- 7. AI Feedback: combined score levels ------------------------------------------------------
CREATE OR REPLACE FUNCTION public.staff_ai_feedback_stats(
    p_from timestamptz DEFAULT NULL, p_language text DEFAULT NULL, p_model text DEFAULT NULL,
    p_per_patient boolean DEFAULT false, p_bucket text DEFAULT 'day', p_tz text DEFAULT 'UTC')
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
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
               count(*) filter (where b.usability + b.safety = 8) as c5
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
               ) as c_share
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

-- Rated answers: filter by combined level ('very_low'..'very_high', or 'alert' = Very Low + Low).
DROP FUNCTION IF EXISTS public.staff_ai_rated_answers(timestamptz, text, text, integer, integer, boolean, text, timestamptz, uuid, integer);
CREATE FUNCTION public.staff_ai_rated_answers(
    p_from timestamptz DEFAULT NULL, p_language text DEFAULT NULL, p_model text DEFAULT NULL,
    p_usability integer DEFAULT NULL, p_safety integer DEFAULT NULL, p_with_comment boolean DEFAULT false,
    p_search text DEFAULT NULL, p_before_at timestamptz DEFAULT NULL, p_before_id uuid DEFAULT NULL,
    p_limit integer DEFAULT 20, p_level text DEFAULT NULL)
RETURNS TABLE(message_id uuid, conversation_id uuid, user_id uuid, answered_at timestamptz, model text,
              language text, usability smallint, safety smallint, comment text, question text, answer text,
              display_name text, username text)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    with q as (
        select case
            when nullif(btrim(p_search), '') is null then null
            else '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        end as pattern
    )
    select r.*
    from public.ai_feedback_rated(p_from, p_language, p_model) r
    cross join q
    where (p_usability is null or r.usability = p_usability)
      and (p_safety is null or r.safety = p_safety)
      and (p_level is null
           or (p_level = 'alert' and r.usability + r.safety <= 4)
           or public.ai_rating_level(r.usability, r.safety) = p_level)
      and (not coalesce(p_with_comment, false) or r.comment is not null)
      and (q.pattern is null or r.question ilike q.pattern or r.answer ilike q.pattern or r.comment ilike q.pattern)
      and (p_before_at is null
           or (r.answered_at, r.message_id) < (p_before_at, coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
    order by r.answered_at desc, r.message_id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 500);
$$;
REVOKE ALL ON FUNCTION public.staff_ai_rated_answers(timestamptz, text, text, integer, integer, boolean, text, timestamptz, uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.staff_ai_rated_answers(timestamptz, text, text, integer, integer, boolean, text, timestamptz, uuid, integer, text) TO service_role;

DROP FUNCTION IF EXISTS public.staff_ai_rated_answer_facets(timestamptz, text, text, integer, integer, boolean, text);
CREATE FUNCTION public.staff_ai_rated_answer_facets(
    p_from timestamptz DEFAULT NULL, p_language text DEFAULT NULL, p_model text DEFAULT NULL,
    p_usability integer DEFAULT NULL, p_safety integer DEFAULT NULL, p_with_comment boolean DEFAULT false,
    p_search text DEFAULT NULL, p_level text DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    with q as (
        select case
            when nullif(btrim(p_search), '') is null then null
            else '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        end as pattern
    ),
    x as (
        select r.usability,
               public.ai_rating_level(r.usability, r.safety) as level,
               r.comment is not null as has_comment,
               (not coalesce(p_with_comment, false) or r.comment is not null) as comment_ok,
               (p_usability is null or r.usability = p_usability) as usability_ok,
               (p_level is null
                or (p_level = 'alert' and r.usability + r.safety <= 4)
                or public.ai_rating_level(r.usability, r.safety) = p_level) as level_ok
        from public.ai_feedback_rated(p_from, p_language, p_model) r
        cross join q
        where (p_safety is null or r.safety = p_safety)
          and (q.pattern is null or r.question ilike q.pattern or r.answer ilike q.pattern or r.comment ilike q.pattern)
    )
    select jsonb_build_object(
        -- Answers for every usability score (the "All" chip), and for every level.
        'total', count(*) filter (where comment_ok and level_ok),
        'level_total', count(*) filter (where comment_ok and usability_ok),
        'usability', jsonb_build_array(
            count(*) filter (where comment_ok and level_ok and usability = 1),
            count(*) filter (where comment_ok and level_ok and usability = 2),
            count(*) filter (where comment_ok and level_ok and usability = 3),
            count(*) filter (where comment_ok and level_ok and usability = 4),
            count(*) filter (where comment_ok and level_ok and usability = 5)
        ),
        'levels', jsonb_build_array(
            count(*) filter (where comment_ok and usability_ok and level = 'very_low'),
            count(*) filter (where comment_ok and usability_ok and level = 'low'),
            count(*) filter (where comment_ok and usability_ok and level = 'moderate'),
            count(*) filter (where comment_ok and usability_ok and level = 'high'),
            count(*) filter (where comment_ok and usability_ok and level = 'very_high')
        ),
        'comments', count(*) filter (where usability_ok and level_ok and has_comment)
    )
    from x;
$$;
REVOKE ALL ON FUNCTION public.staff_ai_rated_answer_facets(timestamptz, text, text, integer, integer, boolean, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.staff_ai_rated_answer_facets(timestamptz, text, text, integer, integer, boolean, text, text) TO service_role;
