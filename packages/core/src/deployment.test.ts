// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/core/src/stack.test.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// The generic cases are kept and rewritten for Seifert's ports and roles; errtraq-domain cases
// (topics, record modes, archive, KV groups, alerts, erasure, rate rejection) are dropped.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AdapterSelection,
  artifact,
  bindingsForRoles,
  configReference,
  constructionOrder,
  type DeploymentConfig,
  defineDeployment,
  deploymentOrigin,
  deploymentValue,
  deriveAccess,
  deriveDeployment,
  env,
  escapeTerraformLiteral,
  type FunctionRole,
  generationEnv,
  isArtifactRef,
  isDeploymentRef,
  isEnvRef,
  isInfraRef,
  isOutputRef,
  isVariableRef,
  type OutputRef,
  out,
  output,
  PORT_REQUIREMENTS,
  type PortKind,
  physicalFunctions,
  REF,
  resolveDeployment,
  selections,
  signerPublicJwks,
  slotKind,
  terraformLiteral,
  terraformVariableType,
  validateDeployment,
  variable,
} from "./index.js";

const roles = ["api", "steps", "runner", "dashboard"] as const;
/** Every capability the requirement rows name, by port kind. */
const capabilitiesOf = (kind: PortKind): string[] => [
  ...new Set(
    PORT_REQUIREMENTS.filter((row) => row.kind === kind).map(
      (row) => row.capability,
    ),
  ),
  ...(kind === "blob" ? ["list", "delete"] : []),
];
const selection = (kind: PortKind): AdapterSelection => ({
  manifest: {
    id: kind,
    kind,
    runtimes: ["node"],
    requires: [],
    configSchema: z.object({ enabled: z.boolean().default(true) }),
    capabilities:
      kind === "store"
        ? { conditionalWrites: true }
        : kind === "executor"
          ? {
              maxTimeoutSec: 900,
              ephemeralDiskGiB: 10,
              network: "private-subnets",
              gracefulCancel: true,
            }
          : {},
  },
  config: {},
  runtimeModule: `@test/${kind}`,
  infra: {
    module: {
      provider: "aws",
      component: kind,
      outputs: { arn: "string", policy: "json-document" },
    },
    inputs: () => ({}),
    bindings: [],
    capabilities: Object.fromEntries(
      capabilitiesOf(kind).map(
        (capability): [string, Record<string, OutputRef>] => [
          capability,
          kind === "blob"
            ? { primary: out("policy"), staging: out("policy") }
            : { primary: out("policy") },
        ],
      ),
    ),
    resources: { primary: out("arn"), staging: out("arn") },
  },
});
/** The api and dashboard roles need an issuer and a proxy (refused at validation otherwise). */
const FIXTURE_GRANTS = [
  {
    claim: "repository_id",
    value: "1",
    stacks: ["net"],
    scopes: ["plan:create" as const],
  },
];
const FIXTURE_AUTH = {
  issuers: [
    {
      preset: "github-actions" as const,
      audience: "https://seifert.example.test",
      grants: FIXTURE_GRANTS,
    },
  ],
  proxyAuth: {
    preset: "google-iap" as const,
    audience: "/projects/1/global/backendServices/2",
    grants: FIXTURE_GRANTS,
  },
};
function deployment(): DeploymentConfig {
  return {
    name: "test",
    providers: {
      aws: {
        source: "hashicorp/aws",
        version: "~> 6.0",
        region: "example-region",
        tags: { purpose: "test" },
      },
    },
    variables: { SECRET: { type: "string", sensitive: true } },
    platform: {
      ...selection("platform"),
      manifest: {
        ...selection("platform").manifest,
        kind: "platform",
        runtime: "node",
        compute: "function",
        provides: [],
        authorization: "iam",
        bindingKinds: ["env", "secret"],
        configReferenceKinds: ["env", "variable"],
        reservedBindings: [],
        configSchema: z
          .object({
            roles: z.array(z.enum([...roles, "reviewer"])),
            split: z.array(z.enum([...roles, "reviewer"])),
          })
          .passthrough(),
      },
      config: { roles: [...roles], split: [...roles] },
    },
    store: selection("store"),
    orchestrator: selection("orchestrator"),
    executors: { ecs: selection("executor") },
    sources: { github: selection("source") },
    blob: selection("blob"),
    ...FIXTURE_AUTH,
    vault: selection("vault"),
  };
}

it("enforces a platform's deployment-name prefix rule without changing other platforms", () => {
  const v = deployment();
  v.name = "9deployment";
  expect(
    validateDeployment(v).filter((issue) => issue.path === "name"),
  ).toEqual([]);
  v.platform.manifest.deploymentNameStartsWithLetter = true;
  expect(validateDeployment(v)).toContainEqual({
    path: "name",
    message: `Deployment name must start with a lowercase letter for platform ${v.platform.manifest.id}`,
  });
  v.name = "a9deployment";
  expect(
    validateDeployment(v).filter((issue) => issue.path === "name"),
  ).toEqual([]);
});

describe("Seifert ports and roles", () => {
  it("validates the fixture and flattens keyed slots into prefixed selection paths", () => {
    const v = deployment();
    v.executors.lambda = selection("executor");
    v.sources.s3 = selection("source");
    expect(validateDeployment(v)).toEqual([]);
    expect([...selections(v).keys()]).toEqual([
      "platform",
      "store",
      "orchestrator",
      "blob",
      "vault",
      "executor-ecs",
      "executor-lambda",
      "source-github",
      "source-s3",
    ]);
    expect(slotKind("executor-ecs")).toBe("executor");
    expect(slotKind("source-s3")).toBe("source");
    expect(slotKind("executor-")).toBeUndefined();
    expect(slotKind("unknown")).toBeUndefined();
  });
  it("requires at least one executor and one source, with hyphen-free keys", () => {
    const v = deployment();
    v.executors = {};
    expect(
      validateDeployment(v).some((issue) => issue.path === "executors"),
    ).toBe(true);
    const w = deployment();
    w.sources = { "git-hub": selection("source") };
    expect(
      validateDeployment(w).some((issue) => issue.path.startsWith("sources")),
    ).toBe(true);
  });
  it("rejects an adapter of the wrong kind in a keyed slot", () => {
    const v = deployment();
    v.executors.ecs = selection("source");
    expect(validateDeployment(v)).toContainEqual({
      path: "executor-ecs",
      message: "Expected executor adapter",
    });
  });
  it("grants each role exactly its requirement rows, on every selection of a keyed kind", () => {
    const v = deployment();
    v.executors.lambda = selection("executor");
    const grants = deriveAccess(v).grants;
    const of = (role: FunctionRole) =>
      grants
        .filter((grant) => grant.functionId === role)
        .map((grant) => `${grant.selection}:${grant.capability}`)
        .sort();
    expect(of("runner")).toEqual([
      "blob:job-read",
      "blob:job-write",
      "source-github:fetch",
      "store:job-write",
      "vault:decrypt",
      "vault:mac",
    ]);
    expect(of("steps")).toEqual([
      "blob:read",
      "executor-ecs:control",
      "executor-lambda:control",
      "orchestrator:signal",
      "source-github:mint",
      "store:read",
      "store:write",
      "vault:encrypt",
    ]);
    expect(of("api")).toEqual([
      "blob:read",
      "orchestrator:signal",
      "orchestrator:start",
      "orchestrator:stop",
      "source-github:resolve",
      "store:read",
      "store:write",
      "vault:encrypt",
    ]);
    expect(of("dashboard")).toEqual([
      "blob:read",
      "orchestrator:signal",
      "orchestrator:start",
      "orchestrator:stop",
      "store:read",
      "store:write",
      "vault:encrypt",
    ]);
    // No role but the runner decrypts; the runner holds no orchestrator access.
    expect(
      grants.filter((grant) => grant.capability === "decrypt"),
    ).toHaveLength(1);
  });
  it("grants optional ports only when they are selected", () => {
    const v = deployment();
    const without = deriveAccess(v).grants;
    expect(
      without.some((grant) =>
        ["notifier", "reviewer-main", "signer"].includes(grant.selection),
      ),
    ).toBe(false);
    v.notifier = selection("notifier");
    v.reviewers = { main: selection("reviewer") };
    v.signer = selection("signer");
    const grants = deriveAccess(v).grants;
    expect(
      grants
        .filter((grant) => grant.selection === "notifier")
        .map((grant) => grant.functionId)
        .sort(),
    ).toEqual(["api", "dashboard", "steps"]);
    expect(
      grants
        .filter((grant) => grant.selection === "reviewer-main")
        .map((grant) => grant.functionId),
    ).toEqual(["steps"]);
    // The Review step signs its requests to reviewers (S11a).
    expect(
      grants
        .filter((grant) => grant.selection === "signer")
        .map((grant) => grant.functionId),
    ).toEqual(["steps"]);
  });
  it("validates issuers and proxyAuth, naming each problem's path, and resolves them", () => {
    const v = deployment();
    v.signer = selection("signer");
    const grants = [
      {
        claim: "repository_id",
        value: "1",
        stacks: ["net"],
        scopes: ["plan:create" as const],
      },
    ];
    v.issuers = [
      {
        preset: "github-actions",
        audience: "https://seifert.example.test",
        grants,
      },
      { preset: "seifert", jwks: signerPublicJwks(), grants },
    ];
    v.proxyAuth = {
      preset: "aws-verified-access",
      signer: variable("SECRET"),
      region: "eu-west-1",
      canonicalId: { type: "email" },
      grants,
    };
    expect(validateDeployment(v)).toEqual([]);
    expect(resolveDeployment(v).issuers).toHaveLength(2);
    v.issuers = [
      {
        preset: "seifert",
        issuer: "seifert:prod",
        jwks: signerPublicJwks(),
        grants,
      },
    ];
    v.proxyAuth = { preset: "aws-alb", grants };
    expect(validateDeployment(v)).toEqual([
      {
        path: "issuers.0.issuer",
        message:
          "Must be seifert:test: the seifert preset trusts this deployment's own tokens only",
      },
    ]);
    // An empty list is no issuer: the api role is refused at `issuers`.
    v.issuers = [];
    expect(validateDeployment(v)).toEqual([
      {
        path: "proxyAuth.signer",
        message:
          "Required for aws-alb: the load balancer ARN the assertion's signer field must equal",
      },
      {
        path: "issuers",
        message:
          "The api role verifies Bearer tokens and needs at least one issuer",
      },
    ]);
  });
  it("refuses an api role without issuers and a dashboard role without proxyAuth", () => {
    const v = deployment();
    delete v.issuers;
    delete v.proxyAuth;
    expect(validateDeployment(v).map((issue) => issue.path)).toEqual([
      "issuers",
      "proxyAuth",
    ]);
    v.platform.config = { roles: ["steps", "runner"], split: [] };
    expect(validateDeployment(v)).toEqual([]);
  });
  it("runs the platform's own deployment checks last, and takes a default backstop margin", () => {
    const v = deployment();
    v.platform.manifest = {
      ...v.platform.manifest,
      deploymentIssues: (d) =>
        d.backstopMargin === "2m"
          ? [{ path: "backstopMargin", message: "too small for this platform" }]
          : [],
    };
    expect(validateDeployment(v)).toEqual([]);
    v.backstopMargin = "2m";
    expect(validateDeployment(v)).toEqual([
      { path: "backstopMargin", message: "too small for this platform" },
    ]);
    v.backstopMargin = "30s";
    expect(validateDeployment(v).map((issue) => issue.path)).toEqual([
      "backstopMargin",
    ]);
    // The platform check does not run on a deployment that already failed.
    expect(validateDeployment(v)[0]?.message).toMatch(/at least 1m/);
  });
  it("lists the selections and the name in the deployment view", () => {
    const view = deriveDeployment(deployment());
    expect(view.name).toBe("test");
    expect(view.selections?.map((item) => item.path)).toContain("executor-ecs");
    expect(view.selections?.some((item) => item.path === "platform")).toBe(
      false,
    );
  });
  it("always splits the runner, dashboard and reviewer from a shared function", () => {
    expect(
      physicalFunctions({
        roles: ["api", "steps", "runner", "dashboard", "reviewer"],
        split: [],
      }).map((fn) => [fn.id, fn.roles]),
    ).toEqual([
      ["runner", ["runner"]],
      ["dashboard", ["dashboard"]],
      ["reviewer", ["reviewer"]],
      ["shared", ["api", "steps"]],
    ]);
    expect(
      physicalFunctions(
        { roles: ["api", "runner"], split: [] },
        "long-lived",
      ).map((fn) => fn.id),
    ).toEqual(["shared"]);
  });
  it("refuses a scoped capability on a whole-resource binding platform", () => {
    const v = deployment();
    v.platform.manifest.authorization = "bindings";
    v.platform.manifest.bindingAuthorization = "presence";
    v.platform.manifest.bindingKinds = ["env", "secret", "platform"];
    for (const sel of selections(v).values())
      if (sel.manifest.kind !== "platform")
        sel.infra.bindings = [
          {
            name: `B_${sel.manifest.kind.toUpperCase()}`,
            kind: "platform",
            platformType: "test",
            purpose: "primary",
            value: out("arn"),
          },
        ];
    const issues = validateDeployment(v);
    expect(issues).toContainEqual({
      path: "store.infra",
      message:
        "Role runner requires enforced scope for job-write; whole-resource binding cannot enforce it",
    });
    expect(issues).toContainEqual({
      path: "vault.infra",
      message:
        "Role runner requires enforced scope for decrypt; whole-resource binding cannot enforce it",
    });
  });
  it("requires the store and executor capabilities the core relies on", () => {
    const v = deployment();
    v.store.manifest.capabilities = { conditionalWrites: false };
    v.executors.ecs = {
      ...selection("executor"),
      manifest: { ...selection("executor").manifest, capabilities: {} },
    };
    const issues = validateDeployment(v);
    expect(issues).toContainEqual({
      path: "store.manifest.capabilities.conditionalWrites",
      message: "Missing or invalid capability",
    });
    expect(issues).toContainEqual({
      path: "executor-ecs.manifest.capabilities.maxTimeoutSec",
      message: "Missing or invalid capability",
    });
  });
});

describe("infrastructure model", () => {
  it("checks declared child kinds and detects colliding Terraform module names", () => {
    const v = deployment();
    v.vault.manifest.childKinds = { wrong: "vault", a_b: "vault", a: "vault" };
    const wrong = selection("vault");
    wrong.manifest = v.platform.manifest;
    const a = selection("vault");
    a.manifest.childKinds = { b: "vault" };
    a.children = { b: selection("vault") };
    v.vault.children = { wrong, a_b: selection("vault"), a };
    const issues = validateDeployment(v);
    expect(
      issues.some((issue) =>
        issue.message.includes("Expected vault child adapter, got platform"),
      ),
    ).toBe(true);
    expect(
      issues.some((issue) =>
        issue.message.includes("Module name vault_a_b collides"),
      ),
    ).toBe(true);
    delete v.vault.manifest.childKinds.wrong;
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Child kind is not declared"),
      ),
    ).toBe(true);
  });
  it("retains literal Terraform template syntax and identifies the required escaping", () => {
    const literal = ["prefix $", "{var.value} and %{if condition}"].join("");
    expect(terraformLiteral(literal)).toEqual({
      value: literal,
      needsEscaping: true,
    });
    expect(escapeTerraformLiteral(literal)).toBe(
      "prefix $${var.value} and %%{if condition}",
    );
    expect(terraformLiteral("plain")).toEqual({
      value: "plain",
      needsEscaping: false,
    });
    const v = deployment();
    v.store.infra.inputs = () => ({ literal });
    expect(validateDeployment(v)).toEqual([]);
  });
  it("requires native JSON objects or arrays for existing JSON outputs", () => {
    expect(terraformVariableType("json")).toBe("string");
    expect(terraformVariableType("string[]")).toBe("list(string)");
    const v = deployment();
    v.blob.infra.module.outputs.document = "json";
    v.blob.existing = {
      arn: "bucket",
      policy: "{}",
      document: { Statement: [] },
    };
    expect(validateDeployment(v)).toEqual([]);
    v.blob.existing.document = '{"Statement":[]}';
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Expected json output value"),
      ),
    ).toBe(true);
    v.variables = {
      DOCUMENT: { type: "json", sensitive: false },
      TEXT: { type: "string", sensitive: false },
    };
    v.blob.existing.document = variable("DOCUMENT");
    expect(validateDeployment(v)).toEqual([]);
    v.blob.existing.document = variable("TEXT");
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Expected json output value"),
      ),
    ).toBe(true);
  });
  it("requires encoded JSON policy outputs and validates existing JSON text", () => {
    const v = deployment();
    v.blob.existing = {
      arn: "bucket",
      policy: '{"Version":"2012-10-17","Statement":[]}',
    };
    expect(validateDeployment(v)).toEqual([]);
    v.blob.existing.policy = "not-json";
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Expected json-document"),
      ),
    ).toBe(true);
    v.blob.infra.module.outputs.policy = "string";
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("JSON policy document"),
      ),
    ).toBe(true);
    v.blob.infra.module.outputs.policy = "json";
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("JSON policy document"),
      ),
    ).toBe(true);
  });
  it("rejects unsafe infrastructure keys and provider tags", () => {
    const v = deployment();
    const dangerous = ["$", "{var.attacker}"].join("");
    v.store.infra.inputs = () => ({ nested: { [dangerous]: "value" } });
    if (v.providers?.aws) v.providers.aws.tags = { [dangerous]: "value" };
    const issues = validateDeployment(v);
    expect(
      issues.some(
        (issue) =>
          issue.path.startsWith("store.infra.inputs") &&
          issue.message.includes("Unsafe"),
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.path.startsWith("providers.aws.tags") &&
          issue.message.includes("Unsafe"),
      ),
    ).toBe(true);
    expect(escapeTerraformLiteral(dangerous)).toBe("$${var.attacker}");
    expect(escapeTerraformLiteral("%{if enabled}")).toBe("%%{if enabled}");
  });
  it("checks AWS provider region by source and resolves selection aliases", () => {
    const v = deployment();
    v.providers = {
      ...v.providers,
      aws_eu: { source: "hashicorp/aws", version: "~> 6.0" },
    };
    v.store.provider = "aws_eu";
    v.store.infra.inputs = () => ({ region: deploymentValue("region") });
    expect(
      validateDeployment(v).some(
        (issue) => issue.path === "providers.aws_eu.region",
      ),
    ).toBe(true);
    if (v.providers.aws_eu) v.providers.aws_eu.region = "eu-west-1";
    expect(validateDeployment(v)).toEqual([]);
    if (v.providers.aws_eu) v.providers.aws_eu.source = "other/cloudflare";
    expect(
      validateDeployment(v).some((issue) => issue.path === "store.provider"),
    ).toBe(true);
  });
  it("rejects a spread copy of a resolved deployment without re-parsing it", () => {
    const v = deployment();
    let count = 0;
    v.blob.manifest.configSchema = z.object({}).transform(() => {
      count++;
      return { transformed: true };
    });
    const resolved = resolveDeployment(v);
    expect(count).toBe(1);
    const copy = { ...resolved };
    expect(validateDeployment(copy)[0]?.message).toContain(
      "resolved deployment copy",
    );
    expect(() => resolveDeployment(copy)).toThrow("resolved deployment copy");
    expect(count).toBe(1);
  });
  it("rejects credentials and unknown backends in backend configuration", () => {
    const v = deployment();
    v.backend = {
      type: "s3",
      config: { bucket: "bucket", key: "state", secret_key: "literal-secret" },
    };
    expect(
      validateDeployment(v).some(
        (issue) => issue.path === "backend.config.secret_key",
      ),
    ).toBe(true);
    v.backend.config = {
      bucket: generationEnv("AWS_SECRET_ACCESS_KEY"),
      key: "state",
    };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("credential environment"),
      ),
    ).toBe(true);
    v.backend.type = "custom";
    expect(
      validateDeployment(v).some((issue) => issue.path === "backend.type"),
    ).toBe(true);
  });
  it("keeps shared and split role identifiers stable across split changes", () => {
    const a = physicalFunctions({ roles: [...roles], split: ["api"] });
    const b = physicalFunctions({
      roles: [...roles],
      split: ["api", "steps"],
    });
    expect(a.map((fn) => fn.id)).toEqual([
      "api",
      "runner",
      "dashboard",
      "shared",
    ]);
    expect(b.map((fn) => fn.id)).toEqual([
      "api",
      "steps",
      "runner",
      "dashboard",
    ]);
  });
  it("accepts typed non-sensitive variable defaults and rejects sensitive or invalid defaults", () => {
    const v = deployment();
    v.variables = {
      REGION: { type: "string", sensitive: false, default: "eu-west-1" },
      DOCUMENT: {
        type: "json",
        sensitive: false,
        default: { enabled: true, items: [1, "a"] },
      },
      LIST: { type: "string[]", sensitive: false, default: ["a"] },
    };
    expect(validateDeployment(v)).toEqual([]);
    v.variables.SECRET = { type: "string", sensitive: true, default: "hidden" };
    v.variables.REGION = { type: "string", sensitive: false, default: 7 };
    v.variables.DOCUMENT = {
      type: "json",
      sensitive: false,
      default: { child: variable("REGION") },
    };
    const issues = validateDeployment(v);
    expect(
      issues.some(
        (issue) =>
          issue.path === "variables.SECRET.default" &&
          issue.message.includes("Sensitive"),
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.path === "variables.REGION.default" &&
          issue.message.includes("Invalid"),
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.path === "variables.DOCUMENT.default" &&
          issue.message.includes("literal"),
      ),
    ).toBe(true);
  });
  it("catches binding name collisions within a physical function", () => {
    const v = deployment();
    v.store.infra.bindings = [
      { name: "SHARED_NAME", kind: "env", purpose: "primary", value: "a" },
    ];
    v.blob.infra.bindings = [
      { name: "SHARED_NAME", kind: "env", purpose: "primary", value: "b" },
    ];
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Duplicate binding SHARED_NAME"),
      ),
    ).toBe(true);
  });
  it("reports excessive nesting in config, selections, and computed inputs", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 50000; i++) deep = [deep];
    const config = deployment();
    config.store.config = deep;
    expect(
      validateDeployment(config).some((issue) =>
        issue.message.includes("maximum nesting depth"),
      ),
    ).toBe(true);
    const computed = deployment();
    computed.store.infra.inputs = () => ({ deep: deep as never });
    expect(
      validateDeployment(computed).some((issue) =>
        issue.message.includes("maximum nesting depth"),
      ),
    ).toBe(true);
    let child = selection("vault");
    for (let i = 0; i < 5000; i++)
      child = { ...selection("vault"), children: { nested: child } };
    const nested = deployment();
    nested.vault.children = { nested: child };
    expect(
      validateDeployment(nested).some((issue) =>
        issue.message.includes("maximum nesting depth"),
      ),
    ).toBe(true);
  });
  it("passes the derived deployment view to platform inputs", () => {
    const v = deployment();
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      http: ["api", "dashboard"],
      settings: { runner: { timeoutSec: 900 } },
    };
    v.store.infra.module.outputs.secret = "secret-ref";
    v.store.infra.bindings = [
      { name: "DB", kind: "env", purpose: "primary", value: out("arn") },
      {
        name: "SECRET",
        kind: "secret",
        purpose: "primary",
        value: out("secret"),
      },
    ];
    let observed: ReturnType<typeof deriveDeployment> | undefined;
    v.platform.infra.inputs = (_config, view) => {
      observed = view;
      expect(Object.isFrozen(view)).toBe(true);
      expect(Object.isFrozen(view.functions)).toBe(true);
      const api = view.functions.find((fn) => fn.id === "api");
      if (!api) throw new Error("Missing api function");
      return { artifact: api.artifact };
    };
    const resolved = resolveDeployment(v);
    const view = deriveDeployment(resolved);
    expect(observed).toEqual(view);
    const api = view.functions.find((fn) => fn.id === "api");
    expect(api?.http).toEqual(["api"]);
    expect(isArtifactRef(api?.artifact)).toBe(true);
    expect(api?.envBindings.some((item) => item.binding.name === "DB")).toBe(
      true,
    );
    expect(
      api?.envBindings.find((item) => item.binding.name === "DB")?.binding
        .value,
    ).toEqual(output("store", "arn"));
    expect(
      api?.secretBindings.some((item) => item.binding.name === "SECRET"),
    ).toBe(true);
    expect(api?.secretReads.some((item) => item.bindingName === "SECRET")).toBe(
      true,
    );
    expect(
      api?.policies.some((grant) => grant.policyOutput?.selection === "store"),
    ).toBe(true);
    expect(view.functions.find((fn) => fn.id === "runner")?.settings).toEqual({
      timeoutSec: 900,
    });
  });
  it("validates HTTP exposure and deployed output references", () => {
    const v = deployment();
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      http: ["api", "dashboard"],
    };
    v.outputs = { api_url: output("platform", "arn") };
    expect(validateDeployment(v)).toEqual([]);
    v.platform.existing = {};
    expect(
      validateDeployment(v).some(
        (issue) =>
          issue.path === "platform.existing.arn" &&
          issue.message.includes("Missing existing output"),
      ),
    ).toBe(true);
    delete v.platform.existing;
    v.outputs.api_url = output("platform", "missing");
    expect(
      validateDeployment(v).some(
        (issue) =>
          issue.path === "outputs.api_url" &&
          issue.message.includes("Unknown output"),
      ),
    ).toBe(true);
    v.outputs.api_url = output("platform", "arn");
    v.platform.config = {
      roles: ["steps", "runner", "dashboard"],
      split: ["steps", "runner", "dashboard"],
      http: ["api", "runner"],
    };
    const issues = validateDeployment(v);
    expect(
      issues.some((issue) => issue.message.includes("does not deploy api")),
    ).toBe(true);
    expect(
      issues.some((issue) => issue.message.includes("runner has no HTTP app")),
    ).toBe(true);
    v.platform.config = {
      roles: [...roles],
      split: [],
      http: ["api", "api"],
    };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Duplicate HTTP"),
      ),
    ).toBe(true);
  });
  it("restricts build artifact references to deployed platform inputs", () => {
    const v = deployment();
    v.platform.infra.inputs = () => ({ bundle: artifact("missing") });
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Unknown artifact function missing"),
      ),
    ).toBe(true);
    v.platform.infra.inputs = () => ({});
    v.store.infra.inputs = () => ({ bundle: artifact("api") });
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("only valid in platform module inputs"),
      ),
    ).toBe(true);
  });
  it("preserves platform-owned per-function settings accepted by a platform schema", () => {
    const v = deployment();
    v.platform.manifest.configSchema = z.object({
      roles: z.array(z.enum(roles)),
      split: z.array(z.enum(roles)),
      settings: z.partialRecord(
        z.enum(roles),
        z.object({ cpuUnits: z.number().int().positive() }),
      ),
    });
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      settings: { runner: { cpuUnits: 1024 } },
    };
    expect(validateDeployment(v)).toEqual([]);
    expect(
      deriveDeployment(v).functions.find((fn) => fn.id === "runner")?.settings
        .cpuUnits,
    ).toBe(1024);
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      settings: { runner: { cpuUnits: "invalid" } },
    };
    expect(
      validateDeployment(v).some((issue) =>
        issue.path.includes("platform.config.settings"),
      ),
    ).toBe(true);
  });
  it("requires only reachable existing outputs and map keys, naming the requesting role", () => {
    const v = deployment();
    v.blob.infra.module.outputs = {
      buckets: { map: { map: "string" } },
      policies: { map: { map: "json-document" } },
    };
    v.blob.infra.resources = { primary: out("buckets", "primary", "arn") };
    v.blob.infra.capabilities = Object.fromEntries(
      ["read", "job-read", "job-write"].map((capability) => [
        capability,
        { primary: out("policies", capability, "primary") },
      ]),
    );
    v.blob.infra.bindings = [
      {
        name: "BUCKET_URL",
        kind: "env",
        purpose: "primary",
        capabilities: ["job-write"],
        value: out("buckets", "primary", "url"),
      },
    ];
    v.blob.existing = {
      buckets: { primary: { arn: "a", url: "a" } },
      policies: {
        read: { primary: "{}" },
        "job-read": { primary: "{}" },
        "job-write": { primary: "{}" },
      },
    };
    expect(validateDeployment(v)).toEqual([]);
    v.blob.existing.buckets = { primary: { arn: "a" } };
    expect(
      validateDeployment(v).some(
        (issue) =>
          issue.message.includes("blob.buckets.primary.url") &&
          issue.message.includes("function runner"),
      ),
    ).toBe(true);
    v.blob.existing.buckets = { primary: { arn: "a", url: "a" } };
    v.blob.existing.policies = { write: { primary: "{}" } };
    expect(
      validateDeployment(v).some(
        (issue) =>
          issue.message.includes("blob.policies.read.primary") &&
          issue.message.includes("role api"),
      ),
    ).toBe(true);
  });
  it("rejects invalid output key paths and non-identifier keys", () => {
    const v = deployment();
    v.blob.infra.module.outputs = {
      ...v.blob.infra.module.outputs,
      buckets: { map: { map: "string" } },
    };
    v.blob.infra.resources.primary = out("buckets", "primary", "arn", "extra");
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Invalid key path"),
      ),
    ).toBe(true);
    v.blob.infra.resources.primary = out("buckets", "primary.x", "arn");
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Invalid reference"),
      ),
    ).toBe(true);
  });
  it("does not parse transformed configuration a second time", () => {
    const v = deployment();
    v.blob.manifest.configSchema = z.object({
      n: z.string().transform(Number),
    });
    v.blob.config = { n: "5" };
    const resolved = resolveDeployment(v);
    expect(resolved.blob.config).toEqual({ n: 5 });
    expect(resolveDeployment(resolved)).toBe(resolved);
    expect(constructionOrder(resolved)).toContain("blob");
    expect(validateDeployment(resolved)).toEqual([]);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.blob.config)).toBe(true);
    expect(Object.isFrozen(resolved.executors.ecs)).toBe(true);
    expect(() =>
      Object.assign(resolved.blob.config as object, { n: 9 }),
    ).toThrow();
    expect(v.blob.config).toEqual({ n: "5" });
    expect(Object.isFrozen(v.blob.config)).toBe(false);
    expect(deploymentOrigin(resolved)).toBe("this-core");
    expect(deploymentOrigin(v)).toBe("unresolved");
  });
  it("distinguishes all reference types from ordinary kind-bearing data", () => {
    expect(REF).toBe(Symbol.for("@moriyoshi/seifert-infra-reference"));
    expect(isOutputRef(out("id"))).toBe(true);
    expect(isDeploymentRef(deploymentValue("name"))).toBe(true);
    expect(isEnvRef(env("TOKEN"))).toBe(true);
    expect(isVariableRef(variable("SECRET"))).toBe(true);
    expect(isInfraRef({ kind: "output", name: "id" })).toBe(false);
  });
  it("allows runtime and variable config references but rejects generation and output references even with permissive schemas", () => {
    const v = deployment();
    v.store.manifest.configSchema = z.object({
      path: configReference(z.string()),
    });
    v.store.config = { path: env("DATA") };
    expect(validateDeployment(v)).toEqual([]);
    v.variables = {
      ...v.variables,
      PUBLIC: { type: "string", sensitive: false },
    };
    v.store.config = { path: variable("PUBLIC") };
    expect(validateDeployment(v)).toEqual([]);
    v.store.config = { path: generationEnv("DATA") };
    expect(validateDeployment(v).length).toBeGreaterThan(0);
    v.store.manifest.configSchema = z.any();
    for (const ref of [
      generationEnv("DATA"),
      output("blob", "arn"),
      deploymentValue("name"),
    ]) {
      v.store.config = { nested: ref };
      expect(
        validateDeployment(v).some((issue) =>
          issue.message.includes("Only runtime environment"),
        ),
      ).toBe(true);
    }
    v.store.manifest.configSchema = z.object({ nested: z.coerce.string() });
    v.store.config = { nested: output("blob", "arn") };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Only runtime environment"),
      ),
    ).toBe(true);
  });
  it("resolves provider values against the owner or an explicit provider", () => {
    const v = deployment();
    v.providers = {
      ...v.providers,
      random: {
        source: "hashicorp/random",
        version: "~> 3",
        tags: { region: "other" },
      },
    };
    v.store.infra.inputs = () => ({
      region: deploymentValue("region"),
      tags: deploymentValue("tags", "random"),
    });
    expect(validateDeployment(v)).toEqual([]);
    v.store.infra.inputs = () => ({
      region: deploymentValue("region", "random"),
      tags: deploymentValue("tags", "missing"),
    });
    const issues = validateDeployment(v);
    expect(issues.some((i) => i.message.includes("region is missing"))).toBe(
      true,
    );
    expect(
      issues.some((i) => i.message.includes("Unknown provider missing")),
    ).toBe(true);
  });
  it("validates and resolves adapter defaults without resolving refs", () => {
    const v = deployment();
    v.store.infra.inputs = () => ({
      region: deploymentValue("region"),
      secret: variable("SECRET"),
    });
    v.store.infra.module.sensitiveInputs = ["secret"];
    v.store.infra.bindings = [
      {
        name: "TOKEN",
        kind: "secret",
        purpose: "primary",
        value: variable("IDENTIFIER"),
      },
    ];
    v.variables = {
      ...v.variables,
      IDENTIFIER: { type: "string", sensitive: false },
    };
    expect(validateDeployment(v)).toEqual([]);
    expect(resolveDeployment(v).store.config).toEqual({ enabled: true });
    expect(defineDeployment(v).store.infra.bindings[0]?.value).toEqual(
      variable("IDENTIFIER"),
    );
  });
  it("rejects a non-sensitive variable behind a sensitive module input", () => {
    const v = deployment();
    v.store.infra.inputs = () => ({
      region: deploymentValue("region"),
      secret: variable("PLAIN"),
    });
    v.store.infra.module.sensitiveInputs = ["secret"];
    v.variables = {
      ...v.variables,
      PLAIN: { type: "string", sensitive: false },
    };
    expect(
      validateDeployment(v).some((i) =>
        i.message.includes(
          "A sensitive module input requires a variable declared with sensitive: true (PLAIN is not)",
        ),
      ),
    ).toBe(true);
    v.variables = {
      ...v.variables,
      PLAIN: { type: "string", sensitive: true },
    };
    expect(validateDeployment(v)).toEqual([]);
  });
  it("rejects dangling selections, outputs, variables and runtime refs in module inputs", () => {
    const v = deployment();
    v.store.infra.inputs = () => ({
      a: output("missing", "arn"),
      b: output("blob", "missing"),
      c: variable("MISSING"),
      d: env("TOKEN"),
    });
    expect(
      validateDeployment(v).filter((x) => x.path.includes("inputs")),
    ).toHaveLength(4);
  });
  it("rejects undeclared variable and provider names inherited from Object.prototype", () => {
    const v = deployment();
    v.store.infra.inputs = () => ({ value: variable("constructor") });
    v.store.infra.module.provider = "constructor";
    const issues = validateDeployment(v);
    expect(
      issues.some((issue) => issue.message === "Unknown variable constructor"),
    ).toBe(true);
    expect(
      issues.some((issue) => issue.message === "Missing provider requirement"),
    ).toBe(true);
  });
  it("allows ordinary kind fields in adapter configuration while checking tagged refs", () => {
    const v = deployment();
    v.store.manifest.configSchema = z.object({
      kind: z.literal("custom"),
      nested: z.unknown(),
    });
    v.store.config = { kind: "custom", nested: env("TOKEN") };
    expect(validateDeployment(v)).toEqual([]);
    v.store.config = {
      kind: "custom",
      nested: output("missing", "missing"),
    };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Only runtime environment"),
      ),
    ).toBe(true);
  });
  it("rejects malformed references and missing provider region", () => {
    const v = deployment();
    if (v.providers?.aws) delete v.providers.aws.region;
    v.store.infra.inputs = () => ({
      a: Object.defineProperty(out("x"), REF, { value: "outptu" }),
      b: deploymentValue("region"),
    });
    expect(
      validateDeployment(v).filter((x) => x.path.includes("inputs")),
    ).toHaveLength(2);
  });
  it("substitutes reachable existing outputs", () => {
    const v = deployment();
    v.blob.existing = { arn: "external" };
    v.store.infra.inputs = () => ({ bucket: output("blob", "arn") });
    expect(
      validateDeployment(v).some((x) =>
        x.message.includes("Missing existing output blob.policy"),
      ),
    ).toBe(true);
    v.blob.existing.policy = "{}";
    expect(validateDeployment(v)).toEqual([]);
    v.blob.existing.arn = out("arn");
    expect(
      validateDeployment(v).some((x) => x.message.includes("own output")),
    ).toBe(true);
  });
  it("rejects unknown existing output names", () => {
    const v = deployment();
    v.blob.existing = { arn: "a", policy: "{}", typo: "x" };
    expect(
      validateDeployment(v).some((x) => x.path === "blob.existing.typo"),
    ).toBe(true);
  });
  it("checks existing replacement types and typed variable references", () => {
    const v = deployment();
    v.blob.existing = { arn: 42, policy: "{}" };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Expected string output"),
      ),
    ).toBe(true);
    v.variables = { LIST: { type: "string[]", sensitive: false } };
    v.blob.existing.arn = variable("LIST");
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Expected string output"),
      ),
    ).toBe(true);
    v.blob.existing.arn = "external";
    expect(validateDeployment(v)).toEqual([]);
  });
  it("derives binding scopes and detects duplicate names within a physical function", () => {
    const v = deployment();
    v.store.infra.bindings = [
      { name: "DB", kind: "env", purpose: "primary", value: "db" },
    ];
    expect(
      bindingsForRoles(v, ["api"]).some((x) => x.binding.name === "DB"),
    ).toBe(true);
    // The runner holds the store's scoped job-write.
    expect(
      bindingsForRoles(v, ["runner"]).some((x) => x.binding.name === "DB"),
    ).toBe(true);
    expect(bindingsForRoles(v, ["reviewer"])).toEqual([]);
    v.blob.infra.bindings = [
      { name: "DB", kind: "env", purpose: "primary", value: "blob" },
    ];
    expect(
      validateDeployment(v).some((x) =>
        x.message.includes("Duplicate binding"),
      ),
    ).toBe(true);
  });
  it("validates typed platform bindings and resource purposes", () => {
    const v = deployment();
    v.store.infra.bindings = [
      { name: "R2", kind: "platform", purpose: "missing", value: "bucket" },
    ];
    expect(
      validateDeployment(v).some((x) => x.message.includes("requires a type")),
    ).toBe(true);
    expect(
      validateDeployment(v).some((x) =>
        x.message.includes("Unknown binding purpose"),
      ),
    ).toBe(true);
  });
  it("requires secret bindings to use sensitive or runtime references", () => {
    const v = deployment();
    v.store.infra.bindings = [
      {
        name: "SECRET",
        kind: "secret",
        purpose: "primary",
        value: "plaintext",
      },
    ];
    expect(
      validateDeployment(v).some((x) =>
        x.message.includes(
          "Secret binding must reference a secret-store identifier",
        ),
      ),
    ).toBe(true);
    v.variables = { PUBLIC: { type: "string", sensitive: false } };
    v.store.infra.bindings[0] = {
      name: "SECRET",
      kind: "secret",
      purpose: "primary",
      value: variable("PUBLIC"),
    };
    expect(validateDeployment(v)).toEqual([]);
  });
  it("requires secret output references to be declared as such", () => {
    const v = deployment();
    v.store.infra.bindings = [
      { name: "SECRET", kind: "secret", purpose: "primary", value: out("arn") },
    ];
    expect(
      validateDeployment(v).some((x) => x.message.includes("secret-ref")),
    ).toBe(true);
    v.store.infra.module.outputs.secret_id = "secret-ref";
    v.store.infra.bindings[0] = {
      name: "SECRET",
      kind: "secret",
      purpose: "primary",
      value: out("secret_id"),
    };
    expect(validateDeployment(v)).toEqual([]);
  });
  it("derives secret-read requirements only for functions receiving identifiers", () => {
    const v = deployment();
    v.variables = { ID: { type: "string", sensitive: false } };
    v.store.infra.bindings = [
      {
        name: "SECRET_ID",
        kind: "secret",
        purpose: "primary",
        capabilities: ["write"],
        value: variable("ID"),
      },
    ];
    const requirements = deriveAccess(v).secretReads;
    expect(requirements.map((r) => r.functionId).sort()).toEqual([
      "api",
      "dashboard",
      "steps",
    ]);
    expect(requirements.every((r) => r.bindingName === "SECRET_ID")).toBe(true);
    expect(requirements[0]?.identifier).toEqual(variable("ID"));
    v.variables.ID = { type: "string", sensitive: true };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("non-sensitive string"),
      ),
    ).toBe(true);
    v.store.infra.bindings[0] = {
      name: "SECRET_ID",
      kind: "secret",
      purpose: "primary",
      value: env("SECRET"),
    };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("secret-store identifier"),
      ),
    ).toBe(true);
  });
  it("limits sensitive variables and generation environment references to their declared contexts", () => {
    const v = deployment();
    v.store.infra.inputs = () => ({
      credentials: { token: variable("SECRET") },
    });
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Sensitive variables require"),
      ),
    ).toBe(true);
    v.store.infra.module.sensitiveInputs = ["credentials"];
    expect(validateDeployment(v)).toEqual([]);
    v.store.infra.inputs = () => ({ credentials: generationEnv("PASSWORD") });
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Generation environment references"),
      ),
    ).toBe(true);
    v.store.infra.inputs = () => ({});
    v.store.infra.bindings = [
      {
        name: "BAD",
        kind: "env",
        purpose: "primary",
        value: variable("SECRET"),
      },
    ];
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Sensitive variables require"),
      ),
    ).toBe(true);
    v.store.infra.bindings[0] = {
      name: "BAD",
      kind: "env",
      purpose: "primary",
      value: generationEnv("PASSWORD"),
    };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Generation environment references"),
      ),
    ).toBe(true);
    v.store.infra.bindings = [];
    v.backend = { type: "s3", config: { bucket: generationEnv("BUCKET") } };
    expect(validateDeployment(v)).toEqual([]);
  });
  it("validates required capabilities and derives policies for each physical function", () => {
    const v = deployment();
    delete v.store.infra.capabilities["job-write"];
    expect(
      validateDeployment(v).some((x) =>
        x.message.includes("Role runner requires store capability job-write"),
      ),
    ).toBe(true);
    v.store.infra.capabilities["job-write"] = { primary: out("policy") };
    const access = deriveAccess(v);
    expect(access.grants).toContainEqual({
      functionId: "runner",
      selection: "store",
      capability: "job-write",
      purpose: "primary",
      policyOutput: out("policy"),
    });
    expect(
      access.grants.some(
        (x) =>
          x.functionId === "runner" &&
          x.selection === "store" &&
          x.capability === "write",
      ),
    ).toBe(false);
  });
  it("deduplicates policy outputs shared by different capabilities while retaining grants", () => {
    const v = deployment();
    const grants = deriveAccess(v).grants.filter(
      (g) => g.functionId === "api" && g.selection === "store",
    );
    expect(grants.map((g) => g.capability)).toEqual(
      expect.arrayContaining(["read", "write"]),
    );
    const policies =
      deriveDeployment(resolveDeployment(v))
        .functions.find((fn) => fn.id === "api")
        ?.policies.filter(
          (g) => g.selection === "store" && g.policyOutput?.name === "policy",
        ) ?? [];
    expect(policies).toHaveLength(1);
  });
  it("merges shared-function grants and requires an IAM policy when appropriate", () => {
    const v = deployment();
    (v.platform.config as { split: string[] }).split = [];
    const grants = deriveAccess(v).grants.filter(
      (item) =>
        item.selection === "store" &&
        item.capability === "read" &&
        item.functionId !== "dashboard",
    );
    expect(grants).toHaveLength(1);
    expect(grants[0]?.functionId).toBe("shared");
    v.store.infra.capabilities.read = { primary: null };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes(
          "Role api requires store capability read with an IAM policy",
        ),
      ),
    ).toBe(true);
  });
  it("rejects undefined or non-policy-typed capability outputs and self-output inputs", () => {
    const v = deployment();
    v.store.infra.module.outputs.invalidPolicy = "string[]";
    v.store.infra.capabilities = { read: { primary: out("invalidPolicy") } };
    v.store.infra.inputs = () => ({ self: out("arn") });
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("JSON policy"),
      ),
    ).toBe(true);
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("own output"),
      ),
    ).toBe(true);
  });
  it("derives split groups and validates role settings", () => {
    const v = deployment();
    expect(physicalFunctions({ roles: [...roles], split: ["api"] })).toEqual([
      { id: "api", roles: ["api"], settings: {} },
      { id: "runner", roles: ["runner"], settings: {} },
      { id: "dashboard", roles: ["dashboard"], settings: {} },
      { id: "shared", roles: ["steps"], settings: {} },
    ]);
    (v.platform.config as { split: string[] }).split = ["api", "api"];
    expect(
      validateDeployment(v).some((x) => x.message.includes("Duplicate")),
    ).toBe(true);
  });
  it("derives stable physical ids and merges compatible settings", () => {
    const a = {
      roles: [...roles],
      split: ["dashboard", "api"] as (typeof roles)[number][],
      settings: { api: { memoryMb: 512 }, steps: { timeoutSec: 30 } },
    };
    const b = {
      ...a,
      roles: [...a.roles].reverse(),
      split: [...a.split].reverse(),
    };
    expect(physicalFunctions(a, "long-lived")).toEqual(
      physicalFunctions(b, "long-lived"),
    );
    expect(physicalFunctions(a, "long-lived")).toEqual([
      { id: "api", roles: ["api"], settings: { memoryMb: 512 } },
      { id: "dashboard", roles: ["dashboard"], settings: {} },
      {
        id: "shared",
        roles: ["steps", "runner"],
        settings: { timeoutSec: 30 },
      },
    ]);
    const v = deployment();
    v.platform.config = {
      roles: [...roles],
      split: [],
      settings: { api: { memoryMb: 128 }, steps: { memoryMb: 1024 } },
    };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Conflicting memoryMb"),
      ),
    ).toBe(true);
  });
  it("rejects out-of-range common function settings", () => {
    for (const settings of [
      { memoryMb: 1 },
      { memoryMb: 1048577 },
      { timeoutSec: 0 },
      { timeoutSec: 100000 },
    ]) {
      const v = deployment();
      v.platform.config = {
        roles: [...roles],
        split: [],
        settings: { runner: settings },
      };
      expect(
        validateDeployment(v).some((issue) => issue.path === "platform.config"),
      ).toBe(true);
    }
  });
  it("enforces platform authorization, supported binding kinds and reserved names", () => {
    const v = deployment();
    v.platform.manifest.authorization = "bindings";
    v.platform.manifest.bindingKinds = ["platform"];
    v.blob.infra.bindings = [
      {
        name: "BUCKET",
        kind: "platform",
        platformType: "bucket",
        purpose: "primary",
        value: out("arn"),
      },
    ];
    v.blob.infra.capabilities = {
      read: { primary: null },
      "job-read": { primary: null },
      "job-write": { primary: null },
    };
    expect(validateDeployment(v)).toEqual([]);
    v.platform.manifest.bindingKinds = ["env"];
    expect(
      validateDeployment(v).some((i) =>
        i.message.includes("does not support platform"),
      ),
    ).toBe(true);
    v.platform.manifest.bindingKinds = ["platform"];
    v.platform.manifest.reservedBindings = ["BUCKET", "AWS_LAMBDA_*"];
    expect(
      validateDeployment(v).some((i) =>
        i.message.includes("Reserved binding name BUCKET"),
      ),
    ).toBe(true);
    const binding = v.blob.infra.bindings[0];
    if (!binding) throw new Error("Missing blob binding");
    binding.name = "AWS_LAMBDA_CUSTOM";
    expect(
      validateDeployment(v).some((i) =>
        i.message.includes("Reserved binding name AWS_LAMBDA_CUSTOM"),
      ),
    ).toBe(true);
    v.platform.manifest.authorization = "iam";
    expect(
      validateDeployment(v).some((i) =>
        i.message.includes("with an IAM policy"),
      ),
    ).toBe(true);
    v.platform.manifest.authorization = "none";
    expect(
      validateDeployment(v).some((i) =>
        i.message.includes("single long-lived process"),
      ),
    ).toBe(true);
  });
  it("accepts only scalar strings in environment bindings", () => {
    const v = deployment();
    v.store.infra.module.outputs.list = "string[]";
    v.store.infra.module.outputs.json = "json";
    for (const value of [
      out("list"),
      out("json"),
      ["x"],
      { nested: "x" },
      2,
      env("PORT", { valueType: "number" }),
    ]) {
      v.store.infra.bindings = [
        { name: "VALUE", kind: "env", purpose: "primary", value },
      ];
      expect(
        validateDeployment(v).some((i) => i.message.includes("scalar string")),
      ).toBe(true);
    }
    v.store.infra.bindings = [
      { name: "VALUE", kind: "env", purpose: "primary", value: out("arn") },
    ];
    expect(validateDeployment(v)).toEqual([]);
  });
  it("delivers child bindings, secrets and capability grants to parent users", () => {
    const v = deployment();
    v.blob.manifest.childKinds = { catalog: "store", engine: "store" };
    const catalog = selection("store");
    catalog.infra.module.outputs.secret = "secret-ref";
    catalog.infra.resources = { primary: out("arn") };
    catalog.infra.capabilities = {
      read: { primary: out("policy") },
      "job-write": { primary: out("policy") },
    };
    catalog.infra.bindings = [
      {
        name: "CATALOG_ENDPOINT",
        kind: "env",
        purpose: "primary",
        value: out("arn"),
      },
      {
        name: "CATALOG_SECRET",
        kind: "secret",
        purpose: "primary",
        value: out("secret"),
      },
    ];
    const engine = selection("store");
    engine.infra.resources = { primary: out("arn") };
    engine.infra.capabilities = { "job-write": { primary: out("policy") } };
    engine.infra.bindings = [
      {
        name: "ENGINE_WRITE",
        kind: "env",
        purpose: "primary",
        capabilities: ["job-write"],
        value: out("arn"),
      },
    ];
    v.blob.children = { catalog, engine };
    expect(validateDeployment(v)).toEqual([]);
    const view = deriveDeployment(v);
    const api = view.functions.find((fn) => fn.id === "api");
    const runner = view.functions.find((fn) => fn.id === "runner");
    expect(api?.envBindings.map((item) => item.binding.name)).toContain(
      "CATALOG_ENDPOINT",
    );
    expect(api?.envBindings.map((item) => item.binding.name)).not.toContain(
      "ENGINE_WRITE",
    );
    expect(runner?.envBindings.map((item) => item.binding.name)).toContain(
      "ENGINE_WRITE",
    );
    expect(api?.secretReads).toContainEqual({
      functionId: "api",
      selection: "blob.catalog",
      bindingName: "CATALOG_SECRET",
      identifier: output("blob.catalog", "secret"),
    });
    expect(
      api?.policies.some(
        (grant) =>
          grant.selection === "blob.catalog" && grant.capability === "read",
      ),
    ).toBe(true);
    expect(
      api?.policies.some(
        (grant) =>
          grant.selection === "blob.catalog" && grant.capability === "write",
      ),
    ).toBe(false);
    expect(
      runner?.policies.some(
        (grant) =>
          grant.selection === "blob.engine" && grant.capability === "job-write",
      ),
    ).toBe(true);
    engine.infra.capabilities = { unsupported: { primary: out("policy") } };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("cannot be delivered"),
      ),
    ).toBe(true);
    engine.infra.capabilities = {};
    engine.infra.bindings = [];
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("resource has no binding"),
      ),
    ).toBe(true);
  });
  it("traverses nested adapters and orders dependencies", () => {
    const v = deployment();
    v.vault.manifest.childKinds = { keys: "vault", audit: "vault" };
    v.vault.children = {
      keys: selection("vault"),
      audit: selection("vault"),
    };
    for (const child of Object.values(v.vault.children)) {
      child.infra.resources = {};
      child.infra.capabilities = {};
    }
    v.vault.dependsOn = { keys: "vault.keys", blob: "blob" };
    expect([...selections(v).keys()]).toContain("vault.keys");
    const order = constructionOrder(v);
    expect(order.indexOf("vault.keys")).toBeLessThan(order.indexOf("vault"));
    expect(order.indexOf("blob")).toBeLessThan(order.indexOf("vault"));
  });
  it("rejects dangling dependencies and cycles in each dependency graph", () => {
    const v = deployment();
    v.store.dependsOn = { foo: "missing", blob: "blob" };
    v.blob.dependsOn = { store: "store" };
    expect(
      validateDeployment(v).some((x) =>
        x.message.includes("Unknown selection"),
      ),
    ).toBe(true);
    expect(
      validateDeployment(v).some((x) =>
        x.message.includes("Runtime dependency cycle"),
      ),
    ).toBe(true);
    const modules = deployment();
    modules.store.infra.inputs = () => ({ other: output("blob", "arn") });
    modules.blob.infra.inputs = () => ({ other: output("store", "arn") });
    expect(
      validateDeployment(modules).some((x) =>
        x.message.includes("Module dependency cycle"),
      ),
    ).toBe(true);
    const independent = deployment();
    independent.store.dependsOn = { blob: "blob" };
    independent.blob.infra.inputs = () => ({ other: output("store", "arn") });
    expect(validateDeployment(independent)).toEqual([]);
  });
  it("derives platform graph edges and constructs the platform last", () => {
    const v = deployment();
    expect(constructionOrder(v).at(-1)).toBe("platform");
    v.vault.infra.inputs = () => ({ platform: output("platform", "arn") });
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Module dependency cycle"),
      ),
    ).toBe(true);
  });
  it("does not interpret a child selection named existing as an existing-value context", () => {
    const v = deployment();
    const child = selection("vault");
    child.infra.bindings = [
      { name: "CHILD", kind: "env", purpose: "primary", value: out("arn") },
    ];
    delete child.infra.resources.staging;
    v.vault.manifest.childKinds = { existing: "vault" };
    v.vault.children = { existing: child };
    expect(validateDeployment(v)).toEqual([]);
  });
  it("rejects removed module versions", () => {
    const v = deployment();
    expect(
      validateDeployment({
        ...v,
        blob: {
          ...v.blob,
          infra: {
            ...v.blob.infra,
            module: { ...v.blob.infra.module, version: "1" },
          },
        },
      }).length,
    ).toBeGreaterThan(0);
  });
  it("restricts backend configuration to generation-time values", () => {
    const v = deployment();
    v.backend = {
      type: "s3",
      config: { bucket: output("blob", "arn"), key: variable("SECRET") },
    };
    expect(
      validateDeployment(v).filter((x) =>
        x.message.includes("Backend config requires"),
      ),
    ).toHaveLength(2);
    v.backend.config = {
      bucket: generationEnv("BACKEND_BUCKET"),
      key: "state.tfstate",
    };
    expect(validateDeployment(v)).toEqual([]);
  });
  it("requires provider metadata and enforces runtime and capabilities", () => {
    const v = deployment();
    delete v.providers;
    v.vault.manifest.runtimes = ["worker"];
    v.requirements = { store: { textSearch: true } };
    expect(
      validateDeployment(v).some((x) => x.message.includes("provider")),
    ).toBe(true);
    expect(
      validateDeployment(v).some((x) => x.message.includes("runtime")),
    ).toBe(true);
    expect(
      validateDeployment(v).some((x) => x.message.includes("Requires")),
    ).toBe(true);
  });
  it("rejects requirements for unknown selection paths", () => {
    const v = deployment();
    v.requirements = { missing: {} };
    expect(
      validateDeployment(v).some((issue) =>
        issue.message.includes("Unknown selection"),
      ),
    ).toBe(true);
  });
  it("rejects unknown fields, bad configs and throwing schemas", () => {
    const v = deployment();
    v.blob.manifest.configSchema = z.any().transform(() => {
      throw new Error("bad");
    });
    expect(validateDeployment(v).some((x) => x.path === "blob.config")).toBe(
      true,
    );
    expect(
      validateDeployment({ ...deployment(), typo: true }).length,
    ).toBeGreaterThan(0);
  });
  it("validates deeply shared sub-objects in bounded time and still detects cycles", () => {
    const v = deployment();
    let shared: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < 25; i++) shared = { a: shared, b: shared };
    v.platform.config = { roles: [...roles], split: [...roles], extra: shared };
    const started = Date.now();
    validateDeployment(v);
    expect(Date.now() - started).toBeLessThan(1000);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const w = deployment();
    w.platform.config = { roles: [...roles], split: [...roles], extra: cyclic };
    expect(validateDeployment(w).length).toBeGreaterThan(0);
  });
  it("rejects read grants that use write-class policy outputs", () => {
    const v = deployment();
    v.store.infra.module.outputs = {
      arn: "string",
      policies: { map: { map: "json-document" } },
    };
    v.store.infra.capabilities = {
      read: { primary: out("policies", "write", "primary") },
      write: { primary: out("policies", "write", "primary") },
      "job-write": { primary: out("policies", "write", "primary") },
    };
    v.store.infra.resources = { primary: out("arn") };
    const issues = validateDeployment(v);
    expect(issues.map((x) => [x.path, x.message])).toEqual([
      [
        "store.infra.capabilities.read.primary",
        "Read capability read must not use the write policy output",
      ],
    ]);
  });
  it("rejects url outputs for roles without an HTTP app", () => {
    const v = deployment();
    v.platform.config = {
      roles: [...roles],
      split: [...roles],
      http: ["api"],
    };
    v.outputs = {
      api_url: output("platform", "arn"),
      dashboard_url: output("platform", "arn"),
    };
    expect(validateDeployment(v).map((x) => [x.path, x.message])).toEqual([
      [
        "outputs.dashboard_url",
        "Output dashboard_url requires the dashboard role in platform.config.http",
      ],
    ]);
  });
  it("reports a missing existing key once at the existing output", () => {
    const v = deployment();
    v.store.infra.module.outputs = {
      arn: "string",
      policies: { map: { map: "json-document" } },
    };
    v.store.infra.capabilities = {
      read: { primary: out("policies", "read", "primary") },
      write: { primary: out("policies", "read", "primary") },
      "job-write": { primary: out("policies", "read", "primary") },
    };
    v.store.existing = { arn: "a", policies: { read: { primary: "{}" } } };
    v.platform.infra.inputs = () => ({
      a: output("store", "policies", "write", "primary"),
      b: output("store", "policies", "write", "primary"),
      c: { d: output("store", "policies", "write", "primary") },
    });
    expect(
      validateDeployment(v)
        .filter((x) => x.message.includes("Missing existing"))
        .map((x) => [x.path, x.message]),
    ).toEqual([
      [
        "store.existing.policies",
        "Missing existing output store.policies.write.primary (first needed by platform.infra.inputs.a)",
      ],
    ]);
  });
  it("names the expected type for map outputs without [object Object]", () => {
    const v = deployment();
    v.store.infra.module.outputs = {
      arn: "string",
      policies: { map: { map: "json-document" } },
    };
    v.store.existing = { arn: "a", policies: "x" };
    expect(
      validateDeployment(v).find((x) => x.path === "store.existing.policies")
        ?.message,
    ).toBe('Expected {"map":{"map":"json-document"}} output value');
  });
  it("describes conflicting per-role settings and generation env placement", () => {
    const v = deployment();
    v.platform.config = {
      roles: [...roles],
      split: [],
      settings: { api: { timeoutSec: 10 }, steps: { timeoutSec: 20 } },
    };
    const issue = validateDeployment(v).find(
      (x) => x.path === "platform.config.settings",
    );
    expect(issue?.message).toBe(
      "Conflicting timeoutSec settings in function shared between roles api and steps",
    );
    const w = deployment();
    w.platform.infra.inputs = () => ({ a: generationEnv("X") });
    expect(
      validateDeployment(w).find((x) => x.path === "platform.infra.inputs.a")
        ?.message,
    ).toBe(
      "Generation environment references are only allowed in backend config",
    );
  });
});

describe("infrastructure config fed by module outputs", () => {
  // A platform with one infrastructure-only field, `subnets`, a `string[]` the module takes as input.
  function networked(
    subnets: unknown,
    outputType: "string[]" | "string" = "string[]",
  ) {
    const v = deployment();
    v.platform.manifest.provides = ["vpc"];
    v.platform.manifest.infrastructureConfigReferences = {
      subnets: "string[]",
      note: "string",
    };
    v.platform.manifest.infrastructureOutputReferences = ["subnets"];
    v.platform.manifest.featureConfig = { vpc: ["subnets"] };
    v.platform.config = { roles: [...roles], split: [...roles], subnets };
    const notifier = selection("notifier");
    notifier.manifest.requires = ["vpc"];
    notifier.infra.module.outputs = {
      ...notifier.infra.module.outputs,
      subnets: outputType,
    };
    v.notifier = notifier;
    return v;
  }
  const messages = (v: DeploymentConfig) =>
    validateDeployment(v).map((issue) => `${issue.path}: ${issue.message}`);

  it("accepts a module output of the declared type, next to variables and literals", () => {
    expect(messages(networked(output("notifier", "subnets")))).toEqual([]);
    expect(messages(networked(["subnet-12345678"]))).toEqual([]);
    const withVariable = networked(variable("SUBNETS"));
    withVariable.variables = {
      ...withVariable.variables,
      SUBNETS: { type: "string[]", sensitive: false },
    };
    expect(messages(withVariable)).toEqual([]);
  });
  it("rejects an output of another type, an unknown output and an undeclared field", () => {
    expect(
      messages(networked(output("notifier", "subnets"), "string")),
    ).toEqual([
      "platform.config.subnets: Infrastructure config output must have type string[]",
    ]);
    expect(messages(networked(output("notifier", "missing")))).toEqual([
      "platform.config.subnets: Unknown output notifier.missing",
    ]);
    const undeclared = networked(["subnet-12345678"]);
    undeclared.platform.config = {
      ...(undeclared.platform.config as object),
      other: output("notifier", "arn"),
    };
    expect(messages(undeclared)).toContain(
      "platform.config.other: Only runtime environment and variable references are allowed in config",
    );
    // Declared for variables, but not opted in for outputs.
    const variablesOnly = networked(output("notifier", "subnets"));
    variablesOnly.platform.manifest.infrastructureOutputReferences = [];
    expect(messages(variablesOnly)).toContain(
      "platform.config.subnets: Only runtime environment and variable references are allowed in config",
    );
  });
  it("keeps rejecting an output reference in an adapter's runtime config", () => {
    const v = networked(output("notifier", "subnets"));
    v.notifier = {
      ...(v.notifier as AdapterSelection),
      manifest: {
        ...(v.notifier as AdapterSelection).manifest,
        configSchema: z.any(),
      },
      config: { subnets: output("notifier", "subnets") },
    };
    expect(messages(v)).toContain(
      "notifier.config.subnets: Only runtime environment and variable references are allowed in config",
    );
  });
  it("requires the platform field of a feature an adapter requires", () => {
    expect(messages(networked([]))).toEqual([
      "platform.config.subnets: notifier requires vpc, so subnets must be set on the platform",
    ]);
    const without = networked(["subnet-12345678"]);
    without.platform.manifest.provides = [];
    expect(messages(without)).toEqual([
      "notifier.manifest.requires: Platform does not provide vpc",
    ]);
    // An adapter that does not require the feature leaves the field optional.
    const optional = networked([]);
    (optional.notifier as AdapterSelection).manifest.requires = [];
    expect(messages(optional)).toEqual([]);
  });
  it("tells a platform which features each function's selections require", () => {
    const v = networked(output("notifier", "subnets"));
    const features = Object.fromEntries(
      deriveDeployment(v).functions.map((fn) => [fn.id, fn.requiredFeatures]),
    );
    const holders = deriveAccess(v)
      .grants.filter((grant) => grant.selection === "notifier")
      .map((grant) => grant.functionId);
    expect(holders.length).toBeGreaterThan(0);
    expect(holders).not.toContain("runner");
    for (const [id, required] of Object.entries(features))
      expect(required?.includes("vpc"), id).toBe(holders.includes(id));
  });
});
