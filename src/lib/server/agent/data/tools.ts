import 'server-only';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  CHART_TOOL,
  CHART_TYPES,
  QUERY_TOOL,
  type Cell,
  type ChartSpec,
  type QueryOutput,
} from '@/lib/agent-data';
import type { AgentCaller } from '../auth';
import { AgentToolError } from '../tools';
import { invalidateDataSchema, type DataSchema } from './schema';
import { MAX_SQL_LENGTH, SqlRejected, validateSql } from './validate';

/**
 * The study-data tools (Careteam/Admin only; run.ts adds them to the education assistant's tools).
 *
 *   queryData  one SELECT, checked by validate.ts, run by public.staff_agent_query() as the
 *              read-only role agent_reader with the caller's own session; every attempt is
 *              written to audit_log.
 *   makeChart  a chart of a queryData result, drawn by the dashboard from that result.
 */

/** Rows sent to the dashboard (and stored with the message). */
export const MAX_ROWS = 500;
/** Rows the model reads. */
const MODEL_ROWS = 50;
const MAX_CELL_CHARS = 500;
const MODEL_CELL_CHARS = 200;
export const MAX_QUERIES_PER_TURN = 8;
export const MAX_CHARTS_PER_TURN = 4;

function toCell(v: unknown): Cell {
  if (v == null) return null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > MAX_CELL_CHARS ? `${s.slice(0, MAX_CELL_CHARS)}…` : s;
}

/**
 * What the model reads of a result: the first rows, long text shortened. context.ts measures and
 * sends stored results in this form too, so a large table does not crowd out the conversation.
 */
export function compactQueryOutput(o: QueryOutput): QueryOutput & { note?: string } {
  if (o.rows.length <= MODEL_ROWS && !o.rows.some((r) => r.some((c) => typeof c === 'string' && c.length > MODEL_CELL_CHARS))) {
    return o;
  }
  const rows = o.rows
    .slice(0, MODEL_ROWS)
    .map((r) => r.map((c) => (typeof c === 'string' && c.length > MODEL_CELL_CHARS ? `${c.slice(0, MODEL_CELL_CHARS)}…` : c)));
  return {
    ...o,
    rows,
    ...(o.rowCount > rows.length
      ? { note: `You see the first ${rows.length} of ${o.rowCount} rows; the user sees all of them. Aggregate in SQL to see everything.` }
      : {}),
  };
}

/** 3+ rows with a numeric column and a label (text or date) column: worth a chart. */
export function chartable(o: Pick<QueryOutput, 'columns' | 'rows'>): boolean {
  if (o.rows.length < 3 || o.columns.length < 2) return false;
  const numeric = o.columns.map(
    (_, i) => o.rows.some((r) => typeof r[i] === 'number') && o.rows.every((r) => r[i] == null || typeof r[i] === 'number'),
  );
  return numeric.some(Boolean) && numeric.some((n) => !n);
}

const ANSWER_HINT = 'Then answer in 1 to 3 sentences: the main finding and what you counted. The user already sees this table, so do not list its rows.';
/**
 * What to do next, right next to the result: instructions at the end of a long prompt were
 * followed less reliably (the model listed rows and offered a chart instead of drawing one).
 * Whether to chart stays the model's decision; the hint only says that this result can be charted.
 */
const nextStep = (o: QueryOutput) =>
  chartable(o)
    ? `This result can be shown as a chart. Unless the user asked for no chart (or you already showed one of this data), call ${CHART_TOOL} now with resultId "${o.resultId}", choosing the chart type yourself; do not ask the user first. ${ANSWER_HINT}`
    : ANSWER_HINT;

const forModel = (o: QueryOutput & { note?: string }) => {
  const c = compactQueryOutput(o) as QueryOutput & { note?: string };
  return {
    resultId: c.resultId,
    columns: c.columns,
    rows: c.rows,
    rowCount: c.rowCount,
    ...(c.truncated ? { truncated: `More than ${c.rowCount} rows matched; only the first ${c.rowCount} were returned.` } : {}),
    ...(c.note ? { note: c.note } : {}),
    next: nextStep(o),
  };
};

/** Database errors, with what the model needs to fix the query. */
function explain(message: string, schema: DataSchema): string {
  const table = /permission denied for (?:table|view) "?(\w+)"?/.exec(message)?.[1];
  if (table) {
    const hidden = [...(schema.access.tables.get(table)?.hidden ?? [])];
    return hidden.length
      ? `${message}. These columns of ${table} are hidden for privacy and cannot be read: ${hidden.join(', ')}. Select only its other columns.`
      : `${message}. ${table} cannot be read.`;
  }
  if (/statement timeout|canceling statement/i.test(message)) {
    return 'The query took too long and was stopped. Filter by date or aggregate more, then try again.';
  }
  return message;
}

export interface DataToolContext {
  conversationId: string;
  schema: DataSchema;
}

export function createDataTools(caller: AgentCaller, ctx: DataToolContext) {
  if (caller.role === 'patient') throw new AgentToolError('Study data is for the research team only.');
  /** This turn's results, for makeChart's checks. */
  const results = new Map<string, QueryOutput>();

  const audit = async (details: Record<string, unknown>) => {
    const { error } = await caller.admin.from('audit_log').insert({
      actor_id: caller.userId,
      actor_role: caller.role,
      action: 'agent.data.query',
      target_type: 'agent_conversation',
      target_id: ctx.conversationId,
      details,
    });
    if (error) console.error('[agent-data] audit_log insert failed', error.message);
  };

  return {
    [QUERY_TOOL]: tool({
      description:
        'Run one read-only SQL SELECT on the Happy Hearts study database (PostgreSQL 17) and get the rows. ' +
        `The user sees the full result table (up to ${MAX_ROWS} rows) and your SQL; you get the first ${MODEL_ROWS} rows. ` +
        'Aggregate in SQL (count, group by, date_trunc) instead of fetching raw rows. If it fails, fix the SQL from the error and try again.',
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe("A short title for the result table, in the user's language."),
        sql: z.string().min(1).max(MAX_SQL_LENGTH).describe('One SELECT statement (WITH … SELECT is fine). List the columns; no *.'),
      }),
      execute: async ({ title, sql }, { toolCallId }): Promise<QueryOutput> => {
        const started = Date.now();
        let checked: string;
        try {
          checked = await validateSql(sql, ctx.schema.access);
        } catch (e) {
          const message = e instanceof SqlRejected ? e.message : 'The query could not be checked. Try again.';
          if (!(e instanceof SqlRejected)) console.error('[agent-data] validator failed', e);
          await audit({ title, sql, ok: false, stage: 'validation', error: message, ms: Date.now() - started });
          throw new AgentToolError(message);
        }

        // With the caller's own session: the database checks that they are active Careteam/Admin.
        const { data, error } = await caller.userClient.rpc('staff_agent_query', { p_sql: checked, p_limit: MAX_ROWS + 1 });
        const ms = Date.now() - started;
        if (error) {
          await audit({ title, sql: checked, ok: false, stage: 'database', error: error.message, ms });
          if (/does not exist/i.test(error.message)) invalidateDataSchema();
          throw new AgentToolError(explain(error.message, ctx.schema));
        }

        const raw = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
        const truncated = raw.length > MAX_ROWS;
        const objects = raw.slice(0, MAX_ROWS);
        const columns = objects.length ? Object.keys(objects[0]) : [];
        const rows = objects.map((o) => columns.map((c) => toCell(o[c])));
        const output: QueryOutput = { resultId: toolCallId, title, sql: checked, columns, rows, rowCount: rows.length, truncated, ms };
        results.set(toolCallId, output);
        await audit({ title, sql: checked, ok: true, rows: rows.length, truncated, ms });
        return output;
      },
      toModelOutput: ({ output }) => ({ type: 'json', value: forModel(output) }),
    }),

    [CHART_TOOL]: tool({
      description:
        'Show a chart of a queryData result in the dashboard. Use it on your own whenever a chart makes the result easier to read (see "Charts: decide yourself"), not only when asked. The chart is drawn from that result, so do not repeat its numbers. ' +
        'bar: compare groups · line or area: change over time · pie: parts of a whole (8 slices or fewer) · scatter: two numeric columns.',
      inputSchema: z.object({
        resultId: z.string().min(1).max(200).describe('The resultId of the queryData result to chart.'),
        type: z.enum(CHART_TYPES),
        title: z.string().min(1).max(120).describe("Chart title, in the user's language."),
        x: z.string().min(1).max(100).describe('Column for the x axis (categories or dates), or the pie slice labels.'),
        y: z.array(z.string().min(1).max(100)).min(1).max(4).describe('Numeric column(s) to plot; a pie uses the first.'),
        stacked: z.boolean().optional().describe('Stack the series (bar and area charts).'),
      }),
      execute: async (spec): Promise<ChartSpec> => {
        const r = results.get(spec.resultId);
        // A result from an earlier turn is not in this map; the dashboard finds it in the conversation.
        if (r) {
          const missing = [spec.x, ...spec.y].filter((c) => !r.columns.includes(c));
          if (missing.length) {
            throw new AgentToolError(`Column(s) ${missing.join(', ')} are not in that result. Its columns: ${r.columns.join(', ')}.`);
          }
          if (!r.rows.length) throw new AgentToolError('That result has no rows to chart.');
        }
        return { ...spec };
      },
      toModelOutput: () => ({ type: 'json', value: { shown: true } }),
    }),
  } satisfies ToolSet;
}
