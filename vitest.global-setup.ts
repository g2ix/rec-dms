import { config } from "dotenv";
import { execSync } from "node:child_process";
import { ensureLocalS3 } from "./src/server/test/local-s3";
import { testStorageRefusal } from "./src/server/test/test-database";

export default async function globalSetup(): Promise<(() => Promise<void>) | void> {
  config({ path: ".env.test" });
  const storageRefusal = testStorageRefusal(process.env.S3_ENDPOINT, process.env.S3_BUCKET);
  if (storageRefusal) throw new Error(`Refusing to run tests: .env.test ${storageRefusal}`);
  const stopS3 = await ensureLocalS3();

  if (process.env.DATABASE_URL) {
    execSync("pnpm exec prisma migrate deploy", {
      stdio: "inherit",
      env: process.env,
    });
  }
  return stopS3;
}
