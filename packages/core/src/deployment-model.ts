// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/stack-model.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// Errtraq's "stack" is Seifert's "deployment"; errtraq's ports, roles, topics and cron jobs are replaced.

import type { z } from "zod";
import type {
  IssuerSettingsInput,
  ProxySettingsInput,
} from "./auth-settings.js";
import type { Logger, SecretSource } from "./ports.js";

export type PortKind =
  | "platform"
  | "store"
  | "orchestrator"
  | "executor"
  | "source"
  | "blob"
  | "vault"
  | "notifier"
  | "reviewer"
  | "signer"
  | "audit";
export const PORT_KINDS: readonly PortKind[] = [
  "platform",
  "store",
  "orchestrator",
  "executor",
  "source",
  "blob",
  "vault",
  "notifier",
  "reviewer",
  "signer",
  "audit",
];
/**
 * `steps` is the step handlers the job workflow invokes (the workflow engine itself is the
 * `orchestrator` port's resource), `runner` is the job program the executors start, and `reviewer`
 * hosts the reference reviewer (S11b): on the aws platform one function per `reviewer-lambda`
 * selection with a `reference` block; the standalone platform refuses it (`seifert reviewer serve`
 * is its development server).
 */
export type FunctionRole =
  | "api"
  | "steps"
  | "runner"
  | "dashboard"
  | "reviewer";
export const FUNCTION_ROLES: readonly FunctionRole[] = [
  "api",
  "steps",
  "runner",
  "dashboard",
  "reviewer",
];
/**
 * Roles that are never grouped into the shared function. `runner` is the only role that decrypts
 * job secrets and assumes target roles, and it is packaged as a container image the executors run.
 * `dashboard` authenticates by proxy assertion, never by Bearer token, so it cannot share an entry
 * point with `api`. `reviewer` calls out to a model provider and must not share that egress.
 */
export const ALWAYS_SPLIT_ROLES: readonly FunctionRole[] = [
  "runner",
  "dashboard",
  "reviewer",
];
/** Roles that have an HTTP app and so may be listed in `platform.config.http`. */
export const HTTP_ROLES: readonly FunctionRole[] = ["api", "dashboard"];
export type CapabilityValue = string | number | boolean;
/** The top-level slots that hold one selection, mapped to the manifest kind each requires. */
export const SLOT_KINDS: Readonly<Record<string, PortKind>> = {
  platform: "platform",
  store: "store",
  orchestrator: "orchestrator",
  blob: "blob",
  vault: "vault",
  notifier: "notifier",
  signer: "signer",
  audit: "audit",
};
/**
 * The slots that hold several selections by key. `executors.ecs` is flattened to the selection path
 * `executor-ecs`: a dot would make it a child selection.
 */
export const KEYED_SLOTS = {
  executors: { kind: "executor", prefix: "executor-" },
  sources: { kind: "source", prefix: "source-" },
  /** Managed AI reviewers (S11a), named by obligations as `<key>` or `reviewer:<key>`. */
  reviewers: { kind: "reviewer", prefix: "reviewer-" },
} as const satisfies Record<string, { kind: PortKind; prefix: string }>;
/** The manifest kind of a top-level selection path. */
export function slotKind(path: string): PortKind | undefined {
  if (Object.hasOwn(SLOT_KINDS, path)) return SLOT_KINDS[path];
  for (const slot of Object.values(KEYED_SLOTS))
    if (path.startsWith(slot.prefix) && path.length > slot.prefix.length)
      return slot.kind;
  return undefined;
}
export const ENVIRONMENT_FEATURES = [
  "writable-filesystem",
  "long-lived-process",
  "shared-process-state",
  "aws-credentials",
  /**
   * Placement in a private network the operator or the deployment provides (a VPC): the adapter
   * reaches its service over a private address, so the functions that hold it must run in that
   * network. A platform that provides it names, in `featureConfig`, the config fields that carry
   * the network.
   */
  "vpc",
] as const;
export type EnvironmentFeature = (typeof ENVIRONMENT_FEATURES)[number];
export interface AdapterManifest<C = unknown> {
  id: string;
  kind: PortKind;
  configSchema: z.ZodType<C>;
  capabilities: Record<string, CapabilityValue>;
  runtimes: string[];
  requires: EnvironmentFeature[];
  /** External authorization is supplied by a scoped secret binding. */
  adapterAuthorization?: "secret-binding";
  /** Expected port kind for each named nested selection. */
  childKinds?: Record<string, PortKind>;
  /**
   * Capabilities this adapter serves without any cloud access, so their `null` policy is intended
   * on an IAM platform (the GitHub source's `fetch` uses a token the runner gets from the vault).
   */
  accessFreeCapabilities?: string[];
}
export interface PlatformManifest<C = unknown> extends AdapterManifest<C> {
  kind: "platform";
  runtime: string;
  compute: "function" | "long-lived";
  /** Maximum deployment name length accepted by this platform's infrastructure. */
  maxDeploymentNameLength?: number;
  /** Whether resource names on this platform must start with a lowercase letter. */
  deploymentNameStartsWithLetter?: boolean;
  provides: EnvironmentFeature[];
  authorization: "iam" | "bindings" | "none";
  /** Binding grants carry the whole resource, not individual capabilities. */
  bindingAuthorization?: "presence";
  /**
   * With presence authorization, binding kinds besides `platform` and `secret` that prove a role
   * may use a resource. Absent means only `platform` and `secret` count.
   */
  presenceBindingKinds?: ("env" | "secret")[];
  /** Secret values can be supplied without embedding them in generated infrastructure. */
  valueSecrets?: "external";
  bindingKinds: Binding["kind"][];
  /** Config reference kinds the platform supplies to runtime; absent means none. */
  configReferenceKinds?: ("env" | "variable")[];
  /**
   * Top-level infrastructure-only config fields may reference variables of the declared type.
   */
  infrastructureConfigReferences?: Record<string, DeploymentVariableType>;
  /**
   * The subset of `infrastructureConfigReferences` fields that may also take a module output
   * (`output(selection, name)`) of the declared type, for example a deployment-created network. The
   * output never reaches runtime config; every other field keeps accepting variables only.
   */
  infrastructureOutputReferences?: string[];
  /**
   * Config fields that must be set (a nonempty list, or any reference) when a selection requires
   * the feature, so the deployment fails at validation rather than at deploy time. Only features in
   * `provides` can be named.
   */
  featureConfig?: Partial<Record<EnvironmentFeature, string[]>>;
  /** Exact names or prefixes ending in '*'. */
  reservedBindings: string[];
  /**
   * Platform-specific checks of the whole deployment (supported adapters per slot, settings the
   * platform's runtime needs), run with the generic validation; each issue names its setting path.
   */
  deploymentIssues?: (
    deployment: DeploymentConfig,
  ) => DeploymentValidationIssue[];
  /**
   * The platform delivers config references (`env()`, `variable()` inside adapter config) to each
   * function as `SEIFERT_CONFIG_*` environment bindings, resolved at runtime by the deployed plan.
   */
  deliversConfigBindings?: boolean;
}
export type FunctionSettings<S extends object = Record<string, unknown>> = {
  memoryMb?: number;
  timeoutSec?: number;
  architecture?: "x86_64" | "arm64";
} & S;
export interface PhysicalFunction<S extends object = Record<string, unknown>> {
  id: string;
  roles: FunctionRole[];
  settings: FunctionSettings<S>;
}
export interface PlatformConfig<S extends object = Record<string, unknown>> {
  roles: FunctionRole[];
  split: FunctionRole[];
  http?: FunctionRole[];
  settings?: Partial<Record<FunctionRole, FunctionSettings<S>>>;
}
/** In-process reference tag; generators must render references, not JSON-serialize them. */
export const REF = Symbol.for("@moriyoshi/seifert-infra-reference");
export interface OutputRef {
  readonly [REF]: "output";
  readonly selection?: string;
  readonly name: string;
  readonly path?: readonly string[];
}
export interface DeploymentRef {
  readonly [REF]: "deployment";
  readonly name: "name" | "region" | "tags" | "protection";
  readonly provider?: string;
}
export interface EnvRef {
  readonly [REF]: "env";
  readonly name: string;
  readonly phase: "generate" | "runtime";
  readonly defaultValue?: string;
  readonly suffix?: string;
  readonly valueType?: "number";
}
export interface VariableRef {
  readonly [REF]: "variable";
  readonly name: string;
}
/** Internal deployment binding: encode a config reference for delivery as a string. */
export interface ConfigBindingRef {
  readonly [REF]: "config-binding";
  readonly source: EnvRef | VariableRef;
}
/** Build manifest entry; artifact references render the path, with the remaining fields available to build tooling. */
export interface BuildArtifact {
  path: string;
  handler: string;
  runtime: string;
  contentHash: string;
  /** `image`: the bundle is copied into a container image rather than uploaded as a ZIP. */
  packaging?: "image";
}
export interface ArtifactRef {
  readonly [REF]: "artifact";
  readonly functionId: string;
}
export type InfraRef =
  | OutputRef
  | DeploymentRef
  | EnvRef
  | VariableRef
  | ArtifactRef
  | ConfigBindingRef;
function hasTag(value: unknown, tag: InfraRef[typeof REF]): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    REF in value &&
    value[REF] === tag
  );
}
export const isOutputRef = (value: unknown): value is OutputRef =>
  hasTag(value, "output");
export const isDeploymentRef = (value: unknown): value is DeploymentRef =>
  hasTag(value, "deployment");
export const isEnvRef = (value: unknown): value is EnvRef =>
  hasTag(value, "env");
export const isVariableRef = (value: unknown): value is VariableRef =>
  hasTag(value, "variable");
export const isArtifactRef = (value: unknown): value is ArtifactRef =>
  hasTag(value, "artifact");
export const isConfigBindingRef = (value: unknown): value is ConfigBindingRef =>
  hasTag(value, "config-binding");
export const configBinding = (
  source: EnvRef | VariableRef,
): ConfigBindingRef => ({ [REF]: "config-binding", source });
export const configReferenceBindingName = (
  source: EnvRef | VariableRef,
): string =>
  `SEIFERT_CONFIG_${isVariableRef(source) ? "VAR" : "ENV"}_${source.name}`;
/** The Terraform variable a runtime environment reference is delivered through. */
export const runtimeEnvVariableName = (name: string): string =>
  `seifert_env_${name}`;
export const isInfraRef = (value: unknown): value is InfraRef =>
  isOutputRef(value) ||
  isDeploymentRef(value) ||
  isEnvRef(value) ||
  isVariableRef(value) ||
  isArtifactRef(value) ||
  isConfigBindingRef(value);
/**
 * The artifact of the compiled stack registry: the CLI writes it next to the generated root and
 * passes its path with the functions' (`artifactPaths.registry`); only the platform's inputs may
 * reference it, as `artifact(REGISTRY_ARTIFACT)`.
 */
export const REGISTRY_ARTIFACT = "registry";
export const artifact = (functionId: string): ArtifactRef => ({
  [REF]: "artifact",
  functionId,
});
export const out = (name: string, ...path: string[]): OutputRef => ({
  [REF]: "output",
  name,
  ...(path.length ? { path } : {}),
});
export const output = (
  selection: string,
  name: string,
  ...path: string[]
): OutputRef => ({
  [REF]: "output",
  selection,
  name,
  ...(path.length ? { path } : {}),
});
/**
 * The `signer` selection's public key set (`{ keys: [...] }`): the KMS modules compute it from the
 * key's public half, so a verifier trusts exactly the key the signer signs with and a rotation is
 * one more key in the list.
 */
export const signerPublicJwks = (): OutputRef =>
  output("signer", "public_jwks");
export const deploymentValue = (
  name: DeploymentRef["name"],
  provider?: string,
): DeploymentRef => ({
  [REF]: "deployment",
  name,
  ...(provider === undefined ? {} : { provider }),
});
/** Runtime environment lookup; never read from the generator process. */
export const env = (
  name: string,
  options: Pick<EnvRef, "defaultValue" | "suffix" | "valueType"> = {},
): EnvRef => ({
  [REF]: "env",
  name,
  phase: "runtime",
  ...options,
});
export const generationEnv = (name: string): EnvRef => ({
  [REF]: "env",
  name,
  phase: "generate",
});
export const variable = (name: string): VariableRef => ({
  [REF]: "variable",
  name,
});
/** Retain a literal verbatim while telling a Terraform renderer whether it needs escaping. */
export function terraformLiteral(value: string): {
  value: string;
  needsEscaping: boolean;
} {
  return { value, needsEscaping: /[$%]\{/.test(value) };
}
/** Escape Terraform interpolation and directive introducers in a literal string. */
export function escapeTerraformLiteral(value: string): string {
  return value.replace(/[$%]\{/g, (match) => `${match[0]}${match}`);
}
export type DeploymentVariableType =
  | "string"
  | "number"
  | "bool"
  | "string[]"
  | "json";
/** JSON variables are JSON text in Terraform and decoded at each structured use. */
export function terraformVariableType(type: DeploymentVariableType): string {
  return type === "json"
    ? "string"
    : type === "string[]"
      ? "list(string)"
      : type;
}
export type InfraValue =
  | string
  | number
  | boolean
  | null
  | OutputRef
  | DeploymentRef
  | EnvRef
  | VariableRef
  | ArtifactRef
  | ConfigBindingRef
  | InfraValue[]
  | { [key: string]: InfraValue };
export type OutputType =
  | "string"
  | "string[]"
  | "json"
  | "json-document"
  | "secret-ref"
  | { map: OutputType };
export interface ModuleDescriptor {
  provider: string;
  component: string;
  outputs: Record<string, OutputType>;
  /** Names of module inputs allowed to contain sensitive variables. */
  sensitiveInputs?: string[];
}
export interface Binding {
  name: string;
  kind: "env" | "secret" | "platform";
  purpose: string;
  /** Capabilities that need this binding; omitted means all uses of the purpose. */
  capabilities?: string[];
  /** Capabilities whose narrower scope must be enforced by the platform. */
  requireScopedCapabilities?: string[];
  value: InfraValue;
  platformType?: string;
  /** Defaults to identifier; a value is supplied externally, not generated. */
  secretDelivery?: "identifier" | "value";
}
export interface DerivedGrant {
  functionId: string;
  selection: string;
  capability: string;
  purpose: string;
  policyOutput?: OutputRef;
  enforcement?: "whole-binding";
}
export interface ScopedBinding {
  functionId: string;
  selection: string;
  binding: Binding;
}
export interface SecretReadRequirement {
  functionId: string;
  selection: string;
  bindingName: string;
  identifier: InfraValue;
}
export interface DeploymentFunction<S extends object = Record<string, unknown>>
  extends PhysicalFunction<S> {
  artifact: ArtifactRef;
  http: FunctionRole[];
  envBindings: ScopedBinding[];
  secretBindings: ScopedBinding[];
  platformBindings: ScopedBinding[];
  policies: DerivedGrant[];
  secretReads: SecretReadRequirement[];
  /**
   * The environment features required by the selections this function holds a grant or binding
   * of (their manifests' `requires`), sorted and distinct. A platform uses it to place only the
   * functions that need a feature, for example `vpc`.
   */
  requiredFeatures?: EnvironmentFeature[];
  /** Grants delivered by a whole-resource binding, including widened access. */
  bindingGrants?: DerivedGrant[];
}
// TODO(S6): triggers (schedules, workflow integrations) once the orchestrator platform needs them.
export interface DeploymentView<S extends object = Record<string, unknown>> {
  functions: DeploymentFunction<S>[];
  /** The deployment's name (resource names that must be known before the resources exist). */
  name?: string;
  /**
   * Every selection but the platform, by selection path (`executor-ecs`, `sources` as
   * `source-<key>`), with its parsed config: a descriptor that wires other selections' outputs
   * (the state machine runs every executor) reads them here, never their code.
   */
  selections?: readonly DeploymentSelectionView[];
  /** The deployment-wide settings a platform delivers to its functions. */
  settings?: {
    issuers?: DeploymentConfig["issuers"];
    proxyAuth?: DeploymentConfig["proxyAuth"];
    backstopMargin?: string;
  };
}
export interface DeploymentSelectionView {
  path: string;
  id: string;
  kind: PortKind;
  config: unknown;
}
export interface InfraDescriptor<
  C,
  S extends object = Record<string, unknown>,
> {
  module: ModuleDescriptor;
  /** `selection.path` is the selection's own path (`reviewer-planreview`), for names it derives. */
  inputs(
    config: C,
    deployment: DeploymentView<S>,
    selection?: { path: string },
  ): Record<string, InfraValue>;
  bindings: Binding[];
  /** A null policy means the capability needs no IAM policy on this adapter. */
  capabilities: Record<string, Record<string, OutputRef | null>>;
  resources: Record<string, InfraValue>;
}
export interface CreateContext<
  C = unknown,
  B = Record<string, unknown>,
  D = Record<string, unknown>,
> {
  config: C;
  bindings: B;
  dependencies: D;
  /** Runtime environment supplied by the host; the adapter may read refreshed credentials lazily. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Resolve secret identifiers only when an adapter needs the secret bytes. */
  secretSource?: SecretSource;
  logger?: Logger;
}
/** An adapter may release resources when construction fails or the process stops. */
export interface ConstructedAdapter {
  close?(): void | Promise<void>;
}
export interface Adapter<C, B, T> {
  manifest: AdapterManifest<C>;
  create(
    context: CreateContext<C, B>,
  ): (T & ConstructedAdapter) | Promise<T & ConstructedAdapter>;
  infra: InfraDescriptor<C>;
}
export interface AdapterSelection<C = unknown> {
  manifest: AdapterManifest;
  infra: InfraDescriptor<C>;
  runtimeModule: string;
  /** Provider entry override; module.provider still identifies the module family. */
  provider?: string;
  config: unknown;
  dependsOn?: Record<string, string>;
  children?: Record<string, AdapterSelection>;
  existing?: Record<string, InfraValue>;
}
export interface PlatformSelection extends AdapterSelection {
  manifest: PlatformManifest;
}
export interface DeploymentConfig {
  name: string;
  /** Production protection is the default; disposable permits resource teardown. */
  protection?: "production" | "disposable";
  outputs?: Record<string, OutputRef>;
  providers?: Record<
    string,
    {
      source: string;
      version: string;
      region?: string;
      tags?: Record<string, string>;
    }
  >;
  backend?: { type: string; config: Record<string, InfraValue> };
  variables?: Record<
    string,
    {
      type: DeploymentVariableType;
      sensitive: boolean;
      /** Non-sensitive default; JSON values are native objects or arrays. */
      default?: InfraValue;
    }
  >;
  platform: PlatformSelection;
  store: AdapterSelection;
  orchestrator: AdapterSelection;
  /** At least one; stacks in the registry name the executor they run on by key. */
  executors: Record<string, AdapterSelection>;
  /** At least one; stacks in the registry name their source type by key. */
  sources: Record<string, AdapterSelection>;
  blob: AdapterSelection;
  vault: AdapterSelection;
  notifier?: AdapterSelection;
  /**
   * Managed AI reviewers by name (S11a): the principal `reviewer:<name>`, called when a stage
   * whose obligations name it opens. Each selection's config carries its evaluation record.
   */
  reviewers?: Record<string, AdapterSelection>;
  /** Signs Seifert-issued tokens (later: machine clients). */
  signer?: AdapterSelection;
  /** The audit archive (S3 with Object Lock) the workflow exports audit and decision records to. */
  audit?: AdapterSelection;
  /** Trusted JWT issuers of the API entry point (at most 20, distinct). */
  issuers?: IssuerSettingsInput[];
  /** The identity-aware proxy in front of the dashboard entry point. */
  proxyAuth?: ProxySettingsInput;
  /**
   * The default backstop margin of the stacks that set none (`SchedulerOptions.backstopMarginMs`):
   * a registry duration, at least `1m`; `10m` when absent. An executor may require more
   * (`minBackstopMarginSec`), which the registry compile checks.
   */
  backstopMargin?: string;
  requirements?: Record<string, Record<string, CapabilityValue>>;
}
export interface DeploymentValidationIssue {
  path: string;
  message: string;
}
