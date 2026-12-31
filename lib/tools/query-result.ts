import { z } from "zod";

export const DATA_QUERY_TOOL = "query_data_source";
export const SAVED_QUERY_TOOL = "save_data_source_result";
export const SAVED_QUERY_PAGE_SIZE = 50;
export const QUERY_SQL_FILENAME = "query.sql";
const MAX_SAVED_ROWS = 500;
const queryRow = z.record(z.string(), z.json());

const chartSpec = z.object({
  kind: z.enum(["bar", "line"]),
  title: z.string().trim().min(1).max(120),
  x: z.string(),
  series: z.array(z.string()).min(1).max(6),
});

const queryDetailsBase = z.object({
  row_limit: z.number().int().min(1).max(MAX_SAVED_ROWS),
});

const queryDetails = z.union([
  queryDetailsBase.extend({ sql: z.string().min(1).max(16_000) }),
  queryDetailsBase.extend({
    sql: z.null(),
    sql_unavailable: z.discriminatedUnion("reason", [
      z.object({
        reason: z.literal("size_limit"),
        max_bytes: z.number().int().positive(),
        download: z.object({ id: z.uuid(), thread_id: z.string().min(1).max(200) }).optional(),
        download_unavailable: z.literal(true).optional(),
      }),
      z.object({ reason: z.literal("render_failed") }),
    ]),
  }),
]);

const queryResult = z.object({
  source: z.string(),
  columns: z.array(z.string()).min(1).max(20),
  rows: z.array(queryRow).max(100),
  truncated: z.boolean(),
  truncation: z.discriminatedUnion("reason", [
    z.object({ reason: z.literal("row_limit"), limit: z.number().int().min(1).max(MAX_SAVED_ROWS) }),
    z.object({ reason: z.literal("size_limit"), limit: z.number().int().min(1).max(256_000) }),
  ]).optional(),
  query_details: queryDetails.optional(),
  chart: chartSpec.optional(),
  chart_error: z.string().optional(),
});

const savedResultMetadata = queryResult.omit({ rows: true }).extend({
  row_count: z.number().int().min(0).max(MAX_SAVED_ROWS),
  queried_at: z.iso.datetime({ offset: true }).optional(),
  expires_at: z.iso.datetime({ offset: true }).optional(),
});

export const savedResultReference = savedResultMetadata.extend({
  result_id: z.uuid(),
  thread_id: z.string().min(1).max(200),
  run_id: z.string().min(1).max(200).optional(),
});

const savedResultPage = savedResultMetadata.extend({
  rows: z.array(queryRow).max(SAVED_QUERY_PAGE_SIZE),
  chart_rows: z.array(queryRow).max(MAX_SAVED_ROWS).optional(),
});

const expiredSavedResult = z.object({
  status: z.literal("expired"),
  queried_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }),
});

export const savedResultRead = z.union([expiredSavedResult, savedResultPage]);
export type ExpiredSavedResult = z.infer<typeof expiredSavedResult>;

export const savedResultExport = savedResultMetadata.extend({
  rows: z.array(queryRow).max(MAX_SAVED_ROWS),
});

export type QueryResult = z.infer<typeof queryResult>;
export type QueryChartSpec = z.infer<typeof chartSpec>;
export type QueryDetails = z.infer<typeof queryDetails>;
type Cell = QueryResult["rows"][number][string];

const decimal = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export function chartNumber(value: Cell): number | null {
  const number = typeof value === "string" && decimal.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
}

export function parseQueryResult(value: unknown): QueryResult | null {
  const parsed = queryResult.safeParse(value);
  if (!parsed.success) return null;
  const result = parsed.data;
  const { chart, columns, rows } = result;
  if (new Set(columns).size !== columns.length ||
      rows.some((row) => columns.some((column) => !Object.hasOwn(row, column)))) return null;

  if (chart) {
    const keys = [chart.x, ...chart.series];
    if (new Set(keys).size !== keys.length || keys.some((key) => !columns.includes(key))) return null;
    if (rows.some((row) => row[chart.x] === null || typeof row[chart.x] === "object")) return null;
    for (const key of chart.series) {
      const values = rows.map((row) => row[key]).filter((cell) => cell !== null);
      if (!values.length || values.some((cell) => chartNumber(cell) === null)) return null;
    }
  }
  return result;
}

export function queryCellText(value: Cell): string {
  if (value === null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

export function queryColumnLabels(columns: string[]): Map<string, string> {
  const labels = columns.map((column) => column.replace(/^c\d+_/, "").replaceAll("_", " "));
  return new Map(columns.map((column, index) => [
    column,
    labels.indexOf(labels[index]) === labels.lastIndexOf(labels[index]) ? labels[index] : column,
  ]));
}

function csvCell(value: Cell): string {
  let text = queryCellText(value);
  if (typeof value === "string" && !decimal.test(value) && /^[\s\uFEFF]*[=+@-]|^[\r\n\t]/.test(value)) {
    text = "'" + text;
  }
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function queryResultCsv({ columns, rows }: Pick<QueryResult, "columns" | "rows">): string {
  const labels = queryColumnLabels(columns);
  const headers = columns.map((column) => labels.get(column) ?? column);
  const records = [headers, ...rows.map((row) => columns.map((column) => row[column]))];
  return records.map((record) => record.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
