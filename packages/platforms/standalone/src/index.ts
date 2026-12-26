export {
  type Config,
  configSchema,
  deploymentIssues,
  infra,
  LOCAL_ARCHIVES_ID,
  LOCAL_EVENTS_ID,
  localArchiveSource,
  localEventsNotifier,
  manifest,
  PLATFORM_ID,
  standalonePlatform,
} from "./deployment.js";
export { localEventsFile } from "./local-events.js";
export {
  LOCAL_ISSUER_AUDIENCE,
  LOCAL_ISSUER_KEY_FILE,
  LOCAL_ISSUER_MAX_LIFETIME_SEC,
  type LocalIssuerKey,
  localIssuer,
  localIssuerKey,
  localIssuerKeyPath,
} from "./local-issuer.js";
export {
  evaluationReviewer,
  type Standalone,
  type StandaloneOptions,
  standaloneSigner,
  startStandalone,
} from "./runtime.js";
export { type Served, serve } from "./serve.js";
export { servicesApp } from "./services.js";

/** The platform is started by `startStandalone`; it has no port of its own to create. */
export function create(): never {
  throw new Error("platform-standalone starts with startStandalone()");
}
