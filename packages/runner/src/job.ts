import { createHash } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
  analyzeProvisioners,
  type ChangeScope,
  type ChangeSummary,
  checkLockedProviders,
  checkPlanProviders,
  checkSelectedProviders,
  deniedProviderEntries,
  type ExcludedChange,
  type ExclusionOptions,
  type ExclusionOutcome,
  type ExclusionWarning,
  effectiveAllowList,
  evaluateChangeWindows,
  evaluatePlanPreconditions,
  exclusionOptionsFromScan,
  extendExclusion,
  type FingerprintKey,
  type GeneratorRecord,
  isChanging,
  jobTagIssues,
  type LockedProvider,
  matchesScope,
  mergePreconditions,
  mergeProvisionerMode,
  type Plan,
  type Preconditions,
  type ProvisionerPolicy,
  parseConstraints,
  parseLockFile,
  parsePinnedSource,
  parsePlan,
  parseVersion,
  pinnedSourceIssues,
  planFingerprint,
  providerObligations,
  SourceError,
  type SourceScanIssue,
  satisfiesConstraints,
  scanCoverageIssues,
  scanModuleSources,
  summarizeChanges,
  validateJobVariables,
  verifyTargetedPlan,
} from "@moriyoshi/seifert-core";
import { ArchiveError, extractArchive } from "./archive.js";
import {
  type AwsCredentials,
  startCredentialsEndpoint,
} from "./credentials-endpoint.js";
import { runGenerator } from "./generator.js";
import { startSlotEndpoints } from "./imds-endpoint.js";
import { loadModuleSources } from "./module-sources.js";
import type {
  ApplyJob,
  ArtifactPointer,
  PlanJob,
  RunnerContext,
  RunnerSlot,
  RunnerStack,
  UnlockJob,
} from "./ports.js";
import { SecretScanner } from "./redaction.js";
import { type CommandResult, TerraformDriver } from "./terraform.js";

/**
 * The job program (ARCHITECTURE.md, "Runner"): for a plan, pre-init checks, `init`, `plan`, the
 * provider and provisioner checks with a targeted re-plan where needed, the plan-phase
 * preconditions, fingerprints and artifacts; for an apply, the same pre-init checks, then the
 * saved plan's hash, the plan-phase checks again, the fingerprints, and `apply`.
 *
 * The runner reports a status; status transitions on the job record belong to the orchestrator.
 */

export type RunnerStatus =
  | "PLANNED"
  | "NO_APPLICABLE_CHANGES"
  | "SUCCEEDED"
  | "PRECONDITION_FAILED"
  | "FAILED"
  | "TIMED_OUT"
  | "CANCELLED";

export interface RunnerIssue {
  path: string;
  message: string;
}

export interface RunnerCheck {
  path: string;
  passed: boolean;
  message: string;
}

export type RunnerWarning =
  | ExclusionWarning
  /** The source scan could not be used, so exclusion stayed at its most conservative. */
  | { kind: "source-scan"; issues: SourceScanIssue[] };

export interface PlanRecord {
  /** SHA-256 of `plan.bin`, hex. */
  sha256: string;
  /** SHA-256 of the plan JSON, hex. */
  jsonSha256: string;
  fingerprint: string;
  obligationFingerprints: Record<string, string>;
  /** The changing instances each obligation's scope matched (the evaluator drops empty ones). */
  obligationChanges: Record<string, string[]>;
  summary: ChangeSummary;
  terraformVersion: string;
  /** `treeDigest` of the fetched source (the scope), for the plan record and the apply's check. */
  sourceDigest: string;
  /** The generator step that produced the planned root. */
  generator?: GeneratorRecord;
  /** Obligations the plan requires because of the providers or provisioner exceptions it uses. */
  requiredObligations: string[];
  exclusion?: { round: number; targets: string[]; excluded: ExcludedChange[] };
}

export interface RunnerReport {
  status: RunnerStatus;
  issues: RunnerIssue[];
  checks: RunnerCheck[];
  warnings: RunnerWarning[];
  /** After a timeout or cancellation: whether Terraform may still hold the state lock. */
  lock?: { mayBeHeld: boolean; id?: string };
  artifacts: ArtifactPointer[];
  plan?: PlanRecord;
}

class Stop extends Error {
  constructor(
    readonly status: RunnerStatus,
    readonly issues: RunnerIssue[],
    readonly lock?: { mayBeHeld: boolean; id?: string },
  ) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join("; ") || status);
  }
}

const refuse = (issues: RunnerIssue[]) =>
  new Stop("PRECONDITION_FAILED", issues);
const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

function inside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep))
  );
}

/** Turn a failed Terraform command into the job's outcome. */
function commandStop(result: CommandResult): Stop {
  const lock =
    result.lockMayBeHeld || result.lockId
      ? {
          mayBeHeld: result.lockMayBeHeld,
          ...(result.lockId ? { id: result.lockId } : {}),
        }
      : undefined;
  if (result.redaction)
    return new Stop(
      "FAILED",
      [
        {
          path: "output",
          message: `terraform ${result.command} output matched the ${result.redaction.pattern} pattern at offset ${result.redaction.offset}; the rest of its output was withheld`,
        },
      ],
      lock,
    );
  const { supervised } = result;
  if (supervised.timedOut)
    return new Stop(
      "TIMED_OUT",
      [
        {
          path: "deadline",
          message: `terraform ${result.command} reached the ${supervised.abrupt ? "hard" : "soft"} deadline`,
        },
      ],
      lock ?? { mayBeHeld: false },
    );
  if (supervised.cancelled)
    return new Stop(
      "CANCELLED",
      [
        {
          path: "cancel",
          message: `terraform ${result.command} was cancelled`,
        },
      ],
      lock ?? { mayBeHeld: false },
    );
  return new Stop(
    "FAILED",
    [
      {
        path: `terraform.${result.command}`,
        message: `terraform ${result.command} exited with ${supervised.exitCode ?? supervised.signal}`,
      },
    ],
    lock,
  );
}

interface Prepared {
  driver: TerraformDriver;
  scanner: SecretScanner;
  scratch: string;
  merged: Preconditions;
  policy: ProvisionerPolicy;
  locked: LockedProvider[];
  allow: ReturnType<typeof effectiveAllowList>;
  terraformVersion: string;
  sourceDigest: string;
  generator?: GeneratorRecord;
  /** Exclusion options from the source scan, or `undefined` when the scan cannot be used. */
  scanned:
    | { ok: true; scan: Parameters<typeof exclusionOptionsFromScan>[0] }
    | { ok: false; issues: SourceScanIssue[] };
  checks: RunnerCheck[];
  warnings: RunnerWarning[];
  log: string[];
}

async function run<T extends PlanJob | ApplyJob | UnlockJob>(
  job: T,
  context: RunnerContext,
  body: (
    prepared: Prepared,
  ) => Promise<Omit<RunnerReport, "checks" | "warnings">>,
): Promise<RunnerReport> {
  const checks: RunnerCheck[] = [];
  const warnings: RunnerWarning[] = [];
  const log: string[] = [];
  const artifacts: ArtifactPointer[] = [];
  let report: Omit<RunnerReport, "checks" | "warnings">;
  let base: string | undefined;
  let endpoint: { close(): Promise<void> } | undefined;
  try {
    const prepared = await prepare(
      job,
      context,
      checks,
      warnings,
      log,
      async (dir) => {
        base = dir;
      },
    );
    endpoint = prepared.endpoint;
    report = await body(prepared.prepared);
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    report = {
      status: error.status,
      issues: error.issues,
      artifacts: [],
      ...(error.lock ? { lock: error.lock } : {}),
    };
  } finally {
    await endpoint?.close();
    if (base) await rm(base, { recursive: true, force: true });
  }
  if (log.length)
    artifacts.push(
      await context.artifacts.put(
        "terraform.log",
        new TextEncoder().encode(log.join("")),
        "text/plain; charset=utf-8",
      ),
    );
  return {
    ...report,
    checks,
    warnings,
    artifacts: [...report.artifacts, ...artifacts],
  };
}

async function prepare(
  job: PlanJob | ApplyJob | UnlockJob,
  context: RunnerContext,
  checks: RunnerCheck[],
  warnings: RunnerWarning[],
  log: string[],
  created: (dir: string) => Promise<void>,
): Promise<{
  prepared: Prepared;
  endpoint: { close(): Promise<void> };
}> {
  const stack: RunnerStack = job.stack;
  const progress = (step: string, message: string) =>
    context.progress?.({ step, message });
  // Credential slots (S8): every slot of the stack needs its session, and only those.
  // A force-unlock initializes the backend only, with the target role: it serves no slots.
  const stackSlots =
    job.kind === "unlock" ? [] : (stack.credentials?.slots ?? []);
  const lent = context.slots ?? [];
  const slotIssues = stackSlots
    .filter((slot) => !lent.some((l) => l.id === slot.id))
    .map((slot) => ({
      path: `stack.credentials.slots.${slot.id}`,
      message: `slot ${slot.id} holds no credentials for this run`,
    }));
  for (const l of lent)
    if (!stackSlots.some((slot) => slot.id === l.id))
      slotIssues.push({
        path: `stack.credentials.slots.${l.id}`,
        message: `slot ${l.id} is not one of the stack's`,
      });
  if (slotIssues.length) throw refuse(slotIssues);
  // The API validates a request's variables at submission (`Scheduler.submit`); the runner checks
  // them again against the stack it was given, so a tampered job record cannot add inputs.
  if (job.kind === "plan") {
    const invalid = validateJobVariables(stack.variables ?? {}, job.variables);
    if (invalid.length) throw refuse(invalid);
  }
  const { merged, issues } = mergePreconditions(
    stack.preconditions ?? {},
    job.request?.preconditions,
  );
  const mode = mergeProvisionerMode(
    stack.provisioners.mode,
    job.request?.provisionerMode,
  );
  if (issues.length || mode.issues.length)
    throw refuse([...issues, ...mode.issues]);
  const now = context.now();
  if (!(job.deadline > now) || !(job.graceMs >= 0))
    throw new Stop("FAILED", [
      {
        path: "deadline",
        message: "the job's deadline has passed or its grace is negative",
      },
    ]);
  // The token's sha claim is checked by the API at submission and NEEDS_ATTENTION by the
  // scheduler at acquisition; the caller identity below. Required job tags were checked at
  // submission and are checked again here, against the merged preconditions.
  const tagIssues = jobTagIssues(merged.requiredJobTags, job.tags);
  if (tagIssues.length) throw refuse(tagIssues);
  // A force-unlock changes no infrastructure, so change windows do not hold it back.
  if (job.kind !== "unlock") {
    const windows = evaluateChangeWindows(merged.changeWindows, {
      phase: job.kind,
      start: now,
      deadline: job.deadline,
    });
    checks.push(...windows.results);
    if (!windows.passed)
      throw refuse(
        windows.results
          .filter((r) => !r.passed)
          .map(({ path, message }) => ({ path, message })),
      );
  }

  if (!/^[A-Za-z0-9_-]{1,128}$/.test(job.jobId))
    throw new Stop("FAILED", [{ path: "jobId", message: "malformed job ID" }]);
  await mkdir(context.workRoot, { recursive: true, mode: 0o700 });
  // Short names: Terraform's TMPDIR holds go-plugin's unix sockets, whose paths are capped at
  // 104 (macOS) or 108 (Linux) bytes, and a job ID may be 128 characters.
  const base = await mkdtemp(join(context.workRoot, "j-"));
  await created(base);
  const sourceRoot = join(base, "source");
  const scratch = join(base, "scratch");
  await mkdir(sourceRoot, { mode: 0o700 });
  await mkdir(scratch, { mode: 0o700 });
  const scanner = new SecretScanner();
  for (const secret of context.knownSecrets ?? [])
    scanner.addKnownValue(secret.name, secret.value);
  // The source token never reaches Terraform, but nothing may print it either.
  if (context.source.token)
    scanner.addKnownValue("source-token", context.source.token);

  // The pinned source: it must be the stack's, and (for an apply) the tree its plan recorded.
  const pinned = parsePinnedSource(job.source);
  if (!pinned.ok) throw refuse(pinned.issues);
  const mismatch = pinnedSourceIssues(stack.source, pinned.pinned);
  if (mismatch.length) throw refuse(mismatch);
  if (job.kind === "apply" && !pinned.pinned.digest)
    throw refuse([
      {
        path: "source.digest",
        message: "an apply needs the tree digest its plan job recorded",
      },
    ]);
  progress("source", "fetching the pinned source");
  let sourceDigest: string;
  try {
    const archive = await context.source.fetch(pinned.pinned);
    const extracted = await extractArchive({
      body: archive.body,
      destination: sourceRoot,
      stripTopLevel: archive.stripTopLevel,
      scope: pinned.pinned.scope,
      ...(context.extractLimits ? { limits: context.extractLimits } : {}),
    });
    sourceDigest = extracted.digest;
  } catch (error) {
    if (error instanceof ArchiveError)
      throw refuse([{ path: "source.archive", message: error.message }]);
    if (error instanceof SourceError)
      throw new Stop("FAILED", [
        { path: error.path, message: `${error.code}: ${error.message}` },
      ]);
    throw error;
  }
  if (pinned.pinned.digest && pinned.pinned.digest !== sourceDigest)
    throw refuse([
      {
        path: "source.digest",
        message:
          "the fetched source differs from the tree the plan was made from",
      },
    ]);
  const pathDir = resolve(sourceRoot, stack.source.path);
  if (!inside(pathDir, sourceRoot))
    throw refuse([
      {
        path: "stack.source.path",
        message: "the stack's path leaves its source",
      },
    ]);

  // The generator runs before the pre-init checks and before the credentials endpoint exists, so
  // it never sees target credentials.
  let rootDir = pathDir;
  let moduleRoot = sourceRoot;
  let generator: GeneratorRecord | undefined;
  if (stack.generator) {
    const spec = stack.generator;
    progress("generate", `${spec.tool} ${spec.version}`);
    const generated = join(base, "generated");
    const outcome = await runGenerator({
      spec,
      installs: context.generators,
      cwd: pathDir,
      outDir: generated,
      scratchDir: join(scratch, "generator"),
      scanner,
      deadlines: {
        soft: Math.max(now, job.deadline - job.graceMs),
        hard: job.deadline,
      },
      ...(context.signal ? { signal: context.signal } : {}),
      now: context.now,
      ...(context.killGraceMs === undefined
        ? {}
        : { killGraceMs: context.killGraceMs }),
      log: (stream, text) =>
        log.push(
          stream === "stderr"
            ? text.replace(/^/gm, "[generate stderr] ")
            : text,
        ),
    });
    if (!outcome.ok) {
      const issue = [{ path: "generator", message: outcome.message }];
      if (outcome.reason === "refused") throw refuse(issue);
      if (outcome.reason === "timed-out")
        throw new Stop("TIMED_OUT", issue, { mayBeHeld: false });
      if (outcome.reason === "cancelled")
        throw new Stop("CANCELLED", issue, { mayBeHeld: false });
      throw new Stop("FAILED", issue);
    }
    if (job.kind === "apply") {
      const expected = job.plan.generator;
      if (
        !expected ||
        expected.tool !== outcome.record.tool ||
        expected.version !== outcome.record.version ||
        expected.digest !== outcome.record.digest
      )
        throw refuse([
          {
            path: "generator.digest",
            message:
              "the regenerated root differs from the one the plan was made from",
          },
        ]);
    }
    if (spec.lockFile) {
      const lockSource = resolve(pathDir, spec.lockFile);
      const lockTarget = join(generated, ".terraform.lock.hcl");
      if (!inside(lockSource, sourceRoot))
        throw refuse([
          { path: "generator.lockFile", message: "leaves the source" },
        ]);
      const exists = await lstat(lockTarget).then(
        () => true,
        () => false,
      );
      if (exists)
        throw refuse([
          {
            path: "generator.lockFile",
            message:
              "the generator wrote its own .terraform.lock.hcl; drop lockFile or the generated one",
          },
        ]);
      const info = await lstat(lockSource).catch(() => undefined);
      if (!info?.isFile())
        throw refuse([
          {
            path: "generator.lockFile",
            message: "is not a file in the source",
          },
        ]);
      await copyFile(lockSource, lockTarget);
    }
    generator = outcome.record;
    rootDir = generated;
    moduleRoot = generated;
  } else if (job.kind === "apply" && job.plan.generator)
    throw refuse([
      {
        path: "generator",
        message: "the plan was generated but the stack has no generator now",
      },
    ]);

  const register = (credentials: AwsCredentials) => {
    scanner.addKnownValue("aws-secret-access-key", credentials.secretAccessKey);
    if (credentials.sessionToken)
      scanner.addKnownValue("aws-session-token", credentials.sessionToken);
    scanner.addKnownValue("aws-access-key-id", credentials.accessKeyId);
  };
  if (lent.length)
    progress(
      "credentials",
      `serving credential slots ${stackSlots.map((slot) => slot.id).join(", ")} on loopback IMDS endpoints`,
    );
  // A stack with slots gets one loopback IMDS endpoint per slot, selected by profile; one
  // without gets the container endpoint (ARCHITECTURE.md, "Runner").
  const endpoint =
    lent.length > 0
      ? await startSlotEndpoints({
          slots: stackSlots.map((slot) => ({
            id: slot.id,
            provider: (lent.find((l) => l.id === slot.id) as RunnerSlot)
              .provider,
          })),
          configFile: join(scratch, "aws-config"),
          now: context.now,
          onServe: (_slot, credentials) => register(credentials),
          onToken: (token) =>
            scanner.addKnownValue("imds-session-token", token),
        })
      : await startCredentialsEndpoint({
          provider: context.credentials,
          now: context.now,
          onServe: register,
        });
  try {
    if ("token" in endpoint)
      scanner.addKnownValue("credentials-endpoint-token", endpoint.token);
    for (const l of lent)
      for (const secret of l.knownSecrets ?? [])
        scanner.addKnownValue(secret.name, secret.value);
    const driver = await TerraformDriver.prepare({
      terraform: context.terraform,
      workDir: rootDir,
      scratchDir: scratch,
      providerMirror: context.providerMirror,
      inheritedEnv: context.inheritedEnv,
      credentials:
        "token" in endpoint
          ? { fullUri: endpoint.fullUri, token: endpoint.token }
          : {
              configFile: endpoint.configFile,
              profile: endpoint.defaultProfile,
            },
      ...(stack.region ? { region: stack.region } : {}),
      scanner,
      deadlines: {
        soft: Math.max(now, job.deadline - job.graceMs),
        hard: job.deadline,
      },
      ...(context.signal ? { signal: context.signal } : {}),
      now: context.now,
      ...(context.killGraceMs === undefined
        ? {}
        : { killGraceMs: context.killGraceMs }),
      ...(context.cancelGraceMs === undefined
        ? {}
        : { cancelGraceMs: context.cancelGraceMs }),
      log: ({ command, stream, text }) => {
        log.push(
          stream === "stderr"
            ? text.replace(/^/gm, `[${command} stderr] `)
            : text,
        );
      },
    });

    // Pre-init: the lock file and its providers, the Terraform version.
    let lockText: string;
    try {
      lockText = await readFile(join(rootDir, ".terraform.lock.hcl"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw refuse([
        {
          path: "lockFile",
          message:
            ".terraform.lock.hcl is missing from the stack's root module",
        },
      ]);
    }
    const lockFile = parseLockFile(lockText);
    if (!lockFile.ok)
      throw refuse([{ path: "lockFile", message: lockFile.error }]);
    // Defense in depth: the registry refuses `http` and `external` on every stack, and so does
    // the runner, whatever the job record's allow-list says.
    const deniedEntries = deniedProviderEntries(
      stack.providers?.allow ?? [],
      "stack.providers.allow",
    );
    if (deniedEntries.length) throw refuse(deniedEntries);
    const allow = effectiveAllowList(stack.providers?.allow ?? []);
    const lockedIssues = checkLockedProviders(lockFile.providers, allow);
    if (lockedIssues.length) throw refuse(lockedIssues);
    const before = await driver.version();
    if (!before.version) throw commandStop(before.result);
    const constraints = parseConstraints(stack.terraformVersion);
    const binary = parseVersion(before.version.terraformVersion);
    if ("error" in constraints)
      throw refuse([
        { path: "stack.terraformVersion", message: constraints.error },
      ]);
    if (!binary || !satisfiesConstraints(binary, constraints))
      throw refuse([
        {
          path: "stack.terraformVersion",
          message: `the runner's Terraform ${before.version.terraformVersion} does not satisfy ${stack.terraformVersion}`,
        },
      ]);

    if (context.callerIdentity) {
      let identity: { account: string; arn: string };
      try {
        identity = await context.callerIdentity();
      } catch (error) {
        throw refuse([
          {
            path: "target",
            message: `the target session could not be established in ${stack.region ?? "the stack's region"}: ${error instanceof Error ? error.message : String(error)}`,
          },
        ]);
      }
      const passed =
        stack.accountId === undefined || identity.account === stack.accountId;
      checks.push({
        path: "target.accountId",
        passed,
        message: passed
          ? `the session is ${identity.arn} in ${stack.region ?? "its region"}`
          : `the session is in account ${identity.account}, not the stack's ${stack.accountId}`,
      });
      if (!passed)
        throw refuse([
          {
            path: "target.accountId",
            message: `the session is in account ${identity.account}, not the stack's ${stack.accountId}`,
          },
        ]);
    }

    for (const slot of lent) {
      if (!slot.identity) continue;
      const expected = stackSlots.find((s) => s.id === slot.id)?.accountId;
      const at = `stack.credentials.slots.${slot.id}.accountId`;
      let identity: { account: string; arn: string };
      try {
        identity = await slot.identity();
      } catch (error) {
        throw refuse([
          {
            path: `stack.credentials.slots.${slot.id}`,
            message: `slot ${slot.id}'s session could not be established: ${error instanceof Error ? error.message : String(error)}`,
          },
        ]);
      }
      const passed = expected === undefined || identity.account === expected;
      const message = passed
        ? `slot ${slot.id}'s session is ${identity.arn}`
        : `slot ${slot.id}'s session is in account ${identity.account}, not ${expected}`;
      checks.push({ path: at, passed, message });
      if (!passed) throw refuse([{ path: at, message }]);
    }
    progress("init", "terraform init");
    const init = await driver.init();
    if (!init.ok) throw commandStop(init);
    const after = await driver.version();
    if (!after.version) throw commandStop(after.result);
    const selectedIssues = checkSelectedProviders(
      after.version.providerSelections,
      allow,
    );
    if (selectedIssues.length) throw refuse(selectedIssues);
    if (!(await driver.backendType()) && !context.unsafeAllowLocalBackend)
      throw refuse([
        {
          path: "backend",
          message: "the stack uses local state; a remote backend is required",
        },
      ]);

    // The source scan for removed blocks and provisioner timing (checked against the plan later).
    const sources = await loadModuleSources({
      rootDir,
      sourceRoot: moduleRoot,
      dataDir: driver.dataDir,
    });
    const scanned = sources.ok ? scanModuleSources(sources.modules) : sources;
    return {
      endpoint,
      prepared: {
        driver,
        scanner,
        scratch,
        merged,
        policy: { ...stack.provisioners, mode: mode.mode },
        locked: lockFile.providers,
        allow,
        terraformVersion: after.version.terraformVersion,
        sourceDigest,
        ...(generator ? { generator } : {}),
        scanned,
        checks,
        warnings,
        log,
      },
    };
  } catch (error) {
    await endpoint.close();
    throw error;
  }
}

/** `show -json` a plan file and parse it. */
async function readPlan(
  prepared: Prepared,
  planFile: string,
): Promise<{ plan: Plan; json: string }> {
  const shown = await prepared.driver.show(planFile);
  if (!shown.ok || shown.stdout === undefined) throw commandStop(shown);
  let json: unknown;
  try {
    json = JSON.parse(shown.stdout);
  } catch {
    throw new Stop("FAILED", [
      { path: "plan", message: "terraform show -json did not print JSON" },
    ]);
  }
  const parsed = parsePlan(json);
  if (!parsed.ok)
    throw refuse(
      parsed.issues.map((i) => ({
        path: `plan.${i.path}`,
        message: i.message,
      })),
    );
  const providerIssues = checkPlanProviders(parsed.plan, prepared.allow);
  if (providerIssues.length) throw refuse(providerIssues);
  return { plan: parsed.plan, json: shown.stdout };
}

/** Exclusion options from the scan when it covers the plan; otherwise a warning and none. */
function scanOptions(prepared: Prepared, plan: Plan): ExclusionOptions {
  const issues = prepared.scanned.ok
    ? scanCoverageIssues(prepared.scanned.scan, plan)
    : prepared.scanned.issues;
  if (prepared.scanned.ok && !issues.length)
    return exclusionOptionsFromScan(prepared.scanned.scan);
  if (!prepared.warnings.some((w) => w.kind === "source-scan"))
    prepared.warnings.push({ kind: "source-scan", issues });
  return {};
}

function exclusionIssues(
  outcome: Extract<ExclusionOutcome, { outcome: "rejected" }>,
): RunnerIssue[] {
  return outcome.issues.map((i) => ({
    path: `provisioners[${JSON.stringify(i.address)}]`,
    message: i.message,
  }));
}

function preconditionChecks(prepared: Prepared, plan: Plan): void {
  const evaluated = evaluatePlanPreconditions(plan, prepared.merged.plan);
  prepared.checks.push(
    ...evaluated.results.map(({ path, passed, message }) => ({
      path,
      passed,
      message,
    })),
  );
  if (!evaluated.passed)
    throw refuse(
      evaluated.results
        .filter((r) => !r.passed)
        .map(({ path, message }) => ({ path, message })),
    );
}

async function fingerprints(
  plan: Plan,
  key: FingerprintKey,
  obligations: readonly { id: string; scope: ChangeScope }[],
): Promise<{
  fingerprint: string;
  obligationFingerprints: Record<string, string>;
  obligationChanges: Record<string, string[]>;
}> {
  const obligationFingerprints: Record<string, string> = {};
  const obligationChanges: Record<string, string[]> = {};
  for (const obligation of obligations) {
    obligationFingerprints[obligation.id] = await planFingerprint(
      plan,
      key,
      obligation.scope,
    );
    obligationChanges[obligation.id] = plan.resource_changes
      .filter(
        (change) =>
          isChanging(change) && matchesScope(change, obligation.scope),
      )
      .map((change) => change.address)
      .sort();
  }
  return {
    fingerprint: await planFingerprint(plan, key, "all"),
    obligationFingerprints,
    obligationChanges,
  };
}

/** Refuse an artifact that contains a credential pattern or a known secret. */
function scanArtifact(prepared: Prepared, name: string, text: string): void {
  const finding = prepared.scanner.scan(text);
  if (finding)
    throw new Stop("FAILED", [
      {
        path: `artifacts.${name}`,
        message: `matched the ${finding.pattern} pattern at offset ${finding.offset}; not stored`,
      },
    ]);
}

export function runPlanJob(
  job: PlanJob,
  context: RunnerContext,
): Promise<RunnerReport> {
  return run(job, context, async (prepared) => {
    const { driver, scratch } = prepared;
    let varFile: string | undefined;
    if (job.variables) {
      varFile = join(scratch, "variables.tfvars.json");
      await writeFile(varFile, JSON.stringify(job.variables), { mode: 0o600 });
    }
    const planOnce = async (out: string, targets?: readonly string[]) => {
      const result = await driver.plan({
        out,
        lock: job.lock,
        lockTimeoutSec: job.lockTimeoutSec,
        ...(targets ? { targets } : {}),
        ...(varFile ? { varFile } : {}),
      });
      if (!result.ok) throw commandStop(result);
      return readPlan(prepared, out);
    };
    context.progress?.({ step: "plan", message: "terraform plan" });
    const analysisFile = join(scratch, "analysis.tfplan");
    const full = await planOnce(analysisFile);
    const options = scanOptions(prepared, full.plan);
    let outcome = analyzeProvisioners(full.plan, prepared.policy, options);
    let final = full;
    let planFile = analysisFile;
    let exclusion: PlanRecord["exclusion"];
    for (;;) {
      if (outcome.outcome === "rejected")
        throw refuse(exclusionIssues(outcome));
      if (outcome.outcome === "no-applicable-changes") {
        prepared.warnings.push(...outcome.warnings);
        return { status: "NO_APPLICABLE_CHANGES", issues: [], artifacts: [] };
      }
      if (outcome.outcome === "clean") break;
      context.progress?.({
        step: "plan",
        message: `targeted re-plan, round ${outcome.round}`,
      });
      planFile = join(scratch, "plan.tfplan");
      const targeted = await planOnce(planFile, outcome.targets);
      const verification = verifyTargetedPlan(
        outcome,
        targeted.plan,
        prepared.policy,
        options,
      );
      if (verification.ok) {
        prepared.warnings.push(...outcome.warnings);
        exclusion = {
          round: outcome.round,
          targets: outcome.targets,
          excluded: outcome.excluded,
        };
        final = targeted;
        break;
      }
      outcome = extendExclusion(full.plan, outcome, verification, options);
    }
    preconditionChecks(prepared, final.plan);
    const prints = await fingerprints(
      final.plan,
      context.fingerprintKey,
      job.obligations,
    );
    scanArtifact(prepared, "plan.json", final.json);
    const planBytes = new Uint8Array(await readFile(planFile));
    const required = new Set(
      providerObligations(prepared.locked, prepared.allow),
    );
    for (const id of outcome.requiredObligations) required.add(id);
    const artifacts = [
      await context.artifacts.put(
        "plan.bin",
        planBytes,
        "application/octet-stream",
      ),
      await context.artifacts.put(
        "plan.json",
        new TextEncoder().encode(final.json),
        "application/json",
      ),
    ];
    return {
      status: "PLANNED",
      issues: [],
      artifacts,
      plan: {
        sha256: sha256(planBytes),
        jsonSha256: sha256(final.json),
        ...prints,
        summary: summarizeChanges(final.plan.resource_changes),
        terraformVersion: prepared.terraformVersion,
        sourceDigest: prepared.sourceDigest,
        ...(prepared.generator ? { generator: prepared.generator } : {}),
        requiredObligations: [...required].sort(),
        ...(exclusion ? { exclusion } : {}),
      },
    };
  });
}

export function runApplyJob(
  job: ApplyJob,
  context: RunnerContext,
): Promise<RunnerReport> {
  return run(job, context, async (prepared) => {
    const planBytes = await context.fetchPlanFile(job.planId);
    if (sha256(planBytes) !== job.plan.sha256)
      throw refuse([
        {
          path: "plan.sha256",
          message: "the saved plan does not match the plan record's hash",
        },
      ]);
    const planFile = join(prepared.scratch, "plan.tfplan");
    await writeFile(planFile, planBytes, { mode: 0o600 });
    const { plan } = await readPlan(prepared, planFile);
    // The plan-phase checks again, so a tightened policy still applies.
    const outcome = analyzeProvisioners(
      plan,
      prepared.policy,
      scanOptions(prepared, plan),
    );
    if (outcome.outcome === "rejected") throw refuse(exclusionIssues(outcome));
    if (outcome.outcome !== "clean")
      throw refuse([
        {
          path: "provisioners",
          message:
            "the saved plan has changes that would run prohibited provisioners",
        },
      ]);
    preconditionChecks(prepared, plan);
    const { obligationChanges: _changes, ...prints } = await fingerprints(
      plan,
      context.fingerprintKey,
      job.plan.obligations,
    );
    if (prints.fingerprint !== job.plan.fingerprint)
      throw refuse([
        {
          path: "plan.fingerprint",
          message: "the saved plan's changes differ from the approved ones",
        },
      ]);
    for (const [id, fingerprint] of Object.entries(
      job.plan.obligationFingerprints,
    ))
      if (prints.obligationFingerprints[id] !== fingerprint)
        throw refuse([
          {
            path: `plan.obligationFingerprints.${id}`,
            message: "the obligation's changes differ from the approved ones",
          },
        ]);
    context.progress?.({ step: "apply", message: "terraform apply" });
    const applied = await prepared.driver.apply({
      planFile,
      lockTimeoutSec: job.lockTimeoutSec,
    });
    if (!applied.ok) throw commandStop(applied);
    return { status: "SUCCEEDED", issues: [], artifacts: [] };
  });
}

/**
 * The force-unlock job: the backend is initialized as for any job (the pinned source of the job
 * that may have left the lock, the pre-init checks, `init`), then `terraform force-unlock` with
 * the recorded lock ID, or with the one the backend holds (`context.backendLock`). A backend that
 * holds no lock means there is nothing to unlock, and the job succeeds.
 */
export function runUnlockJob(
  job: UnlockJob,
  context: RunnerContext,
): Promise<RunnerReport> {
  return run(job, context, async (prepared) => {
    let lockId = job.lockId;
    if (!lockId) {
      const backend = await prepared.driver.backend();
      if (!backend || !context.backendLock)
        throw new Stop("FAILED", [
          {
            path: "unlock.lockId",
            message: `no lock ID was recorded, and the lock of ${backend ? `a ${backend.type}` : "this"} backend cannot be read by the runner`,
          },
        ]);
      let held: string | null;
      try {
        held = await context.backendLock(backend);
      } catch (error) {
        throw new Stop("FAILED", [
          {
            path: "unlock.lockId",
            message: `no lock ID was recorded, and the backend's lock could not be read: ${error instanceof Error ? error.message : String(error)}`,
          },
        ]);
      }
      if (held === null) {
        prepared.checks.push({
          path: "unlock.lockId",
          passed: true,
          message: "the backend holds no state lock; nothing to unlock",
        });
        return { status: "SUCCEEDED", issues: [], artifacts: [] };
      }
      lockId = held;
    }
    context.progress?.({
      step: "unlock",
      message: `terraform force-unlock ${lockId}`,
    });
    let result: CommandResult;
    try {
      result = await prepared.driver.forceUnlock(lockId);
    } catch (error) {
      throw new Stop("FAILED", [
        {
          path: "unlock.lockId",
          message: error instanceof Error ? error.message : String(error),
        },
      ]);
    }
    if (!result.ok) throw commandStop(result);
    prepared.checks.push({
      path: "unlock.lockId",
      passed: true,
      message: `released lock ${lockId}`,
    });
    return { status: "SUCCEEDED", issues: [], artifacts: [] };
  });
}
