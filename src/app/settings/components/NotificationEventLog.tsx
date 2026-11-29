'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import type { SupabaseClient } from '@supabase/supabase-js';
import Icon from '@/components/ui/AppIcon';
import { Skeleton } from '@/components/ui/LoadingSkeleton';
import {
  EVENT_PAGE_SIZE,
  NotificationError,
  eventHref,
  getEventDeliveries,
  listNotificationEvents,
  type DeliveryStatus,
  type NotificationDelivery,
  type NotificationEventRow,
} from '@/lib/notifications';
import { useStaffT } from '@/lib/i18n/staff/context';

const STATUS_STYLE: Record<DeliveryStatus, string> = {
  pending: 'bg-muted text-muted-foreground',
  sending: 'bg-info/10 text-info',
  sent: 'bg-success/10 text-success',
  failed: 'bg-danger/10 text-danger',
  expired: 'bg-warning/10 text-warning',
};

const chip = 'inline-block px-1.5 py-0.5 rounded text-[11px] font-600 whitespace-nowrap';

type Details = { state: 'loading' } | { state: 'error' } | { state: 'ready'; rows: NotificationDelivery[] };

/**
 * Settings › Email notifications (Admin): one row per notification event, with a link to what it
 * is about (the conversation or the alert) and, on demand, how each of its emails went.
 */
export default function NotificationEventLog({ supabase }: { supabase: SupabaseClient }) {
  const { t, locale } = useStaffT();
  const T = t.notifications;

  const [events, setEvents] = useState<NotificationEventRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [details, setDetails] = useState<Record<number, Details>>({});

  const when = (iso: string) =>
    new Date(iso).toLocaleString(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const rows = await listNotificationEvents(supabase);
      setEvents(rows);
      setHasMore(rows.length === EVENT_PAGE_SIZE);
      setError(null);
      setDetails({}); // the counts may have changed: details reload when opened again
    } catch (e) {
      setError(e instanceof NotificationError ? e.message : T.errors.load);
    } finally {
      setRefreshing(false);
    }
  }, [supabase, T.errors.load]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadMore = async () => {
    const last = events?.[events.length - 1];
    if (!last || loadingMore) return;
    setLoadingMore(true);
    try {
      const rows = await listNotificationEvents(supabase, last.id);
      setEvents((cur) => {
        const seen = new Set((cur ?? []).map((e) => e.id));
        return [...(cur ?? []), ...rows.filter((r) => !seen.has(r.id))];
      });
      setHasMore(rows.length === EVENT_PAGE_SIZE);
    } catch (e) {
      toast.error(e instanceof NotificationError ? e.message : T.errors.load);
    } finally {
      setLoadingMore(false);
    }
  };

  const openDetails = async (id: number) => {
    setDetails((d) => ({ ...d, [id]: { state: 'loading' } }));
    try {
      const rows = await getEventDeliveries(supabase, id);
      setDetails((d) => (d[id] ? { ...d, [id]: { state: 'ready', rows } } : d));
    } catch {
      setDetails((d) => (d[id] ? { ...d, [id]: { state: 'error' } } : d));
    }
  };

  const toggle = (id: number) => {
    if (details[id]) {
      setDetails((d) => {
        const next = { ...d };
        delete next[id];
        return next;
      });
    } else {
      void openDetails(id);
    }
  };

  const participant = (e: NotificationEventRow) =>
    e.patient.name || (e.patient.username ? `@${e.patient.username}` : '—');

  const recipient = (d: NotificationDelivery) => {
    if (!d.recipient.role) return T.teamAddress;
    const who = d.recipient.name || (d.recipient.username ? `@${d.recipient.username}` : '');
    const role = t.users.roleNames[d.recipient.role] ?? d.recipient.role;
    return who ? `${who} · ${role}` : role;
  };

  const summary = (e: NotificationEventRow) => {
    const parts: Array<[string, string]> = [];
    if (e.failed) parts.push([STATUS_STYLE.failed, T.summary.failed(e.failed)]);
    if (e.expired) parts.push([STATUS_STYLE.expired, T.summary.expired(e.expired)]);
    if (e.waiting) parts.push([STATUS_STYLE.pending, T.summary.waiting(e.waiting)]);
    if (e.sent) parts.push([STATUS_STYLE.sent, T.summary.sent(e.sent)]);
    if (parts.length === 0) return <span className="text-muted-foreground">{T.summary.none}</span>;
    return (
      <div className="flex flex-wrap gap-1">
        {parts.map(([cls, text]) => (
          <span key={text} className={`${chip} ${cls}`}>
            {text}
          </span>
        ))}
      </div>
    );
  };

  const deliveryTime = (d: NotificationDelivery) => {
    if (d.sentAt) return when(d.sentAt);
    if ((d.status === 'pending' || d.status === 'sending') && d.attempts > 0 && d.nextAttemptAt) return T.nextTry(when(d.nextAttemptAt));
    return '—';
  };

  const renderDetails = (id: number, d: Details) => {
    if (d.state === 'loading') {
      return (
        <div className="space-y-2">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
        </div>
      );
    }
    if (d.state === 'error') {
      return (
        <div className="flex items-center gap-3">
          <p className="text-[12.5px] text-danger">{T.errors.detailsLoad}</p>
          <button onClick={() => void openDetails(id)} className="text-[12.5px] font-600 text-primary hover:underline">
            {T.retry}
          </button>
        </div>
      );
    }
    return (
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-left text-[10.5px] uppercase tracking-wider text-muted-foreground">
            <th className="px-2 py-1.5 font-600">{T.deliveryColumns.recipient}</th>
            <th className="px-2 py-1.5 font-600">{T.deliveryColumns.address}</th>
            <th className="px-2 py-1.5 font-600">{T.deliveryColumns.status}</th>
            <th className="px-2 py-1.5 font-600 text-right">{T.deliveryColumns.attempts}</th>
            <th className="px-2 py-1.5 font-600">{T.deliveryColumns.time}</th>
            <th className="px-2 py-1.5 font-600">{T.deliveryColumns.problem}</th>
          </tr>
        </thead>
        <tbody>
          {d.rows.map((r) => (
            <tr key={r.id} className="border-t border-border/60 align-top">
              <td className="px-2 py-1.5 text-foreground">{recipient(r)}</td>
              <td className="px-2 py-1.5 text-foreground break-all">{r.email}</td>
              <td className="px-2 py-1.5">
                <span className={`${chip} ${STATUS_STYLE[r.status] ?? ''}`}>{T.statuses[r.status] ?? r.status}</span>
              </td>
              <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">{r.attempts}</td>
              <td className="px-2 py-1.5 whitespace-nowrap tabular-nums text-muted-foreground">{deliveryTime(r)}</td>
              <td className="px-2 py-1.5 text-danger break-words max-w-[220px]">{r.status === 'sent' ? '' : r.error ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  };

  return (
    <div className="border-t border-border pt-4">
      <div className="flex items-center justify-between mb-2">
        <p className="text-[12px] font-600 text-foreground">{T.logTitle}</p>
        <button
          onClick={() => void load()}
          disabled={refreshing}
          title={T.refresh}
          aria-label={T.refresh}
          className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50"
        >
          <Icon name="ArrowPathIcon" size={14} variant="outline" className={refreshing ? 'animate-spin' : ''} />
        </button>
      </div>

      {error ? (
        <div className="flex items-center gap-3">
          <p className="text-[12.5px] text-danger">{error}</p>
          <button onClick={() => void load()} className="text-[12.5px] font-600 text-primary hover:underline">
            {T.retry}
          </button>
        </div>
      ) : events === null ? (
        <div className="space-y-2">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : events.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">{T.logEmpty}</p>
      ) : (
        <>
          <div className="border border-border rounded-lg overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr className="bg-muted/40 border-b border-border text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                  <th className="px-3 py-2 font-600">{T.logColumns.time}</th>
                  <th className="px-3 py-2 font-600">{T.logColumns.event}</th>
                  <th className="px-3 py-2 font-600">{T.logColumns.participant}</th>
                  <th className="px-3 py-2 font-600">{T.logColumns.emails}</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {events.map((e) => {
                  const d = details[e.id];
                  return (
                    <React.Fragment key={e.id}>
                      <tr className="border-b border-border last:border-0 align-top">
                        <td className="px-3 py-2 whitespace-nowrap tabular-nums text-muted-foreground">{when(e.createdAt)}</td>
                        <td className={`px-3 py-2 ${e.kind === 'ai_emergency' ? 'text-danger font-600' : 'text-foreground'}`}>
                          {T.kinds[e.kind] ?? e.kind}
                        </td>
                        <td className="px-3 py-2 text-foreground break-all">{participant(e)}</td>
                        <td className="px-3 py-2">{summary(e)}</td>
                        <td className="px-3 py-2">
                          <div className="flex items-center justify-end gap-1 whitespace-nowrap">
                            <Link
                              href={eventHref(e)}
                              className="flex items-center gap-1 px-2 py-1 rounded-md text-[12px] font-600 text-primary hover:bg-primary/10"
                            >
                              {T.open}
                              <Icon name="ArrowTopRightOnSquareIcon" size={12} variant="outline" />
                            </Link>
                            <button
                              onClick={() => toggle(e.id)}
                              aria-expanded={!!d}
                              className="flex items-center gap-1 px-2 py-1 rounded-md text-[12px] font-600 text-muted-foreground hover:text-foreground hover:bg-muted"
                            >
                              {d ? T.hideDetails : T.details}
                              <Icon
                                name="ChevronDownIcon"
                                size={12}
                                variant="outline"
                                className={`transition-transform duration-150 ${d ? 'rotate-180' : ''}`}
                              />
                            </button>
                          </div>
                        </td>
                      </tr>
                      {d && (
                        <tr className="border-b border-border last:border-0 bg-muted/20">
                          <td colSpan={5} className="px-3 py-2.5">
                            {renderDetails(e.id, d)}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {hasMore && (
            <div className="flex justify-center mt-3">
              <button
                onClick={() => void loadMore()}
                disabled={loadingMore}
                className="px-4 py-1.5 rounded-lg border border-border text-[12.5px] font-600 text-foreground hover:bg-muted disabled:opacity-50"
              >
                {T.loadMore}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
