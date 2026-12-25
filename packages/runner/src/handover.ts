/**
 * The handover of the runner's base credentials (ARCHITECTURE.md, "Runner", "Base credentials per
 * executor"; S9), shared by every executor whose platform puts them, or the key to them, in the
 * runner's environment.
 *
 * Terraform's environment is built from nothing, but Terraform's `file()` reads
 * `/proc/<pid>/environ` of any process with its uid, and the value reaches the plan JSON. The
 * runner's own environment would put into a plan:
 *
 * - on Lambda, the function role's credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
 *   `AWS_SESSION_TOKEN`);
 * - on ECS, the task role's `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` (or a full URI and its
 *   authorization token), with which a request from inside the task fetches the task role's
 *   credentials, and the task metadata and agent endpoints (`ECS_CONTAINER_METADATA_URI`,
 *   `ECS_CONTAINER_METADATA_URI_V4`, `ECS_AGENT_URI`).
 *
 * So the runner hands them over to a fresh image of itself before any job work:
 *
 * 1. {@link handOver}: the credential variables go to a 0600 file in a fresh 0700 directory under
 *    `/tmp`, and the process re-executes itself (`process.execve`, same PID) with an environment
 *    without them or the metadata variables, naming the file in {@link BASE_CREDENTIALS_FILE_ENV}.
 *    `/proc/<pid>/environ` shows the environment of the current image only. As PID 1 on ECS it
 *    re-executes through `tini` instead, which keeps PID 1 (with the scrubbed environment) and
 *    starts the runner as its child, so orphans are reaped.
 * 2. {@link takeOver}: the new image reads the file and unlinks it (and its directory) before
 *    anything else runs; no Terraform process exists yet, so nothing else can have read it. The
 *    values are kept in memory only: on ECS the runner fetches fresh base credentials from the
 *    container endpoint whenever its job session is re-assumed, for as long as the job runs.
 * 3. {@link exposedEnvirons}: the runner reads every `/proc/<pid>/environ` it can and refuses to
 *    run while one still holds any of the values, for example an init process (PID 1) that kept
 *    them. Terraform can read exactly what the runner can, so this check, made on the real platform
 *    at every start, is what makes the claim hold there.
 */

/** The init program the handover re-executes through as PID 1 (the image sets `/opt/seifert/bin/tini`). */
export const INIT_ENV = "SEIFERT_INIT";

/** The handover file's path, set only on the re-executed image. */
export const BASE_CREDENTIALS_FILE_ENV = "SEIFERT_BASE_CREDENTIALS_FILE";

/** Handed over to the new image and kept in memory: the base credentials or the way to them. */
export const BASE_CREDENTIAL_VARIABLES = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
] as const;

/**
 * Removed at the handover: the runner has no use for them, so they are handed over only for the
 * exposure check to look for.
 */
export const DROPPED_VARIABLES = [
  "ECS_CONTAINER_METADATA_URI",
  "ECS_CONTAINER_METADATA_URI_V4",
  "ECS_AGENT_URI",
] as const;

/** Refused: they name a token file, which Terraform could read with `file()` as well. */
export const REFUSED_VARIABLES = [
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
] as const;

export type BaseCredentialVariable = (typeof BASE_CREDENTIAL_VARIABLES)[number];
export type DroppedVariable = (typeof DROPPED_VARIABLES)[number];
export type HandedOver = Partial<Record<BaseCredentialVariable, string>>;

/** The handover file's content. */
interface HandOverFile {
  handed: HandedOver;
  dropped: Partial<Record<DroppedVariable, string>>;
}

export class HandOverError extends Error {
  override name = "HandOverError";
}

const isOneOf = (list: readonly string[], name: string) => list.includes(name);

/**
 * Whether the process is a first image that must hand its base credentials over: any credential or
 * metadata variable is set and the handover has not happened. `always` (the Lambda runtime) hands
 * over even without them, so that their absence is reported rather than ignored.
 */
export function needsHandOver(
  environment: Readonly<Record<string, string | undefined>>,
  always = false,
): boolean {
  if (environment[BASE_CREDENTIALS_FILE_ENV] !== undefined) return false;
  return (
    always ||
    [...BASE_CREDENTIAL_VARIABLES, ...DROPPED_VARIABLES].some(
      (name) => environment[name] !== undefined,
    )
  );
}

export interface HandOverDeps {
  mkdtemp(prefix: string): string;
  writeFile(path: string, data: string, mode: number): void;
  execve(file: string, args: string[], env: Record<string, string>): never;
  execPath: string;
  /** `process.execArgv` and `process.argv.slice(1)`: what re-executes the same program. */
  args: string[];
  /** The handover directory's parent (`/tmp`). */
  tmp: string;
  /**
   * An init program (the image's static `tini`) to re-execute through when the runner is PID 1
   * (ECS without an init process): it becomes PID 1 with the scrubbed environment, reaps orphans
   * re-parented to it (Node cannot) and forwards SIGTERM and SIGINT to the runner, its only child.
   */
  init?: string;
}

/**
 * Stage 1: write the base credential variables to a 0600 file and re-execute without them and
 * without the metadata variables. Every other variable is kept (the platform's non-secret ones, the
 * `SEIFERT_*` settings). Refuses an environment with no usable base credentials (static keys, or a
 * container credentials URI) or with a token file variable.
 */
export function handOver(
  environment: Readonly<Record<string, string | undefined>>,
  deps: HandOverDeps,
): never {
  for (const name of REFUSED_VARIABLES)
    if (environment[name] !== undefined)
      throw new HandOverError(
        `${name} is not supported: Terraform could read the token file it names`,
      );
  const handed: HandedOver = {};
  for (const name of BASE_CREDENTIAL_VARIABLES) {
    const value = environment[name];
    if (value !== undefined && value !== "") handed[name] = value;
  }
  const dropped: HandOverFile["dropped"] = {};
  for (const name of DROPPED_VARIABLES) {
    const value = environment[name];
    if (value !== undefined && value !== "") dropped[name] = value;
  }
  const usable =
    (handed.AWS_ACCESS_KEY_ID !== undefined &&
      handed.AWS_SECRET_ACCESS_KEY !== undefined) ||
    handed.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI !== undefined ||
    handed.AWS_CONTAINER_CREDENTIALS_FULL_URI !== undefined;
  if (!usable)
    throw new HandOverError(
      "the runner has no base credentials (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or AWS_CONTAINER_CREDENTIALS_RELATIVE_URI or AWS_CONTAINER_CREDENTIALS_FULL_URI)",
    );
  const dir = deps.mkdtemp(`${deps.tmp.replace(/\/+$/, "")}/seifert-base-`);
  const file = `${dir}/credentials.json`;
  const content: HandOverFile = { handed, dropped };
  deps.writeFile(file, JSON.stringify(content), 0o600);
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment))
    if (
      value !== undefined &&
      !isOneOf(BASE_CREDENTIAL_VARIABLES, name) &&
      !isOneOf(DROPPED_VARIABLES, name)
    )
      next[name] = value;
  next[BASE_CREDENTIALS_FILE_ENV] = file;
  if (deps.init !== undefined)
    return deps.execve(
      deps.init,
      [deps.init, "--", deps.execPath, ...deps.args],
      next,
    );
  return deps.execve(deps.execPath, [deps.execPath, ...deps.args], next);
}

export interface TakeOverDeps {
  readFile(path: string): string;
  unlink(path: string): void;
  rmdir(path: string): void;
}

/**
 * Stage 2: read and remove the handover file. Returns the handed-over variables (to be kept in
 * memory only), every value the exposure check must look for, and the environment the runner works
 * with.
 */
export function takeOver(
  environment: Readonly<Record<string, string | undefined>>,
  deps: TakeOverDeps,
): {
  handed: HandedOver;
  secrets: string[];
  environment: Record<string, string | undefined>;
} {
  const file = environment[BASE_CREDENTIALS_FILE_ENV];
  if (!file || !/^\/[^\0]*\/seifert-base-[^/]+\/credentials\.json$/.test(file))
    throw new HandOverError(`${BASE_CREDENTIALS_FILE_ENV} is malformed`);
  for (const name of [...BASE_CREDENTIAL_VARIABLES, ...DROPPED_VARIABLES])
    if (environment[name] !== undefined)
      throw new HandOverError(`${name} survived the handover`);
  let text: string;
  try {
    text = deps.readFile(file);
  } finally {
    try {
      deps.unlink(file);
    } catch {}
    try {
      deps.rmdir(file.slice(0, file.lastIndexOf("/")));
    } catch {}
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const isRecord = (object: unknown): object is Record<string, unknown> =>
    typeof object === "object" && object !== null && !Array.isArray(object);
  const strings = (object: unknown, names: readonly string[]) =>
    isRecord(object) &&
    Object.entries(object).every(
      ([name, v]) => isOneOf(names, name) && typeof v === "string",
    );
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(",") !== "dropped,handed" ||
    !strings(value.handed, BASE_CREDENTIAL_VARIABLES) ||
    !strings(value.dropped, DROPPED_VARIABLES) ||
    Object.keys(value.handed as object).length === 0
  )
    throw new HandOverError("the handed-over credentials are malformed");
  const parsed = value as unknown as HandOverFile;
  const rest = { ...environment };
  delete rest[BASE_CREDENTIALS_FILE_ENV];
  return {
    handed: { ...parsed.handed },
    secrets: [
      ...Object.values(parsed.handed),
      ...Object.values(parsed.dropped),
    ] as string[],
    environment: rest,
  };
}

export interface ProcDeps {
  /** The entries of `/proc`; throws when there is no `/proc`. */
  list(): string[];
  /** `/proc/<pid>/environ`, or null when it cannot be read (another uid, a process gone). */
  environ(pid: string): string | null;
}

/**
 * Stage 3: the processes whose environment (as `/proc/<pid>/environ` shows it to this uid, and so
 * to Terraform) holds any of the secrets. Fails closed: no readable `/proc` is an error.
 */
export function exposedEnvirons(
  secrets: readonly string[],
  deps: ProcDeps,
): string[] {
  const needles = secrets.filter((secret) => secret.length >= 8);
  if (!needles.length) throw new HandOverError("no secrets to look for");
  let entries: string[];
  try {
    entries = deps.list();
  } catch {
    throw new HandOverError(
      "/proc cannot be read, so the runner cannot check that Terraform cannot read its base credentials",
    );
  }
  const exposed: string[] = [];
  let read = 0;
  for (const pid of entries) {
    if (!/^[0-9]+$/.test(pid)) continue;
    const environ = deps.environ(pid);
    if (environ === null) continue;
    read += 1;
    if (needles.some((needle) => environ.includes(needle))) exposed.push(pid);
  }
  if (read === 0)
    throw new HandOverError(
      "no /proc/<pid>/environ was readable, not even the runner's own: the check cannot be made",
    );
  return exposed;
}
