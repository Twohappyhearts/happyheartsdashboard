// Edge Function: push-notifications
//
// Sends app push notifications from the outbox (public.push_outbox, migration
// 20261130000100_push_notifications_rich_broadcasts.sql) through Firebase Cloud Messaging
// (HTTP v1 API). The database calls it through pg_net right after a new notification and every
// minute (pg_cron), with the shared secret from Vault in the x-notify-secret header.
//
// Notifications carry NO message text or participant information: only a generic line in the
// person's app language and the id of what to open (a Care Team conversation or a broadcast).
//   * one person -> each of their registered devices (public.push_devices); tokens FCM reports
//     as gone are deleted;
//   * one topic (hh-<role>-<language>) -> a single FCM topic message.
//
// Configuration (Edge Function secret):
//   FIREBASE_SERVICE_ACCOUNT   the service account JSON from Firebase (Project settings ->
//                              Service accounts -> Generate new private key), raw or base64.
// POST {"check": true} (with the secret) tests the key and FCM without sending anything.
// Without it nothing is sent: due notifications are skipped (sending them hours later, once the
// secret is set, would only confuse people).

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import postgres from 'https://deno.land/x/postgresjs@v3.4.5/mod.js';

type Kind = 'team_message' | 'broadcast';
type Lang = 'en' | 'es' | 'vi' | 'ko' | 'zh-Hans' | 'zh-Hant' | 'fa' | 'ar';

interface Push {
  id: string;
  kind: Kind;
  user_id: string | null;
  topic: string | null;
  language: string | null;
  ref_id: string;
  attempts: number;
}

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** What happened to one FCM request. */
type Outcome = 'ok' | 'gone' | 'retry' | 'fail';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 2, prepare: false });

const TITLE = 'Happy Hearts';
const CHECK_REF = '00000000-0000-0000-0000-000000000000';

const TEXT: Record<Kind, Record<Lang, string>> = {
  team_message: {
    en: 'You have a new message from the research team.',
    es: 'Tiene un mensaje nuevo del equipo de investigación.',
    vi: 'Bạn có tin nhắn mới từ nhóm nghiên cứu.',
    ko: '연구팀에서 새 메시지가 도착했습니다.',
    'zh-Hans': '您收到一条来自研究团队的新消息。',
    'zh-Hant': '您收到一則來自研究團隊的新訊息。',
    fa: 'یک پیام جدید از تیم پژوهش دارید.',
    ar: 'لديك رسالة جديدة من فريق البحث.',
  },
  broadcast: {
    en: 'You have a new announcement from Happy Hearts.',
    es: 'Tiene un anuncio nuevo de Happy Hearts.',
    vi: 'Bạn có thông báo mới từ Happy Hearts.',
    ko: 'Happy Hearts에서 새 공지가 도착했습니다.',
    'zh-Hans': '您收到一条 Happy Hearts 的新通知。',
    'zh-Hant': '您收到一則 Happy Hearts 的新通知。',
    fa: 'یک اطلاعیه جدید از Happy Hearts دارید.',
    ar: 'لديك إعلان جديد من Happy Hearts.',
  },
};

function text(kind: Kind, lang: string | null): string {
  return TEXT[kind][(lang ?? 'en') as Lang] ?? TEXT[kind].en;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// ---- Service account and OAuth token --------------------------------------------------------

/** null = not configured; throws when the secret is set but unusable. */
function serviceAccount(): ServiceAccount | null {
  const raw = (Deno.env.get('FIREBASE_SERVICE_ACCOUNT') ?? '').trim();
  if (!raw) return null;
  let parsed: ServiceAccount;
  try {
    parsed = JSON.parse(raw.startsWith('{') ? raw : new TextDecoder().decode(base64ToBytes(raw)));
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON (or base64 of it)');
  }
  if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT needs project_id, client_email and private_key');
  }
  return parsed;
}

function base64ToBytes(b64: string) {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, ''));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function base64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let cachedToken: { value: string; expiresAt: number; account: string } | null = null;
let tokenRequest: Promise<string> | null = null;

/** A Google OAuth access token for FCM (cached until shortly before it expires; one request at a time). */
function accessToken(sa: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.account === sa.client_email && cachedToken.expiresAt - 60 > now) {
    return Promise.resolve(cachedToken.value);
  }
  tokenRequest ??= requestToken(sa, now).finally(() => { tokenRequest = null; });
  return tokenRequest;
}

async function requestToken(sa: ServiceAccount, now: number): Promise<string> {
  const pem = sa.private_key.replace(/\\n/g, '\n');
  const der = base64ToBytes(pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, ''));
  const key = await crypto.subtle.importKey(
    'pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  }))}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${base64url(signature)}`,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`Google OAuth ${res.status}: ${body.error_description ?? body.error ?? 'no token'}`);
  }
  cachedToken = { value: body.access_token, expiresAt: now + Number(body.expires_in ?? 3600), account: sa.client_email };
  return cachedToken.value;
}

// ---- FCM ------------------------------------------------------------------------------------

function message(target: { token: string } | { topic: string }, kind: Kind, refId: string, lang: string | null) {
  return {
    message: {
      ...target,
      notification: { title: TITLE, body: text(kind, lang) },
      // Read by the app to open the right screen.
      data: { type: kind, ref_id: refId },
      // One notification per conversation / broadcast on the phone (a newer one replaces it).
      android: { priority: 'high', notification: { tag: refId } },
      apns: {
        headers: { 'apns-collapse-id': refId, 'apns-priority': '10', 'apns-push-type': 'alert' },
        payload: { aps: { sound: 'default' } },
      },
    },
  };
}

async function fcmSend(sa: ServiceAccount, payload: unknown): Promise<{ outcome: Outcome; error?: string }> {
  let res: Response;
  try {
    res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await accessToken(sa)}` },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    return { outcome: 'retry', error: e instanceof Error ? e.message : String(e) };
  }
  if (res.ok) return { outcome: 'ok' };

  const body = await res.json().catch(() => ({}));
  const err = body?.error ?? {};
  const fcmCode: string = (err.details ?? []).find((d: { errorCode?: string }) => d?.errorCode)?.errorCode ?? '';
  const error = `FCM ${res.status} ${fcmCode || err.status || ''}: ${err.message ?? ''}`.trim();

  // The app was uninstalled, the token expired, or it belongs to another Firebase project.
  if (fcmCode === 'UNREGISTERED' || fcmCode === 'SENDER_ID_MISMATCH') return { outcome: 'gone', error };
  if (res.status === 400 && /registration token/i.test(String(err.message ?? ''))) return { outcome: 'gone', error };
  if (res.status === 401) {
    cachedToken = null; // our OAuth token, or the APNs key in Firebase (THIRD_PARTY_AUTH_ERROR)
    return { outcome: 'retry', error };
  }
  if (res.status === 429 || res.status >= 500) return { outcome: 'retry', error };
  return { outcome: 'fail', error };
}

// ---- Delivery -------------------------------------------------------------------------------

/** All of one person's devices: 'sent' if any got it, 'skipped' if there was nobody to send to. */
async function sendToUser(sa: ServiceAccount, p: Push): Promise<{ result: string; error?: string }> {
  const [ok] = await sql<{ active: boolean; exists: boolean }[]>`
    select exists (select 1 from public.account_roles where user_id = ${p.user_id} and is_active) as active,
           (${p.kind} <> 'broadcast' or exists (select 1 from public.broadcasts where id = ${p.ref_id})) as exists`;
  if (!ok?.active) return { result: 'skipped', error: 'account not active' };
  if (!ok?.exists) return { result: 'skipped', error: 'broadcast no longer exists' };

  const devices = await sql<{ token: string; language: string }[]>`
    select token, language from public.push_devices where user_id = ${p.user_id}`;
  if (devices.length === 0) return { result: 'skipped', error: 'no registered devices' };

  const outcomes = await Promise.all(devices.map(async (d) => {
    const r = await fcmSend(sa, message({ token: d.token }, p.kind, p.ref_id, d.language));
    if (r.outcome === 'gone') await sql`delete from public.push_devices where token = ${d.token}`;
    return r;
  }));
  const errors = outcomes.filter((o) => o.error).map((o) => o.error!);
  if (outcomes.some((o) => o.outcome === 'ok')) return { result: 'sent' };
  if (outcomes.some((o) => o.outcome === 'retry')) return { result: 'retry', error: errors.join('; ') };
  if (outcomes.every((o) => o.outcome === 'gone')) return { result: 'skipped', error: 'all devices unregistered' };
  return { result: 'failed', error: errors.join('; ') };
}

async function sendToTopic(sa: ServiceAccount, p: Push): Promise<{ result: string; error?: string }> {
  const [b] = await sql<{ exists: boolean }[]>`
    select exists (select 1 from public.broadcasts where id = ${p.ref_id}) as exists`;
  if (!b?.exists) return { result: 'skipped', error: 'broadcast no longer exists' };
  const r = await fcmSend(sa, message({ topic: p.topic! }, p.kind, p.ref_id, p.language));
  if (r.outcome === 'ok') return { result: 'sent' };
  if (r.outcome === 'retry') return { result: 'retry', error: r.error };
  return { result: 'failed', error: r.error };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const secret = req.headers.get('x-notify-secret') ?? '';
  const [auth] = await sql<{ ok: boolean }[]>`
    select exists (
      select 1 from vault.decrypted_secrets
      where name = 'staff_notifications_secret' and decrypted_secret = ${secret}
    ) as ok`;
  if (!secret || !auth?.ok) return json({ error: 'forbidden' }, 403);

  let sa: ServiceAccount | null;
  try {
    sa = serviceAccount();
  } catch (e) {
    // Misconfigured: keep the notifications (they expire after 24 hours) and say why in the logs.
    const message = e instanceof Error ? e.message : String(e);
    console.error('push-notifications:', message);
    return json({ configured: false, error: message }, 500);
  }
  if (!sa) {
    const skipped = await sql`
      update public.push_outbox
         set status = 'skipped', last_error = 'FIREBASE_SERVICE_ACCOUNT not set'
       where status = 'pending'`;
    return json({ configured: false, skipped: skipped.count });
  }

  // Health check: Google sign-in with the service account and an FCM request that is validated
  // but not delivered (validate_only).
  const body = await req.json().catch(() => ({}));
  if (body?.check === true) {
    const r = await fcmSend(sa, { validate_only: true, ...message({ topic: 'hh-check' }, 'broadcast', CHECK_REF, 'en') });
    return json({ configured: true, project: sa.project_id, fcm: r.outcome, error: r.error ?? null });
  }

  const due = await sql<Push[]>`select * from public.push_claim(200)`;
  const counts: Record<string, number> = { sent: 0, skipped: 0, retry: 0, failed: 0 };
  for (const p of due) {
    let r: { result: string; error?: string };
    try {
      r = p.user_id ? await sendToUser(sa, p) : await sendToTopic(sa, p);
    } catch (e) {
      r = { result: 'retry', error: e instanceof Error ? e.message : String(e) };
    }
    if (r.result !== 'sent' && r.result !== 'skipped') console.error('push-notifications:', p.id, r.result, r.error);
    await sql`select public.push_mark(${p.id}, ${r.result}, ${r.error ?? null})`;
    counts[r.result] = (counts[r.result] ?? 0) + 1;
  }
  return json({ configured: true, claimed: due.length, ...counts });
});
