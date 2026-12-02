import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import S3rver from "s3rver";

const LOOPBACK = new Set(["127.0.0.1", "localhost"]);
const CORS = `<CORSConfiguration>
  <CORSRule>
    <AllowedOrigin>*</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedHeader>*</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <MaxAgeSeconds>3000</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>`;

function listening(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * When S3_ENDPOINT is a local address and nothing listens there (no MinIO, no `node scripts/s3-local.mjs`),
 * starts s3rver on it with S3_BUCKET, in a temporary folder that is thrown away on stop.
 * Returns the stop function, or undefined when it started nothing.
 */
export async function ensureLocalS3(env: NodeJS.ProcessEnv = process.env): Promise<(() => Promise<void>) | undefined> {
  if (!env.S3_ENDPOINT) return undefined;
  const url = new URL(env.S3_ENDPOINT);
  if (!LOOPBACK.has(url.hostname)) return undefined;
  const port = Number(url.port || 80);
  if (await listening(url.hostname, port)) return undefined;

  const directory = await mkdtemp(path.join(os.tmpdir(), "recdms-s3-"));
  const server = new S3rver({
    address: url.hostname,
    port,
    silent: true,
    directory,
    resetOnClose: true,
    vhostBuckets: false,
    // s3rver knows one key pair, S3RVER / S3RVER, so .env.test must use it.
    configureBuckets: [{ name: env.S3_BUCKET || "recdms-files", configs: [CORS] }],
  });
  await server.run();
  return async () => {
    await server.close();
  };
}
