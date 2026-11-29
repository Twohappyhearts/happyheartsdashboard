'use client';

import React, { useState } from 'react';
import { getToolName, isToolUIPart, type UIMessage } from 'ai';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell as PieCell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import Icon from '@/components/ui/AppIcon';
import { QUERY_TOOL, type Cell, type ChartSpec, type QueryOutput } from '@/lib/agent-data';
import { useStaffT } from '@/lib/i18n/staff/context';

/**
 * Study-data tool results in the chat (research team): a result table with its SQL (queryData) and a
 * chart drawn from a result (makeChart). The chart reads the numbers from the result itself.
 */

type Part = UIMessage['parts'][number];
type ToolPart = Extract<Part, { toolCallId: string }>;
type DataText = ReturnType<typeof useStaffT>['t']['aiChat']['data'];

const PREVIEW_ROWS = 10;
const COLORS = ['var(--primary)', 'var(--accent)', 'var(--success)', 'var(--warning)', '#8B5CF6', '#14B8A6', '#64748B', 'var(--danger)'];

/** queryData results by resultId, over the given messages. */
export function collectDataResults(messages: UIMessage[]): Map<string, QueryOutput> {
  const map = new Map<string, QueryOutput>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (isToolUIPart(p) && getToolName(p) === QUERY_TOOL && p.state === 'output-available') {
        const o = p.output as QueryOutput;
        if (o?.resultId) map.set(o.resultId, o);
      }
    }
  }
  return map;
}

const running = (p: ToolPart) => p.state === 'input-streaming' || p.state === 'input-available';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]00:00:00(?:\.0+)?(?:[+-]00(?::00)?|Z)?)?$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

function formatCell(v: Cell, locale: string): string {
  if (v == null) return '—';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString(locale) : v.toLocaleString(locale, { maximumFractionDigits: 4 });
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (ISO_DATE.test(v)) {
    const [y, m, d] = v.slice(0, 10).split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
  }
  if (ISO_TIME.test(v)) {
    const date = new Date(v);
    if (!Number.isNaN(date.getTime())) return date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  }
  return v;
}

function csvOf(o: QueryOutput): string {
  const esc = (v: Cell) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [o.columns.map(esc).join(','), ...o.rows.map((r) => r.map(esc).join(','))].join('\r\n');
}

function download(o: QueryOutput) {
  const blob = new Blob([`﻿${csvOf(o)}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${(o.title || 'query').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'query'}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function DataResultCard({ part }: { part: ToolPart }) {
  const { t, locale } = useStaffT();
  const T = t.aiChat.data;
  const [showSql, setShowSql] = useState(false);
  const [all, setAll] = useState(false);
  const input = (part.input as { title?: string; sql?: string } | undefined) ?? {};
  const output = part.state === 'output-available' ? (part.output as QueryOutput) : null;
  const sql = output?.sql ?? input.sql ?? '';
  const title = output?.title ?? input.title ?? '';
  const rows = output ? (all ? output.rows : output.rows.slice(0, PREVIEW_ROWS)) : [];

  return (
    <div className="rounded-lg border border-border bg-card text-[12px] overflow-hidden">
      <div className="px-3 py-2 flex items-center gap-2 bg-muted/40">
        <Icon
          name={running(part) ? 'ArrowPathIcon' : 'TableCellsIcon'}
          size={13}
          variant="outline"
          className={`shrink-0 text-secondary-foreground ${running(part) ? 'animate-spin' : ''}`}
        />
        <span className="flex-1 min-w-0 truncate font-600 text-foreground">{title || T.querying}</span>
        {output && (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {output.truncated ? T.truncated(output.rowCount) : T.rows(output.rowCount)} · {(output.ms / 1000).toFixed(1)}s
          </span>
        )}
        {part.state === 'output-error' && <span className="shrink-0 text-danger font-600">{T.queryFailed}</span>}
        {sql && (
          <button
            onClick={() => setShowSql((v) => !v)}
            aria-expanded={showSql}
            className={`shrink-0 px-1.5 py-0.5 rounded font-600 ${showSql ? 'bg-foreground text-card' : 'text-secondary-foreground hover:bg-muted'}`}
          >
            {T.showSql}
          </button>
        )}
        {output && output.rows.length > 0 && (
          <button onClick={() => download(output)} className="shrink-0 flex items-center gap-1 px-1.5 py-0.5 rounded font-600 text-secondary-foreground hover:bg-muted">
            <Icon name="ArrowDownTrayIcon" size={12} variant="outline" />
            {T.downloadCsv}
          </button>
        )}
      </div>

      {showSql && sql && (
        <pre className="px-3 py-2 border-t border-border bg-background font-mono text-[11.5px] leading-relaxed text-foreground whitespace-pre-wrap break-words max-h-64 overflow-auto">
          {sql}
        </pre>
      )}

      {part.state === 'output-error' && <p className="px-3 py-2 border-t border-border text-danger whitespace-pre-wrap break-words">{part.errorText}</p>}

      {output && (
        output.rows.length === 0 ? (
          <p className="px-3 py-2 border-t border-border text-muted-foreground">{T.noRows}</p>
        ) : (
          <>
            <div className={`border-t border-border overflow-auto ${all ? 'max-h-[420px]' : ''}`}>
              <table className="w-full text-left tabular-nums">
                <thead className="sticky top-0 bg-card">
                  <tr>
                    {output.columns.map((c) => (
                      <th key={c} className="px-3 py-1.5 font-600 text-muted-foreground border-b border-border whitespace-nowrap">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i} className="border-b border-border/60 last:border-0">
                      {r.map((v, j) => (
                        <td
                          key={j}
                          className={`px-3 py-1.5 text-foreground max-w-[280px] truncate ${typeof v === 'number' ? 'text-right' : ''}`}
                          title={v == null ? undefined : String(v)}
                        >
                          {formatCell(v, locale)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {output.rows.length > PREVIEW_ROWS && (
              <button onClick={() => setAll((v) => !v)} className="w-full px-3 py-1.5 border-t border-border text-primary font-600 hover:bg-muted/40">
                {all ? T.showLess : T.showAll(output.rows.length)}
              </button>
            )}
          </>
        )
      )}
    </div>
  );
}

const toNumber = (v: Cell) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : null);

/** The chart element itself: ResponsiveContainer sizes its direct child. */
function chartOf(spec: ChartSpec, result: QueryOutput, locale: string) {
  const xi = result.columns.indexOf(spec.x);
  const ys = spec.y.filter((c) => result.columns.includes(c));
  const data = result.rows.map((r) => {
    const point: Record<string, string | number | null> = { [spec.x]: spec.type === 'scatter' ? toNumber(r[xi]) : formatCell(r[xi], locale) };
    for (const y of ys) point[y] = toNumber(r[result.columns.indexOf(y)]);
    return point;
  });
  const axis = { tick: { fontSize: 11, fill: 'var(--muted-foreground)' }, axisLine: false, tickLine: false } as const;
  // Every category label (long ones shortened; the tooltip shows them in full).
  const xAxis = {
    ...axis,
    interval: data.length <= 12 ? 0 : ('preserveStartEnd' as const),
    tickFormatter: (v: unknown) => {
      const s = String(v ?? '');
      return s.length > 14 ? `${s.slice(0, 13)}…` : s;
    },
  };
  const grid = <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />;
  const tooltip = (
    <Tooltip
      contentStyle={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }}
      formatter={(v: unknown) => (typeof v === 'number' ? v.toLocaleString(locale, { maximumFractionDigits: 4 }) : String(v))}
    />
  );
  const legend = ys.length > 1 ? <Legend wrapperStyle={{ fontSize: 12 }} /> : null;
  const stack = spec.stacked ? 'stack' : undefined;

  if (spec.type === 'pie') {
    return (
      <PieChart>
        <Pie data={data} dataKey={ys[0]} nameKey={spec.x} outerRadius="75%" label={{ fontSize: 11 }}>
          {data.map((_, i) => (
            <PieCell key={i} fill={COLORS[i % COLORS.length]} />
          ))}
        </Pie>
        {tooltip}
        <Legend wrapperStyle={{ fontSize: 12 }} />
      </PieChart>
    );
  }
  if (spec.type === 'scatter') {
    return (
      <ScatterChart>
        {grid}
        <XAxis dataKey={spec.x} type="number" name={spec.x} {...axis} />
        <YAxis dataKey={ys[0]} type="number" name={ys[0]} {...axis} />
        {tooltip}
        <Scatter data={data} fill={COLORS[0]} />
      </ScatterChart>
    );
  }
  if (spec.type === 'line') {
    return (
      <LineChart data={data}>
        {grid}
        <XAxis dataKey={spec.x} {...xAxis} />
        <YAxis {...axis} />
        {tooltip}
        {legend}
        {ys.map((y, i) => (
          <Line key={y} type="monotone" dataKey={y} stroke={COLORS[i % COLORS.length]} strokeWidth={2} dot={data.length <= 40} />
        ))}
      </LineChart>
    );
  }
  if (spec.type === 'area') {
    return (
      <AreaChart data={data}>
        {grid}
        <XAxis dataKey={spec.x} {...xAxis} />
        <YAxis {...axis} />
        {tooltip}
        {legend}
        {ys.map((y, i) => (
          <Area key={y} type="monotone" dataKey={y} stackId={stack} stroke={COLORS[i % COLORS.length]} fill={COLORS[i % COLORS.length]} fillOpacity={0.25} />
        ))}
      </AreaChart>
    );
  }
  return (
    <BarChart data={data}>
      {grid}
      <XAxis dataKey={spec.x} {...xAxis} />
      <YAxis {...axis} />
      {tooltip}
      {legend}
      {ys.map((y, i) => (
        <Bar key={y} dataKey={y} stackId={stack} fill={COLORS[i % COLORS.length]} radius={stack ? 0 : [3, 3, 0, 0]} />
      ))}
    </BarChart>
  );
}

export function DataChartCard({ part, results }: { part: ToolPart; results: Map<string, QueryOutput> }) {
  const { t, locale } = useStaffT();
  const T: DataText = t.aiChat.data;
  const spec = (part.state === 'output-available' ? part.output : part.input) as ChartSpec | undefined;
  const result = spec ? results.get(spec.resultId) : undefined;

  return (
    <div className="rounded-lg border border-border bg-card text-[12px] overflow-hidden">
      <div className="px-3 py-2 flex items-center gap-2 bg-muted/40">
        <Icon
          name={running(part) ? 'ArrowPathIcon' : 'ChartBarIcon'}
          size={13}
          variant="outline"
          className={`shrink-0 text-secondary-foreground ${running(part) ? 'animate-spin' : ''}`}
        />
        <span className="flex-1 min-w-0 truncate font-600 text-foreground">{spec?.title || T.drawingChart}</span>
        {part.state === 'output-error' && <span className="shrink-0 text-danger font-600">{T.chartFailed}</span>}
      </div>
      {part.state === 'output-error' && <p className="px-3 py-2 border-t border-border text-danger">{part.errorText}</p>}
      {part.state === 'output-available' && spec && (
        result ? (
          <div className="px-2 pt-3 pb-1 border-t border-border">
            <ResponsiveContainer width="100%" height={280}>
              {chartOf(spec, result, locale)}
            </ResponsiveContainer>
          </div>
        ) : (
          <p className="px-3 py-2 border-t border-border text-muted-foreground">{T.chartMissing}</p>
        )
      )}
    </div>
  );
}
