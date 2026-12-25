export {
  awsPlatform,
  type Config,
  configSchema,
  deploymentIssues,
  ENV,
  environmentBytes,
  infra,
  LAMBDA_ENVIRONMENT_LIMIT_BYTES,
  MAX_AUTH_SETTINGS_BYTES,
  manifest,
  PLATFORM_ID,
} from "./deployment.js";
export { registryIssues } from "./registry.js";
export {
  bundledAssets,
  type DeployedRuntime,
  deployedRuntime,
  evaluationReviewer,
  evaluationSigner,
  loadRegistry,
  managedReviewer,
  parseRuntimeEnvironment,
  runtimeEnvironmentSchema,
  secretsManagerSource,
} from "./runtime.js";

/** The platform is composed by its entry point (`handler.ts`); it has no port of its own to create. */
export function create(): never {
  throw new Error(
    "platform-aws has no runtime port: its functions start from handler.ts",
  );
}
