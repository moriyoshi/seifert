/**
 * An example standalone deployment: one local process with the API, the in-process workflow, the
 * runner as a child process and the dashboard behind the development proxy. From the repository
 * root, after `pnpm build` and `pnpm --filter @moriyoshi/seifert-runner bundle`:
 *
 *   export SEIFERT_VAULT_KEY="$(openssl rand -base64 32)"   # keep it: it decrypts stored secrets
 *   seifert standalone serve --deployment deployments/standalone-example/deployment.ts \
 *     --registry deployments/standalone-example/stacks.json
 *
 * The dashboard is at http://127.0.0.1:8081 (sign in at /_dev/login?user=alice or ?user=bob). A
 * stack is an archive the runner pulls from the local archive server: put the demo stack at
 * `.seifert/standalone/archives/local-stacks/stacks/demo/stack.tar.gz`, for instance with
 * `COPYFILE_DISABLE=1 tar -czf <that path> -C deployments/standalone-example/stacks/demo .`
 * (`COPYFILE_DISABLE` keeps macOS tar from adding `._*` files, which Terraform would read as
 * configuration). Its state goes to the process's own http backend on port 8082.
 *
 * Paths are resolved from the working directory at load time (the CLI bundles this file before it
 * imports it); `SEIFERT_STATE_DIR`, `SEIFERT_RUNNER`, `SEIFERT_TERRAFORM` and the `SEIFERT_*_PORT`
 * variables override them.
 */
import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fsBlob } from "@moriyoshi/seifert-blob-fs/deployment";
import { type DeploymentConfig, env } from "@moriyoshi/seifert-core";
import { localExecutor } from "@moriyoshi/seifert-executor-local/deployment";
import { inProcessOrchestrator } from "@moriyoshi/seifert-orchestrator-inprocess/deployment";
import {
  localArchiveSource,
  localEventsNotifier,
  standalonePlatform,
} from "@moriyoshi/seifert-platform-standalone";
import { sqliteStore } from "@moriyoshi/seifert-store-sqlite/deployment";
import { localVault } from "@moriyoshi/seifert-vault-local/deployment";

const state = resolve(process.env.SEIFERT_STATE_DIR ?? ".seifert/standalone");
const port = (name: string, fallback: number) =>
  Number(process.env[name] ?? fallback);
function onPath(command: string): string {
  for (const directory of (process.env.PATH ?? "").split(delimiter))
    if (directory && existsSync(join(directory, command)))
      return resolve(directory, command);
  throw new Error(
    `no ${command} on PATH: set SEIFERT_TERRAFORM to the terraform binary`,
  );
}

const deployment: DeploymentConfig = {
  name: "seifert-local",
  platform: standalonePlatform({
    roles: ["api", "steps", "runner", "dashboard"],
    split: [],
    stateDirectory: state,
    port: port("SEIFERT_API_PORT", 8080),
    servicesPort: port("SEIFERT_SERVICES_PORT", 8082),
    dashboard: {
      port: port("SEIFERT_DASHBOARD_PORT", 8081),
      // Who the development proxy signs in, and the claims it asserts for each.
      devUsers: {
        alice: { email: "alice@example.com", groups: ["owners"] },
        bob: { email: "bob@example.com", groups: [] },
      },
    },
  }),
  proxyAuth: {
    preset: "dev",
    actors: [
      { claim: "email", value: "alice@example.com", actor: "human" },
      { claim: "email", value: "bob@example.com", actor: "human" },
    ],
    grants: [
      {
        claim: "groups",
        value: "owners",
        stacks: ["demo"],
        scopes: ["plan:approve", "job:cancel", "stack:unlock"],
      },
      {
        claim: "email",
        value: "bob@example.com",
        stacks: ["demo"],
        scopes: ["stack:read"],
      },
    ],
  },
  store: sqliteStore({ path: join(state, "store.sqlite") }),
  orchestrator: inProcessOrchestrator(),
  executors: {
    local: localExecutor({
      mode: "process",
      runner: resolve(
        process.env.SEIFERT_RUNNER ?? "packages/runner/bundle/runner.mjs",
      ),
      terraform: process.env.SEIFERT_TERRAFORM ?? onPath("terraform"),
      providerMirror: join(state, "providers"),
      maxTimeoutSec: 1800,
    }),
  },
  sources: {
    archives: localArchiveSource({
      locations: [{ bucket: "local-stacks", prefix: "stacks/" }],
    }),
  },
  blob: fsBlob({ root: join(state, "blob") }),
  vault: localVault({ secret: env("SEIFERT_VAULT_KEY") }),
  notifier: localEventsNotifier(),
  // Plans are submitted with a JWS: this one is GitHub Actions' OIDC token for one repository.
  // Replace the repository ID with yours, or add an issuer you can mint tokens from.
  issuers: [
    {
      preset: "github-actions",
      audience: "seifert-local",
      grants: [
        {
          claim: "repository_id",
          value: "123456789",
          stacks: ["demo"],
          scopes: ["plan:create", "apply:create", "job:cancel"],
        },
      ],
    },
  ],
};

export default deployment;
