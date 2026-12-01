-- ============================================================================
-- Push notifications (Firebase Cloud Messaging) and rich broadcasts (2026-11-30).
--
-- Push: the app registers each phone's FCM token (push_devices, one row per app install;
-- a token belongs to one account at a time). Events add rows to an outbox (push_outbox) in
-- the same transaction; the Edge Function push-notifications sends them through FCM HTTP v1
-- and retries failures (1, 5, 15, 60 minutes). Notifications carry NO message text: only a
-- generic line in the person's app language ("You have a new message from the research
-- team") and the id of what to open.
--   * research team writes in a Care Team conversation -> the participant's devices
--     (collapsed per conversation);
--   * broadcast to a whole group (audience_roles) -> FCM topics hh-<role>-<language>, which
--     the app subscribes to; broadcast to individual people (broadcast_targets) -> their
--     devices.
-- Broadcasts get a title and a rich-text body (HTML from the dashboard editor, the same
-- limited format as lesson scripts); content keeps a plain-text copy for older app builds.
-- ============================================================================

-- 1. Devices -----------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.push_devices (
    token        TEXT PRIMARY KEY CHECK (char_length(token) BETWEEN 20 AND 4096),
    user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    platform     TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
    language     TEXT NOT NULL DEFAULT 'en'
                 CHECK (language IN ('en', 'es', 'vi', 'ko', 'zh-Hans', 'zh-Hant', 'fa', 'ar')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Updated by the app on every start: devices not seen for 60 days are removed.
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_push_devices_user ON public.push_devices (user_id);
ALTER TABLE public.push_devices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.push_devices FROM anon, authenticated;

-- The app: this phone now belongs to the signed-in account (also moves it from a previous one).
CREATE OR REPLACE FUNCTION public.register_push_device(p_token TEXT, p_platform TEXT, p_language TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_uid  UUID := auth.uid();
    v_lang TEXT := CASE WHEN p_language IN ('en', 'es', 'vi', 'ko', 'zh-Hans', 'zh-Hant', 'fa', 'ar')
                        THEN p_language ELSE 'en' END;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'not authenticated' USING ERRCODE = '28000';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.account_roles ar WHERE ar.user_id = v_uid AND ar.is_active) THEN
        RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
    END IF;
    INSERT INTO public.push_devices (token, user_id, platform, language)
    VALUES (btrim(p_token), v_uid, p_platform, v_lang)
    ON CONFLICT (token) DO UPDATE
        SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform,
            language = EXCLUDED.language, last_seen_at = now();
    -- At most 10 devices per account: drop the ones not seen for longest.
    DELETE FROM public.push_devices d
     WHERE d.user_id = v_uid
       AND d.token NOT IN (SELECT x.token FROM public.push_devices x WHERE x.user_id = v_uid
                           ORDER BY x.last_seen_at DESC LIMIT 10);
END;
$$;
REVOKE ALL ON FUNCTION public.register_push_device(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_push_device(TEXT, TEXT, TEXT) TO authenticated;

-- The app, before signing out: this phone no longer gets this account's notifications.
CREATE OR REPLACE FUNCTION public.unregister_push_device(p_token TEXT)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    DELETE FROM public.push_devices WHERE token = btrim(p_token) AND user_id = auth.uid();
$$;
REVOKE ALL ON FUNCTION public.unregister_push_device(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unregister_push_device(TEXT) TO authenticated;

-- 2. Outbox ------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.push_outbox (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('team_message', 'broadcast')),
    -- One person (all their devices) or one topic.
    user_id         UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    topic           TEXT CHECK (topic ~ '^[A-Za-z0-9_.~%-]{1,200}$'),
    -- Topic sends: the language of the text.
    language        TEXT,
    -- The conversation or the broadcast to open.
    ref_id          UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'sending', 'sent', 'skipped', 'failed', 'expired')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    claimed_at      TIMESTAMPTZ,
    sent_at         TIMESTAMPTZ,
    last_error      TEXT,
    CHECK ((user_id IS NULL) <> (topic IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_push_outbox_due ON public.push_outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_push_outbox_user_ref ON public.push_outbox (user_id, ref_id) WHERE status = 'pending';
ALTER TABLE public.push_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.push_outbox FROM anon, authenticated;

-- The research team wrote in a Care Team conversation: notify the participant (one waiting
-- notification per conversation is enough; the phone shows one per conversation anyway).
CREATE OR REPLACE FUNCTION public.chat_messages_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.sender_role <> 'team' OR NEW.user_id IS NULL THEN
        RETURN NULL;
    END IF;
    IF EXISTS (SELECT 1 FROM public.push_outbox o
                WHERE o.user_id = NEW.user_id AND o.ref_id = NEW.conversation_id AND o.status = 'pending') THEN
        RETURN NULL;
    END IF;
    INSERT INTO public.push_outbox (kind, user_id, ref_id)
    VALUES ('team_message', NEW.user_id, NEW.conversation_id);
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    -- The message is saved either way.
    RAISE WARNING 'push for chat message % failed: %', NEW.id, SQLERRM;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_chat_messages_push ON public.chat_messages;
CREATE TRIGGER trg_chat_messages_push
    AFTER INSERT ON public.chat_messages
    FOR EACH ROW EXECUTE FUNCTION public.chat_messages_push();

-- A broadcast to whole groups: one topic message per group and app language.
CREATE OR REPLACE FUNCTION public.broadcasts_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    INSERT INTO public.push_outbox (kind, topic, language, ref_id)
    SELECT 'broadcast', 'hh-' || r.role || '-' || l.lang, l.lang, NEW.id
      FROM unnest(coalesce(NEW.audience_roles, '{}')) AS r(role)
     CROSS JOIN unnest(ARRAY['en', 'es', 'vi', 'ko', 'zh-Hans', 'zh-Hant', 'fa', 'ar']) AS l(lang)
     WHERE r.role IN ('patient', 'staff', 'admin');
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'push for broadcast % failed: %', NEW.id, SQLERRM;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_broadcasts_push ON public.broadcasts;
CREATE TRIGGER trg_broadcasts_push
    AFTER INSERT ON public.broadcasts
    FOR EACH ROW EXECUTE FUNCTION public.broadcasts_push();

-- A broadcast to individual people: their devices.
CREATE OR REPLACE FUNCTION public.broadcast_targets_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    INSERT INTO public.push_outbox (kind, user_id, ref_id)
    VALUES ('broadcast', NEW.user_id, NEW.broadcast_id);
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'push for broadcast % failed: %', NEW.broadcast_id, SQLERRM;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_broadcast_targets_push ON public.broadcast_targets;
CREATE TRIGGER trg_broadcast_targets_push
    AFTER INSERT ON public.broadcast_targets
    FOR EACH ROW EXECUTE FUNCTION public.broadcast_targets_push();

-- New pushes go out right away (the cron job retries).
CREATE OR REPLACE FUNCTION public.push_outbox_kick()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM public.notification_kick();
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'notification_kick failed: %', SQLERRM;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_push_outbox_kick ON public.push_outbox;
CREATE TRIGGER trg_push_outbox_kick
    AFTER INSERT ON public.push_outbox
    FOR EACH STATEMENT EXECUTE FUNCTION public.push_outbox_kick();

-- The senders: emails/invitations -> staff-notifications, pushes -> push-notifications.
CREATE OR REPLACE FUNCTION public.notification_kick()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_url    TEXT;
    v_secret TEXT;
    v_mail   BOOLEAN;
    v_push   BOOLEAN;
BEGIN
    v_mail := EXISTS (SELECT 1 FROM public.notification_deliveries
                       WHERE status = 'pending' AND next_attempt_at <= now())
           OR EXISTS (SELECT 1 FROM public.account_invitations
                       WHERE status = 'pending' AND next_attempt_at <= now());
    v_push := EXISTS (SELECT 1 FROM public.push_outbox
                       WHERE status = 'pending' AND next_attempt_at <= now());
    IF NOT v_mail AND NOT v_push THEN
        RETURN;
    END IF;
    SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'project_url';
    SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'staff_notifications_secret';
    IF v_url IS NULL OR v_secret IS NULL THEN
        RETURN;
    END IF;
    IF v_mail THEN
        PERFORM net.http_post(
            url := v_url || '/functions/v1/staff-notifications',
            headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', v_secret),
            body := '{}'::jsonb, timeout_milliseconds := 30000);
    END IF;
    IF v_push THEN
        PERFORM net.http_post(
            url := v_url || '/functions/v1/push-notifications',
            headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', v_secret),
            body := '{}'::jsonb, timeout_milliseconds := 30000);
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.notification_kick() FROM PUBLIC, anon, authenticated;

-- Worker: claim due pushes; give up on ones older than a day; forget devices not seen for 60 days.
CREATE OR REPLACE FUNCTION public.push_claim(p_limit INTEGER DEFAULT 100)
RETURNS TABLE(id BIGINT, kind TEXT, user_id UUID, topic TEXT, language TEXT, ref_id UUID, attempts INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE public.push_outbox o
       SET status = 'expired', last_error = coalesce(o.last_error, 'not sent within 24 hours')
     WHERE o.status = 'pending' AND o.created_at < now() - interval '24 hours';
    UPDATE public.push_outbox o
       SET status = 'pending'
     WHERE o.status = 'sending' AND o.claimed_at < now() - interval '10 minutes';
    DELETE FROM public.push_devices d WHERE d.last_seen_at < now() - interval '60 days';

    RETURN QUERY
    WITH due AS (
        SELECT o.id
        FROM public.push_outbox o
        WHERE o.status = 'pending' AND o.next_attempt_at <= now()
        ORDER BY o.id
        LIMIT greatest(1, least(coalesce(p_limit, 100), 500))
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.push_outbox o
       SET status = 'sending', claimed_at = now(), attempts = o.attempts + 1
      FROM due
     WHERE o.id = due.id
    RETURNING o.id, o.kind, o.user_id, o.topic, o.language, o.ref_id, o.attempts;
END;
$$;
REVOKE ALL ON FUNCTION public.push_claim(INTEGER) FROM PUBLIC, anon, authenticated;

-- Worker: result of one push ('sent', 'skipped' = nobody to send to, 'retry', 'failed').
CREATE OR REPLACE FUNCTION public.push_mark(p_id BIGINT, p_result TEXT, p_error TEXT DEFAULT NULL)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE public.push_outbox o
       SET status = CASE
                        WHEN p_result IN ('sent', 'skipped', 'failed') THEN p_result
                        WHEN o.attempts >= 5 THEN 'failed'
                        ELSE 'pending'
                    END,
           sent_at = CASE WHEN p_result = 'sent' THEN now() ELSE o.sent_at END,
           last_error = CASE WHEN p_result = 'sent' THEN NULL ELSE left(p_error, 1000) END,
           next_attempt_at = CASE WHEN p_result = 'retry'
                                  THEN now() + (array[1, 5, 15, 60])[least(greatest(o.attempts, 1), 4)] * interval '1 minute'
                                  ELSE o.next_attempt_at END
     WHERE o.id = p_id AND o.status = 'sending';
$$;
REVOKE ALL ON FUNCTION public.push_mark(BIGINT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- 3. Rich broadcasts -----------------------------------------------------------------------------
ALTER TABLE public.broadcasts
    ADD COLUMN IF NOT EXISTS title     TEXT CHECK (title IS NULL OR char_length(title) BETWEEN 1 AND 150),
    ADD COLUMN IF NOT EXISTS body_html TEXT CHECK (body_html IS NULL OR char_length(body_html) <= 20000);
COMMENT ON COLUMN public.broadcasts.body_html IS
    'Rich text from the dashboard editor (same limited HTML as lesson scripts); content is its plain-text copy.';

-- Plain text of the editor's HTML (for older app builds and search).
CREATE OR REPLACE FUNCTION public.html_to_text(p_html TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT btrim(regexp_replace(regexp_replace(
        replace(replace(replace(replace(replace(replace(
            regexp_replace(
                regexp_replace(coalesce(p_html, ''), '<(br|/p|/li|/h[1-6])[^>]*>', E'\n', 'gi'),
                '<[^>]*>', '', 'g'),
            '&nbsp;', ' '), '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&#39;', ''''), '&amp;', '&'),
        E'[ \t]+', ' ', 'g'), E'\n\\s*\n(\\s*\n)+', E'\n\n', 'g'), E' \t\r\n');
$$;

-- Broadcast with a title and a rich-text body (the 2-argument version stays for older dashboards).
CREATE OR REPLACE FUNCTION public.staff_broadcast(p_user_ids uuid[], p_title text, p_body_html text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
    v_title TEXT := btrim(coalesce(p_title, ''));
    v_html  TEXT := btrim(coalesce(p_body_html, ''));
    v_text  TEXT := public.html_to_text(p_body_html);
    v_ids   UUID[];
    v_roles TEXT[];
    v_id    UUID;
BEGIN
    IF NOT public.is_active_staff() THEN
        RAISE EXCEPTION 'staff only' USING ERRCODE = '42501';
    END IF;
    IF char_length(v_title) < 1 OR char_length(v_title) > 150 THEN
        RAISE EXCEPTION 'title must be 1-150 characters' USING ERRCODE = '22023';
    END IF;
    IF char_length(v_text) < 1 OR char_length(v_text) > 5000 OR char_length(v_html) > 20000 THEN
        RAISE EXCEPTION 'message must be 1-5000 characters' USING ERRCODE = '22023';
    END IF;
    IF coalesce(array_length(p_user_ids, 1), 0) > 100000 THEN
        RAISE EXCEPTION 'too many recipients' USING ERRCODE = '22023';
    END IF;

    SELECT coalesce(array_agg(DISTINCT ar.user_id), '{}')
      INTO v_ids
      FROM public.account_roles ar
     WHERE ar.user_id = ANY (coalesce(p_user_ids, '{}')) AND ar.is_active = true;
    IF cardinality(v_ids) = 0 THEN
        RETURN 0;
    END IF;

    -- Whole groups (every active member selected) are stored as roles, the rest as targets.
    SELECT coalesce(array_agg(r.role), '{}')
      INTO v_roles
      FROM (SELECT DISTINCT ar.role FROM public.account_roles ar WHERE ar.user_id = ANY (v_ids)) r
     WHERE NOT EXISTS (
        SELECT 1 FROM public.account_roles ar
         WHERE ar.role = r.role AND ar.is_active = true AND NOT (ar.user_id = ANY (v_ids))
     );

    INSERT INTO public.broadcasts (sender_id, title, body_html, content, audience_roles, recipient_count)
    VALUES (auth.uid(), v_title, v_html, left(v_title || E'\n\n' || v_text, 5200), v_roles, cardinality(v_ids))
    RETURNING id INTO v_id;

    INSERT INTO public.broadcast_targets (broadcast_id, user_id)
    SELECT v_id, ar.user_id
      FROM public.account_roles ar
     WHERE ar.user_id = ANY (v_ids) AND NOT (ar.role = ANY (v_roles));

    RETURN cardinality(v_ids);
END;
$$;
REVOKE ALL ON FUNCTION public.staff_broadcast(uuid[], text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_broadcast(uuid[], text, text) TO authenticated;

-- Inbox rows now include the title and the rich-text body.
DROP FUNCTION IF EXISTS public.inbox_list(integer, timestamp with time zone);
CREATE FUNCTION public.inbox_list(p_limit integer DEFAULT 50, p_before timestamp with time zone DEFAULT NULL)
RETURNS TABLE(id uuid, content text, created_at timestamp with time zone, unread boolean, sender_name text,
              title text, body_html text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
    SELECT b.id, b.content, b.created_at,
           b.created_at > coalesce(rd.last_read_at, '-infinity'::TIMESTAMPTZ),
           coalesce(nullif(btrim(p.display_id), ''), nullif(btrim(p.full_name), '')),
           b.title, b.body_html
      FROM public.broadcasts b
      LEFT JOIN public.inbox_reads rd ON rd.user_id = auth.uid()
      LEFT JOIN public.profiles p ON p.id = b.sender_id
     WHERE public.broadcast_is_for_me(b.id, b.audience_roles, b.created_at)
       AND (p_before IS NULL OR b.created_at < p_before)
     ORDER BY b.created_at DESC
     LIMIT least(greatest(coalesce(p_limit, 50), 1), 200);
$$;
REVOKE ALL ON FUNCTION public.inbox_list(integer, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inbox_list(integer, timestamp with time zone) TO authenticated;

REVOKE ALL ON FUNCTION public.chat_messages_push() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.broadcasts_push() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.broadcast_targets_push() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.push_outbox_kick() FROM PUBLIC, anon, authenticated;
