-- ============================================================================
-- Account invitations (2026-11-29). Users > Add User can email an invitation instead of a
-- temporary password, through the same email provider (Brevo) and outbox as the research
-- team's notification emails:
--   * the dashboard creates the account (no password yet) and a pending invitation here;
--   * the Edge Function staff-notifications claims it, makes a one-time link token, keeps only
--     its SHA-256 hash and the expiry (7 days) here, and sends the email; failures are retried
--     after 1, 5, 15 and 60 minutes, then the invitation is marked failed;
--   * the person opens the link (dashboard /invite), sets a password, and the invitation is used
--     up (the dashboard server checks the hash and expiry and sets the password with the secret
--     key). A newer invitation, or a temporary password, replaces the older one.
-- Only the server roles use this table; staff see the latest status in staff_list_accounts.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.account_invitations (
    id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id             UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    email               TEXT NOT NULL,
    language            TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'es')),
    -- The dashboard address the link points to (set by the server); NULL = DASHBOARD_URL.
    link_base           TEXT CHECK (link_base IS NULL OR link_base ~ '^https?://[^/?#[:space:]]+$'),
    created_by          UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'accepted', 'revoked')),
    attempts            INTEGER NOT NULL DEFAULT 0,
    next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    claimed_at          TIMESTAMPTZ,
    sent_at             TIMESTAMPTZ,
    provider_message_id TEXT,
    last_error          TEXT,
    -- SHA-256 (hex) of the link token; the token itself is only in the email.
    token_hash          TEXT UNIQUE,
    expires_at          TIMESTAMPTZ,
    accepted_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_account_invitations_user ON public.account_invitations (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_account_invitations_due
    ON public.account_invitations (next_attempt_at) WHERE status = 'pending';
ALTER TABLE public.account_invitations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.account_invitations FROM anon, authenticated;

-- The sender is called when anything is due: notification emails or invitations.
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
    ) AND NOT EXISTS (
        SELECT 1 FROM public.account_invitations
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

-- A new invitation goes out right away (the cron job retries).
CREATE OR REPLACE FUNCTION public.account_invitations_kick()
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
REVOKE ALL ON FUNCTION public.account_invitations_kick() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_account_invitations_kick ON public.account_invitations;
CREATE TRIGGER trg_account_invitations_kick
    AFTER INSERT ON public.account_invitations
    FOR EACH STATEMENT EXECUTE FUNCTION public.account_invitations_kick();

-- Worker: claim due invitations (same rules as notification_claim).
CREATE OR REPLACE FUNCTION public.invitation_claim(p_limit INTEGER DEFAULT 50)
RETURNS TABLE(id BIGINT, user_id UUID, email TEXT, language TEXT, link_base TEXT, role TEXT, attempts INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Not sent within 7 days (e.g. no email provider): give up; staff can send a new one.
    UPDATE public.account_invitations i
       SET status = 'failed', last_error = coalesce(i.last_error, 'not sent within 7 days')
     WHERE i.status = 'pending' AND i.created_at < now() - interval '7 days';
    -- A worker that died mid-send: try again (with a new token).
    UPDATE public.account_invitations i
       SET status = 'pending', token_hash = NULL, expires_at = NULL
     WHERE i.status = 'sending' AND i.claimed_at < now() - interval '10 minutes';

    RETURN QUERY
    WITH due AS (
        SELECT i.id
        FROM public.account_invitations i
        WHERE i.status = 'pending' AND i.next_attempt_at <= now()
        ORDER BY i.id
        LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.account_invitations i
       SET status = 'sending', claimed_at = now(), attempts = i.attempts + 1
      FROM due
     WHERE i.id = due.id
    RETURNING i.id, i.user_id, i.email, i.language, i.link_base,
              (SELECT ar.role FROM public.account_roles ar WHERE ar.user_id = i.user_id), i.attempts;
END;
$$;
REVOKE ALL ON FUNCTION public.invitation_claim(INTEGER) FROM PUBLIC, anon, authenticated;

-- Worker: the token hash for the email about to be sent; returns when the link expires.
CREATE OR REPLACE FUNCTION public.invitation_prepare(p_id BIGINT, p_token_hash TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE public.account_invitations i
       SET token_hash = p_token_hash, expires_at = now() + interval '7 days'
     WHERE i.id = p_id AND i.status = 'sending'
    RETURNING i.expires_at;
$$;
REVOKE ALL ON FUNCTION public.invitation_prepare(BIGINT, TEXT) FROM PUBLIC, anon, authenticated;

-- Worker: result of one invitation email. A failed one gets no usable link.
CREATE OR REPLACE FUNCTION public.invitation_mark(
    p_id BIGINT, p_ok BOOLEAN, p_error TEXT DEFAULT NULL, p_provider_id TEXT DEFAULT NULL
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE public.account_invitations i
       SET status = CASE WHEN p_ok THEN 'sent' WHEN i.attempts >= 5 THEN 'failed' ELSE 'pending' END,
           sent_at = CASE WHEN p_ok THEN now() ELSE i.sent_at END,
           provider_message_id = CASE WHEN p_ok THEN p_provider_id ELSE i.provider_message_id END,
           last_error = CASE WHEN p_ok THEN NULL ELSE left(coalesce(p_error, 'unknown error'), 1000) END,
           token_hash = CASE WHEN p_ok THEN i.token_hash ELSE NULL END,
           expires_at = CASE WHEN p_ok THEN i.expires_at ELSE NULL END,
           next_attempt_at = CASE WHEN p_ok THEN i.next_attempt_at
                                  ELSE now() + (array[1, 5, 15, 60])[least(greatest(i.attempts, 1), 4)] * interval '1 minute' END
     WHERE i.id = p_id AND i.status = 'sending';
$$;
REVOKE ALL ON FUNCTION public.invitation_mark(BIGINT, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- Users list: the latest invitation of each account ('expired' = sent, link no longer valid).
DROP FUNCTION IF EXISTS public.staff_list_accounts();
CREATE FUNCTION public.staff_list_accounts()
RETURNS TABLE(user_id uuid, username text, full_name text, display_id text, email text, phone text, role text,
              is_active boolean, must_change_password boolean, created_at timestamp with time zone,
              last_sign_in_at timestamp with time zone, last_active_at timestamp with time zone,
              lessons_opened integer, lessons_completed integer, alerts_sent integer, open_alerts integer,
              invitation_status text, invitation_at timestamp with time zone)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
    IF NOT public.is_active_staff() THEN
        RAISE EXCEPTION 'staff only' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    WITH lp AS (
        SELECT p.user_id AS uid,
               count(*)::int AS opened,
               (count(*) FILTER (WHERE p.status = 'completed'))::int AS done,
               max(p.last_activity_at) AS last_at
        FROM public.lesson_progress p
        GROUP BY p.user_id
    ),
    al AS (
        SELECT a.patient_id AS uid,
               count(*)::int AS sent,
               (count(*) FILTER (WHERE a.status IN ('NEW', 'ACK')))::int AS open_n,
               max(a.created_at) AS last_at
        FROM public.assistance_requests a
        GROUP BY a.patient_id
    ),
    cm AS (
        SELECT m.sender_id AS uid, max(m.created_at) AS last_at
        FROM public.chat_messages m
        WHERE m.sender_id IS NOT NULL
        GROUP BY m.sender_id
    )
    SELECT
        pr.id, pr.username, pr.full_name, pr.display_id, u.email::text, pr.phone,
        ar.role, ar.is_active, ar.must_change_password,
        pr.created_at, u.last_sign_in_at,
        nullif(greatest(
            coalesce(lp.last_at, '-infinity'::timestamptz),
            coalesce(al.last_at, '-infinity'::timestamptz),
            coalesce(cm.last_at, '-infinity'::timestamptz),
            coalesce(u.last_sign_in_at, '-infinity'::timestamptz)
        ), '-infinity'::timestamptz),
        coalesce(lp.opened, 0), coalesce(lp.done, 0),
        coalesce(al.sent, 0), coalesce(al.open_n, 0),
        CASE
            WHEN inv.status IS NULL OR inv.status = 'revoked' THEN NULL
            WHEN inv.status = 'sending' THEN 'pending'
            WHEN inv.status = 'sent' AND inv.expires_at < now() THEN 'expired'
            ELSE inv.status
        END,
        coalesce(inv.sent_at, inv.created_at)
    FROM public.profiles pr
    JOIN public.account_roles ar ON ar.user_id = pr.id
    LEFT JOIN auth.users u ON u.id = pr.id
    LEFT JOIN lp ON lp.uid = pr.id
    LEFT JOIN al ON al.uid = pr.id
    LEFT JOIN cm ON cm.uid = pr.id
    LEFT JOIN LATERAL (
        SELECT i.status, i.expires_at, i.sent_at, i.created_at
        FROM public.account_invitations i
        WHERE i.user_id = pr.id
        ORDER BY i.id DESC
        LIMIT 1
    ) inv ON true
    ORDER BY pr.created_at DESC;
END;
$$;
REVOKE ALL ON FUNCTION public.staff_list_accounts() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_list_accounts() TO authenticated;
