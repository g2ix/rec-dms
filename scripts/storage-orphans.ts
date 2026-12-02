// Finds objects in the S3 bucket that no database row points to, and deletes them with --apply.
//
//   pnpm storage:orphans                 dry run: counts and sizes by folder, full list in a file
//   pnpm storage:orphans --apply         deletes the objects the dry run lists
//   --min-age-hours=N                    skip objects newer than N hours (default 24), so an upload
//                                        whose row is still being written is never touched
//
// A key counts as referenced when any schema in the database has it in files.storage_key,
// upload_intents.storage_key or signatures.image_key (recdms, recdms_test and any other copy).
// Uses .env / .env.local through scripts/with-env.mjs, the same as db:migrate.
import { writeFile } from "node:fs/promises";
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client, type _Object } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";

const KEY_COLUMNS: Array<{ table: string; column: string }> = [
  { table: "files", column: "storage_key" },
  { table: "upload_intents", column: "storage_key" },
  { table: "signatures", column: "image_key" },
];

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const minAgeHours = Number(args.find((a) => a.startsWith("--min-age-hours="))?.split("=")[1] ?? 24);
if (!Number.isFinite(minAgeHours) || minAgeHours < 0) throw new Error("--min-age-hours must be a number of hours.");

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

const bucket = required("S3_BUCKET");
const s3 = new S3Client({
  region: required("S3_REGION"),
  endpoint: required("S3_ENDPOINT"),
  forcePathStyle: true,
  credentials: { accessKeyId: required("S3_ACCESS_KEY"), secretAccessKey: required("S3_SECRET_KEY") },
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});
// The app's own connection (the 6543 pooler is reachable where 5432 often is not). The schema in the
// URL does not matter: every query names its schema.
const prisma = new PrismaClient({ datasourceUrl: required("DATABASE_URL") });

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

async function referencedKeys(): Promise<{ keys: Set<string>; sources: string[] }> {
  const keys = new Set<string>();
  const sources: string[] = [];
  for (const { table, column } of KEY_COLUMNS) {
    const schemas = await prisma.$queryRaw<Array<{ schema: string }>>`
      select table_schema as schema from information_schema.columns
      where table_name = ${table} and column_name = ${column}
    `;
    for (const { schema } of schemas) {
      const rows = await prisma.$queryRawUnsafe<Array<{ key: string | null }>>(
        `select ${quoteIdent(column)} as key from ${quoteIdent(schema)}.${quoteIdent(table)}`,
      );
      for (const row of rows) if (row.key) keys.add(row.key);
      sources.push(`${schema}.${table}.${column} (${rows.length})`);
    }
  }
  if (sources.length === 0) throw new Error("No files/upload_intents/signatures tables found. Refusing to treat every object as an orphan.");
  return { keys, sources };
}

async function listObjects(): Promise<_Object[]> {
  const all: _Object[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
    all.push(...(page.Contents ?? []));
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return all;
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

try {
  const host = new URL(required("S3_ENDPOINT")).host;
  console.log(`Bucket ${bucket} on ${host}${apply ? "  [APPLY: orphans will be deleted]" : "  [dry run]"}`);

  const [{ keys, sources }, objects] = await Promise.all([referencedKeys(), listObjects()]);
  console.log(`Referenced keys from: ${sources.join(", ")}`);

  const cutoff = Date.now() - minAgeHours * 3600_000;
  const orphans = objects.filter((o) => o.Key && !keys.has(o.Key) && (o.LastModified?.getTime() ?? 0) < cutoff);
  const recent = objects.filter((o) => o.Key && !keys.has(o.Key) && (o.LastModified?.getTime() ?? 0) >= cutoff).length;

  const byPrefix = new Map<string, { files: number; bytes: number }>();
  for (const o of orphans) {
    const prefix = o.Key!.split("/")[0];
    const entry = byPrefix.get(prefix) ?? { files: 0, bytes: 0 };
    entry.files += 1;
    entry.bytes += o.Size ?? 0;
    byPrefix.set(prefix, entry);
  }
  const totalBytes = objects.reduce((sum, o) => sum + (o.Size ?? 0), 0);
  const orphanBytes = orphans.reduce((sum, o) => sum + (o.Size ?? 0), 0);

  console.log(`\nObjects in bucket: ${objects.length} (${mb(totalBytes)})`);
  console.log(`Orphans older than ${minAgeHours}h: ${orphans.length} (${mb(orphanBytes)})`);
  if (recent > 0) console.log(`Skipped, newer than ${minAgeHours}h: ${recent}`);
  for (const [prefix, entry] of [...byPrefix].sort((a, b) => b[1].bytes - a[1].bytes)) {
    console.log(`  ${prefix.padEnd(14)} ${String(entry.files).padStart(6)} files  ${mb(entry.bytes).padStart(10)}`);
  }
  console.log(`Left after cleanup: ${mb(totalBytes - orphanBytes)}`);

  const listFile = `storage-orphans-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
  await writeFile(listFile, orphans.map((o) => `${o.Key}\t${o.Size ?? 0}\t${o.LastModified?.toISOString() ?? ""}`).join("\n") + "\n");
  console.log(`Full list: ${listFile}`);

  if (!apply) {
    console.log("\nDry run. Nothing was deleted. Re-run with --apply to delete the objects listed.");
  } else {
    let deleted = 0;
    for (let i = 0; i < orphans.length; i += 1000) {
      const batch = orphans.slice(i, i + 1000).map((o) => ({ Key: o.Key! }));
      const result = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: batch, Quiet: true } }));
      for (const error of result.Errors ?? []) console.error(`  failed ${error.Key}: ${error.Code} ${error.Message}`);
      deleted += batch.length - (result.Errors?.length ?? 0);
      console.log(`  deleted ${deleted}/${orphans.length}`);
    }
    if (deleted < orphans.length) process.exitCode = 1;
    console.log(`\nDeleted ${deleted} objects (${mb(orphanBytes)} before any failures).`);
  }
} finally {
  await prisma.$disconnect();
}
