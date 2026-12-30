import { randomUUID } from "node:crypto";
import { decryptSecret, encryptSecret } from "@/lib/crypto/encrypt";
import { query } from "@/lib/db/pg";
import { dataSourceSettingsSchema, type DataSourceGuide, type DataSourceInput, type DataSourceSettings } from "./contract";

interface SourceRow {
  id: string;
  name: string;
  settings: DataSourceSettings;
  guide: DataSourceGuide | null;
  revision: number;
}

interface SourceSecretRow extends SourceRow {
  secret: string;
}

export async function listDataSources(orgId: string): Promise<SourceRow[]> {
  return (await query<SourceRow>(
    "SELECT id, name, settings, guide, revision FROM data_sources WHERE org_id = $1 ORDER BY name, id",
    [orgId],
  )).rows;
}

export async function getDataSource(orgId: string, id: string): Promise<SourceRow | null> {
  return (await query<SourceRow>(
    "SELECT id, name, settings, guide, revision FROM data_sources WHERE org_id = $1 AND id = $2", [orgId, id],
  )).rows[0] ?? null;
}

export async function findMissingDataSources(orgId: string, ids: string[]) {
  const available = new Set((await listDataSources(orgId)).map(({ id }) => id));
  return ids.filter((id) => !available.has(id));
}

export async function loadDataSource(orgId: string, id: string): Promise<SourceSecretRow | null> {
  const [row] = (await query<SourceSecretRow>(
    "SELECT id, name, settings, guide, revision, secret FROM data_sources WHERE org_id = $1 AND id = $2", [orgId, id],
  )).rows;
  return row ? { ...row, settings: dataSourceSettingsSchema.parse(row.settings), secret: decryptSecret(row.secret) } : null;
}

export async function createDataSource(orgId: string, source: DataSourceInput): Promise<SourceRow | null> {
  return (await query<SourceRow>(
    `INSERT INTO data_sources (id, org_id, name, settings, secret) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, name) DO NOTHING RETURNING id, name, settings, guide, revision`,
    [randomUUID(), orgId, source.name, JSON.stringify(source.settings), encryptSecret(source.secret)],
  )).rows[0] ?? null;
}

export async function updateDataSource(
  orgId: string, id: string, source: DataSourceInput, revision: number,
): Promise<SourceRow | null> {
  const secret = encryptSecret(source.secret);
  return (await query<SourceRow>(
    `UPDATE data_sources SET name = $3, settings = $4, secret = $5, revision = revision + 1
     WHERE org_id = $1 AND id = $2 AND revision = $6
     RETURNING id, name, settings, guide, revision`,
    [orgId, id, source.name, JSON.stringify(source.settings), secret, revision],
  )).rows[0] ?? null;
}

export async function updateDataSourceGuide(orgId: string, id: string, guide: DataSourceGuide): Promise<SourceRow | null> {
  return (await query<SourceRow>(
    `UPDATE data_sources SET guide = $3 WHERE org_id = $1 AND id = $2
     RETURNING id, name, settings, guide, revision`,
    [orgId, id, Object.values(guide).some(Boolean) ? JSON.stringify(guide) : null],
  )).rows[0] ?? null;
}

export async function deleteDataSource(orgId: string, id: string): Promise<boolean> {
  return !!(await query("DELETE FROM data_sources WHERE org_id = $1 AND id = $2", [orgId, id])).rowCount;
}
