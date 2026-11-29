'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import AppLogo from '@/components/ui/AppLogo';
import Icon from '@/components/ui/AppIcon';
import { staffTextFor } from '@/lib/i18n/staff';

type Lang = 'en' | 'es';
type State =
  | { step: 'checking' }
  | { step: 'problem'; problem: string }
  | { step: 'form'; email: string; role: string }
  | { step: 'done'; email: string; role: string };

/** Same rules as the server (src/lib/server/staff-auth.ts passwordProblem). */
const RULES: Array<['length' | 'upper' | 'lower' | 'digit', (p: string) => boolean]> = [
  ['length', (p) => p.length >= 8 && p.length <= 72],
  ['upper', (p) => /[A-Z]/.test(p)],
  ['lower', (p) => /[a-z]/.test(p)],
  ['digit', (p) => /[0-9]/.test(p)],
];

const inputClass =
  'w-full px-3.5 py-2.5 pr-10 border border-border rounded-lg text-[14px] text-foreground bg-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring';

/** The link token is in the URL fragment (#t=…), so it never reaches a server log; it is removed from the address bar right away. */
function takeToken(): string {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.hash.replace(/^#/, '')).get('t') ?? '';
}

export default function InviteClient() {
  const token = useRef('');
  const [lang, setLang] = useState<Lang>('en');
  const [state, setState] = useState<State>({ step: 'checking' });
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  const T = staffTextFor(lang).invite;

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    token.current = takeToken();
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
    if (navigator.language?.toLowerCase().startsWith('es')) setLang('es');
    if (!token.current) {
      setState({ step: 'problem', problem: 'invalid' });
      return;
    }
    (async () => {
      try {
        const res = await fetch('/api/invitations/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: token.current }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          setLang(data.language === 'es' ? 'es' : 'en');
          setState({ step: 'form', email: String(data.email ?? ''), role: String(data.role ?? '') });
        } else {
          setState({ step: 'problem', problem: res.status === 410 ? String(data.problem ?? 'invalid') : 'error' });
        }
      } catch {
        setState({ step: 'problem', problem: 'error' });
      }
    })();
  }, []);

  const rulesOk = RULES.every(([, ok]) => ok(password));
  const mismatch = confirm.length > 0 && confirm !== password;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (state.step !== 'form' || !rulesOk || confirm !== password || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/invitations/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token.current, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setPassword('');
        setConfirm('');
        setState({ step: 'done', email: String(data.email ?? state.email), role: String(data.role ?? state.role) });
      } else if (res.status === 410) {
        setState({ step: 'problem', problem: String(data.problem ?? 'invalid') });
      } else {
        setError(T.problems[String(data.problem ?? 'error')] ?? T.problems.error);
      }
    } catch {
      setError(T.problems.error);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-6">
      <div className="w-full max-w-md">
        <div className="flex items-center gap-2 mb-6">
          <AppLogo size={36} />
          <span className="font-700 text-[18px] text-foreground">HappyHearts</span>
        </div>

        <div className="bg-card border border-border rounded-xl shadow-card p-6">
          {state.step === 'checking' && (
            <div className="flex items-center gap-3 text-[13px] text-muted-foreground">
              <Icon name="ArrowPathIcon" size={16} variant="outline" className="animate-spin" />
              {T.checking}
            </div>
          )}

          {state.step === 'problem' && (
            <div className="flex items-start gap-3">
              <Icon name="ExclamationTriangleIcon" size={20} variant="outline" className="text-warning shrink-0 mt-0.5" />
              <p className="text-[14px] text-foreground">{T.problems[state.problem] ?? T.problems.error}</p>
            </div>
          )}

          {state.step === 'done' && (
            <div className="space-y-4">
              <div className="flex items-start gap-3">
                <Icon name="CheckCircleIcon" size={22} variant="solid" className="text-success shrink-0" />
                <div>
                  <h1 className="text-[18px] font-700 text-foreground">{T.doneTitle}</h1>
                  <p className="text-[14px] text-muted-foreground mt-1">
                    {state.role === 'patient' ? T.donePatient(state.email) : T.doneStaff}
                  </p>
                </div>
              </div>
              {state.role !== 'patient' && (
                <Link
                  href="/sign-up-login"
                  className="block w-full py-2.5 text-center bg-primary text-primary-foreground rounded-lg text-[14px] font-600 hover:opacity-90"
                >
                  {T.signIn}
                </Link>
              )}
            </div>
          )}

          {state.step === 'form' && (
            <form onSubmit={submit} className="space-y-4" noValidate>
              <h1 className="text-[22px] font-700 text-foreground">{T.title}</h1>

              <div>
                <p className="text-[12px] font-500 text-muted-foreground">{T.account}</p>
                <p className="text-[14px] text-foreground break-all">{state.email}</p>
                {/* Lets password managers save the new password under this account. */}
                <input type="email" name="username" autoComplete="username" value={state.email} readOnly hidden />
              </div>

              <div>
                <label htmlFor="inv-password" className="block text-[13px] font-500 text-foreground mb-1">
                  {T.password}
                </label>
                <div className="relative">
                  <input
                    id="inv-password"
                    type={show ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={password}
                    maxLength={72}
                    autoFocus
                    onChange={(e) => setPassword(e.target.value)}
                    className={inputClass}
                  />
                  <button
                    type="button"
                    onClick={() => setShow((s) => !s)}
                    aria-label={show ? T.hide : T.show}
                    title={show ? T.hide : T.show}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-muted-foreground hover:text-foreground"
                  >
                    <Icon name={show ? 'EyeSlashIcon' : 'EyeIcon'} size={16} variant="outline" />
                  </button>
                </div>
                <ul className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
                  {RULES.map(([key, ok]) => {
                    const met = ok(password);
                    return (
                      <li
                        key={key}
                        className={`flex items-center gap-1.5 text-[12px] ${met ? 'text-success' : touched ? 'text-danger' : 'text-muted-foreground'}`}
                      >
                        <Icon name="CheckCircleIcon" size={13} variant={met ? 'solid' : 'outline'} />
                        {T.rules[key]}
                      </li>
                    );
                  })}
                </ul>
              </div>

              <div>
                <label htmlFor="inv-confirm" className="block text-[13px] font-500 text-foreground mb-1">
                  {T.confirm}
                </label>
                <input
                  id="inv-confirm"
                  type={show ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={confirm}
                  maxLength={72}
                  onChange={(e) => setConfirm(e.target.value)}
                  className={inputClass}
                />
                {(mismatch || (touched && confirm !== password)) && (
                  <p className="text-[12px] text-danger mt-1">{T.mismatch}</p>
                )}
              </div>

              {error && <p className="text-[13px] text-danger">{error}</p>}

              <button
                type="submit"
                disabled={saving}
                className="w-full py-2.5 bg-primary text-primary-foreground rounded-lg text-[14px] font-600 hover:opacity-90 disabled:opacity-60 flex items-center justify-center gap-2"
              >
                {saving && <Icon name="ArrowPathIcon" size={14} variant="outline" className="animate-spin" />}
                {saving ? T.saving : T.submit}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
