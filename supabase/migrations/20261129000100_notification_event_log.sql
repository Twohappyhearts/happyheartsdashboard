-- ============================================================================
-- Settings › Email notifications (Admin): the log by event (2026-11-29).
-- One row per notification event: what happened, about which participant, where to open it
-- in the dashboard, and how its emails went (counts by status). The emails of one event
-- (recipient, address, status, attempts, error) load on demand.
-- staff_notification_log (one row per email) stays for dashboard builds that still call it.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.staff_notification_events(p_limit integer DEFAULT 20, p_before_id bigint DEFAULT NULL)
RETURNS TABLE(id bigint, kind text, created_at timestamptz, ref_id uuid, patient_id uuid,
              patient_name text, patient_username text,
              total integer, sent integer, waiting integer, failed integer, expired integer,
              last_sent_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.is_active_admin() THEN
        RAISE EXCEPTION 'admins only' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
    SELECT e.id,
           e.kind,
           e.created_at,
           e.ref_id,
           e.patient_id,
           nullif(btrim(p.full_name), ''),
           p.username,
           count(d.id)::integer,
           (count(d.id) FILTER (WHERE d.status = 'sent'))::integer,
           (count(d.id) FILTER (WHERE d.status IN ('pending', 'sending')))::integer,
           (count(d.id) FILTER (WHERE d.status = 'failed'))::integer,
           (count(d.id) FILTER (WHERE d.status = 'expired'))::integer,
           max(d.sent_at)
      FROM public.notification_events e
      LEFT JOIN public.profiles p ON p.id = e.patient_id
      LEFT JOIN public.notification_deliveries d ON d.event_id = e.id
     WHERE p_before_id IS NULL OR e.id < p_before_id
     GROUP BY e.id, p.full_name, p.username
     ORDER BY e.id DESC
     LIMIT least(greatest(coalesce(p_limit, 20), 1), 100);
END;
$$;
REVOKE ALL ON FUNCTION public.staff_notification_events(integer, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_notification_events(integer, bigint) TO authenticated;

-- The emails of one event: problems first.
CREATE OR REPLACE FUNCTION public.staff_notification_deliveries(p_event_id bigint)
RETURNS TABLE(id bigint, email text, recipient_name text, recipient_username text, recipient_role text,
              status text, attempts integer, created_at timestamptz, sent_at timestamptz,
              next_attempt_at timestamptz, last_error text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.is_active_admin() THEN
        RAISE EXCEPTION 'admins only' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
    SELECT d.id,
           d.email,
           nullif(btrim(p.full_name), ''),
           p.username,
           ar.role,
           d.status,
           d.attempts,
           d.created_at,
           d.sent_at,
           d.next_attempt_at,
           d.last_error
      FROM public.notification_deliveries d
      LEFT JOIN public.profiles p ON p.id = d.user_id
      LEFT JOIN public.account_roles ar ON ar.user_id = d.user_id
     WHERE d.event_id = p_event_id
     ORDER BY CASE d.status WHEN 'failed' THEN 0 WHEN 'expired' THEN 1 WHEN 'pending' THEN 2
                            WHEN 'sending' THEN 2 ELSE 3 END,
              d.email;
END;
$$;
REVOKE ALL ON FUNCTION public.staff_notification_deliveries(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_notification_deliveries(bigint) TO authenticated;
