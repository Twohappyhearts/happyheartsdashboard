// Edge Function: staff-notifications
//
// Sends the research team's notification emails from the outbox
// (public.notification_deliveries, migration 20261127000100_staff_notifications_ai_alerts.sql).
// The database calls it through pg_net right after a new event and every minute (pg_cron), with
// the shared secret from Vault in the x-notify-secret header.
//
// One email per address per run: a digest of everything due for it (new participant messages,
// assistance requests, AI safety alerts, low AI ratings). Emails contain NO participant
// information: only counts and links to the dashboard, where staff sign in to see details.
//
// It also sends account invitations (public.account_invitations, migration
// 20261129000200_account_invitations.sql): a one-time link to set a password, made at send time;
// only the token's SHA-256 hash is stored.
//
// Configuration (Edge Function secrets):
//   EMAIL_PROVIDER  resend | brevo           (HTTPS APIs; SMTP ports are blocked on the hosts)
//   EMAIL_API_KEY   the provider's API key
//   EMAIL_FROM      "Happy Hearts <alerts@your-domain>"   (an address the provider verified)
//   DASHBOARD_URL   https://happyheartsdash-production.up.railway.app   (optional)
// Without them nothing is claimed: deliveries wait (and expire after 24 hours).

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import postgres from 'https://deno.land/x/postgresjs@v3.4.5/mod.js';

type Kind = 'patient_message' | 'assistance' | 'ai_emergency' | 'ai_low_rating';

interface Delivery {
  delivery_id: string;
  email: string;
  kind: Kind;
  ref_id: string;
  created_at: string;
}

interface Email {
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
}

interface Invitation {
  id: string;
  user_id: string;
  email: string;
  language: 'en' | 'es';
  link_base: string | null;
  role: string | null;
  attempts: number;
}

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 2, prepare: false });

const PROVIDER = (Deno.env.get('EMAIL_PROVIDER') ?? '').trim().toLowerCase();
const API_KEY = (Deno.env.get('EMAIL_API_KEY') ?? '').trim();
const FROM = (Deno.env.get('EMAIL_FROM') ?? '').trim();
const DASHBOARD_URL = (Deno.env.get('DASHBOARD_URL') ?? 'https://happyheartsdash-production.up.railway.app').replace(/\/+$/, '');

/** In digest order. */
const KINDS: Kind[] = ['ai_emergency', 'assistance', 'patient_message', 'ai_low_rating'];

const COPY: Record<Kind, { one: string; many: (n: number) => string; path: string; link: string }> = {
  ai_emergency: {
    one: 'An AI answer told a participant to call 911 or 988',
    many: (n) => `${n} AI answers told a participant to call 911 or 988`,
    path: '/alerts?type=ai_emergency',
    link: 'Review AI safety alerts',
  },
  assistance: {
    one: 'A participant asked for assistance',
    many: (n) => `${n} new assistance requests`,
    path: '/alerts?type=assistance',
    link: 'Open assistance requests',
  },
  patient_message: {
    one: 'A participant sent a message to the research team',
    many: (n) => `New messages in ${n} participant conversations`,
    path: '/messages',
    link: 'Open Messages',
  },
  ai_low_rating: {
    one: 'A participant rated an AI answer Low or Very Low',
    many: (n) => `${n} AI answers were rated Low or Very Low`,
    path: '/alerts?type=ai_low_rating',
    link: 'Review low AI ratings',
  },
};

const SUBJECT: Record<Kind, string> = {
  ai_emergency: 'AI safety alert',
  assistance: 'New assistance request',
  patient_message: 'New participant message',
  ai_low_rating: 'Low AI rating',
};

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function buildEmail(to: string, items: Delivery[]): Promise<Email> {
  const counts = new Map<Kind, number>();
  for (const it of items) counts.set(it.kind, (counts.get(it.kind) ?? 0) + 1);
  const kinds = KINDS.filter((k) => counts.has(k));
  const total = items.length;
  const subject =
    kinds.length === 1 && total === 1
      ? `Happy Hearts: ${SUBJECT[kinds[0]]}`
      : kinds.length === 1
        ? `Happy Hearts: ${SUBJECT[kinds[0]]} (${total})`
        : `Happy Hearts: ${total} new notifications`;

  const lines = kinds.map((k) => {
    const n = counts.get(k)!;
    return { text: n === 1 ? COPY[k].one : COPY[k].many(n), url: `${DASHBOARD_URL}${COPY[k].path}`, link: COPY[k].link, urgent: k === 'ai_emergency' };
  });
  const settingsUrl = `${DASHBOARD_URL}/settings`;

  const text = [
    'New activity in the Happy Hearts dashboard:',
    '',
    ...lines.map((l) => `- ${l.text}\n  ${l.link}: ${l.url}`),
    '',
    'Sign in to the dashboard to see the details. For privacy, this email does not include participant information.',
    '',
    `You receive these emails as a member of the Happy Hearts research team. Choose which ones you get in Settings: ${settingsUrl}`,
  ].join('\n');

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px">
<tr><td style="padding:24px 28px 8px">
<p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280">Happy Hearts</p>
<h1 style="margin:0 0 16px;font-size:18px;font-weight:600">New activity in the dashboard</h1>
${lines
  .map(
    (l) => `<div style="margin:0 0 14px;padding:12px 14px;border-radius:8px;background:${l.urgent ? '#fef2f2' : '#f9fafb'};border:1px solid ${l.urgent ? '#fecaca' : '#e5e7eb'}">
<p style="margin:0 0 6px;font-size:14px">${escapeHtml(l.text)}</p>
<a href="${escapeHtml(l.url)}" style="font-size:13px;font-weight:600;color:#c2410c;text-decoration:none">${escapeHtml(l.link)} &rarr;</a>
</div>`,
  )
  .join('\n')}
<p style="margin:8px 0 0;font-size:13px;color:#4b5563">Sign in to the dashboard to see the details. For privacy, this email does not include participant information.</p>
</td></tr>
<tr><td style="padding:16px 28px 24px;border-top:1px solid #f3f4f6">
<p style="margin:0;font-size:12px;color:#9ca3af">You receive these emails as a member of the Happy Hearts research team. <a href="${escapeHtml(settingsUrl)}" style="color:#6b7280">Choose which ones you get</a>.</p>
</td></tr>
</table>
</body></html>`;

  const ids = items.map((i) => i.delivery_id).sort().join(',');
  return { to, subject, html, text, idempotencyKey: `hh-notify-${await sha256(`${to}|${ids}`)}` };
}

const INVITE_COPY = {
  en: {
    subject: 'Set up your Happy Hearts account',
    heading: 'Welcome to Happy Hearts',
    intro: 'The Happy Hearts research team created an account for you. Set your password to get started.',
    button: 'Set my password',
    nextPatient: 'Then sign in to the Happy Hearts app with this email address.',
    nextStaff: 'Then sign in to the Happy Hearts dashboard with this email address.',
    expires: (date: string) => `This link works once and expires on ${date}.`,
    fallback: "If the button doesn't work, copy this link into your browser:",
    ignore: "If you weren't expecting this email, you can ignore it.",
    locale: 'en-US',
  },
  es: {
    subject: 'Configure su cuenta de Happy Hearts',
    heading: 'Bienvenido a Happy Hearts',
    intro: 'El equipo de investigación de Happy Hearts creó una cuenta para usted. Cree su contraseña para empezar.',
    button: 'Crear mi contraseña',
    nextPatient: 'Después, inicie sesión en la aplicación Happy Hearts con este correo electrónico.',
    nextStaff: 'Después, inicie sesión en el panel de Happy Hearts con este correo electrónico.',
    expires: (date: string) => `Este enlace funciona una sola vez y vence el ${date}.`,
    fallback: 'Si el botón no funciona, copie este enlace en su navegador:',
    ignore: 'Si no esperaba este correo, puede ignorarlo.',
    locale: 'es-US',
  },
};

function buildInvitation(inv: Invitation, link: string, expiresAt: Date): Email {
  const c = INVITE_COPY[inv.language === 'es' ? 'es' : 'en'];
  const date = expiresAt.toLocaleDateString(c.locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'America/Los_Angeles',
  });
  const next = inv.role === 'patient' ? c.nextPatient : c.nextStaff;
  const text = [c.heading, '', c.intro, '', `${c.button}: ${link}`, '', next, c.expires(date), '', c.ignore].join('\n');
  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px">
<tr><td style="padding:24px 28px 8px">
<p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280">Happy Hearts</p>
<h1 style="margin:0 0 12px;font-size:18px;font-weight:600">${escapeHtml(c.heading)}</h1>
<p style="margin:0 0 20px;font-size:14px;line-height:1.5">${escapeHtml(c.intro)}</p>
<p style="margin:0 0 20px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:11px 20px;border-radius:8px;background:#c2410c;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none">${escapeHtml(c.button)}</a></p>
<p style="margin:0 0 6px;font-size:13px;color:#4b5563">${escapeHtml(next)}</p>
<p style="margin:0 0 16px;font-size:13px;color:#4b5563">${escapeHtml(c.expires(date))}</p>
<p style="margin:0 0 4px;font-size:12px;color:#6b7280">${escapeHtml(c.fallback)}</p>
<p style="margin:0;font-size:12px;word-break:break-all"><a href="${escapeHtml(link)}" style="color:#c2410c">${escapeHtml(link)}</a></p>
</td></tr>
<tr><td style="padding:16px 28px 24px;border-top:1px solid #f3f4f6">
<p style="margin:0;font-size:12px;color:#9ca3af">${escapeHtml(c.ignore)}</p>
</td></tr>
</table>
</body></html>`;
  return { to: inv.email, subject: c.subject, html, text, idempotencyKey: `hh-invite-${inv.id}-${inv.attempts}` };
}

/** 32 random bytes, URL-safe base64 (the link token). */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** "Name <address>" -> parts (Brevo wants them separately). */
function parseFrom(from: string): { name?: string; email: string } {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(from);
  return m ? { name: m[1] || undefined, email: m[2].trim() } : { email: from };
}

async function send(email: Email): Promise<string | null> {
  let res: Response;
  if (PROVIDER === 'resend') {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': email.idempotencyKey,
      },
      body: JSON.stringify({ from: FROM, to: [email.to], subject: email.subject, html: email.html, text: email.text }),
    });
  } else if (PROVIDER === 'brevo') {
    res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sender: parseFrom(FROM),
        to: [{ email: email.to }],
        subject: email.subject,
        htmlContent: email.html,
        textContent: email.text,
      }),
    });
  } else {
    throw new Error(`unknown EMAIL_PROVIDER "${PROVIDER}"`);
  }
  const body = await res.text();
  if (!res.ok) throw new Error(`${PROVIDER} ${res.status}: ${body.slice(0, 500)}`);
  try {
    const json = JSON.parse(body) as { id?: string; messageId?: string };
    return json.id ?? json.messageId ?? null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const secret = req.headers.get('x-notify-secret') ?? '';
  const [auth] = await sql<{ ok: boolean }[]>`
    select exists (
      select 1 from vault.decrypted_secrets
      where name = 'staff_notifications_secret' and decrypted_secret = ${secret}
    ) as ok`;
  if (!secret || !auth?.ok) return json({ error: 'forbidden' }, 403);

  if (!['resend', 'brevo'].includes(PROVIDER) || !API_KEY || !FROM) {
    // Leave the deliveries pending: they go out once the provider is configured. Old ones expire,
    // so the database stops calling this every minute.
    await sql`
      update public.notification_deliveries
         set status = 'expired', last_error = coalesce(last_error, 'not sent within 24 hours')
       where status = 'pending' and created_at < now() - interval '24 hours'`;
    await sql`
      update public.account_invitations
         set status = 'failed', last_error = coalesce(last_error, 'not sent within 7 days')
       where status = 'pending' and created_at < now() - interval '7 days'`;
    return json({ configured: false });
  }

  const due = await sql<Delivery[]>`select * from public.notification_claim(200)`;
  const byAddress = new Map<string, Delivery[]>();
  for (const d of due) {
    const list = byAddress.get(d.email) ?? [];
    list.push(d);
    byAddress.set(d.email, list);
  }

  let sent = 0;
  let failed = 0;
  for (const [address, items] of byAddress) {
    const ids = items.map((i) => Number(i.delivery_id));
    try {
      const providerId = await send(await buildEmail(address, items));
      await sql`select public.notification_mark(${sql.array(ids)}::bigint[], true, null, ${providerId})`;
      sent++;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error('staff-notifications: send failed', address.replace(/(^.).*(@.*$)/, '$1***$2'), message);
      await sql`select public.notification_mark(${sql.array(ids)}::bigint[], false, ${message}, null)`;
      failed++;
    }
    // Stay under the providers' per-second limits (Resend: 2 requests per second).
    if (byAddress.size > 1) await sleep(600);
  }

  // Account invitations: a new one-time link for each email (only its hash is stored).
  const invites = await sql<Invitation[]>`select * from public.invitation_claim(50)`;
  let invited = 0;
  let inviteFailed = 0;
  for (const inv of invites) {
    try {
      const token = newToken();
      const [row] = await sql<{ expires_at: string | null }[]>`
        select public.invitation_prepare(${inv.id}, ${await sha256(token)}) as expires_at`;
      if (!row?.expires_at) continue; // replaced or cancelled meanwhile
      const base = (inv.link_base ?? DASHBOARD_URL).replace(/\/+$/, '');
      const providerId = await send(buildInvitation(inv, `${base}/invite#t=${token}`, new Date(row.expires_at)));
      await sql`select public.invitation_mark(${inv.id}, true, null, ${providerId})`;
      invited++;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error('staff-notifications: invitation failed', inv.id, message);
      await sql`select public.invitation_mark(${inv.id}, false, ${message}, null)`;
      inviteFailed++;
    }
    if (invites.length > 1) await sleep(600);
  }

  return json({ configured: true, deliveries: due.length, emails: sent, failed, invitations: invited, invitationsFailed: inviteFailed });
});
