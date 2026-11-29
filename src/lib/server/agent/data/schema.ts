import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SchemaAccess, TableAccess } from './validate';

/**
 * What the data assistant can read, from public.staff_agent_schema(): every table and view in
 * schema public with the columns the role agent_reader may select (new tables appear on their
 * own), the hidden columns, foreign keys and the value lists of CHECK constraints.
 *
 * Turned into (1) a compact text for the instructions and (2) the table/column sets the SQL
 * validator checks against. Cached for a few minutes per server process.
 */

interface RawColumn {
  name: string;
  type: string;
  comment: string | null;
}

interface RawTable {
  table: string;
  kind: 'table' | 'view';
  comment: string | null;
  rows: number | null;
  columns: RawColumn[] | null;
  hidden: string[] | null;
  references: Array<{ columns: string[]; table: string; ref_columns: string[] }> | null;
  checks: string[] | null;
}

export interface DataSchema {
  access: SchemaAccess;
  /** For the instructions. */
  text: string;
}

const TTL_MS = 5 * 60_000;
let cached: { at: number; value: DataSchema } | null = null;

/** Needs a Careteam/Admin session (the function checks it). */
export async function loadDataSchema(client: SupabaseClient): Promise<DataSchema> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  const { data, error } = await client.rpc('staff_agent_schema');
  if (error) throw error;
  const value = buildSchema(Array.isArray(data) ? (data as RawTable[]) : []);
  cached = { at: Date.now(), value };
  return value;
}

/** After a query referred to something that no longer exists, read the schema again. */
export function invalidateDataSchema() {
  cached = null;
}

const TYPE_NAMES: Record<string, string> = {
  'timestamp with time zone': 'timestamptz',
  'timestamp without time zone': 'timestamp',
  'time without time zone': 'time',
  'character varying': 'varchar',
  'double precision': 'float8',
  boolean: 'bool',
  integer: 'int',
  smallint: 'int2',
  bigint: 'int8',
};
const shortType = (t: string) => TYPE_NAMES[t] ?? t;
const oneLine = (s: string) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 200 ? `${t.slice(0, 200)}…` : t;
};

/** "CHECK ((role = ANY (ARRAY['patient'::text, …])))" → "role in ('patient', …)". */
function valueLists(checks: string[]): string[] {
  const out: string[] = [];
  for (const check of checks) {
    for (const m of check.matchAll(/(\w+)\)? = ANY \(\(?ARRAY\[([^\]]+)\]/g)) {
      const values = [...m[2].matchAll(/'((?:[^']|'')*)'/g)].map((v) => `'${v[1]}'`);
      if (values.length) out.push(`${m[1]} in (${values.join(', ')})`);
    }
  }
  return [...new Set(out)];
}

/** No row counts: the model must query for every number (an estimate here was once quoted as an answer). */
function describe(t: RawTable): string {
  const lines = [`${t.table} (${t.kind})${t.comment ? ` — ${oneLine(t.comment)}` : ''}`];
  const columns = (t.columns ?? []).map((c) => `${c.name} ${shortType(c.type)}${c.comment ? ` (${oneLine(c.comment)})` : ''}`);
  lines.push(`  columns: ${columns.join('; ')}`);
  if (t.hidden?.length) lines.push(`  hidden, not readable: ${t.hidden.join(', ')}`);
  const joins = (t.references ?? []).map(
    (r) => `${r.columns.join(', ')} → ${r.table.replace(/^public\./, '')}.${r.ref_columns.join(', ')}`,
  );
  if (joins.length) lines.push(`  joins: ${joins.join('; ')}`);
  const values = valueLists(t.checks ?? []);
  if (values.length) lines.push(`  values: ${values.join('; ')}`);
  return lines.join('\n');
}

function buildSchema(tables: RawTable[]): DataSchema {
  const map = new Map<string, TableAccess>();
  const visibleColumns = new Set<string>();
  const hiddenColumns = new Set<string>();
  for (const t of tables) {
    const columns = new Set((t.columns ?? []).map((c) => c.name));
    const hidden = new Set(t.hidden ?? []);
    map.set(t.table, { columns, hidden });
    for (const c of columns) visibleColumns.add(c);
    for (const c of hidden) hiddenColumns.add(c);
  }
  return {
    access: { tables: map, visibleColumns, hiddenColumns },
    text: tables.map(describe).join('\n'),
  };
}
