/**
 * Study data in the AI assistant (research team only: Careteam/Admin in the dashboard's AI Chat).
 * Tool names and outputs shared by the server (src/lib/server/agent/data) and the dashboard chat.
 *
 * The assistant writes its own SQL (queryData); the database runs it as a read-only role that
 * cannot read names, contact details or free text people wrote. makeChart draws a chart from a
 * queryData result in the dashboard: the numbers never pass through the model.
 */

export const QUERY_TOOL = 'queryData';
export const CHART_TOOL = 'makeChart';
export const DATA_TOOLS: ReadonlySet<string> = new Set([QUERY_TOOL, CHART_TOOL]);

export type Cell = string | number | boolean | null;

export interface QueryOutput {
  /** The tool call's id; makeChart refers to a result by it. */
  resultId: string;
  title: string;
  /** The statement that ran. */
  sql: string;
  columns: string[];
  rows: Cell[][];
  rowCount: number;
  /** The query returned more rows than the limit; only the first rowCount are here. */
  truncated: boolean;
  ms: number;
}

export const CHART_TYPES = ['bar', 'line', 'area', 'pie', 'scatter'] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export interface ChartSpec {
  resultId: string;
  type: ChartType;
  title: string;
  /** Column for the x axis (or the pie's slice labels). */
  x: string;
  /** Numeric column(s); a pie uses the first. */
  y: string[];
  stacked?: boolean;
}
