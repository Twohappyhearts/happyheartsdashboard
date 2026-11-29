-- Hardening after the security advisor run (2026-11-28).

-- Trigger functions are not an API: nobody calls them directly.
REVOKE ALL ON FUNCTION public.agent_answer_ratings_alert_low() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.agent_messages_alert_emergency() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistance_requests_notify_staff() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.chat_messages_notify_staff() FROM PUBLIC, anon, authenticated;

-- Fixed search_path for the data assistant's hiding rules.
ALTER FUNCTION agent_private.table_hidden(name) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION agent_private.column_hidden(name, name, name) SET search_path = pg_catalog, pg_temp;
