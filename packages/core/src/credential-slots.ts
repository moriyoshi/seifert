/**
 * Approver-supplied credentials (ARCHITECTURE.md, "Approver-supplied credentials" and "Runner",
 * "Several credential slots"): what a lent credential is, how a caller ARN is bound to the
 * approver's canonical principal, the vault context it is encrypted under, and when a plan's
 * slots are met.
 *
 * The slot schema itself is part of the registry entry (`stack-registry.ts`, `credentialSlotSchema`);
 * this module holds what the API, the scheduler, the gate and the runner share.
 */
import { z } from "zod";
import {
  type ApprovalPolicy,
  type ObligationPolicy,
  policyObligations,
} from "./approval-policy.js";
import { eligibleForObligation } from "./approvals.js";
import {
  CANONICAL_ID,
  CANONICAL_ID_PREFIX,
  canonicalIdOf,
  EMAIL_NAMESPACE,
} from "./principal.js";
import type { CredentialRecord, PrincipalSnapshot } from "./store.js";
import { checkEncryptionContext, type EncryptionContext } from "./vault.js";

/** Role chaining caps an `assume` mode session at one hour (ARCHITECTURE.md). */
export const ASSUME_MODE_MAX_SESSION_MS = 60 * 60_000;
/**
 * Kept between the credentials' expiry and an apply's hard deadline: clock skew between the
 * control plane, the runner and STS, and the SDK's refresh before expiry.
 */
export const CREDENTIAL_MARGIN_MS = 5 * 60_000;
/** The least `minRemaining` a slot may set: the margin and a few minutes of apply. */
export const MIN_MIN_REMAINING_MS = 10 * 60_000;
/** Lent credentials may not claim to last longer than STS's longest temporary credentials (36 h). */
export const MAX_LENT_CREDENTIAL_MS = 36 * 60 * 60_000;
/** The AWS shared-config profile of a slot (`[profile seifert-slot-<id>]`), named by provider aliases. */
export function slotProfile(slot: string): string {
  return `seifert-slot-${slot}`;
}

const ACCOUNT_ID = /^[0-9]{12}$/;
const CALLER_ARN =
  /^arn:aws(?:-cn|-us-gov)?:(iam|sts)::([0-9]{12}):([\w+=,.@/-]{1,1024})$/;

/**
 * How Identity Center's user name becomes a canonical ID: `email:<name>` (the user name is an
 * email address, NFC-normalized and lowercased like a token's verified email), or
 * `<prefix><name>` for a deployment whose Identity Center user names are not addresses.
 */
const identityCenterCanonicalId = z.union([
  z.strictObject({ type: z.literal("email") }),
  z.strictObject({
    type: z.literal("prefix"),
    prefix: z
      .string()
      .max(100)
      .regex(CANONICAL_ID_PREFIX, "must be a lowercase namespace and a colon")
      .refine((p) => !p.startsWith(EMAIL_NAMESPACE), {
        message: "may not be email: (use type email)",
      }),
  }),
]);

const PERMISSION_SET_NAME = /^[\w+=,.@-]{1,32}$/;

/**
 * The principal binding of a slot (required: there is no default). `identity-center`: the caller
 * is an assumed-role session of an Identity Center permission-set role (`AWSReservedSSO_<set>_<hex>`)
 * whose session name is the user name; the name maps to a canonical ID by `canonicalId` (email by
 * default; the string `identity-center` is that form), optionally only for the listed permission
 * sets. `mapping`: an explicit list of caller ARNs per canonical ID.
 */
export type PrincipalBinding =
  | {
      type: "identity-center";
      canonicalId: { type: "email" } | { type: "prefix"; prefix: string };
      permissionSets?: string[];
    }
  | { type: "mapping"; principals: Record<string, string[]> };

export const principalBindingSchema: z.ZodType<PrincipalBinding, unknown> =
  z.union([
    z.literal("identity-center").transform(
      (): PrincipalBinding => ({
        type: "identity-center",
        canonicalId: { type: "email" },
      }),
    ),
    z.strictObject({
      type: z.literal("identity-center"),
      canonicalId: identityCenterCanonicalId.default({ type: "email" }),
      permissionSets: z
        .array(z.string().regex(PERMISSION_SET_NAME))
        .min(1)
        .max(32)
        .optional(),
    }),
    z.strictObject({
      type: z.literal("mapping"),
      principals: z
        .record(
          z.string().regex(CANONICAL_ID, "must be a canonical principal ID"),
          z
            .array(z.string().regex(CALLER_ARN, "must be an IAM or STS ARN"))
            .min(1)
            .max(32),
        )
        .refine((map) => Object.keys(map).length > 0, {
          message: "names at least one principal",
        }),
    }),
  ]);

/** A caller ARN as `GetCallerIdentity` returns it, split into its parts. */
export type CallerArn =
  | { kind: "assumed-role"; account: string; role: string; session: string }
  | { kind: "user"; account: string; name: string }
  | { kind: "root"; account: string }
  | { kind: "other"; account: string };

export function parseCallerArn(arn: string): CallerArn | undefined {
  const match = CALLER_ARN.exec(arn);
  if (!match) return undefined;
  const [, service, account, resource] = match as unknown as [
    string,
    string,
    string,
    string,
  ];
  if (service === "iam" && resource === "root")
    return { kind: "root", account };
  if (service === "sts") {
    const role = /^assumed-role\/([\w+=,.@-]{1,64})\/([\w+=,.@-]{2,64})$/.exec(
      resource,
    );
    if (role)
      return {
        kind: "assumed-role",
        account,
        role: role[1] as string,
        session: role[2] as string,
      };
  }
  if (service === "iam") {
    const user = /^user\/(?:[\w+=,.@-]+\/)*([\w+=,.@-]{1,64})$/.exec(resource);
    if (user) return { kind: "user", account, name: user[1] as string };
  }
  return { kind: "other", account };
}

const IDENTITY_CENTER_ROLE = /^AWSReservedSSO_(.+)_[0-9a-f]{16}$/;

/**
 * Bind a caller to a canonical principal: the canonical ID the caller ARN maps to under the
 * binding, or why it maps to none. Root credentials never bind.
 */
export function boundPrincipal(
  binding: PrincipalBinding,
  callerArn: string,
): { ok: true; canonicalId: string } | { ok: false; reason: string } {
  const caller = parseCallerArn(callerArn);
  if (!caller)
    return { ok: false, reason: "the caller ARN is not an IAM or STS ARN" };
  if (caller.kind === "root")
    return {
      ok: false,
      reason: "an account's root credentials are never accepted",
    };
  if (binding.type === "mapping") {
    for (const [canonicalId, arns] of Object.entries(binding.principals))
      if (arns.includes(callerArn)) return { ok: true, canonicalId };
    return {
      ok: false,
      reason: "the caller ARN is not listed in the slot's principal mapping",
    };
  }
  if (caller.kind !== "assumed-role")
    return {
      ok: false,
      reason:
        "identity-center binding: the caller is not an assumed-role session",
    };
  const set = IDENTITY_CENTER_ROLE.exec(caller.role)?.[1];
  if (set === undefined)
    return {
      ok: false,
      reason:
        "identity-center binding: the caller's role is not an Identity Center permission-set role (AWSReservedSSO_*)",
    };
  if (binding.permissionSets && !binding.permissionSets.includes(set))
    return {
      ok: false,
      reason: `identity-center binding: permission set ${set} is not one the slot accepts`,
    };
  const canonicalId =
    binding.canonicalId.type === "email"
      ? canonicalIdOf({ type: "email" }, { email: caller.session }, true)
      : canonicalIdOf(
          { type: "claim", claim: "name", prefix: binding.canonicalId.prefix },
          { name: caller.session },
          true,
        );
  if (!canonicalId)
    return {
      ok: false,
      reason: `identity-center binding: the session name ${JSON.stringify(caller.session)} is not ${binding.canonicalId.type === "email" ? "an email address" : "a usable user name"}`,
    };
  return { ok: true, canonicalId };
}

/**
 * Whether the binding can ever map a caller to this canonical ID: a key of the mapping, or the
 * namespace Identity Center session names map into. Lets a principal no caller ARN can bind to be
 * refused before any credentials are shown (the queue, drop codes); `boundPrincipal` still decides.
 */
export function bindingAdmits(
  binding: PrincipalBinding,
  canonicalId: string,
): boolean {
  if (binding.type === "mapping")
    return Object.hasOwn(binding.principals, canonicalId);
  return canonicalId.startsWith(
    binding.canonicalId.type === "email"
      ? EMAIL_NAMESPACE
      : binding.canonicalId.prefix,
  );
}

/** A slot as the registry gives it (`stack-registry.ts`, `credentialSlotSchema`). */
export interface CredentialSlot {
  id: string;
  accountId: string;
  mode: "assume" | "direct";
  /** `assume` mode: the slot role the approver's credentials assume. */
  roleArn?: string;
  /**
   * The read-only role a plan's slot profile serves (assumed by the job session); the stack's
   * `planAccess` role when absent, which the registry allows only in the stack's own account.
   */
  planRoleArn?: string;
  /** Who may supply: principals eligible for one of these obligations (absent for `approval: none`). */
  suppliedBy?: { obligations: string[] };
  actor: "human" | "workload";
  principalBinding: PrincipalBinding;
  /** Milliseconds the credentials must still last when they are supplied and when the plan arms. */
  minRemainingMs: number;
}

/**
 * What an approver lends: temporary credentials only (a session token and an expiry). The
 * expiry is the supplier's statement (an SSO cache or `credential_process` reports it); STS does
 * not tell another caller when a session ends, so a wrong one only fails the apply.
 */
export const lentCredentialsSchema = z.strictObject({
  accessKeyId: z
    .string()
    .regex(
      /^ASIA[A-Z0-9]{12,124}$/,
      "must be a temporary access key ID (ASIA...); long-lived keys are never lent",
    ),
  secretAccessKey: z.string().min(16).max(128),
  sessionToken: z.string().min(16).max(3072),
  /** ISO 8601. */
  expiration: z.iso.datetime({ offset: true }),
});
export type LentCredentials = z.output<typeof lentCredentialsSchema>;

/**
 * The vault context of a slot's credentials (decided in S8): the plan job's ID as `jobId` (the
 * apply job may not exist yet when credentials are lent, and an `auto` job is its own plan job),
 * with the plan, the slot and the supplier. The runner's job role may decrypt it through its
 * `seifert:plan` tag, for `purpose: credentials` only (`kms-vault`).
 */
export function credentialsContext(input: {
  planJobId: string;
  planId: string;
  slot: string;
  principal: string;
}): EncryptionContext {
  return checkEncryptionContext({
    jobId: input.planJobId,
    purpose: "credentials",
    planId: input.planId,
    slot: input.slot,
    principal: input.principal,
  });
}

/**
 * Whether a principal may supply a slot: the slot's actor, and, with an approval policy,
 * eligibility for one of the slot's `suppliedBy` obligations (separation of duties included). The
 * `credentials:supply` scope is checked by the caller. An AI never supplies.
 */
export function supplierIssues(input: {
  slot: CredentialSlot;
  policy: "none" | ApprovalPolicy;
  principal: PrincipalSnapshot;
  requester: string;
}): string[] {
  const { slot, principal } = input;
  if (principal.actor !== slot.actor)
    return [
      `slot ${slot.id} is supplied by a ${slot.actor} principal, not a ${principal.actor} one`,
    ];
  // Eligibility first, so its reasons (separation of duties) win over the binding's.
  const ineligible = eligibilityIssues(input);
  if (ineligible.length) return ineligible;
  if (!bindingAdmits(slot.principalBinding, principal.canonicalId))
    return [
      `slot ${slot.id}'s principal binding maps no caller to ${principal.canonicalId}`,
    ];
  return [];
}

function eligibilityIssues(input: {
  slot: CredentialSlot;
  policy: "none" | ApprovalPolicy;
  principal: PrincipalSnapshot;
  requester: string;
}): string[] {
  const { slot, policy, principal } = input;
  if (policy === "none") return [];
  const obligations = new Map<string, ObligationPolicy>(
    policyObligations(policy).map((e) => [e.obligation.id, e.obligation]),
  );
  const reasons: string[] = [];
  for (const id of slot.suppliedBy?.obligations ?? []) {
    const obligation = obligations.get(id);
    if (!obligation) continue;
    const eligible = eligibleForObligation(
      policy,
      obligation,
      principal,
      input.requester,
    );
    if (eligible.ok) return [];
    reasons.push(eligible.reason);
  }
  return [
    `not eligible to supply slot ${slot.id}: ${reasons.join("; ") || "no suppliedBy obligation"}`,
  ];
}

/** Why lent credentials' expiry is refused at `now`, if it is. */
export function expiryIssue(
  slot: Pick<CredentialSlot, "id" | "minRemainingMs">,
  expiresAt: number,
  now: number,
): string | undefined {
  if (!Number.isFinite(expiresAt)) return "the expiry is not a time";
  if (expiresAt - now < slot.minRemainingMs)
    return `the credentials expire in ${Math.max(0, Math.floor((expiresAt - now) / 60_000))} minutes, less than slot ${slot.id}'s minRemaining of ${slot.minRemainingMs / 60_000}`;
  if (expiresAt - now > MAX_LENT_CREDENTIAL_MS)
    return "the expiry is more than 36 hours away, longer than any temporary credentials last";
  return undefined;
}

export interface SlotsStatus {
  /** Every slot holds credentials that last `minRemaining` from now. */
  met: boolean;
  /** Slots without usable credentials. */
  missing: string[];
  /**
   * When the slots stop being met by themselves (the first `expiresAt - minRemaining`), or
   * undefined when nothing is held. Armed applies wait for the lease until then.
   */
  deadline?: number;
  /** The earliest `expiresAt` of the held credentials: the apply's hard deadline stays before it. */
  expiresAt?: number;
}

/** The plan's slots at `now`, from its credential records (`Store.getCredential`). */
export function slotsStatus(
  slots: readonly CredentialSlot[],
  records: ReadonlyMap<string, CredentialRecord | null>,
  now: number,
): SlotsStatus {
  const missing: string[] = [];
  let deadline: number | undefined;
  let expiresAt: number | undefined;
  for (const slot of slots) {
    const record = records.get(slot.id) ?? null;
    if (!record || record.expiresAt - now < slot.minRemainingMs) {
      missing.push(slot.id);
      continue;
    }
    const until = record.expiresAt - slot.minRemainingMs;
    deadline = deadline === undefined ? until : Math.min(deadline, until);
    expiresAt =
      expiresAt === undefined
        ? record.expiresAt
        : Math.min(expiresAt, record.expiresAt);
  }
  return {
    met: missing.length === 0,
    missing,
    ...(deadline === undefined ? {} : { deadline }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

/**
 * The longest phase timeout the credentials allow at `now`:
 * `minOverSlots(credentialExpiry) - now - margin` (ARCHITECTURE.md, "Timeouts").
 */
export function credentialTimeoutMs(expiresAt: number, now: number): number {
  return expiresAt - now - CREDENTIAL_MARGIN_MS;
}

export function isAccountId(value: string): boolean {
  return ACCOUNT_ID.test(value);
}

/**
 * Validation at submission (ARCHITECTURE.md): STS through the lent credentials. Platforms supply
 * it (`seifert-aws-signing`'s `stsCredentialVerifier`); a deployment without one refuses supplies.
 */
export interface CredentialVerifier {
  /** `sts:GetCallerIdentity` in `region` with the lent credentials. */
  callerIdentity(
    credentials: LentCredentials,
    region: string,
  ): Promise<{ account: string; arn: string }>;
  /** A trial `sts:AssumeRole` (assume mode); the session it returns is discarded. */
  assumeRole(
    credentials: LentCredentials,
    request: {
      region: string;
      roleArn: string;
      sessionName: string;
      sourceIdentity: string;
      tags: Readonly<Record<string, string>>;
      durationSeconds: number;
    },
  ): Promise<void>;
}

/** An STS refusal, by its error code only (no message from STS reaches a client). */
export class CredentialVerificationError extends Error {
  override name = "CredentialVerificationError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The session tags of every Seifert session (`seifert:job`, `seifert:stack`, `seifert:plan`). */
export function sessionTags(input: {
  jobId: string;
  stack: string;
  planId: string;
}): Record<string, string> {
  return {
    "seifert:job": input.jobId,
    "seifert:stack": input.stack,
    "seifert:plan": input.planId,
  };
}

/**
 * `SourceIdentity` for a canonical principal ID (the runner's `sourceIdentityOf`, Web-standard):
 * STS allows 2 to 64 of `[\w+=,.@-]`; an ID that fits is used as it is, otherwise every other
 * character becomes `_` and 8 hex digits of the ID's SHA-256 keep distinct IDs distinct.
 */
export async function sourceIdentityFor(canonicalId: string): Promise<string> {
  if (/^[\w+=,.@-]{2,64}$/.test(canonicalId)) return canonicalId;
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(canonicalId),
    ),
  );
  const hex = [...digest.slice(0, 4)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${canonicalId.replace(/[^\w+=,.@-]/g, "_").slice(0, 64 - 9)}_${hex}`;
}

/** A `RoleSessionName` within STS's 64 characters of `[\w+=,.@-]`. */
export function stsSessionName(name: string): string {
  return name.replace(/[^\w+=,.@-]/g, "_").slice(0, 64);
}
