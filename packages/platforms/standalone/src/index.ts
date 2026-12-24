export {
  type Config,
  configSchema,
  deploymentIssues,
  infra,
  LOCAL_ARCHIVES_ID,
  localArchiveSource,
  manifest,
  PLATFORM_ID,
  standalonePlatform,
} from "./deployment.js";
export {
  type Standalone,
  type StandaloneOptions,
  startStandalone,
} from "./runtime.js";
export { type Served, serve } from "./serve.js";
export { servicesApp } from "./services.js";

/** The platform is started by `startStandalone`; it has no port of its own to create. */
export function create(): never {
  throw new Error("platform-standalone starts with startStandalone()");
}
