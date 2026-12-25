/**
 * The stack registry (ARCHITECTURE.md, "Stack registry"): the server-side document that defines
 * every stack Seifert manages. S4 defines the parts the scheduler and the runner read (name rule,
 * limits, `plans` mode, `terraform.version`, declared `variables`, credential slots) and validates
 * them with path-named issues; S5 adds `source` and `generator` (`sources.ts`). `approval` is
 * required (`none` or a policy, `approval-policy.ts`, S7). Parts owned by later slices are kept
 * opaque and marked. S8 parses credential slots (`credentialSlotSchema`, `credential-slots.ts`).
 */
import { z } from "zod";
import {
  type ApprovalPolicy,
  approvalPolicySchema,
  managedReviewerEntries,
  policyObligations,
} from "./approval-policy.js";
import {
  ASSUME_MODE_MAX_SESSION_MS,
  type CredentialSlot,
  MIN_MIN_REMAINING_MS,
  principalBindingSchema,
} from "./credential-slots.js";
import type { DeploymentConfig } from "./deployment-model.js";
import { preconditionsSchema } from "./preconditions.js";
import {
  providerAllowEntrySchema,
  validateProviderAllowList,
} from "./provider-allowlist.js";
import { provisionerPolicySchema } from "./provisioner-exclusion.js";
import {
  evaluationDigest,
  evaluationIssue,
  evaluationPolicySchema,
  reviewerConfigDigest,
  reviewerSettingsSchema,
} from "./reviewer.js";
import {
  type GeneratorSpec,
  parseGenerator,
  parseStackSource,
  type RegistrySourceOptions,
  registrySourceOptions,
  type StackSource,
} from "./sources.js";
import {
  parseConstraints,
  parseVersion,
  satisfiesConstraints,
} from "./terraform-version.js";

/**
 * A stack name: a DNS label (lowercase letters, digits and inner hyphens, at most 63
 * characters). The name appears in store keys (`STACK#<name>`), IAM session tags
 * (`seifert:stack`), S3 prefixes and grants, so it avoids every separator those use, and it is
 * lowercase so two stacks can never differ only in case.
 */
export const STACK_NAME_RULE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Credential slot IDs: they appear in store keys (`CRED#<planId>#<slot>`) and in the runner's AWS
 * profile names (`seifert-slot-<id>`), which provider aliases name.
 */
export const SLOT_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** `30s`, `45m`, `2h`, `7d`: a positive whole number of one unit. */
const DURATION = /^([1-9][0-9]{0,6})(s|m|h|d)$/;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Milliseconds of a registry duration, or undefined when it is malformed. */
export function parseDuration(text: string): number | undefined {
  const match = DURATION.exec(text);
  if (!match) return undefined;
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}
const duration = z
  .string()
  .refine((text) => parseDuration(text) !== undefined, {
    message:
      "must be a whole number followed by s, m, h or d (for example 45m)",
  });

/** Root-module variable names: Terraform identifiers, never prototype keys. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const variableSchema = z
  .strictObject({
    type: z.enum(["string", "number", "bool"]),
    /** A JavaScript regular expression (`u` flag) a string value must match in full. */
    pattern: z
      .string()
      .min(1)
      .max(1024)
      .refine(
        (text) => {
          try {
            new RegExp(text, "u");
            return true;
          } catch {
            return false;
          }
        },
        { message: "must be a valid regular expression" },
      )
      .optional(),
    /** The only values allowed. */
    enum: z
      .array(z.union([z.string(), z.number()]))
      .min(1)
      .optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    /** Longest string value; 1024 by default. */
    maxLength: z.number().int().min(1).max(65536).optional(),
  })
  .superRefine((value, context) => {
    if (value.type !== "string" && (value.pattern || value.maxLength))
      context.addIssue({
        code: "custom",
        message: "pattern and maxLength apply to string variables only",
      });
    if (
      value.type !== "number" &&
      (value.minimum !== undefined || value.maximum !== undefined)
    )
      context.addIssue({
        code: "custom",
        message: "minimum and maximum apply to number variables only",
      });
    if (value.type === "bool" && value.enum)
      context.addIssue({
        code: "custom",
        message: "enum does not apply to bool variables",
      });
  });
export type VariableDeclaration = z.output<typeof variableSchema>;

const ACCOUNT_ID = /^[0-9]{12}$/;
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const ROLE_ARN =
  /^arn:aws(?:-cn|-us-gov)?:iam::[0-9]{12}:role\/[\w+=,.@/-]{1,512}$/;

/**
 * A credential slot (ARCHITECTURE.md, "Approver-supplied credentials"). Cross-field rules (the
 * role in the slot's account, `assume` mode and `maxTimeout`, `suppliedBy` against the policy)
 * are checked in `parseStackRegistry`.
 */
export const credentialSlotSchema = z.strictObject({
  id: z.string().regex(SLOT_ID),
  accountId: z.string().regex(ACCOUNT_ID),
  mode: z.enum(["assume", "direct"]),
  roleArn: z.string().regex(ROLE_ARN).optional(),
  planRoleArn: z.string().regex(ROLE_ARN).optional(),
  suppliedBy: z
    .strictObject({
      obligations: z.array(z.string().min(1)).min(1).max(32),
    })
    .optional(),
  actor: z.enum(["human", "workload"]).default("human"),
  principalBinding: principalBindingSchema,
  minRemaining: duration.default("30m"),
});
/** Slots per stack; each is a provider alias with its own loopback endpoint in the runner. */
export const MAX_CREDENTIAL_SLOTS = 8;

export const PLANS_MODES = ["serialize", "parallel", "coalesce"] as const;
export type PlansMode = (typeof PLANS_MODES)[number];

export const stackEntrySchema = z.strictObject({
  /**
   * `type` names a key of the deployment's `sources`; the rest depends on that selection's kind
   * and is parsed by `parseStackSource` (`sources.ts`).
   */
  source: z.looseObject({ type: z.string().min(1) }),
  /** A pinned generator step, parsed by `parseGenerator`; `null` or absent for none. */
  generator: z.unknown().optional(),
  terraform: z.strictObject({ version: z.string().min(1) }),
  /** A key of the deployment's `executors`. */
  executor: z.string().min(1),
  maxTimeout: duration,
  queueTimeout: duration.default("1h"),
  /**
   * Added to a phase's hard deadline for the lease's `expiresAt`: the time the backstop needs to
   * stop the executor. At least 1m; the scheduler's default (10m) when absent.
   */
  backstopMargin: duration.optional(),
  target: z.strictObject({
    accountId: z.string().regex(ACCOUNT_ID),
    region: z.string().regex(REGION),
    roleArn: z.string().regex(ROLE_ARN),
  }),
  planAccess: z.strictObject({ roleArn: z.string().regex(ROLE_ARN) }),
  variables: z.record(z.string(), variableSchema).default({}),
  providers: z
    .strictObject({ allow: z.array(providerAllowEntrySchema).default([]) })
    .default({ allow: [] }),
  provisioners: provisionerPolicySchema.default({ mode: "exclude", allow: [] }),
  preconditions: preconditionsSchema.optional(),
  /**
   * Required (decided 2026-12-24, fail-closed): `none` (applies need no approval; `apply:create`
   * suffices) or a policy object (`approvalPolicySchema`, parsed in `parseStackRegistry` so its
   * issues carry their own paths). A missing setting never means "no approval needed".
   */
  approval: z.union([z.literal("none"), z.record(z.string(), z.unknown())], {
    error: (issue) =>
      issue.input === undefined
        ? "is required: none, or an approval policy"
        : "must be none or an approval policy object",
  }),
  credentials: z
    .strictObject({
      slots: z
        .array(credentialSlotSchema)
        .max(MAX_CREDENTIAL_SLOTS)
        .default([]),
      /** How long an approved plan waits for its slots to be filled (from approval). */
      timeout: duration.default("24h"),
    })
    .default({ slots: [], timeout: "24h" }),
  plans: z.enum(PLANS_MODES).default("serialize"),
  requireSourceShaClaim: z.boolean().optional(),
});
export type StackEntry = z.output<typeof stackEntrySchema>;
export type StackEntryInput = z.input<typeof stackEntrySchema>;

export interface StackEntryView
  extends Omit<
    StackEntry,
    "source" | "generator" | "approval" | "credentials"
  > {
  name: string;
  credentials: { slots: CredentialSlot[]; timeoutMs: number };
  approval: "none" | ApprovalPolicy;
  source: StackSource;
  generator: GeneratorSpec | null;
  maxTimeoutMs: number;
  queueTimeoutMs: number;
  backstopMarginMs?: number;
}
export type StackRegistry = ReadonlyMap<string, StackEntryView>;

/** The scheduler's default backstop margin (`SchedulerOptions.backstopMarginMs`). */
export const DEFAULT_BACKSTOP_MARGIN_MS = 10 * 60_000;

export interface RegistryIssue {
  path: string;
  message: string;
}

export interface RegistryOptions {
  /**
   * The deployment's executors by key, with their manifests' `maxTimeoutSec` and, when the
   * executor's stop path needs more than the 1m floor, `minBackstopMarginSec` (ECS: the exit
   * grace, `stopTimeout` and Finalize's checks).
   */
  executors?: Readonly<
    Record<string, { maxTimeoutSec: number; minBackstopMarginSec?: number }>
  >;
  /** The deployment's default margin for stacks that set none (`backstopMargin`; 10m by default). */
  defaultBackstopMarginMs?: number;
  /** The Terraform version the runner image ships; every stack's constraint must allow it. */
  terraformVersion?: string;
  /**
   * The deployment's `sources` by key, with each selection's kind (`registrySourceOptions`). Without
   * it, a stack's `source.type` must itself be a kind (`github`, `s3`).
   */
  sources?: Readonly<Record<string, RegistrySourceOptions>>;
  /** The generator versions the runner image ships, by tool; each stack's pin must be one of them. */
  generators?: Readonly<Record<string, readonly string[]>>;
  /**
   * The deployment's managed reviewers by name (S11a, `deploymentReviewerOptions`), each with why
   * it may not count yet (`issue`: its evaluation record is missing, failing or stale). Without
   * it, an obligation naming a managed reviewer is refused (fail-closed).
   */
  reviewers?: Readonly<Record<string, { issue?: string }>>;
}

function zodIssues(error: z.ZodError, at: string): RegistryIssue[] {
  return error.issues.map((issue) => ({
    path: [at, ...issue.path.map(String)].filter(Boolean).join("."),
    message: issue.message,
  }));
}

/**
 * Parse and validate a registry document (stack name to entry). Every problem is reported with the
 * setting's path (`stacks.<name>.<setting>`); nothing is dropped or defaulted silently.
 */
export function parseStackRegistry(
  input: unknown,
  options: RegistryOptions = {},
):
  | { ok: true; registry: StackRegistry }
  | { ok: false; issues: RegistryIssue[] } {
  const issues: RegistryIssue[] = [];
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return {
      ok: false,
      issues: [{ path: "stacks", message: "must be an object of stacks" }],
    };
  const registry = new Map<string, StackEntryView>();
  /** Reviewers whose evaluation issue was reported already (once per registry). */
  const reported = new Set<string>();
  const imageVersion =
    options.terraformVersion === undefined
      ? undefined
      : parseVersion(options.terraformVersion);
  if (options.terraformVersion !== undefined && !imageVersion)
    issues.push({
      path: "terraformVersion",
      message: `${JSON.stringify(options.terraformVersion)} is not a version`,
    });
  for (const [name, raw] of Object.entries(input)) {
    const at = `stacks.${name}`;
    if (!STACK_NAME_RULE.test(name)) {
      issues.push({
        path: at,
        message:
          "a stack name is lowercase letters, digits and inner hyphens, at most 63 characters",
      });
      continue;
    }
    const parsed = stackEntrySchema.safeParse(raw);
    if (!parsed.success) {
      issues.push(...zodIssues(parsed.error, at));
      continue;
    }
    const entry = parsed.data;
    const before = issues.length;
    const source = parseStackSource(
      entry.source,
      `${at}.source`,
      options.sources,
      name,
    );
    if (!source.ok) issues.push(...source.issues);
    const generator = parseGenerator(
      entry.generator,
      `${at}.generator`,
      options.generators,
    );
    if (!generator.ok) issues.push(...generator.issues);
    let approval: "none" | ApprovalPolicy = "none";
    if (entry.approval !== "none") {
      const policy = approvalPolicySchema.safeParse(entry.approval);
      if (policy.success) approval = policy.data;
      else issues.push(...zodIssues(policy.error, `${at}.approval`));
    }
    if (approval !== "none") {
      for (const [s, stage] of approval.stages.entries())
        for (const [o, obligation] of stage.obligations.entries())
          for (const { name, path } of managedReviewerEntries(
            obligation.require,
            [at, "approval", "stages", s, "obligations", o, "require"],
          )) {
            const where = path.join(".");
            const reviewer =
              options.reviewers && Object.hasOwn(options.reviewers, name)
                ? options.reviewers[name]
                : undefined;
            if (!reviewer)
              issues.push({
                path: where,
                message: options.reviewers
                  ? `no reviewer ${name} in the deployment's reviewers`
                  : `names the managed reviewer ${name}, but the registry was compiled without the deployment's reviewers`,
              });
            else if (reviewer.issue && !reported.has(name)) {
              reported.add(name);
              issues.push({
                path: `reviewers.${name}.config.evaluation`,
                message: `${reviewer.issue} (named at ${where}; a reviewer counts only once evaluated)`,
              });
            }
          }
    }
    const obligationIds =
      approval === "none"
        ? new Set<string>()
        : new Set(policyObligations(approval).map((e) => e.obligation.id));
    for (const issue of validateProviderAllowList(
      entry.providers.allow,
      obligationIds,
    ))
      issues.push({
        path: `${at}.${issue.path.replace(/\[(\d+)\]/g, ".$1")}`,
        message:
          approval === "none" && issue.message.startsWith("unknown obligation")
            ? `${issue.message}: a stack with approval: none has no obligations`
            : issue.message,
      });
    for (const [i, exception] of entry.provisioners.allow.entries())
      if (
        exception.requireObligation !== undefined &&
        !obligationIds.has(exception.requireObligation)
      )
        issues.push({
          path: `${at}.provisioners.allow.${i}.requireObligation`,
          message: `unknown obligation ${exception.requireObligation}${approval === "none" ? ": a stack with approval: none has no obligations" : ""}`,
        });
    if (
      source.ok &&
      source.source.kind !== "github" &&
      entry.preconditions?.allowedRefs
    )
      issues.push({
        path: `${at}.preconditions.allowedRefs`,
        message: "allowedRefs apply to GitHub sources only",
      });
    if (
      source.ok &&
      source.source.kind !== "github" &&
      entry.requireSourceShaClaim
    )
      issues.push({
        path: `${at}.requireSourceShaClaim`,
        message:
          "applies to GitHub sources only (an S3 source has no commit SHA)",
      });
    for (const variable of Object.keys(entry.variables))
      if (!VARIABLE_NAME.test(variable) || FORBIDDEN_KEYS.has(variable))
        issues.push({
          path: `${at}.variables.${variable}`,
          message: "a variable name is a Terraform identifier",
        });
    const constraints = parseConstraints(entry.terraform.version);
    if ("error" in constraints)
      issues.push({
        path: `${at}.terraform.version`,
        message: constraints.error,
      });
    else if (imageVersion && !satisfiesConstraints(imageVersion, constraints))
      issues.push({
        path: `${at}.terraform.version`,
        message: `the runner image's Terraform ${options.terraformVersion} does not satisfy ${JSON.stringify(entry.terraform.version)}`,
      });
    const slotIds = entry.credentials.slots.map((slot) => slot.id);
    if (new Set(slotIds).size !== slotIds.length)
      issues.push({
        path: `${at}.credentials.slots`,
        message: "slot ids must be distinct",
      });
    const maxTimeoutMs = parseDuration(entry.maxTimeout) as number;
    const slots: CredentialSlot[] = [];
    for (const [i, slot] of entry.credentials.slots.entries()) {
      const slotAt = `${at}.credentials.slots.${i}`;
      const accountOf = (arn: string) => arn.split(":")[4];
      if (slot.mode === "assume") {
        if (!slot.roleArn)
          issues.push({
            path: `${slotAt}.roleArn`,
            message: "assume mode names the slot role to assume",
          });
        else if (accountOf(slot.roleArn) !== slot.accountId)
          issues.push({
            path: `${slotAt}.roleArn`,
            message: `is not in the slot's account ${slot.accountId}`,
          });
        // Role chaining caps the slot session at an hour (decided in S8: refused, not clamped).
        if (maxTimeoutMs > ASSUME_MODE_MAX_SESSION_MS)
          issues.push({
            path: `${slotAt}.mode`,
            message: `an assume mode session lasts at most 1h (role chaining), less than the stack's maxTimeout ${entry.maxTimeout}; use direct mode or lower maxTimeout`,
          });
      } else if (slot.roleArn)
        issues.push({
          path: `${slotAt}.roleArn`,
          message:
            "direct mode uses the lent credentials as they are and assumes no role",
        });
      if (slot.planRoleArn && accountOf(slot.planRoleArn) !== slot.accountId)
        issues.push({
          path: `${slotAt}.planRoleArn`,
          message: `is not in the slot's account ${slot.accountId}`,
        });
      if (!slot.planRoleArn && slot.accountId !== entry.target.accountId)
        issues.push({
          path: `${slotAt}.planRoleArn`,
          message: `is required for a slot outside the stack's account ${entry.target.accountId}: plans read the slot's account with it`,
        });
      if (slot.principalBinding.type === "mapping")
        for (const [principal, arns] of Object.entries(
          slot.principalBinding.principals,
        ))
          for (const [j, arn] of arns.entries())
            if (accountOf(arn) !== slot.accountId)
              issues.push({
                path: `${slotAt}.principalBinding.principals.${principal}.${j}`,
                message: `is not in the slot's account ${slot.accountId}`,
              });
      const minRemainingMs = parseDuration(slot.minRemaining) as number;
      if (minRemainingMs < MIN_MIN_REMAINING_MS)
        issues.push({
          path: `${slotAt}.minRemaining`,
          message: `must be at least ${MIN_MIN_REMAINING_MS / 60_000}m`,
        });
      if (approval === "none") {
        if (slot.suppliedBy)
          issues.push({
            path: `${slotAt}.suppliedBy`,
            message:
              "a stack with approval: none has no obligations; any principal with credentials:supply and the slot's actor supplies",
          });
      } else if (!slot.suppliedBy)
        issues.push({
          path: `${slotAt}.suppliedBy`,
          message:
            "is required with an approval policy: the obligations whose eligible approvers may supply",
        });
      else
        for (const [j, id] of slot.suppliedBy.obligations.entries())
          if (!obligationIds.has(id))
            issues.push({
              path: `${slotAt}.suppliedBy.obligations.${j}`,
              message: `unknown obligation ${id}`,
            });
      const { minRemaining: _m, ...rest } = slot;
      slots.push({ ...rest, minRemainingMs });
    }
    const queueTimeoutMs = parseDuration(entry.queueTimeout) as number;
    const backstopMarginMs =
      entry.backstopMargin === undefined
        ? undefined
        : (parseDuration(entry.backstopMargin) as number);
    if (backstopMarginMs !== undefined && backstopMarginMs < 60_000)
      issues.push({
        path: `${at}.backstopMargin`,
        message:
          "must be at least 1m, the time the backstop needs to stop the executor",
      });
    if (options.executors) {
      const executor = Object.hasOwn(options.executors, entry.executor)
        ? options.executors[entry.executor]
        : undefined;
      if (!executor)
        issues.push({
          path: `${at}.executor`,
          message: `no executor ${JSON.stringify(entry.executor)} in the deployment`,
        });
      else {
        if (maxTimeoutMs > executor.maxTimeoutSec * 1000)
          issues.push({
            path: `${at}.maxTimeout`,
            message: `${entry.maxTimeout} exceeds executor ${entry.executor}'s limit of ${executor.maxTimeoutSec}s`,
          });
        const margin =
          backstopMarginMs ??
          options.defaultBackstopMarginMs ??
          DEFAULT_BACKSTOP_MARGIN_MS;
        const needed = (executor.minBackstopMarginSec ?? 0) * 1000;
        if (margin < needed)
          issues.push({
            path: `${at}.backstopMargin`,
            message: `${margin / 1000}s${backstopMarginMs === undefined ? " (the deployment's backstopMargin)" : ""} is below the ${needed / 1000}s executor ${entry.executor} needs to stop a run before the lease expires`,
          });
      }
    }
    if (issues.length === before && source.ok && generator.ok)
      registry.set(name, {
        ...entry,
        approval,
        source: source.source,
        generator: generator.generator,
        credentials: {
          slots,
          timeoutMs: parseDuration(entry.credentials.timeout) as number,
        },
        name,
        maxTimeoutMs,
        queueTimeoutMs,
        ...(backstopMarginMs === undefined ? {} : { backstopMarginMs }),
      });
  }
  return issues.length ? { ok: false, issues } : { ok: true, registry };
}

/**
 * Check a request's `variables` against the stack's declarations: only declared names, of the
 * declared type, within the declared constraints. Issues are at `variables.<name>`.
 */
export function validateJobVariables(
  declared: Readonly<Record<string, VariableDeclaration>>,
  variables: unknown,
): RegistryIssue[] {
  if (variables === undefined) return [];
  if (
    variables === null ||
    typeof variables !== "object" ||
    Array.isArray(variables)
  )
    return [{ path: "variables", message: "must be an object" }];
  const issues: RegistryIssue[] = [];
  for (const [name, value] of Object.entries(variables)) {
    const at = `variables.${name}`;
    const declaration =
      !FORBIDDEN_KEYS.has(name) && Object.hasOwn(declared, name)
        ? declared[name]
        : undefined;
    if (!declaration) {
      issues.push({
        path: at,
        message: "is not a variable the stack declares",
      });
      continue;
    }
    const fail = (message: string) => issues.push({ path: at, message });
    switch (declaration.type) {
      case "string": {
        if (typeof value !== "string") {
          fail("must be a string");
          break;
        }
        if (value.length > (declaration.maxLength ?? 1024))
          fail(`is longer than ${declaration.maxLength ?? 1024} characters`);
        else if (
          declaration.pattern &&
          !new RegExp(`^(?:${declaration.pattern})$`, "u").test(value)
        )
          fail(`does not match ${declaration.pattern}`);
        break;
      }
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value))
          fail("must be a finite number");
        else if (
          declaration.minimum !== undefined &&
          value < declaration.minimum
        )
          fail(`is below ${declaration.minimum}`);
        else if (
          declaration.maximum !== undefined &&
          value > declaration.maximum
        )
          fail(`is above ${declaration.maximum}`);
        break;
      case "bool":
        if (typeof value !== "boolean") fail("must be a boolean");
        break;
    }
    if (
      declaration.enum &&
      (typeof value === "string" || typeof value === "number") &&
      !declaration.enum.includes(value)
    )
      fail(`must be one of ${JSON.stringify(declaration.enum)}`);
  }
  return issues;
}

/**
 * The registry options for a deployment's managed reviewers (S11a): each `reviewers.<name>` with
 * its evaluation record checked against the evaluation set's digest under the reviewer's
 * `evaluationPolicy` (`evalSet`, the cases' digest computed from the
 * repository's set by the CLI; undefined when the set could not be read, which fails every
 * record) and the digest of the reviewer's own configuration.
 */
export async function deploymentReviewerOptions(
  deployment: Pick<DeploymentConfig, "reviewers">,
  evalSet: string | undefined,
): Promise<Record<string, { issue?: string }>> {
  const out: Record<string, { issue?: string }> = {};
  for (const [name, selection] of Object.entries(deployment.reviewers ?? {})) {
    const settings = reviewerSettingsSchema.safeParse(selection.config);
    const issue = settings.success
      ? evaluationIssue(settings.data.evaluation, {
          // The record covers the set and the consensus rule it was run under.
          evalSet:
            evalSet === undefined
              ? undefined
              : await evaluationDigest(
                  evalSet,
                  evaluationPolicySchema.parse(
                    settings.data.evaluationPolicy ?? {},
                  ),
                ),
          reviewerConfig: await reviewerConfigDigest(
            selection.manifest.id,
            selection.config,
          ),
        })
      : `the reviewer's config is invalid: ${settings.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
    out[name] = issue ? { issue } : {};
  }
  return out;
}

/**
 * The registry options of a deployment (ARCHITECTURE.md, "Stack registry"): its executors with
 * their manifests' `maxTimeoutSec` and `minBackstopMarginSec`, its sources' kinds and locations
 * (`registrySourceOptions`), its default backstop margin, and what the runner image ships: its
 * Terraform version and its generators (none: generators are disabled, decided 2026-12-23, so
 * every `generator` is refused).
 */
export function deploymentRegistryOptions(
  deployment: Pick<
    DeploymentConfig,
    "executors" | "sources" | "backstopMargin"
  >,
  image: {
    terraformVersion: string;
    generators?: Readonly<Record<string, readonly string[]>>;
  },
): RegistryOptions {
  const executors: Record<
    string,
    { maxTimeoutSec: number; minBackstopMarginSec?: number }
  > = {};
  for (const [key, selection] of Object.entries(deployment.executors)) {
    const { maxTimeoutSec, minBackstopMarginSec } =
      selection.manifest.capabilities;
    executors[key] = {
      maxTimeoutSec: Number(maxTimeoutSec),
      ...(typeof minBackstopMarginSec === "number"
        ? { minBackstopMarginSec }
        : {}),
    };
  }
  const margin =
    deployment.backstopMargin === undefined
      ? undefined
      : parseDuration(deployment.backstopMargin);
  return {
    executors,
    terraformVersion: image.terraformVersion,
    sources: registrySourceOptions(deployment.sources),
    generators: image.generators ?? {},
    ...(margin === undefined ? {} : { defaultBackstopMarginMs: margin }),
  };
}
