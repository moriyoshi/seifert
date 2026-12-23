import { access, constants, mkdir, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPlanJob } from "./job.js";
import {
  fingerprintKey,
  LOCK_FILE,
  memoryArtifacts,
  planJob,
  STACK,
  scratchDir,
  sourceFrom,
} from "./test-support/harness.js";

/**
 * Opt-in: `SEIFERT_TEST_TERRAFORM=1 pnpm test` runs a plan job against the real `terraform` on
 * PATH (or `SEIFERT_TERRAFORM`), offline, with only the built-in `terraform_data` resource, an
 * empty provider mirror and local state in a scratch directory. It plans and never applies: the
 * configuration has provisioners.
 */

async function findTerraform(): Promise<string | undefined> {
  const candidates = [
    process.env.SEIFERT_TERRAFORM,
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .map((dir) => join(dir, "terraform")),
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates)
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {}
  return undefined;
}

const enabled = process.env.SEIFERT_TEST_TERRAFORM === "1";

describe.skipIf(!enabled)("plan job against the real terraform", () => {
  it("plans offline, narrows exclusion with the source scan, and re-plans with targets", async () => {
    const terraform = await findTerraform();
    if (!terraform)
      throw new Error(
        "SEIFERT_TEST_TERRAFORM=1 but no terraform binary was found",
      );
    const dir = await scratchDir("runner-real");
    try {
      const mirror = join(dir, "mirror");
      await mkdir(mirror);
      const artifacts = memoryArtifacts();
      const report = await runPlanJob(
        planJob({ stack: { ...STACK, terraformVersion: ">= 1.15.0" } }),
        {
          terraform,
          providerMirror: mirror,
          workRoot: join(dir, "work"),
          inheritedEnv: process.env,
          now: Date.now,
          source: sourceFrom(async (dest) => {
            await mkdir(join(dest, "child"));
            await writeFile(join(dest, ".terraform.lock.hcl"), LOCK_FILE);
            await writeFile(
              join(dest, "main.tf"),
              [
                'resource "terraform_data" "plain" {',
                '  input = "plain"',
                "}",
                'resource "terraform_data" "destroy_only" {',
                '  input = "d"',
                '  provisioner "local-exec" {',
                "    when    = destroy",
                '    command = "echo bye"',
                "  }",
                "}",
                'resource "terraform_data" "create_time" {',
                '  input = "c"',
                '  provisioner "local-exec" {',
                '    command = "echo hi"',
                "  }",
                "}",
                'resource "terraform_data" "after_create_time" {',
                "  input = terraform_data.create_time.output",
                "}",
                'module "child" {',
                '  source = "./child"',
                "}",
                'output "after" {',
                "  value = terraform_data.after_create_time.output",
                "}",
                "",
              ].join("\n"),
            );
            await writeFile(
              join(dest, "child", "main.tf"),
              [
                'resource "terraform_data" "inner" {',
                "  input = <<-EOT",
                "    removed {",
                "      from = terraform_data.inner",
                "    }",
                "    EOT",
                "}",
                "removed {",
                "  from = terraform_data.never_existed",
                "  lifecycle {",
                "    destroy = true",
                "  }",
                "}",
                "",
              ].join("\n"),
            );
          }),
          fetchPlanFile: async () => {
            throw new Error("not an apply");
          },
          credentials: {
            credentials: async () => ({
              accessKeyId: "ASIAQWERTYUIOPASDFGH",
              secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
              sessionToken: "IQoJb3JpZ2luX2VjEXAMPLESESSION",
              expiration: new Date(Date.now() + 3600_000),
            }),
          },
          fingerprintKey: await fingerprintKey(),
          artifacts: artifacts.sink,
          unsafeAllowLocalBackend: true,
        },
      );
      const log = new TextDecoder().decode(
        artifacts.stored.find((a) => a.name === "terraform.log")?.body,
      );
      expect(report.issues, log).toEqual([]);
      expect(report.status).toBe("PLANNED");
      expect(report.warnings.some((w) => w.kind === "source-scan")).toBe(false);
      // The destroy-time-only provisioner does not run on create, so only the creation-time one
      // and what depends on it are excluded.
      expect(
        report.plan?.exclusion?.excluded.map((e) => [e.address, e.reason.kind]),
      ).toEqual([
        ["terraform_data.create_time", "provisioner"],
        ["terraform_data.after_create_time", "dependency"],
      ]);
      expect(report.plan?.exclusion?.targets).toEqual([
        "module.child.terraform_data.inner",
        "terraform_data.destroy_only",
        "terraform_data.plain",
      ]);
      expect(report.plan?.summary.create).toBe(3);
      expect(report.plan?.terraformVersion).toMatch(/^1\.\d+\.\d+$/);
      expect(report.warnings).toContainEqual({
        kind: "output-not-updated",
        output: "output.after",
        dependsOn: ["terraform_data.create_time"],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
