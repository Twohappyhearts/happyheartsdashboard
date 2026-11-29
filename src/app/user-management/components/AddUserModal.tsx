'use client';

import React, { useState } from 'react';
import { toast } from 'sonner';
import Modal from '@/components/ui/Modal';
import Icon from '@/components/ui/AppIcon';
import Select from '@/components/ui/Select';
import {
  EMAIL_RE,
  NAME_MAX,
  USERNAME_RE,
  UsersError,
  createUser,
  passwordProblem,
  phoneProblem,
  type AccountRole,
} from '@/lib/users';
import PasswordField, { inputClass } from './PasswordField';
import { useStaffT } from '@/lib/i18n/staff/context';

interface Props {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
  /** Careteam accounts create Patient accounts only. */
  callerIsAdmin: boolean;
}

const EMPTY = {
  name: '',
  username: '',
  email: '',
  phone: '',
  /** 'invite': email a link to set a password; 'password': a temporary password shared by staff. */
  signIn: 'invite' as 'invite' | 'password',
  language: 'en' as 'en' | 'es',
  password: '',
  confirm: '',
  role: 'patient' as AccountRole,
};

export default function AddUserModal({ open, onClose, onCreated, callerIsAdmin }: Props) {
  const { t } = useStaffT();
  const T = t.users.addForm;
  const [form, setForm] = useState(EMPTY);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<{ username: string; email: string; password: string; invited: boolean } | null>(null);

  const set = <K extends keyof typeof EMPTY>(k: K, v: (typeof EMPTY)[K]) => setForm((f) => ({ ...f, [k]: v }));

  // Only patients have a research ID (username).
  const isPatient = form.role === 'patient';
  const invite = form.signIn === 'invite';
  const errors = {
    name: form.name.trim().length > NAME_MAX ? T.maxChars(NAME_MAX) : null,
    username: !isPatient
      ? null
      : !form.username
        ? T.usernameRequired
        : !USERNAME_RE.test(form.username)
          ? T.usernameInvalid
          : null,
    email: !form.email ? T.emailRequired : !EMAIL_RE.test(form.email.trim()) ? T.emailInvalid : null,
    phone: phoneProblem(form.phone),
    password: invite ? null : !form.password ? T.passwordRequired : passwordProblem(form.password),
    confirm: invite ? null : form.confirm !== form.password ? T.mismatch : null,
  };
  const valid = Object.values(errors).every((e) => !e);
  // Typed into the form and not created yet: closing asks before discarding it.
  const dirty = !created && JSON.stringify(form) !== JSON.stringify(EMPTY);

  const close = () => {
    setForm(EMPTY);
    setTouched(false);
    setCreated(null);
    onClose();
  };

  const submit = async () => {
    setTouched(true);
    if (!valid || saving) return;
    setSaving(true);
    try {
      const username = isPatient ? form.username.trim() : '';
      const email = form.email.trim().toLowerCase();
      await createUser({
        username,
        email,
        signIn: form.signIn,
        language: form.language,
        password: invite ? '' : form.password,
        role: form.role,
        name: form.name.trim(),
        phone: form.phone.trim(),
      });
      setCreated({ username, email, password: invite ? '' : form.password, invited: invite });
      onCreated();
      const label = form.name.trim() || (username ? `@${username}` : email);
      toast.success(invite ? T.invited(label) : T.created(label));
    } catch (e) {
      toast.error(e instanceof UsersError ? e.message : T.createFailed);
    } finally {
      setSaving(false);
    }
  };

  const Err = ({ msg }: { msg: string | null }) =>
    touched && msg ? <p className="text-[11px] text-danger mt-1">{msg}</p> : null;

  if (created?.invited) {
    return (
      <Modal
        open={open}
        onClose={close}
        title={T.invitedTitle}
        size="md"
        footer={
          <button onClick={close} className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-[13px] font-600 hover:opacity-90 transition-all duration-150">
            {T.done}
          </button>
        }
      >
        <div className="flex items-start gap-3 p-3 rounded-lg bg-success/5 border border-success/20">
          <Icon name="EnvelopeIcon" size={18} variant="outline" className="text-success shrink-0 mt-0.5" />
          <p className="text-[13px] text-foreground">{T.invitedBody(created.email)}</p>
        </div>
      </Modal>
    );
  }

  if (created) {
    const text = [
      T.copyHeading,
      ...(created.username ? [T.usernameLine(created.username)] : []),
      T.emailLine(created.email),
      T.passwordLine(created.password),
    ].join('\n');
    return (
      <Modal
        open={open}
        onClose={close}
        title={T.createdTitle}
        size="md"
        footer={
          <button onClick={close} className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-[13px] font-600 hover:opacity-90 transition-all duration-150">
            {T.done}
          </button>
        }
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3 p-3 rounded-lg bg-success/5 border border-success/20">
            <Icon name="CheckCircleIcon" size={18} variant="solid" className="text-success shrink-0 mt-0.5" />
            <p className="text-[13px] text-foreground">{T.createdBody}</p>
          </div>
          <div className="rounded-lg border border-border bg-muted/30 p-3 font-mono text-[12px] text-foreground space-y-1">
            {created.username && <p>{T.usernameLine(created.username)}</p>}
            <p>{T.emailLine(created.email)}</p>
            <p>{T.passwordLine(created.password)}</p>
          </div>
          <button
            onClick={() => {
              navigator.clipboard.writeText(text);
              toast.success(T.copied);
            }}
            className="flex items-center gap-1.5 px-3 py-2 border border-border rounded-lg text-[12px] font-500 text-foreground hover:bg-muted transition-colors duration-150"
          >
            <Icon name="ClipboardDocumentIcon" size={13} variant="outline" />
            {T.copy}
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open={open}
      onClose={close}
      title={T.title}
      size="md"
      dirty={dirty}
      footer={(requestClose) => (
        <>
          <button onClick={requestClose} className="px-4 py-2 border border-border rounded-lg text-[13px] font-500 text-foreground hover:bg-muted transition-colors duration-150">
            {T.cancel}
          </button>
          <button
            onClick={submit}
            disabled={saving}
            className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg text-[13px] font-600 hover:opacity-90 transition-all duration-150 disabled:opacity-60"
          >
            {saving && <Icon name="ArrowPathIcon" size={14} variant="outline" className="animate-spin" />}
            {invite ? T.sendInvite : T.create}
          </button>
        </>
      )}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div>
          <label htmlFor="nu-name" className="block text-[13px] font-500 text-foreground mb-1">{T.name}</label>
          <input
            id="nu-name"
            value={form.name}
            onChange={(e) => set('name', e.target.value)}
            maxLength={NAME_MAX}
            autoComplete="off"
            placeholder={T.namePlaceholder}
            className={inputClass}
          />
          <Err msg={errors.name} />
        </div>

        {isPatient && (
          <div>
            <label htmlFor="nu-username" className="block text-[13px] font-500 text-foreground mb-1">
              {T.username} <span className="text-danger">*</span>
            </label>
            <input
              id="nu-username"
              value={form.username}
              onChange={(e) => set('username', e.target.value)}
              maxLength={20}
              autoComplete="off"
              placeholder={T.usernamePlaceholder}
              className={`${inputClass} font-mono`}
            />
            <p className="text-[11px] text-muted-foreground mt-1">{T.usernameHint}</p>
            <Err msg={errors.username} />
          </div>
        )}

        <div>
          <label htmlFor="nu-email" className="block text-[13px] font-500 text-foreground mb-1">
            {T.email} <span className="text-danger">*</span>
          </label>
          <input
            id="nu-email"
            type="email"
            value={form.email}
            onChange={(e) => set('email', e.target.value)}
            autoComplete="off"
            placeholder="name@example.com"
            className={inputClass}
          />
          <p className="text-[11px] text-muted-foreground mt-1">{T.emailHint}</p>
          <Err msg={errors.email} />
        </div>

        <div>
          <label htmlFor="nu-phone" className="block text-[13px] font-500 text-foreground mb-1">{T.phone}</label>
          <input
            id="nu-phone"
            type="tel"
            value={form.phone}
            onChange={(e) => set('phone', e.target.value)}
            maxLength={30}
            autoComplete="off"
            placeholder={T.phonePlaceholder}
            className={inputClass}
          />
          <Err msg={errors.phone} />
        </div>

        <div>
          <p className="block text-[13px] font-500 text-foreground mb-1">{T.signIn}</p>
          <div role="radiogroup" aria-label={T.signIn} className="grid grid-cols-2 gap-2">
            {(
              [
                ['invite', T.signInInvite, 'EnvelopeIcon'],
                ['password', T.signInPassword, 'KeyIcon'],
              ] as const
            ).map(([value, label, icon]) => {
              const selected = form.signIn === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => set('signIn', value)}
                  className={`flex items-center gap-2 px-3 py-2.5 rounded-lg border text-left text-[13px] font-500 transition-colors duration-150 ${
                    selected ? 'border-primary bg-primary/5 text-foreground' : 'border-border text-muted-foreground hover:bg-muted/50'
                  }`}
                >
                  <Icon name={icon} size={15} variant="outline" className={selected ? 'text-primary' : ''} />
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {invite ? (
          <div>
            <label htmlFor="nu-language" className="block text-[13px] font-500 text-foreground mb-1">{T.inviteLanguage}</label>
            <Select
              id="nu-language"
              variant="field"
              value={form.language}
              onValueChange={(v) => set('language', v === 'es' ? 'es' : 'en')}
              options={[
                { value: 'en', label: 'English' },
                { value: 'es', label: 'Español' },
              ]}
              className="w-full"
            />
          </div>
        ) : (
          <>
            <div>
              <label htmlFor="nu-password" className="block text-[13px] font-500 text-foreground mb-1">
                {T.password} <span className="text-danger">*</span>
              </label>
              <PasswordField id="nu-password" value={form.password} onChange={(v) => set('password', v)} showStrength allowGenerate />
              <Err msg={errors.password} />
            </div>

            <div>
              <label htmlFor="nu-confirm" className="block text-[13px] font-500 text-foreground mb-1">
                {T.confirm} <span className="text-danger">*</span>
              </label>
              <PasswordField id="nu-confirm" value={form.confirm} onChange={(v) => set('confirm', v)} />
              <Err msg={errors.confirm} />
            </div>
          </>
        )}

        <div>
          <div>
            <label htmlFor="nu-role" className="block text-[13px] font-500 text-foreground mb-1">{T.role}</label>
            <Select
              id="nu-role"
              variant="field"
              value={form.role}
              onValueChange={(v) => set('role', v as AccountRole)}
              options={[
                { value: 'patient', label: t.users.roleNames.patient },
                {
                  value: 'staff',
                  label: `${t.users.roleNames.staff}${callerIsAdmin ? '' : T.adminsOnly}`,
                  disabled: !callerIsAdmin,
                },
                {
                  value: 'admin',
                  label: `${t.users.roleNames.admin}${callerIsAdmin ? '' : T.adminsOnly}`,
                  disabled: !callerIsAdmin,
                },
              ]}
              className="w-full"
            />
          </div>
        </div>
        <div className="-mt-2 space-y-1">
          {!callerIsAdmin && <p className="text-[11px] text-muted-foreground">{T.patientsOnly}</p>}
          <p className="text-[12px] text-muted-foreground">{t.users.roleAbilities[form.role]}</p>
        </div>

        {!invite && (
          <div className="flex items-start gap-2 p-3 rounded-lg bg-info/5 border border-info/20">
            <Icon name="InformationCircleIcon" size={16} variant="outline" className="text-info shrink-0 mt-0.5" />
            <p className="text-[12px] text-foreground">
              {T.mustChangeBefore}
              <strong>{t.users.roles[form.role]}</strong>.
            </p>
          </div>
        )}
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  );
}
