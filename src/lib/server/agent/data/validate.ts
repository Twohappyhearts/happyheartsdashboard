import 'server-only';
import { parse } from 'libpg-query';

/**
 * Checks a statement the data assistant wrote before it is sent to the database.
 * Parsed with the real PostgreSQL parser (libpg-query, PostgreSQL 17), then checked on the
 * syntax tree:
 *   - exactly one statement, and it is a SELECT (WITH … SELECT included);
 *   - no SELECT INTO, no FOR UPDATE / SHARE, no other statement anywhere inside it;
 *   - every table is one of the tables the assistant may read (schema public);
 *   - every function is on the allowlist below;
 *   - no "*" (column privileges hide some columns, so columns are listed by name).
 * The database enforces the same limits again (role agent_reader, read-only transaction):
 * this layer gives the model a clear message it can fix, before anything runs.
 */

export interface TableAccess {
  columns: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
}

export interface SchemaAccess {
  tables: ReadonlyMap<string, TableAccess>;
  /** Column names that are readable in at least one table. */
  visibleColumns: ReadonlySet<string>;
  /** Column names that are hidden in at least one table. */
  hiddenColumns: ReadonlySet<string>;
}

/** A statement the validator refused; the message is written for the model to fix it. */
export class SqlRejected extends Error {}

export const MAX_SQL_LENGTH = 8000;

/** Functions the assistant may call (lower case; with or without the pg_catalog prefix). */
const ALLOWED_FUNCTIONS = new Set(
  [
    // aggregates
    'count', 'sum', 'avg', 'min', 'max', 'stddev', 'stddev_samp', 'stddev_pop', 'variance', 'var_samp', 'var_pop',
    'percentile_cont', 'percentile_disc', 'mode', 'bool_and', 'bool_or', 'every', 'array_agg', 'string_agg',
    'json_agg', 'jsonb_agg', 'json_object_agg', 'jsonb_object_agg', 'corr', 'covar_pop', 'covar_samp',
    'regr_slope', 'regr_intercept', 'regr_r2', 'regr_count',
    // window
    'row_number', 'rank', 'dense_rank', 'percent_rank', 'cume_dist', 'ntile', 'lag', 'lead', 'first_value',
    'last_value', 'nth_value',
    // date and time
    'now', 'clock_timestamp', 'statement_timestamp', 'transaction_timestamp', 'date_trunc', 'date_part', 'extract',
    'age', 'make_date', 'make_time', 'make_timestamp', 'make_timestamptz', 'make_interval', 'to_char', 'to_date',
    'to_timestamp', 'timezone', 'date_bin', 'justify_days', 'justify_hours', 'justify_interval', 'isfinite',
    'generate_series', 'overlaps', 'date', 'time', 'timestamp', 'timestamptz', 'interval',
    // math and numbers
    'abs', 'ceil', 'ceiling', 'floor', 'round', 'trunc', 'sign', 'sqrt', 'cbrt', 'power', 'pow', 'exp', 'ln',
    'log', 'log10', 'mod', 'div', 'width_bucket', 'pi', 'degrees', 'radians', 'gcd', 'lcm', 'scale', 'to_number',
    'numeric', 'int2', 'int4', 'int8', 'float4', 'float8', 'num_nulls', 'num_nonnulls',
    // text
    'lower', 'upper', 'initcap', 'length', 'char_length', 'character_length', 'octet_length', 'substring', 'substr',
    'left', 'right', 'position', 'strpos', 'btrim', 'ltrim', 'rtrim', 'lpad', 'rpad', 'concat', 'concat_ws',
    'replace', 'split_part', 'reverse', 'repeat', 'format', 'translate', 'starts_with', 'regexp_replace',
    'regexp_match', 'regexp_matches', 'regexp_count', 'regexp_like', 'string_to_array', 'array_to_string', 'text',
    'like_escape', 'similar_escape', 'similar_to_escape', 'bool',
    // json
    'json_array_length', 'jsonb_array_length', 'json_typeof', 'jsonb_typeof', 'json_build_object',
    'jsonb_build_object', 'json_build_array', 'jsonb_build_array', 'json_extract_path', 'jsonb_extract_path',
    'json_extract_path_text', 'jsonb_extract_path_text', 'json_array_elements', 'jsonb_array_elements',
    'json_array_elements_text', 'jsonb_array_elements_text', 'json_object_keys', 'jsonb_object_keys', 'json_each',
    'jsonb_each', 'json_each_text', 'jsonb_each_text', 'jsonb_strip_nulls', 'to_json', 'to_jsonb',
    // arrays
    'array_length', 'cardinality', 'unnest', 'array_position', 'array_positions', 'array_remove', 'array_append',
    'array_prepend', 'array_cat', 'array_upper', 'array_lower',
  ],
);

type Node = Record<string, unknown>;

const isObject = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((x) => (isObject(x) && isObject(x.String) ? String(x.String.sval ?? '') : '')) : [];

/** Visits every node; `fn(key, value)` for each object property. */
function walk(node: unknown, fn: (key: string, value: unknown) => void) {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, fn);
    return;
  }
  if (!isObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    fn(key, value);
    walk(value, fn);
  }
}

/** Removes trailing semicolons and whitespace; the database wraps the statement in a subquery. */
export function normalizeSql(sql: string): string {
  return sql.trim().replace(/;\s*$/g, '').trim();
}

export async function validateSql(input: string, schema: SchemaAccess): Promise<string> {
  const sql = normalizeSql(input);
  if (!sql) throw new SqlRejected('The query is empty.');
  if (sql.length > MAX_SQL_LENGTH) throw new SqlRejected(`The query is too long (over ${MAX_SQL_LENGTH} characters).`);

  let tree: { stmts?: Array<{ stmt?: Node }> };
  try {
    tree = await parse(sql);
  } catch (e) {
    throw new SqlRejected(`SQL syntax error: ${e instanceof Error ? e.message : String(e)}`);
  }
  const stmts = tree.stmts ?? [];
  if (stmts.length !== 1) throw new SqlRejected('Write exactly one SELECT statement.');
  const root = stmts[0].stmt ?? {};
  if (!isObject(root.SelectStmt)) throw new SqlRejected('Only SELECT statements are allowed (WITH … SELECT is fine).');

  // Names of WITH queries, which may be used like tables.
  const cteNames = new Set<string>();
  walk(root, (key, value) => {
    if (key === 'CommonTableExpr' && isObject(value) && typeof value.ctename === 'string') cteNames.add(value.ctename);
  });

  const problems: string[] = [];
  const add = (p: string) => {
    if (!problems.includes(p)) problems.push(p);
  };

  walk(root, (key, value) => {
    if (key.endsWith('Stmt') && key !== 'SelectStmt') add('Only SELECT is allowed; the query contains another kind of statement.');
    if (key === 'intoClause') add('SELECT … INTO is not allowed.');
    if (key === 'lockingClause') add('FOR UPDATE / FOR SHARE is not allowed.');
    if (key === 'ParamRef') add('Parameters ($1) are not allowed; write the values into the query.');

    if (key === 'RangeVar' && isObject(value)) {
      const schemaName = typeof value.schemaname === 'string' ? value.schemaname : null;
      const rel = String(value.relname ?? '');
      if (!schemaName && cteNames.has(rel)) return;
      if (schemaName && schemaName !== 'public') {
        add(`Schema "${schemaName}" is not available. Use only the tables listed in the schema (schema public).`);
      } else if (!schema.tables.has(rel)) {
        add(`Table "${rel}" is not available. Use only the tables listed in the schema.`);
      }
    }

    if (key === 'FuncCall' && isObject(value)) {
      const name = strings(value.funcname);
      const fn = (name[name.length - 1] ?? '').toLowerCase();
      const prefix = name.length > 1 ? name[name.length - 2].toLowerCase() : null;
      if ((prefix && prefix !== 'pg_catalog') || !ALLOWED_FUNCTIONS.has(fn)) {
        add(`Function "${name.join('.')}" is not allowed. Use common aggregate, window, date/time, math, text, JSON or array functions.`);
      }
    }

    if (key === 'ColumnRef' && isObject(value) && Array.isArray(value.fields)) {
      const fields = value.fields as unknown[];
      if (fields.some((f) => isObject(f) && 'A_Star' in f)) {
        add('Do not use "*": list the columns you need by name (some columns are hidden for privacy).');
        return;
      }
      const column = strings(fields).at(-1) ?? '';
      if (schema.hiddenColumns.has(column) && !schema.visibleColumns.has(column)) {
        add(`Column "${column}" is hidden for privacy and cannot be read.`);
      }
    }
  });

  if (problems.length) throw new SqlRejected(problems.join(' '));
  return sql;
}
