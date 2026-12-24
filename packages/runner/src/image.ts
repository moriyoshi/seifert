/**
 * What the runner image ships (`images/runner/Dockerfile`): the Terraform release and the
 * generators. The CLI compiles the stack registry against these (`deploymentRegistryOptions`), so
 * a stack whose `terraform.version` the image cannot satisfy is refused before it is deployed. A
 * test checks the Dockerfile pins the same release.
 */
export const RUNNER_IMAGE_TERRAFORM_VERSION = "1.15.8";
/** No generators: they are disabled (decided 2026-12-23) until they run in their own executor. */
export const RUNNER_IMAGE_GENERATORS: Readonly<
  Record<string, readonly string[]>
> = {};
