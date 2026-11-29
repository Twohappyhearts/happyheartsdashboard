'use client';

import React, { useEffect, useState } from 'react';
import { toast } from 'sonner';
import Modal from '@/components/ui/Modal';
import Icon from '@/components/ui/AppIcon';
import Select from '@/components/ui/Select';
import {
  EMAIL_RE,
  NAME_MAX,
  USERNAME_RE,
  UsersError,
  accountLabel,
  formatPhone,
  normalizePhone,
  passwordProblem,
  phoneProblem,
  resetPassword,
  updateUser,
  type AccountRole,
  type ManagedUser,
  type UserChanges,
} from '@/lib/users';
import PasswordField, { inputClass } from './PasswordField';
import ReenableConfirmModal from './ReenableConfirmModal';
import { useStaffT } from '@/lib/i18n/staff/context';

interface Props {
  user: ManagedUser | null;
  callerId: string | null;
  callerIsAdmin: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export default function EditUserModal({ user, callerId, callerIsAdmin, onClose, onSaved }: Props) {
  const { t } = useStaffT();
  const T = t.users.editForm;
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<AccountRole>('patient');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirmReenable, setConfirmReenable] = useState(false);
  const [showReset, setShowReset] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    if (!user) return;
    setName(user.fullName);
    setEmail(user.email);
    setUsername(user.username);
    setPhone(formatPhone(user.phone));
    setRole(user.role);
    setEnabled(user.active);
    setShowReset(false);
    setNewPassword('');
    setConfirmReenable(false);
  }, [user]);

  if (!user) return null;

  const isSelf = user.id === callerId;
  // Careteam can manage patient accounts only (and edit their own display name and phone);
  // admins manage every account.
  const locked = !callerIsAdmin && user.role !== 'patient' && !isSelf;
  const roleDisabled = isSelf || locked;
  // The research ID (username) belongs to patient accounts only.
  const isPatient = role === 'patient';
  const emailChanged = email.trim().toLowerCase() !== user.email.toLowerCase();
  const usernameChanged = isPatient && username.trim() !== user.username;

  const pendingChanges = () => {
    const changes: UserChanges = {};
    if (name.trim() !== user.fullName) changes.name = name.trim();
    if (emailChanged) changes.email = email.trim();
    if (usernameChanged) changes.username = username.trim();
    if (normalizePhone(phone) !== user.phone) changes.phone = phone.trim();
    if (role !== user.role) changes.role = role;
    if (enabled !== user.active) changes.isActive = enabled;
    return changes;
  };
  // Unsaved edits (or a typed new password): closing asks before discarding them.
  const dirty = Object.keys(pendingChanges()).length > 0 || newPassword !== '';

  const usernameError = isPatient && (usernameChanged || !user.username)
    ? !username.trim()
      ? T.usernameRequired
      : !USERNAME_RE.test(username.trim())
        ? T.usernameInvalid
        : null
    : null;
  const emailError = emailChanged && !EMAIL_RE.test(email.trim()) ? T.emailInvalid : null;

  const save = async (skipConfirm = false) => {
    if (name.trim().length > NAME_MAX) {
      toast.error(T.nameTooLong);
      return;
    }
    if (emailError || usernameError) {
      toast.error(emailError ?? usernameError);
      return;
    }
    const phoneErr = phoneProblem(phone);
    if (phoneErr) {
      toast.error(phoneErr);
      return;
    }
    if (enabled && !user.active && !skipConfirm) {
      setConfirmReenable(true);
      return;
    }
    const changes = pendingChanges();
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      await updateUser(user.id, changes);
      toast.success(T.updated(accountLabel({ fullName: name.trim(), username: username.trim(), email: email.trim() })));
      setConfirmReenable(false);
      onSaved();
      onClose();
    } catch (e) {
      toast.error(e instanceof UsersError ? e.message : T.updateFailed);
    } finally {
      setSaving(false);
    }
  };

  const doReset = async () => {
    const problem = passwordProblem(newPassword);
    if (problem) {
      toast.error(T.passwordProblem(problem));
      return;
    }
    setResetting(true);
    try {
      await resetPassword(user.id, newPassword);
      navigator.clipboard?.writeText(newPassword).catch(() => {});
      toast.success(T.passwordSet);
      setShowReset(false);
      setNewPassword('');
      onSaved();
    } catch (e) {
      toast.error(e instanceof UsersError ? e.message : T.resetFailed);
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <Modal
        open={!!user && !confirmReenable}
        onClose={onClose}
        title={T.title}
        size="md"
        dirty={dirty}
        footer={(requestClose) => (
          <>
            <button onClick={requestClose} className="px-4 py-2 border border-border rounded-lg text-[13px] font-500 text-foreground hover:bg-muted transition-colors duration-150">
              {T.cancel}
            </button>
            <button
              onClick={() => save()}
              disabled={saving || locked}
              className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg text-[13px] font-600 hover:opacity-90 transition-all duration-150 disabled:opacity-60"
            >
              {saving && <Icon name="ArrowPathIcon" size={14} variant="outline" className="animate-spin" />}
              {T.update}
            </button>
          </>
        )}
      >
        <div className="space-y-4">
          {locked && (
            <p className="text-[12px] text-warning bg-warning/5 border border-warning/20 rounded-lg px-3 py-2">
              {T.adminOnly}
            </p>
          )}
          <div>
            <label className="block text-[13px] font-500 text-foreground mb-1">{T.userId}</label>
            <input value={user.id} readOnly className="w-full px-3 py-2 border border-border rounded-lg text-[12px] font-mono text-muted-foreground bg-muted/50 cursor-not-allowed" />
          </div>
          <div>
            <label htmlFor="eu-name" className="block text-[13px] font-500 text-foreground mb-1">{T.name}</label>
            <input
              id="eu-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={NAME_MAX}
              disabled={locked}
              placeholder={T.namePlaceholder}
              className={`${inputClass} disabled:opacity-60`}
            />
          </div>
          <div>
            <label htmlFor="eu-email" className="block text-[13px] font-500 text-foreground mb-1">{T.email}</label>
            <input
              id="eu-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              maxLength={254}
              autoComplete="off"
              disabled={locked || isSelf}
              className={`${inputClass} disabled:opacity-60`}
            />
            {emailError && <p className="text-[11px] text-danger mt-1">{emailError}</p>}
          </div>
          {isPatient && (
            <div>
              <label htmlFor="eu-username" className="block text-[13px] font-500 text-foreground mb-1">
                {T.username} <span className="text-danger">*</span>
              </label>
              <input
                id="eu-username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                maxLength={20}
                autoComplete="off"
                disabled={locked}
                placeholder={T.usernamePlaceholder}
                className={`${inputClass} font-mono disabled:opacity-60`}
              />
              {usernameError && <p className="text-[11px] text-danger mt-1">{usernameError}</p>}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label htmlFor="eu-role" className="block text-[13px] font-500 text-foreground mb-1">{T.role}</label>
              <Select
                id="eu-role"
                variant="field"
                value={role}
                onValueChange={(v) => setRole(v as AccountRole)}
                disabled={roleDisabled}
                options={[
                  { value: 'patient', label: t.users.roleNames.patient },
                  { value: 'staff', label: t.users.roleNames.staff, disabled: !callerIsAdmin },
                  { value: 'admin', label: t.users.roleNames.admin, disabled: !callerIsAdmin },
                ]}
                className="w-full"
              />
              {isSelf && <p className="text-[11px] text-muted-foreground mt-1">{T.ownRole}</p>}
            </div>
          </div>
          <p className="-mt-2 text-[12px] text-muted-foreground">{t.users.roleAbilities[role]}</p>

          <div>
            <label htmlFor="eu-phone" className="block text-[13px] font-500 text-foreground mb-1">{T.phone}</label>
            <input
              id="eu-phone"
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              maxLength={30}
              disabled={locked}
              placeholder={T.phonePlaceholder}
              className={`${inputClass} disabled:opacity-60`}
            />
            {phone && phoneProblem(phone) && <p className="text-[11px] text-danger mt-1">{phoneProblem(phone)}</p>}
          </div>

          <label className={`flex items-start gap-2.5 p-3 rounded-lg border border-border ${isSelf || locked ? 'opacity-60' : 'cursor-pointer hover:bg-muted/30'}`}>
            <input
              type="checkbox"
              checked={enabled}
              disabled={isSelf || locked}
              onChange={(e) => setEnabled(e.target.checked)}
              className="mt-0.5 accent-[var(--primary)]"
            />
            <span>
              <span className="block text-[13px] font-500 text-foreground">{T.enabled}</span>
              <span className="block text-[11px] text-muted-foreground">
                {isSelf ? T.cantDisableSelf : T.enabledHint}
              </span>
            </span>
          </label>

          <div className="border-t border-border pt-4">
            {!showReset ? (
              <button
                onClick={() => setShowReset(true)}
                disabled={isSelf || locked}
                className="flex items-center gap-1.5 px-3 py-2 border border-border rounded-lg text-[12px] font-500 text-foreground hover:bg-muted transition-colors duration-150 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Icon name="KeyIcon" size={13} variant="outline" />
                {T.resetPassword}
              </button>
            ) : (
              <div className="space-y-2">
                <label htmlFor="eu-newpw" className="block text-[13px] font-500 text-foreground">{T.newTempPassword}</label>
                <PasswordField id="eu-newpw" value={newPassword} onChange={setNewPassword} showStrength allowGenerate />
                <div className="flex items-center gap-2">
                  <button
                    onClick={doReset}
                    disabled={resetting}
                    className="px-3 py-1.5 bg-primary text-primary-foreground rounded-lg text-[12px] font-600 hover:opacity-90 disabled:opacity-60"
                  >
                    {resetting ? T.saving : T.setPassword}
                  </button>
                  <button
                    onClick={() => {
                      setShowReset(false);
                      setNewPassword('');
                    }}
                    className="px-3 py-1.5 border border-border rounded-lg text-[12px] font-500 text-foreground hover:bg-muted"
                  >
                    {T.cancel}
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground">{T.resetHint}</p>
              </div>
            )}
          </div>
        </div>
      </Modal>
      <ReenableConfirmModal
        open={confirmReenable}
        label={accountLabel(user)}
        busy={saving}
        onCancel={() => setConfirmReenable(false)}
        onConfirm={() => save(true)}
      />
    </>
  );
}
