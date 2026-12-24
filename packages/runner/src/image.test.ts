import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RUNNER_IMAGE_TERRAFORM_VERSION } from "./image.js";

describe("the runner image", () => {
  it("pins the Terraform release the registry is compiled against, and its base images by digest", async () => {
    const dockerfile = await readFile(
      join(import.meta.dirname, "../../../images/runner/Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(
      `ARG TERRAFORM_VERSION=${RUNNER_IMAGE_TERRAFORM_VERSION}\n`,
    );
    for (const arg of ["BUILDER_IMAGE", "RUNTIME_IMAGE"])
      expect(dockerfile).toMatch(
        new RegExp(`ARG ${arg}=\\S+@sha256:[0-9a-f]{64}\\n`),
      );
    for (const arch of ["AMD64", "ARM64"])
      expect(dockerfile).toMatch(
        new RegExp(`ARG TERRAFORM_SHA256_${arch}=[0-9a-f]{64}\\n`),
      );
  });
});
