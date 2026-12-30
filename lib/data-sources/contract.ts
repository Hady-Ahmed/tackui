import { z } from "zod";

export const DATA_SOURCE_DEP = "data_source_grant";
export const DATA_SOURCE_MAX = 5;

export const DATA_SOURCE_ENGINES = {
  postgres: { label: "PostgreSQL", port: 5432 },
  mysql: { label: "MySQL", port: 3306 },
  mssql: { label: "SQL Server", port: 1433 },
  snowflake: { label: "Snowflake" },
} as const;

export type DataSourceEngine = keyof typeof DATA_SOURCE_ENGINES;

export const dataSourceIdsSchema = z.array(z.uuid()).max(DATA_SOURCE_MAX)
  .refine((ids) => new Set(ids).size === ids.length, "Select each data source once.");

const name = z.string().trim().min(1, "Enter a source name.").max(100);
const field = z.string().trim().min(1).max(255).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), "Remove control characters.");
const host = z.string().trim().min(1).max(253)
  .regex(/^(?:[a-z\d][a-z\d.-]*|[\da-f:]+)$/i, "Enter a hostname or IP address.");
const network = {
  host,
  port: z.number().int().min(1).max(65535),
  database: field,
  username: field,
  tls: z.boolean().default(true),
};
const optionalField = z.union([field, z.literal("")]).optional();

export const dataSourceSettingsSchema = z.discriminatedUnion("engine", [
  z.object({ engine: z.literal("postgres"), ...network }),
  z.object({ engine: z.literal("mysql"), ...network }),
  z.object({ engine: z.literal("mssql"), ...network }),
  z.object({
    engine: z.literal("snowflake"),
    account: z.string().trim().min(3).max(120).regex(/^[a-z\d_]+-[a-z\d_]+$/i, "Use the organization-account identifier."),
    username: field,
    database: field,
    warehouse: field,
    role: optionalField,
  }),
]);

const credential = z.string().min(1, "Enter a credential.").max(12_000);

export const createDataSourceSchema = z.object({
  name,
  settings: dataSourceSettingsSchema,
  secret: credential,
});
export const updateDataSourceSchema = createDataSourceSchema.extend({ secret: credential.optional() });
export const testDataSourceSchema = updateDataSourceSchema.extend({ id: z.uuid().optional() });

export const DATA_SOURCE_GUIDE_FIELDS = {
  whenToUse: { label: "When to use it", maxLength: 600 },
  importantTables: { label: "Important tables and views", maxLength: 800 },
  definitionsAndCaveats: { label: "Definitions and caveats", maxLength: 1200 },
} as const;

function guideText(maxLength: number) {
  return z.string().trim().max(maxLength)
    .refine((value) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value), "Remove invalid text characters.");
}

export const dataSourceGuideSchema = z.strictObject({
  whenToUse: guideText(DATA_SOURCE_GUIDE_FIELDS.whenToUse.maxLength).default(""),
  importantTables: guideText(DATA_SOURCE_GUIDE_FIELDS.importantTables.maxLength).default(""),
  definitionsAndCaveats: guideText(DATA_SOURCE_GUIDE_FIELDS.definitionsAndCaveats.maxLength).default(""),
});

export type DataSourceGuide = z.infer<typeof dataSourceGuideSchema>;
export const dataSourceGuideFields = Object.keys(DATA_SOURCE_GUIDE_FIELDS) as (keyof DataSourceGuide)[];

export type DataSourceSettings = z.infer<typeof dataSourceSettingsSchema>;
export type DataSourceInput = z.infer<typeof createDataSourceSchema>;
export type DataSourceSummary = { id: string; name: string; engine: DataSourceEngine; guide?: DataSourceGuide; settings?: DataSourceSettings };
