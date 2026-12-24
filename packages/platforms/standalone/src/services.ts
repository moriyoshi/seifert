import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { isS3VersionId, s3BucketSchema } from "@moriyoshi/seifert-core";
import { Hono } from "hono";

/**
 * The standalone process's local services, on one loopback port:
 *
 * - An S3-compatible archive server, enough of S3 for `source-s3` (`GET /<bucket>?versioning`,
 *   `HEAD` and `GET /<bucket>/<key>` with `versionId`): the operator puts stack archives at
 *   `<archives>/<bucket>/<key>`; a version is the SHA-256 of the content, and every version a
 *   `HEAD` reports is kept under `<archives>/.versions/`, so a pinned version stays readable after
 *   the file is replaced, as in a versioned bucket. Request signatures are not checked: it listens
 *   on loopback only, for local development.
 * - A Terraform `http` state backend at `/_state/<stack>` (`GET`, `POST`, `DELETE`, `LOCK`,
 *   `UNLOCK`), with one state file and one lock per stack name, so stacks run with remote state as
 *   the runner requires. A write while another lock is held is refused (409).
 */
export interface ServicesOptions {
  archives: string;
  states: string;
}

const STACK = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const KEY_SEGMENT = /^[A-Za-z0-9!_.*'()-]+$/;

function safeKey(key: string): boolean {
  const parts = key.split("/");
  return (
    parts.length > 0 &&
    parts.every((p) => p !== "." && p !== ".." && KEY_SEGMENT.test(p))
  );
}

async function readOrNull(
  path: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const data = await readFile(path);
    return new Uint8Array(
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function atomicWrite(path: string, data: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, data, { mode: 0o600 });
  await rename(temp, path);
}

const notFound = () =>
  new Response(
    "<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>",
    { status: 404, headers: { "content-type": "application/xml" } },
  );

export function servicesApp(options: ServicesOptions): Hono {
  const app = new Hono();
  const versionPath = (bucket: string, key: string, version: string) =>
    join(options.archives, ".versions", bucket, key, version);

  // --- Terraform http backend -----------------------------------------------------------------
  const statePath = (stack: string) => join(options.states, `${stack}.tfstate`);
  const lockPath = (stack: string) =>
    join(options.states, `${stack}.lock.json`);
  app.on(
    ["GET", "POST", "DELETE", "LOCK", "UNLOCK"],
    "/_state/:stack",
    async (c) => {
      const stack = c.req.param("stack");
      if (!STACK.test(stack)) return c.text("bad stack", 400);
      const method = c.req.method;
      const held = await readOrNull(lockPath(stack));
      const holder = held
        ? (JSON.parse(new TextDecoder().decode(held)) as { ID?: string })
        : null;
      if (method === "GET") {
        const state = await readOrNull(statePath(stack));
        return state ? new Response(state, { status: 200 }) : c.body(null, 404);
      }
      if (method === "LOCK") {
        const info = await c.req.text();
        if (holder) return new Response(held, { status: 423 });
        await atomicWrite(lockPath(stack), new TextEncoder().encode(info));
        return c.body(null, 200);
      }
      if (method === "UNLOCK") {
        const info = (await c.req.json().catch(() => ({}))) as { ID?: string };
        if (holder && info.ID && info.ID !== holder.ID)
          return new Response(held, { status: 409 });
        await rm(lockPath(stack), { force: true });
        return c.body(null, 200);
      }
      const id = c.req.query("ID");
      if (holder && holder.ID !== id)
        return new Response(held, { status: 409 });
      if (method === "DELETE") {
        await rm(statePath(stack), { force: true });
        return c.body(null, 200);
      }
      await atomicWrite(
        statePath(stack),
        new Uint8Array(await c.req.arrayBuffer()),
      );
      return c.body(null, 200);
    },
  );

  // --- S3-compatible archives -----------------------------------------------------------------
  const versioning = (bucket: string) =>
    s3BucketSchema.safeParse(bucket).success
      ? new Response(
          '<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
          { status: 200, headers: { "content-type": "application/xml" } },
        )
      : notFound();
  app.get("/:bucket", (c) =>
    c.req.query("versioning") === undefined
      ? notFound()
      : versioning(c.req.param("bucket")),
  );
  app.on(["GET", "HEAD"], "/:bucket/*", async (c) => {
    const bucket = c.req.param("bucket");
    const key = decodeURIComponent(
      new URL(c.req.url).pathname.slice(bucket.length + 2),
    );
    if (key === "" && c.req.query("versioning") !== undefined)
      return versioning(bucket);
    if (!s3BucketSchema.safeParse(bucket).success || !safeKey(key))
      return notFound();
    const requested = c.req.query("versionId");
    let data: Uint8Array<ArrayBuffer> | null;
    let version: string;
    if (requested !== undefined) {
      if (!isS3VersionId(requested) || !/^[0-9a-f]{64}$/.test(requested))
        return notFound();
      data = await readOrNull(versionPath(bucket, key, requested));
      if (!data) {
        // Not kept yet: the current file, if it is that version.
        const current = await readOrNull(join(options.archives, bucket, key));
        data =
          current &&
          createHash("sha256").update(current).digest("hex") === requested
            ? current
            : null;
      }
      version = requested;
    } else {
      data = await readOrNull(join(options.archives, bucket, key));
      version = data ? createHash("sha256").update(data).digest("hex") : "";
      if (data) {
        const kept = versionPath(bucket, key, version);
        if (!(await readOrNull(kept))) {
          await mkdir(dirname(kept), { recursive: true });
          await copyFile(join(options.archives, bucket, key), kept);
        }
      }
    }
    if (!data) return notFound();
    const headers = {
      "x-amz-version-id": version,
      "content-length": String(data.byteLength),
      "content-type": "application/gzip",
    };
    return c.req.method === "HEAD"
      ? new Response(null, { status: 200, headers })
      : new Response(data, { status: 200, headers });
  });
  return app;
}
