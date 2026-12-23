// Forked from errtraq (https://github.com/moriyoshi/errtraq) packages/infra-gen/src/index.test.ts
// at 49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1. See THIRD_PARTY_NOTICES.md.
// Errtraq's example stacks are replaced by the illustrative `exampleDeployment` of
// @moriyoshi/seifert-testing; queue, build-value, Kubernetes and Google cases are dropped.
import {
  artifact,
  configReference,
  type DeploymentConfig,
  deploymentValue,
  deriveDeployment,
  env,
  generationEnv,
  out,
  output,
  type ResolvedDeployment,
  resolveDeployment,
  validateDeployment,
  variable,
} from "@moriyoshi/seifert-core";
import { exampleDeployment, examplePlatform } from "@moriyoshi/seifert-testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type GenerateOptions,
  generate,
  moduleSource,
  relativeModuleSource,
  renderInfraValue,
} from "./index.js";

const options: GenerateOptions = {
  outputDirectory: "infra/generated/example",
  modulesDirectory: "infra/modules",
  generationEnv: {},
  artifactPaths: Object.fromEntries(
    ["api", "steps", "runner", "dashboard", "reviewer", "shared"].map((id) => [
      id,
      `build/${id}.zip`,
    ]),
  ),
};
const shared = resolveDeployment(exampleDeployment());
const raw = (): DeploymentConfig => exampleDeployment();
function terraform(
  deployment: ResolvedDeployment,
  opts = options,
): Record<string, string> {
  const result = generate(deployment, opts);
  if (result.kind !== "terraform") throw new Error(result.reason);
  return result.files;
}
function parsed(
  files: Record<string, string>,
  name: string,
): Record<string, unknown> {
  const file = files[name];
  if (!file) throw new Error(`missing ${name}`);
  return JSON.parse(file);
}
type Main = {
  module: {
    platform: {
      functions: Record<
        string,
        { artifact: string; environment: Record<string, string> }
      >;
    };
  } & Record<string, unknown>;
};

describe("Terraform generator", () => {
  it("delivers runtime config references to precisely the functions using their adapter", () => {
    const base = raw();
    base.variables = {
      PUBLIC: { type: "json", sensitive: false, default: { enabled: true } },
    };
    base.blob = {
      ...base.blob,
      manifest: {
        ...base.blob.manifest,
        configSchema: z.strictObject({
          path: configReference(z.string()),
          options: configReference(z.unknown()),
        }),
      },
      config: {
        path: env("BLOB_PATH", { defaultValue: "fallback" }),
        options: variable("PUBLIC"),
      },
    };
    const deployment = resolveDeployment(base);
    const functions = deriveDeployment(deployment).functions;
    const names = (id: string) =>
      functions
        .find((item) => item.id === id)
        ?.envBindings.map((item) => item.binding.name);
    expect(names("runner")).toEqual(
      expect.arrayContaining([
        "SEIFERT_CONFIG_ENV_BLOB_PATH",
        "SEIFERT_CONFIG_VAR_PUBLIC",
      ]),
    );
    // Every role that reads artifacts uses the blob store, so it receives the same reference.
    expect(names("dashboard")).toContain("SEIFERT_CONFIG_ENV_BLOB_PATH");
    const files = terraform(deployment);
    expect(files["main.tf.json"]).toContain(
      "$" + "{var.seifert_env_BLOB_PATH}",
    );
    expect(files["main.tf.json"]).toContain("$" + "{var.PUBLIC}");
    expect(parsed(files, "variables.tf.json")).toMatchObject({
      variable: {
        seifert_env_BLOB_PATH: { type: "string", default: "fallback" },
      },
    });
    const main = parsed(files, "main.tf.json") as Main;
    expect(
      main.module.platform.functions.runner?.environment
        .SEIFERT_CONFIG_ENV_BLOB_PATH,
    ).toBe("$" + "{var.seifert_env_BLOB_PATH}");
  });
  it("encodes config variables as strings and rejects sensitive or colliding references", () => {
    const base = raw();
    base.variables = {
      ITEMS: { type: "string[]", sensitive: false, default: ["a"] },
      FLAG: { type: "bool", sensitive: false, default: true },
      NUMBER: { type: "number", sensitive: false, default: 7 },
      SECRET: { type: "string", sensitive: true },
    };
    base.store = {
      ...base.store,
      manifest: {
        ...base.store.manifest,
        configSchema: z.strictObject({
          items: configReference(z.unknown()),
          flag: configReference(z.unknown()),
          number: configReference(z.unknown()),
        }),
      },
      config: {
        items: variable("ITEMS"),
        flag: variable("FLAG"),
        number: variable("NUMBER"),
      },
    };
    const result = terraform(resolveDeployment(base))["main.tf.json"];
    expect(result).toContain("$" + "{jsonencode(var.ITEMS)}");
    expect(result).toContain("$" + "{tostring(var.FLAG)}");
    expect(result).toContain("$" + "{tostring(var.NUMBER)}");
    base.store = {
      ...base.store,
      config: {
        items: variable("SECRET"),
        flag: variable("FLAG"),
        number: variable("NUMBER"),
      },
    };
    expect(
      validateDeployment(base).some((issue) =>
        issue.message.includes("Sensitive variables"),
      ),
    ).toBe(true);
    base.store = {
      ...base.store,
      config: {
        items: env("AWS_REGION"),
        flag: variable("FLAG"),
        number: variable("NUMBER"),
      },
    };
    expect(validateDeployment(base)).toEqual([]);
  });
  it("shares one runtime binding for the same environment input and rejects conflicting defaults", () => {
    const base = raw();
    base.store = {
      ...base.store,
      manifest: {
        ...base.store.manifest,
        configSchema: z.strictObject({
          first: configReference(z.string()),
          second: configReference(z.string()),
        }),
      },
      config: {
        first: env("DATA", { defaultValue: "x", suffix: "/a" }),
        second: env("DATA", { defaultValue: "x", suffix: "/b" }),
      },
    };
    const deployment = resolveDeployment(base);
    const fn = deriveDeployment(deployment).functions.find(
      (item) => item.id === "api",
    );
    expect(
      fn?.envBindings.filter(
        (item) => item.binding.name === "SEIFERT_CONFIG_ENV_DATA",
      ),
    ).toHaveLength(1);
    base.store = {
      ...base.store,
      config: {
        first: env("DATA", { defaultValue: "x" }),
        second: env("DATA", { defaultValue: "y" }),
      },
    };
    expect(
      validateDeployment(base).some((issue) =>
        issue.message.includes("Conflicting defaults"),
      ),
    ).toBe(true);
    base.store = {
      ...base.store,
      config: { first: env("DATA"), second: env("DATA") },
      infra: {
        ...base.store.infra,
        bindings: [
          ...base.store.infra.bindings,
          {
            name: "SEIFERT_CONFIG_ENV_DATA",
            kind: "env",
            purpose: "primary",
            value: "other",
          },
        ],
      },
    };
    expect(
      validateDeployment(base).some((issue) =>
        issue.message.includes("Duplicate binding SEIFERT_CONFIG_ENV_DATA"),
      ),
    ).toBe(true);
  });
  it("escapes Terraform syntax in generated runtime environment defaults", () => {
    const base = raw();
    base.store = {
      ...base.store,
      manifest: {
        ...base.store.manifest,
        configSchema: z.strictObject({ path: configReference(z.string()) }),
      },
      config: { path: env("DATA", { defaultValue: "$" + "{literal}" }) },
    };
    const files = terraform(resolveDeployment(base));
    expect(parsed(files, "variables.tf.json")).toMatchObject({
      variable: { seifert_env_DATA: { default: "$" + "$" + "{literal}" } },
    });
  });
  it("rejects a __proto__ variable instead of silently dropping it", () => {
    const base = raw();
    base.variables = Object.fromEntries([
      ["__proto__", { type: "string", sensitive: false, default: "owned" }],
    ]);
    expect(validateDeployment(base)).toContainEqual({
      path: "variables.__proto__",
      message: "Reserved identifier __proto__",
    });
    expect(() => resolveDeployment(base)).toThrow("variables.__proto__");
  });
  it("omits empty labeled Terraform blocks", () => {
    const base = raw();
    delete base.outputs;
    const files = terraform(resolveDeployment(base));
    expect(parsed(files, "variables.tf.json")).not.toHaveProperty("variable");
    expect(parsed(files, "outputs.tf.json")).not.toHaveProperty("output");
  });
  it("renders the example deployment deterministically", () => {
    const files = terraform(shared);
    expect(terraform(shared)).toEqual(files);
    expect(files).toMatchSnapshot();
    for (const content of Object.values(files)) {
      const object = JSON.parse(content);
      expect(object["//"]).toContain(shared.name);
      expect(content).not.toContain(process.cwd());
    }
    const main = parsed(files, "main.tf.json") as Main;
    expect(Object.keys(main.module).sort()).toEqual([
      "blob",
      "executor-ecs",
      "orchestrator",
      "platform",
      "source-github",
      "store",
      "vault",
    ]);
    expect(Object.keys(main.module.platform.functions).sort()).toEqual([
      "api",
      "dashboard",
      "runner",
      "shared",
    ]);
  });
  it("passes a custom adapter setting to the module", () => {
    const base = raw();
    const original = base.store;
    base.store = {
      ...original,
      manifest: {
        ...original.manifest,
        configSchema: z.strictObject({ pointInTimeRecovery: z.boolean() }),
      },
      config: { pointInTimeRecovery: false },
      infra: {
        ...original.infra,
        inputs: (config, view) => ({
          ...original.infra.inputs(config, view),
          point_in_time_recovery: (config as { pointInTimeRecovery: boolean })
            .pointInTimeRecovery,
        }),
      },
    };
    const files = terraform(resolveDeployment(base));
    expect(parsed(files, "main.tf.json")).toMatchObject({
      module: { store: { point_in_time_recovery: false } },
    });
  });
  it("explains standalone has no Terraform", () => {
    const base = raw();
    base.platform = examplePlatform("standalone");
    expect(generate(resolveDeployment(base), options)).toEqual({
      kind: "not-applicable",
      reason: expect.stringContaining("no Terraform"),
    });
  });
  it("resolves module paths without consulting the working directory", () => {
    expect(
      relativeModuleSource(
        "infra/generated/deployment",
        "infra/modules",
        "aws",
        "dynamodb",
      ),
    ).toBe("../../modules/aws/dynamodb");
    expect(
      relativeModuleSource("/repo/out", "/repo/infra/modules", "aws", "s3"),
    ).toBe("../infra/modules/aws/s3");
    expect(relativeModuleSource(".", ".modules", "aws", "s3")).toBe(
      "./.modules/aws/s3",
    );
    expect(() =>
      relativeModuleSource("/repo/out", "infra/modules", "aws", "s3"),
    ).toThrow("same path root");
  });
  it("computes relative, vendored and remote module sources", () => {
    const relative = { mode: "relative" } as const;
    expect(
      moduleSource("infra/generated/s", "infra/modules", relative, "aws", "s3"),
    ).toBe("../../modules/aws/s3");
    expect(
      moduleSource("out", "ignored", { mode: "vendor" }, "aws", "s3"),
    ).toBe("./modules/aws/s3");
    const remote = (base: string, version = "1.2.3") =>
      moduleSource(
        "out",
        "ignored",
        { mode: "remote", base, version },
        "aws",
        "dynamodb",
      );
    expect(
      remote("git::https://example.com/org/seifert.git//infra/modules"),
    ).toBe(
      "git::https://example.com/org/seifert.git//infra/modules/aws/dynamodb?ref=v1.2.3",
    );
    expect(remote("github.com/org/seifert//infra/modules/", "1.0.0-rc.1")).toBe(
      "github.com/org/seifert//infra/modules/aws/dynamodb?ref=v1.0.0-rc.1",
    );
    for (const base of [
      "../modules",
      "./infra/modules",
      "/abs/modules",
      "file:///abs/modules",
      "git::https://example.com/a/b.git//x?ref=main",
      "https://example.com/../x",
      "",
    ])
      expect(() => remote(base)).toThrow("Module base");
    expect(() => remote("github.com/o/r//m", "main")).toThrow("semantic");
  });
  it("renders vendored and remote sources into main.tf.json", () => {
    const render = (moduleSource: GenerateOptions["moduleSource"]) => {
      const result = generate(shared, { ...options, moduleSource });
      if (result.kind !== "terraform") throw new Error("expected terraform");
      return JSON.parse(result.files["main.tf.json"] ?? "{}").module as Record<
        string,
        { source: string }
      >;
    };
    const vendored = render({ mode: "vendor" });
    expect(Object.values(vendored).map((m) => m.source)).toSatisfy(
      (sources: string[]) =>
        sources.length > 0 &&
        sources.every((s) => s.startsWith("./modules/aws/")),
    );
    const remote = render({
      mode: "remote",
      base: "git::https://example.com/o/r.git//infra/modules",
      version: "0.1.0",
    });
    expect(
      Object.values(remote).every((m) => m.source.endsWith("?ref=v0.1.0")),
    ).toBe(true);
  });
  it("renders qualified, keyed, deployment and artifact references", () => {
    expect(
      renderInfraValue(
        out("policies", "read", "primary"),
        "store",
        shared,
        options,
      ),
    ).toBe(["$", '{module.store.policies["read"]["primary"]}'].join(""));
    expect(
      renderInfraValue(output("blob", "name"), "store", shared, options),
    ).toBe(["$", "{module.blob.name}"].join(""));
    expect(
      renderInfraValue(output("executor-ecs", "arn"), "store", shared, options),
    ).toBe(["$", "{module.executor-ecs.arn}"].join(""));
    expect(
      renderInfraValue(deploymentValue("name"), "store", shared, options),
    ).toBe("aws-example");
    expect(
      renderInfraValue(deploymentValue("protection"), "store", shared, options),
    ).toBe("production");
    expect(
      renderInfraValue(deploymentValue("region"), "store", shared, options),
    ).toBe("us-east-1");
    expect(
      renderInfraValue(deploymentValue("tags"), "store", shared, options),
    ).toEqual({ app: "seifert" });
    expect(renderInfraValue(artifact("api"), "platform", shared, options)).toBe(
      "build/api.zip",
    );
    expect(() =>
      renderInfraValue(artifact("missing"), "platform", shared, options),
    ).toThrow("Missing artifact path");
    expect(() =>
      renderInfraValue(env("RUNTIME"), "store", shared, options),
    ).toThrow("Runtime environment");
  });
  it("escapes literal values and object keys without escaping generated expressions", () => {
    const literal = ["$", "{aws:username}"].join("");
    expect(
      renderInfraValue(
        {
          [literal]: `x ${literal} %{ if }`,
          reference: output("blob", "name"),
        },
        "store",
        shared,
        options,
      ),
    ).toEqual({
      [["$$", "{aws:username}"].join("")]: `x $${literal} %%{ if }`,
      reference: ["$", "{module.blob.name}"].join(""),
    });
  });
  it("uses generation environment values only for backend references", () => {
    const base = raw();
    base.backend = {
      type: "s3",
      config: { bucket: generationEnv("STATE_BUCKET"), key: "state.tfstate" },
    };
    const resolved = resolveDeployment(base);
    expect(() => terraform(resolved)).toThrow(
      "Missing generation environment STATE_BUCKET",
    );
    const marker = ["$", "{literal}"].join("");
    const files = terraform(resolved, {
      ...options,
      generationEnv: { STATE_BUCKET: `bucket-${marker}` },
    });
    expect(parsed(files, "backend.tf.json")).toMatchObject({
      terraform: {
        backend: { s3: { bucket: `bucket-$${marker}`, key: "state.tfstate" } },
      },
    });
  });
  it("renders JSON variables with jsondecode and emits only non-sensitive defaults", () => {
    const base = raw();
    const canary = "SENSITIVE-VALUE-MUST-NOT-BE-EMITTED";
    base.variables = {
      DOC: {
        type: "json",
        sensitive: false,
        default: { z: [1, "two"], a: "text" },
      },
      TEXT: {
        type: "string",
        sensitive: false,
        default: ["$", "{literal}"].join(""),
      },
      SECRET: { type: "string", sensitive: true },
    };
    const original = base.store;
    base.store = {
      ...original,
      infra: {
        ...original.infra,
        module: { ...original.infra.module, sensitiveInputs: ["credential"] },
        inputs: (config, view) => ({
          ...original.infra.inputs(config, view),
          document: variable("DOC"),
          credential: variable("SECRET"),
        }),
      },
    };
    const files = terraform(resolveDeployment(base), {
      ...options,
      generationEnv: { SECRET: canary },
    });
    expect(Object.values(files).join("\n")).not.toContain(canary);
    const variables = parsed(files, "variables.tf.json");
    expect(variables).toMatchObject({
      variable: {
        DOC: { type: "string", default: '{"a":"text","z":[1,"two"]}' },
        SECRET: { type: "string", sensitive: true },
      },
    });
    expect(files["variables.tf.json"]).toContain("jsondecode(var.DOC)");
    expect(files["main.tf.json"]).toContain(
      ["$", "{jsondecode(var.DOC)}"].join(""),
    );
    expect(parsed(files, "terraform.tfvars.json")).toMatchObject({
      DOC: '{"a":"text","z":[1,"two"]}',
      TEXT: ["$", "{literal}"].join(""),
    });
    expect(files["terraform.tfvars.json"]).not.toContain("SECRET");
  });
  it("substitutes existing keyed outputs without emitting their module", () => {
    const base = raw();
    const policy = '{"Version":"2012-10-17","Statement":[]}';
    base.blob = {
      ...base.blob,
      existing: {
        arn: "arn:existing",
        name: "existing-bucket",
        policies: {
          read: { primary: policy },
          "job-read": { primary: policy },
          "job-write": { primary: policy },
        },
      },
    };
    const files = terraform(resolveDeployment(base));
    const main = parsed(files, "main.tf.json") as Main;
    expect(
      main.module.platform.functions.runner?.environment.SEIFERT_BUCKET,
    ).toBe("existing-bucket");
    expect(files["main.tf.json"]).not.toContain("module.blob.");
    expect(main.module).not.toHaveProperty("blob");
  });
  it("resolves existing output aliases and non-sensitive variables recursively", () => {
    const base = raw();
    base.variables = { BUCKET: { type: "string", sensitive: false } };
    const policy = '{"Version":"2012-10-17","Statement":[]}';
    base.blob = {
      ...base.blob,
      existing: {
        arn: output("store", "arn"),
        name: variable("BUCKET"),
        policies: {
          read: { primary: policy },
          "job-read": { primary: policy },
          "job-write": { primary: policy },
        },
      },
    };
    const files = terraform(resolveDeployment(base));
    const main = parsed(files, "main.tf.json") as Main;
    expect(
      main.module.platform.functions.runner?.environment.SEIFERT_BUCKET,
    ).toBe(["$", "{var.BUCKET}"].join(""));
    expect(
      renderInfraValue(
        output("blob", "arn"),
        "store",
        resolveDeployment(base),
        options,
      ),
    ).toBe(["$", "{module.store.arn}"].join(""));
    expect(main.module).not.toHaveProperty("blob");
  });
  it("escapes provider values and resolves explicitly qualified providers", () => {
    const base = raw();
    const literal = ["$", "{var.user}"].join("");
    base.providers = {
      ...base.providers,
      aws_eu: {
        source: "hashicorp/aws",
        version: ">= 6.32.1, < 7.0",
        region: "eu-west-1",
        tags: { note: literal },
      },
    };
    const resolved = resolveDeployment(base);
    expect(
      renderInfraValue(
        deploymentValue("region", "aws_eu"),
        "store",
        resolved,
        options,
      ),
    ).toBe("eu-west-1");
    expect(
      renderInfraValue(
        deploymentValue("tags", "aws_eu"),
        "store",
        resolved,
        options,
      ),
    ).toEqual({ note: `$${literal}` });
    expect(terraform(resolved)["providers.tf.json"]).toContain(`$${literal}`);
  });
  it("rejects Terraform module metadata collisions and missing artifacts", () => {
    const base = raw();
    const original = base.store;
    base.store = {
      ...original,
      infra: { ...original.infra, inputs: () => ({ source: "override" }) },
    };
    expect(() => terraform(resolveDeployment(base))).toThrow(
      "conflicts with Terraform metadata",
    );
    expect(() => terraform(shared, { ...options, artifactPaths: {} })).toThrow(
      "Missing artifact path",
    );
  });
  it("uses aliases and nested selection module addresses", () => {
    const base = raw();
    base.providers = {
      ...base.providers,
      aws_eu: {
        source: "hashicorp/aws",
        version: ">= 6.32.1, < 7.0",
        region: "eu-west-1",
        tags: { team: "eu" },
      },
    };
    const child = {
      ...base.store,
      infra: {
        ...base.store.infra,
        bindings: [],
        capabilities: {},
        resources: {},
        inputs: () => ({ name: deploymentValue("name") }),
      },
    };
    base.store = {
      ...base.store,
      provider: "aws_eu",
      manifest: { ...base.store.manifest, childKinds: { replica: "store" } },
      children: { replica: child },
    };
    const files = terraform(resolveDeployment(base));
    expect(parsed(files, "main.tf.json")).toMatchObject({
      module: {
        store: { providers: { aws: "aws.aws_eu" }, tags: { team: "eu" } },
        store_replica: { source: "../../modules/aws/dynamodb" },
      },
    });
    expect(parsed(files, "providers.tf.json")).toMatchObject({
      provider: {
        aws: [
          { region: "us-east-1" },
          { alias: "aws_eu", region: "eu-west-1" },
        ],
      },
      terraform: {
        required_providers: {
          aws: { source: "hashicorp/aws", version: ">= 6.32.1, < 7.0" },
        },
      },
    });
  });
  describe("module layout", () => {
    const interpolated = (expression: string) =>
      ["$", "{", expression, "}"].join("");
    function withVariablesAndBackend(): DeploymentConfig {
      const base = raw();
      base.providers = {
        ...base.providers,
        aws_eu: {
          source: "hashicorp/aws",
          version: ">= 6.32.1, < 7.0",
          region: "eu-west-1",
        },
      };
      base.vault = { ...base.vault, provider: "aws_eu" };
      base.variables = {
        TEXT: { type: "string", sensitive: false, default: "value" },
      };
      base.backend = {
        type: "s3",
        config: { bucket: "state", key: "state.tfstate" },
      };
      return base;
    }
    it("keeps root files for the default layout", () => {
      const files = terraform(resolveDeployment(withVariablesAndBackend()));
      expect(Object.keys(files)).toEqual([
        "backend.tf.json",
        "main.tf.json",
        "outputs.tf.json",
        "providers.tf.json",
        "terraform.tfvars.json",
        "variables.tf.json",
      ]);
    });
    it("writes no provider block, backend or tfvars, and declares the aliases it is passed", () => {
      const files = terraform(resolveDeployment(withVariablesAndBackend()), {
        ...options,
        layout: "module",
      });
      expect(Object.keys(files)).toEqual([
        "main.tf.json",
        "outputs.tf.json",
        "providers.tf.json",
        "variables.tf.json",
      ]);
      const providers = parsed(files, "providers.tf.json");
      expect(providers.provider).toBeUndefined();
      expect(providers).toMatchObject({
        terraform: {
          required_providers: {
            aws: {
              source: "hashicorp/aws",
              version: ">= 6.32.1, < 7.0",
              configuration_aliases: ["aws.aws_eu"],
            },
          },
        },
      });
      // The variable default stays on the variable: the caller sets or keeps it.
      expect(parsed(files, "variables.tf.json")).toMatchObject({
        variable: { TEXT: { default: "value" } },
      });
      expect(parsed(files, "main.tf.json")).toMatchObject({
        module: { vault: { providers: { aws: "aws.aws_eu" } } },
      });
    });
    it("checks each passed provider's region at plan time", () => {
      const files = terraform(resolveDeployment(withVariablesAndBackend()), {
        ...options,
        layout: "module",
      });
      expect(parsed(files, "providers.tf.json")).toMatchObject({
        data: {
          aws_region: {
            seifert_aws: {
              provider: "aws",
              lifecycle: [
                {
                  postcondition: [
                    {
                      condition: interpolated('self.region == "us-east-1"'),
                      error_message: `The provider passed as aws has region ${interpolated("self.region")}; deployment aws-example expects us-east-1.`,
                    },
                  ],
                },
              ],
            },
            seifert_aws_eu: {
              provider: "aws.aws_eu",
              lifecycle: [
                {
                  postcondition: [
                    {
                      condition: interpolated('self.region == "eu-west-1"'),
                    },
                  ],
                },
              ],
            },
          },
        },
      });
    });
    it("escapes template sequences in the checked values", () => {
      const base = raw();
      const marker = ["$", "{literal}"].join("");
      base.providers = {
        aws: {
          source: "hashicorp/aws",
          version: ">= 6.32.1, < 7.0",
          region: `us-east-1${marker}`,
        },
      };
      const files = terraform(resolveDeployment(base), {
        ...options,
        layout: "module",
      });
      expect(files["providers.tf.json"]).toContain(`us-east-1$${marker}`);
      expect(files["providers.tf.json"]).not.toContain(`1${marker}`);
    });
    it("reads function artifacts through path.module", () => {
      const files = terraform(shared, { ...options, layout: "module" });
      const main = parsed(files, "main.tf.json") as Main;
      for (const fn of deriveDeployment(shared).functions)
        expect(main.module.platform.functions[fn.id]?.artifact).toBe(
          `${interpolated("path.module")}/build/${fn.id}.zip`,
        );
    });
  });
});
