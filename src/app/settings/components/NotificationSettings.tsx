'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import Icon from '@/components/ui/AppIcon';
import { Skeleton } from '@/components/ui/LoadingSkeleton';
import { useAuth } from '@/contexts/AuthContext';
import { createClient } from '@/lib/supabase/client';
import {
  DEFAULT_SETTINGS,
  EMAIL_RE,
  EMAILED_KINDS,
  NotificationError,
  addGroupEmail,
  getMySettings,
  listGroupEmails,
  removeGroupEmail,
  saveMySettings,
  type GroupEmail,
  type MyNotificationSettings,
} from '@/lib/notifications';
import { useStaffT } from '@/lib/i18n/staff/context';
import NotificationEventLog from './NotificationEventLog';

const inputClass =
  'w-full px-3 py-2 border border-border rounded-lg text-[13px] text-foreground bg-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring';

/** Settings › Email notifications: the signed-in staff member's own choices; team addresses and the log for Admins. */
export default function NotificationSettings() {
  const supabase = useMemo(() => createClient(), []);
  const { user, profile } = useAuth();
  const isAdmin = profile?.role === 'admin';
  const { t } = useStaffT();
  const T = t.notifications;

  const [saved, setSaved] = useState<MyNotificationSettings | null>(null);
  const [draft, setDraft] = useState<MyNotificationSettings>(DEFAULT_SETTINGS);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [groups, setGroups] = useState<GroupEmail[]>([]);
  const [newGroup, setNewGroup] = useState('');
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    if (!user) return;
    setLoadError(null);
    try {
      const [mine, team] = await Promise.all([
        getMySettings(supabase, user.id),
        isAdmin ? listGroupEmails(supabase) : Promise.resolve([] as GroupEmail[]),
      ]);
      setSaved(mine);
      setDraft(mine);
      setGroups(team);
    } catch (e) {
      setLoadError(e instanceof NotificationError ? e.message : T.errors.load);
    }
  }, [supabase, user, isAdmin, T.errors.load]);

  useEffect(() => {
    void load();
  }, [load]);

  const emailInvalid = !!draft.email.trim() && !EMAIL_RE.test(draft.email.trim());
  const dirty = !!saved && JSON.stringify({ ...draft, email: draft.email.trim().toLowerCase() }) !== JSON.stringify(saved);

  const save = async () => {
    if (!user || emailInvalid) return;
    setSaving(true);
    try {
      await saveMySettings(supabase, user.id, draft);
      const next = { ...draft, email: draft.email.trim().toLowerCase() };
      setSaved(next);
      setDraft(next);
      toast.success(T.saved);
    } catch (e) {
      toast.error(e instanceof NotificationError ? e.message : T.errors.save);
    } finally {
      setSaving(false);
    }
  };

  const addGroup = async () => {
    const email = newGroup.trim();
    if (!EMAIL_RE.test(email)) {
      toast.error(T.errors.invalidEmail);
      return;
    }
    setAdding(true);
    try {
      await addGroupEmail(supabase, email);
      setNewGroup('');
      setGroups(await listGroupEmails(supabase));
      toast.success(T.added);
    } catch (e) {
      toast.error(e instanceof NotificationError ? e.message : T.errors.save);
    } finally {
      setAdding(false);
    }
  };

  const removeGroup = async (g: GroupEmail) => {
    try {
      await removeGroupEmail(supabase, g.id);
      setGroups((list) => list.filter((x) => x.id !== g.id));
      toast.success(T.removed);
    } catch (e) {
      toast.error(e instanceof NotificationError ? e.message : T.errors.save);
    }
  };

  return (
    <section className="bg-card rounded-xl border border-border shadow-card max-w-3xl">
      <div className="px-5 py-4 border-b border-border flex items-center gap-3">
        <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
          <Icon name="EnvelopeIcon" size={18} variant="outline" className="text-primary" />
        </div>
        <h2 className="text-[15px] font-600 text-foreground">{T.title}</h2>
      </div>

      <div className="px-5 py-4 space-y-5">
        {loadError ? (
          <div className="text-center py-6">
            <p className="text-[13px] text-danger mb-3">{loadError}</p>
            <button onClick={() => void load()} className="text-[13px] font-600 text-primary hover:underline">
              {T.retry}
            </button>
          </div>
        ) : !saved ? (
          <div className="space-y-3">
            <Skeleton className="h-9 w-80" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : (
          <>
            <div>
              <label htmlFor="notify-email" className="block text-[12px] font-600 text-foreground mb-1">
                {T.sendTo}
              </label>
              <input
                id="notify-email"
                type="email"
                value={draft.email}
                onChange={(e) => setDraft((d) => ({ ...d, email: e.target.value }))}
                placeholder={user?.email ?? ''}
                maxLength={254}
                className={`${inputClass} max-w-sm`}
              />
              {emailInvalid && <p className="text-[11px] text-danger mt-1">{T.errors.invalidEmail}</p>}
            </div>

            <fieldset>
              <legend className="text-[12px] font-600 text-foreground mb-2">{T.kindsLabel}</legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {EMAILED_KINDS.map((k) => {
                  const on = draft.kinds[k];
                  return (
                    <label
                      key={k}
                      className={`flex items-center gap-2.5 px-3 py-2 rounded-lg border cursor-pointer select-none transition-colors ${
                        on ? 'border-primary/40 bg-primary/5' : 'border-border hover:bg-muted/40'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => setDraft((d) => ({ ...d, kinds: { ...d.kinds, [k]: !on } }))}
                        className="rounded border-border text-primary focus:ring-ring"
                      />
                      <span className="text-[13px] font-500 text-foreground">{T.kinds[k]}</span>
                    </label>
                  );
                })}
              </div>
              <p className="text-[11.5px] text-muted-foreground mt-2">{T.dashboardOnly}</p>
            </fieldset>

            <div className="flex items-center justify-end gap-2">
              {dirty && (
                <button
                  onClick={() => setDraft(saved)}
                  disabled={saving}
                  className="px-3 py-2 border border-border rounded-lg text-[13px] font-500 text-foreground hover:bg-muted"
                >
                  {T.reset}
                </button>
              )}
              <button
                onClick={() => void save()}
                disabled={!dirty || saving || emailInvalid}
                className="px-5 py-2 bg-primary text-primary-foreground rounded-lg text-[13px] font-600 hover:opacity-90 disabled:opacity-50 min-w-[96px]"
              >
                {saving ? T.saving : T.save}
              </button>
            </div>

            {isAdmin && (
              <div className="border-t border-border pt-4">
                <p className="text-[12px] font-600 text-foreground mb-2">{T.groupTitle}</p>
                {groups.length === 0 ? (
                  <p className="text-[12.5px] text-muted-foreground mb-2">{T.groupEmpty}</p>
                ) : (
                  <ul className="mb-2 border border-border rounded-lg divide-y divide-border">
                    {groups.map((g) => (
                      <li key={g.id} className="flex items-center justify-between gap-2 px-3 py-2">
                        <span className="text-[13px] text-foreground truncate">{g.email}</span>
                        <button
                          onClick={() => void removeGroup(g)}
                          title={T.remove}
                          aria-label={T.remove}
                          className="p-1.5 rounded-md text-muted-foreground hover:text-danger hover:bg-danger/10 transition-colors duration-100"
                        >
                          <Icon name="TrashIcon" size={14} variant="outline" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <form
                  className="flex items-center gap-2 max-w-md"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void addGroup();
                  }}
                >
                  <input
                    type="email"
                    value={newGroup}
                    onChange={(e) => setNewGroup(e.target.value)}
                    placeholder={T.groupPlaceholder}
                    aria-label={T.groupTitle}
                    maxLength={254}
                    className={inputClass}
                  />
                  <button
                    type="submit"
                    disabled={adding || !newGroup.trim()}
                    className="flex items-center gap-1.5 px-4 py-2 bg-primary text-primary-foreground rounded-lg text-[13px] font-600 hover:opacity-90 disabled:opacity-50 shrink-0"
                  >
                    <Icon name="PlusIcon" size={14} variant="outline" />
                    {T.add}
                  </button>
                </form>
              </div>
            )}

            {isAdmin && <NotificationEventLog supabase={supabase} />}
          </>
        )}
      </div>
    </section>
  );
}
