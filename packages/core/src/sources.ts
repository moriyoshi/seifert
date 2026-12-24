/**
 * Sources (ARCHITECTURE.md, "Sources" and "Ports"): where a stack's code comes from, how a
 * request's reference is pinned to an immutable version at submission, and what the runner may
 * fetch.
 *
 * - The registry names a stack's source (`source`, parsed here per kind). `type` is a key of the
 *   deployment's `sources`; the selection behind it decides the kind (`github` or `s3`).
 * - `Source.resolve` runs in the `api` role at submission and returns a `PinnedSource`: a GitHub
 *   commit SHA, or an S3 object `versionId`. Nothing mutable (a branch, a key alone) is ever stored
 *   on a job.
 * - `Source.mint` runs in the `steps` role (Prepare) and returns short-lived access for the runner
 *   (a GitHub installation token scoped to the one repository, `contents: read`), or `null` when
 *   the runner's own identity suffices (S3).
 * - `Source.fetch` runs in the runner and returns the archive of a pinned version only. It refuses
 *   anything that does not parse as a `PinnedSource`.
 *
 * The content digest (`treeDigest`) is computed by the runner over the extracted tree, not over the
 * archive bytes: GitHub generates tarballs on the fly and does not promise byte-identical archives
 * for one commit, so a hash of the bytes could fail a correct apply. The plan job records it; an
 * apply reuses its plan's pinned source with the digest and the runner refuses a tree that differs.
 */
import { z } from "zod";
import type { RegistryIssue } from "./stack-registry.js";

export const SOURCE_KINDS = ["github", "s3"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** A key of the deployment's `sources` (the deployment schema's keyed-slot rule). */
export const SOURCE_TYPE = /^[a-z][a-z0-9]*$/;

/** Whether a text holds a C0 control character or DEL. */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * A directory or file inside a source, relative to its top: `.` for the top itself, else
 * `/`-separated segments, none of them empty, `.` or `..`, without backslashes or control
 * characters, at most 1024 characters.
 */
export function isSourceRelativePath(text: string): boolean {
  if (text === ".") return true;
  if (!text || text.length > 1024 || hasControl(text) || text.includes("\\"))
    return false;
  return text
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** Whether `child` is `parent` or below it (both `isSourceRelativePath`). */
export function sourcePathWithin(child: string, parent: string): boolean {
  if (parent === ".") return true;
  return child === parent || child.startsWith(`${parent}/`);
}

const relativeDir = z.string().refine(isSourceRelativePath, {
  message:
    "must be . or a relative path of /-separated segments without empty, . or .. segments",
});
const relativeFile = relativeDir.refine((text) => text !== ".", {
  message: "must name a file",
});

/** `owner/name` as GitHub spells it; matched case-insensitively against the API's answer. */
const GITHUB_REPO =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** Commit SHAs: SHA-1 (40 hex) or SHA-256 (64 hex) repositories, lowercase. */
export const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Seifert's tree digest (`treeDigest`). */
export const TREE_DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * S3 bucket names that work with virtual-hosted, TLS-verified requests: lowercase letters, digits
 * and inner hyphens, 3 to 63 characters. Dots are refused (they break the endpoint's wildcard
 * certificate), and so are the reserved prefixes and suffixes.
 */
const S3_BUCKET = /^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/;
const S3_BUCKET_RESERVED =
  /^(?:xn--|sthree-|amzn-s3-demo-)|(?:-s3alias|--ol-s3|--x-s3|--table-s3)$/;
/**
 * S3 keys made of S3's "safe characters" only, as `/`-separated segments without empty, `.` or `..`
 * segments, so the key appears literally in IAM resource ARNs and needs no unusual encoding.
 */
const S3_KEY_SEGMENT = /^[A-Za-z0-9!_.*'()-]+$/;
export function isS3Key(text: string): boolean {
  return (
    text.length > 0 &&
    text.length <= 1024 &&
    text
      .split("/")
      .every(
        (segment) =>
          S3_KEY_SEGMENT.test(segment) && segment !== "." && segment !== "..",
      )
  );
}
/** A key prefix of a deployment's S3 source location: segments as in `isS3Key`, ending in `/`. */
export function isS3Prefix(text: string): boolean {
  return text.endsWith("/") && isS3Key(text.slice(0, -1));
}
/**
 * S3 version IDs as S3 issues them (URL-safe text up to 1024 characters). `null` is what S3 reports
 * for an object written while versioning was off or suspended; such an object can be overwritten
 * in place, so it is never a pinned version.
 */
const S3_VERSION_ID = /^[A-Za-z0-9._+/=-]{1,1024}$/;
export function isS3VersionId(text: string): boolean {
  return S3_VERSION_ID.test(text) && text !== "null";
}

export const s3BucketSchema = z
  .string()
  .regex(S3_BUCKET, {
    message:
      "must be 3 to 63 lowercase letters, digits and inner hyphens (no dots)",
  })
  .refine((text) => !S3_BUCKET_RESERVED.test(text), {
    message: "uses a prefix or suffix S3 reserves",
  });

/** The archive format every source delivers: a gzip-compressed tar (ustar, pax, GNU names). */
export const ARCHIVE_SUFFIX = /\.(?:tar\.gz|tgz)$/;

const common = {
  type: z.string().regex(SOURCE_TYPE, {
    message: "must name a key of the deployment's sources",
  }),
  /** The root module's directory (or, with a generator, the generator's working directory). */
  path: relativeDir.default("."),
  /**
   * The part of the source the runner extracts: `path` itself by default, or an ancestor of it
   * when the root module calls local modules elsewhere in the repository (`../../modules/vpc`).
   */
  scope: relativeDir.optional(),
};

/**
 * A GitHub repository. `repoId` is the identity: names can be renamed and taken over, so the API's
 * answer must carry this ID and installation tokens are scoped to it (`repository_ids`). `repo` is
 * where the API is asked and must still name the same repository.
 */
export const githubStackSourceSchema = z.strictObject({
  ...common,
  repoId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  repo: z.string().regex(GITHUB_REPO, { message: "must be owner/name" }),
});

/**
 * One archive object in a versioned S3 bucket. A prefix of many objects cannot be pinned by one
 * `versionId`, so the source is always a single `.tar.gz` (or `.tgz`) object.
 */
export const s3StackSourceSchema = z.strictObject({
  ...common,
  bucket: s3BucketSchema,
  key: z
    .string()
    .refine(isS3Key, {
      message:
        "must be an S3 key of /-separated segments of letters, digits and !_.*'()- without empty, . or .. segments",
    })
    .refine((text) => ARCHIVE_SUFFIX.test(text), {
      message: "must name a .tar.gz or .tgz archive",
    }),
});

export type GithubStackSource = z.output<typeof githubStackSourceSchema> & {
  kind: "github";
  scope: string;
};
export type S3StackSource = z.output<typeof s3StackSourceSchema> & {
  kind: "s3";
  scope: string;
};
/** A registry entry's parsed source: the kind comes from the deployment selection `type` names. */
export type StackSource = GithubStackSource | S3StackSource;

/** What the registry knows of each deployment `sources` key. */
export interface RegistrySourceOptions {
  kind: SourceKind;
  /** For `s3`: the bucket prefixes the selection may read (its IAM policies cover only these). */
  locations?: readonly { bucket: string; prefix: string }[];
}

/**
 * Parse a registry entry's `source`. Issues carry paths relative to `at` (`stacks.<name>.source`).
 * Without `sources` (a registry checked without its deployment) the `type` must itself be a kind.
 */
export function parseStackSource(
  raw: unknown,
  at: string,
  sources?: Readonly<Record<string, RegistrySourceOptions>>,
  /**
   * The stack's name. With it, an S3 source's key must lie under `<location prefix><stack>/`, so
   * the runner's `fetch` policy can be scoped to its job's stack (`seifert:stack`).
   */
  stackName?: string,
): { ok: true; source: StackSource } | { ok: false; issues: RegistryIssue[] } {
  const fail = (path: string, message: string) => ({
    ok: false as const,
    issues: [{ path, message }],
  });
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return fail(at, "must be an object");
  const type = (raw as { type?: unknown }).type;
  if (typeof type !== "string" || !SOURCE_TYPE.test(type))
    return fail(`${at}.type`, "must name a key of the deployment's sources");
  let options: RegistrySourceOptions | undefined;
  if (sources) {
    options = Object.hasOwn(sources, type) ? sources[type] : undefined;
    if (!options)
      return fail(
        `${at}.type`,
        `no source ${JSON.stringify(type)} in the deployment`,
      );
  } else if ((SOURCE_KINDS as readonly string[]).includes(type))
    options = { kind: type as SourceKind };
  else
    return fail(
      `${at}.type`,
      `without the deployment's sources, the type must be one of ${SOURCE_KINDS.join(", ")}`,
    );
  if (options.kind === "s3" && Object.hasOwn(raw, "prefix"))
    return fail(
      `${at}.prefix`,
      "an S3 source is one archive object (key): a prefix of many objects cannot be pinned by one versionId",
    );
  const schema =
    options.kind === "github" ? githubStackSourceSchema : s3StackSourceSchema;
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        path: [at, ...issue.path.map(String)].join("."),
        message: issue.message,
      })),
    };
  const scope = parsed.data.scope ?? parsed.data.path;
  if (!sourcePathWithin(parsed.data.path, scope))
    return fail(`${at}.scope`, "must be the stack's path or an ancestor of it");
  const source = { ...parsed.data, scope, kind: options.kind } as StackSource;
  if (source.kind === "s3" && options.locations) {
    const { bucket, key } = source;
    if (
      !options.locations.some(
        (location) =>
          location.bucket === bucket && key.startsWith(location.prefix),
      )
    )
      return fail(
        `${at}.key`,
        `s3://${bucket}/${key} is outside the locations of source ${JSON.stringify(type)}`,
      );
    if (
      stackName !== undefined &&
      !options.locations.some(
        (location) =>
          location.bucket === bucket &&
          key.startsWith(`${location.prefix}${stackName}/`),
      )
    )
      return fail(
        `${at}.key`,
        `must lie under <location prefix>${stackName}/ (the stack's own prefix): the runner may read only its job's stack's archives`,
      );
  }
  return { ok: true, source };
}

/** Read the registry's view of the deployment's `sources` from their selections (S6 wires it). */
export function registrySourceOptions(
  selections: Readonly<
    Record<
      string,
      { manifest: { capabilities: Record<string, unknown> }; config: unknown }
    >
  >,
): Record<string, RegistrySourceOptions> {
  const options: Record<string, RegistrySourceOptions> = {};
  for (const [key, selection] of Object.entries(selections)) {
    const kind = selection.manifest.capabilities.sourceKind;
    if (kind !== "github" && kind !== "s3")
      throw new Error(
        `sources.${key}: the selection's manifest names no sourceKind (github or s3)`,
      );
    const locations = (selection.config as { locations?: unknown } | null)
      ?.locations;
    options[key] =
      kind === "s3"
        ? {
            kind,
            locations: Array.isArray(locations)
              ? (locations as { bucket: string; prefix: string }[])
              : [],
          }
        : { kind };
  }
  return options;
}

// Pinned sources -------------------------------------------------------------------------------

const pinnedCommon = {
  type: z.string().regex(SOURCE_TYPE),
  path: relativeDir,
  scope: relativeDir,
  /** The tree digest the plan job recorded; set on applies (`treeDigest`). */
  digest: z.string().regex(TREE_DIGEST).optional(),
};

export const pinnedGithubSourceSchema = z.strictObject({
  kind: z.literal("github"),
  ...pinnedCommon,
  repoId: githubStackSourceSchema.shape.repoId,
  repo: githubStackSourceSchema.shape.repo,
  /** The ref the request named and that allowed this commit (informational once pinned). */
  ref: z.string().min(1).max(1024),
  sha: z.string().regex(GIT_SHA, { message: "must be a full commit SHA" }),
});
export const pinnedS3SourceSchema = z.strictObject({
  kind: z.literal("s3"),
  ...pinnedCommon,
  bucket: s3BucketSchema,
  key: s3StackSourceSchema.shape.key,
  versionId: z
    .string()
    .refine(isS3VersionId, { message: "must be an S3 version ID (not null)" }),
});
export const pinnedSourceSchema = z.discriminatedUnion("kind", [
  pinnedGithubSourceSchema,
  pinnedS3SourceSchema,
]);
export type PinnedGithubSource = z.output<typeof pinnedGithubSourceSchema>;
export type PinnedS3Source = z.output<typeof pinnedS3SourceSchema>;
/** An immutable source version, as stored on jobs and plans. */
export type PinnedSource = z.output<typeof pinnedSourceSchema>;

/** Parse a pinned source; anything mutable or malformed is refused with path-named issues. */
export function parsePinnedSource(
  value: unknown,
): { ok: true; pinned: PinnedSource } | { ok: false; issues: RegistryIssue[] } {
  const parsed = pinnedSourceSchema.safeParse(value);
  if (parsed.success) return { ok: true, pinned: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: ["source", ...issue.path.map(String)].join("."),
      message: issue.message,
    })),
  };
}

/** The version a job queues and coalesces by: the commit SHA, or the S3 version ID. */
export function pinnedVersion(pinned: PinnedSource): string {
  return pinned.kind === "github" ? pinned.sha : pinned.versionId;
}

/**
 * Whether a pinned source belongs to the stack's registry entry (kind, type, identity, location,
 * path and scope). The runner checks this before fetching, so a job record cannot point a stack at
 * someone else's code.
 */
export function pinnedSourceIssues(
  stack: StackSource,
  pinned: PinnedSource,
): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  const differs = (field: string) =>
    issues.push({
      path: `source.${field}`,
      message: "differs from the stack's registry entry",
    });
  if (pinned.kind !== stack.kind) differs("kind");
  if (pinned.type !== stack.type) differs("type");
  if (pinned.path !== stack.path) differs("path");
  if (pinned.scope !== stack.scope) differs("scope");
  if (pinned.kind === "github" && stack.kind === "github") {
    if (pinned.repoId !== stack.repoId) differs("repoId");
    if (pinned.repo.toLowerCase() !== stack.repo.toLowerCase()) differs("repo");
  }
  if (pinned.kind === "s3" && stack.kind === "s3") {
    if (pinned.bucket !== stack.bucket) differs("bucket");
    if (pinned.key !== stack.key) differs("key");
  }
  return issues;
}

// Requests -------------------------------------------------------------------------------------

/**
 * What a request may say about its source. For GitHub: a fully qualified `ref` (`refs/heads/<b>`
 * or `refs/tags/<t>`), and optionally the `sha` of a commit on it. For S3: optionally the
 * `versionId` of the archive object, else its current version. Nothing else: no URL, path or code.
 */
export interface SourceRequest {
  ref?: string;
  sha?: string;
  versionId?: string;
}

export interface ResolveOptions {
  /** The merged `preconditions.allowedRefs`: exact refs a job may use (GitHub only). */
  allowedRefs?: readonly string[];
}

/** Git's ref-name rules (`git check-ref-format`), for `refs/heads/` and `refs/tags/` refs. */
export function isQualifiedRef(ref: string): boolean {
  const match = /^refs\/(?:heads|tags)\/(.+)$/.exec(ref);
  if (!match || ref.length > 1024) return false;
  const name = match[1] as string;
  if (
    hasControl(name) ||
    /[ ~^:?*[\\]/.test(name) ||
    name.includes("..") ||
    name.includes("@{") ||
    name === "@" ||
    name.endsWith("/") ||
    name.endsWith(".")
  )
    return false;
  return name
    .split("/")
    .every(
      (part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"),
    );
}

/** Check a request against the stack's source kind and the allowed refs. */
export function sourceRequestIssues(
  stack: StackSource,
  request: SourceRequest,
  options: ResolveOptions = {},
): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  if (stack.kind === "github") {
    if (request.versionId !== undefined)
      issues.push({
        path: "versionId",
        message: "a GitHub source is pinned by commit, not versionId",
      });
    if (request.ref === undefined)
      issues.push({
        path: "ref",
        message:
          "a GitHub source needs the ref to resolve (refs/heads/<branch> or refs/tags/<tag>)",
      });
    else if (!isQualifiedRef(request.ref))
      issues.push({
        path: "ref",
        message:
          "must be a valid refs/heads/<branch> or refs/tags/<tag> reference",
      });
    else if (options.allowedRefs && !options.allowedRefs.includes(request.ref))
      issues.push({
        path: "ref",
        message: `${request.ref} is not in the stack's allowedRefs`,
      });
    if (request.sha !== undefined && !GIT_SHA.test(request.sha))
      issues.push({
        path: "sha",
        message: "must be a full, lowercase commit SHA",
      });
  } else {
    if (request.ref !== undefined)
      issues.push({ path: "ref", message: "an S3 source has no refs" });
    if (request.sha !== undefined)
      issues.push({ path: "sha", message: "an S3 source has no commits" });
    if (request.versionId !== undefined && !isS3VersionId(request.versionId))
      issues.push({
        path: "versionId",
        message: "must be an S3 version ID (not null)",
      });
    if (options.allowedRefs)
      issues.push({
        path: "preconditions.allowedRefs",
        message: "allowedRefs apply to GitHub sources only",
      });
  }
  return issues;
}

// The port -------------------------------------------------------------------------------------

/** Access for the runner minted at Prepare: secret, stored only in the vault. */
export interface SourceAccess {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** What `fetch` returns: a bounded stream of a gzip-compressed tar. */
export interface SourceArchive {
  format: "tar.gz";
  /** Errors with a `SourceError` (`too-large`) once more than the adapter's limit has arrived. */
  body: ReadableStream<Uint8Array>;
  /**
   * The archive wraps everything in one top-level directory that is not part of the source
   * (GitHub's `<owner>-<repo>-<sha>/`), which the extractor strips.
   */
  stripTopLevel: boolean;
}

export type SourceErrorCode =
  /** The stack or request is malformed or of the wrong kind. */
  | "invalid"
  /** The request names something the stack does not allow (a ref, a commit not on it). */
  | "not-allowed"
  /** The ref, commit, object or version does not exist. */
  | "not-found"
  /** `fetch` was given something that is not a pinned version. */
  | "not-pinned"
  /** The backend refused access, or the repository is not the one the registry pins. */
  | "denied"
  /** The archive exceeds the adapter's limit. */
  | "too-large"
  /** The backend answered something unexpected. */
  | "corrupt"
  /** The backend could not be reached or failed; retrying may help. */
  | "unavailable";

export class SourceError extends Error {
  override name = "SourceError";
  constructor(
    readonly code: SourceErrorCode,
    message: string,
    /** The request or setting the error is about (`ref`, `sha`, `source.key`, ...). */
    readonly path = "source",
  ) {
    super(message);
  }
}

/**
 * The `Source` port (ARCHITECTURE.md, "Ports"). `resolve` returns an immutable reference; `fetch`
 * refuses anything else. Errors are `SourceError`s.
 */
export interface Source {
  readonly kind: SourceKind;
  /** At submission (`api`): pin the request to an immutable version of the stack's source. */
  resolve(
    stack: StackSource,
    request: SourceRequest,
    options?: ResolveOptions,
  ): Promise<PinnedSource>;
  /** At Prepare (`steps`): short-lived access for the runner's fetch, or `null` if none is needed. */
  mint(pinned: PinnedSource): Promise<SourceAccess | null>;
  /** In the runner: the archive of a pinned version, with the access `mint` returned. */
  fetch(
    pinned: PinnedSource,
    access: SourceAccess | null,
  ): Promise<SourceArchive>;
}

/** Refuse a `fetch` argument that is not a pinned version of this adapter's kind. */
export function requirePinned(value: unknown, kind: SourceKind): PinnedSource {
  const parsed = parsePinnedSource(value);
  if (!parsed.ok) {
    const first = parsed.issues[0];
    throw new SourceError(
      "not-pinned",
      `only a pinned source can be fetched: ${parsed.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      first?.path ?? "source",
    );
  }
  if (parsed.pinned.kind !== kind)
    throw new SourceError(
      "invalid",
      `a ${kind} source cannot fetch a ${parsed.pinned.kind} source`,
      "source.kind",
    );
  return parsed.pinned;
}

/**
 * Pass a body through while counting it; error with `too-large` past `maxBytes`. `declared` is
 * the response's Content-Length when it has one: a larger declaration is refused before reading,
 * and a body that ends short of it is `corrupt`.
 */
export function boundedBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  declared?: number,
): ReadableStream<Uint8Array> {
  if (declared !== undefined && declared > maxBytes)
    throw new SourceError(
      "too-large",
      `the archive is ${declared} bytes, over the limit of ${maxBytes}`,
    );
  const reader = body.getReader();
  let count = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await reader.read();
        if (item.done) {
          if (declared !== undefined && count !== declared)
            controller.error(
              new SourceError(
                "corrupt",
                `the archive ended after ${count} of ${declared} bytes`,
              ),
            );
          else controller.close();
          return;
        }
        count += item.value.byteLength;
        if (count > maxBytes) {
          controller.error(
            new SourceError(
              "too-large",
              `the archive exceeds the limit of ${maxBytes} bytes`,
            ),
          );
          await reader.cancel().catch(() => {});
          return;
        }
        controller.enqueue(item.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

/** A Content-Length header as a number, or undefined when absent or malformed. */
export function contentLength(headers: Headers): number | undefined {
  const raw = headers.get("content-length");
  return raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined;
}

// Tree digests ---------------------------------------------------------------------------------

/** One extracted file or symlink, by its path relative to the source's top (not the scope). */
export type TreeEntry =
  | { path: string; type: "file"; executable: boolean; sha256: string }
  | { path: string; type: "symlink"; target: string };

const utf8 = new TextEncoder();
function compareBytes(a: string, b: string): number {
  const left = utf8.encode(a);
  const right = utf8.encode(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = (left[i] as number) - (right[i] as number);
    if (difference) return difference;
  }
  return left.length - right.length;
}

/**
 * The content digest of a source tree (or a generated root): `sha256:` and the SHA-256 of
 *
 *     seifert-tree-v1\n
 *     ["<path>","f","<sha256 of the content, hex>",<executable>]\n   (a file)
 *     ["<path>","l","<target>"]\n                                       (a symlink)
 *
 * one JSON line per entry, sorted by the UTF-8 bytes of the path. Directories are implied by their
 * entries (archives differ in whether they list them); file modes count only as "executable or
 * not", which is all Git records. Ownership and timestamps are ignored. Duplicate paths are an
 * error (the extractor refuses them first).
 */
export async function treeDigest(
  entries: readonly TreeEntry[],
): Promise<string> {
  const sorted = [...entries].sort((a, b) => compareBytes(a.path, b.path));
  const lines = ["seifert-tree-v1\n"];
  let previous: string | undefined;
  for (const entry of sorted) {
    if (entry.path === previous)
      throw new Error(`duplicate tree entry ${JSON.stringify(entry.path)}`);
    previous = entry.path;
    if (entry.type === "file") {
      if (!/^[0-9a-f]{64}$/.test(entry.sha256))
        throw new Error(
          `malformed file hash for ${JSON.stringify(entry.path)}`,
        );
      lines.push(
        `${JSON.stringify([entry.path, "f", entry.sha256, entry.executable])}\n`,
      );
    } else lines.push(`${JSON.stringify([entry.path, "l", entry.target])}\n`);
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    utf8.encode(lines.join("")) as BufferSource,
  );
  return `sha256:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// Generators -----------------------------------------------------------------------------------

/** The tools Seifert can run as a generator step; each is baked into the runner image. */
export const GENERATOR_TOOLS = ["errtraq"] as const;
export type GeneratorTool = (typeof GENERATOR_TOOLS)[number];

const EXACT_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,64})?$/;

/**
 * `errtraq infra generate` on an errtraq stack file. `stackFile` is relative to the source's
 * `path` (the generator's working directory). Terraform needs a lock file the generator does not
 * write: `lockFile`, relative to `path`, is copied into the generated root.
 */
export const errtraqGeneratorSchema = z.strictObject({
  tool: z.literal("errtraq"),
  /** An exact version; the runner image must ship this one. */
  version: z.string().regex(EXACT_VERSION, {
    message: "must be an exact version (x.y.z)",
  }),
  stackFile: relativeFile,
  lockFile: relativeFile.optional(),
});
export type GeneratorSpec = z.output<typeof errtraqGeneratorSchema>;

/** What the plan record keeps of a generator step (ARCHITECTURE.md, "Sources"). */
export interface GeneratorRecord {
  tool: GeneratorTool;
  version: string;
  /** `treeDigest` of the generated root; an apply's regenerated root must match it. */
  digest: string;
}

/** Parse a registry entry's `generator` (`null` or absent: none). Unknown tools are refused. */
export function parseGenerator(
  raw: unknown,
  at: string,
  installed?: Readonly<Record<string, readonly string[]>>,
):
  | { ok: true; generator: GeneratorSpec | null }
  | { ok: false; issues: RegistryIssue[] } {
  if (raw === undefined || raw === null) return { ok: true, generator: null };
  if (typeof raw !== "object" || Array.isArray(raw))
    return {
      ok: false,
      issues: [{ path: at, message: "must be an object or null" }],
    };
  const tool = (raw as { tool?: unknown }).tool;
  if (
    typeof tool !== "string" ||
    !(GENERATOR_TOOLS as readonly string[]).includes(tool)
  )
    return {
      ok: false,
      issues: [
        {
          path: `${at}.tool`,
          message: `must be one of ${GENERATOR_TOOLS.join(", ")} (the generators the runner image ships)`,
        },
      ],
    };
  const parsed = errtraqGeneratorSchema.safeParse(raw);
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        path: [at, ...issue.path.map(String)].join("."),
        message: issue.message,
      })),
    };
  if (installed) {
    const versions = Object.hasOwn(installed, tool)
      ? installed[tool]
      : undefined;
    if (!versions?.includes(parsed.data.version))
      return {
        ok: false,
        issues: [
          {
            path: `${at}.version`,
            message: `the runner image ships ${tool} ${versions?.length ? versions.join(", ") : "in no version"}, not ${parsed.data.version}`,
          },
        ],
      };
  }
  return { ok: true, generator: parsed.data };
}
