# Journal

## 2026-12-18 — S0 started

- Workspace scaffolded after errtraq's layout (pnpm 12, TypeScript 5.9, Biome 2.5, Vitest 5). `minimumReleaseAge`
  is set to one day in `pnpm-workspace.yaml`.
- Fork base: errtraq `49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1`. `packages/aws-signing` is forked verbatim except
  the default `RoleSessionName` (`seifert`).
- `scripts/layering.mjs` is adapted from errtraq without the Workers bundle checks; `core` and `http` may import
  only `zod`, `hono` and `@moriyoshi/seifert-core`.

## 2026-12-18 — S0: provisioner fork

Decisions:

- errtraq's "stack" model is Seifert's "deployment" model (`DeploymentConfig`, `defineDeployment`,
  `resolveDeployment`, `validateDeployment`, `deploymentValue`, `DeploymentRef` tagged `deployment`). Adapter
  packages export their selection factories from `deployment.ts` (errtraq's `stack.ts`), since "stack" means a
  managed Terraform root in Seifert.
- Kept unchanged in substance: reference checking (outputs, existing values, variables, runtime and generation
  env), providers (AWS region only), backend restrictions, bindings and secret delivery, child selections,
  derived grants, physical functions and settings merging, the frozen deployment view, config-reference
  delivery (`SEIFERT_CONFIG_*`, Terraform variables `seifert_env_*`), dependency graphs, depth limits, the
  generator and its module layout.
- Removed: topics, queue triggers and visibility rules, cron jobs, record modes, archive, KV groups and
  `durableKv`, alerts, erasure and subject index, rate rejection, the issuer and release roles, per-role database
  users (`dedicatedTo`, `rolePolicies`, `roleCapabilities`), workload identity, Google and Kubernetes
  specifics, build values (`ui-shell-template-sha256`), and the conditional `feature` rows (no Seifert row is
  conditional; a row whose port has no selection simply grants nothing).
- New: keyed slots. `executors` and `sources` are records of selections (at least one each, keys
  `[a-z][a-z0-9]*`), flattened to the selection paths `executor-<key>` and `source-<key>`; a requirement row of
  kind `executor` or `source` applies to every selection of that kind.
- Manifests must declare `store.conditionalWrites: true` and `executor.maxTimeoutSec`.
- `READ_ONLY_CAPABILITIES` is `read`, `list`, `fetch`, `resolve`.
- `seifert-jwt.ts` keeps errtraq's signing helpers without `mintErrtraqJwt` (its `org`/`scope` claims are
  errtraq's); the claim set waits for S2.
- The HCL modules are copied unchanged apart from provenance headers; `terraform validate` and their mock-provider
  `terraform test` suites pass on Terraform 1.15.8 (kms-signing-key 6, dynamodb 9, s3 5, private-network 7,
  alb-lambda-target 15, static-site 24, lambda-app 65). No generated root was validated: the example deployment
  references modules that do not exist yet (`step-functions`, `ecs-runner`, `github-app-secret`, `kms-vault-key`)
  and `lambda-app`'s inputs are still errtraq's.

Tests dropped from the forked suites (generic ones only; errtraq-domain cases are not listed):

- `infra-examples.test.ts` (3 cases): documented errtraq queue topologies. The example deployment in
  `@moriyoshi/seifert-testing` and the generator suite cover a complete deployment instead.
- "requires a string event-source output": queue triggers are gone; its binding-collision half is kept as
  "catches binding name collisions within a physical function".
- "rejects removed module versions and cron lists": the cron half is dropped (the platform config no longer
  forbids a `cron` key); the module-version half is kept.
- "does not cascade a rejected per-function setting into a visibility error": queue visibility is gone.
- infra-gen "delivers runtime config references...": the `constructDeployedStack` half is dropped because the
  deployed runtime is not forked (TODO(S6)); `containsLocalPath` is replaced by a `process.cwd()` check.

Counts: errtraq `stack.test.ts` 122 cases to `deployment.test.ts` 76 (8 of them new, for Seifert's ports and
roles); infra-gen 30 to 26; signer suites and `token-signer.test.ts` unchanged in number.

Found wrong or underspecified in ARCHITECTURE.md:

- A deployment has exactly one platform, but the architecture lists `platforms/aws` and
  `platforms/oganesson-ecs` as if the dashboard were a second platform. In the forked model the dashboard has to
  be a role of the one platform with platform-owned per-role settings (for example a packaging of `oganesson`
  on ECS), or the model needs several platforms. Decide in S6/S10.
- The runner is a role with an artifact, but it is not invoked by the platform: the executors run its image.
  How an executor selection references the runner artifact is open (S3/S6).
- The Step Functions state machine's own IAM (starting and stopping executors through `.sync` integrations,
  invoking step handlers and the reviewer) is not a function role, so requirement rows cannot express it yet.
  The `executor`/`orchestrator` `run` row is a placeholder (TODO(S6)).
- The role `orchestrator` (step handlers) and the port `orchestrator` (the workflow engine) share a name.
- The vault's HCL module is not named in ARCHITECTURE.md ("Deployment config and infra generation"); the
  example uses `kms-vault-key` as a placeholder.

## 2026-12-18 — Oganesson dropped

- Oganesson is not used anywhere: it was dropped together with the TypeScript decision. The dashboard is the
  `dashboard` role of the AWS platform, a Node Lambda behind an ALB or Verified Access that serves its own assets.
- This resolves the "one platform per deployment" issue from the provisioner-fork entry: no second platform is needed.
- An ALB limits a Lambda target's response to 1 MB, so the dashboard build must fail on oversized assets (S10).

## 2026-12-18 — Role `orchestrator` renamed to `steps`

- The function role for the workflow step handlers is now `steps`, so it no longer shares its name with the
  `orchestrator` port (the Step Functions workflow engine). Requirement rows, the example deployment, tests and
  ARCHITECTURE.md are updated; the generator snapshot is unchanged because it names the port's module, not the role.

## 2026-12-18 — S1: core domain logic

Built in `packages/core` (Web-standard, zod only): `job-state`, `terraform-address`, `plan-schema`,
`plan-analysis`, `preconditions`, `terraform-version`, `lock-file`, `provider-allowlist`, `config-graph`,
`provisioner-exclusion`, with real Terraform 1.15.8 fixtures in `src/fixtures` (see its README).

Findings from the fixtures (Terraform 1.15.8, plan format 1.2):

- A resource's `configuration...provisioners[]` entries carry only `type` and `expressions`. `when` is not exposed:
  the `counted` resource's `when = destroy` provisioner renders as `{"type":"local-exec","expressions":{"command":
  {"constant_value":"echo bye"}}}`. Exclusion therefore treats create, replace and delete as triggering for any
  resource with a prohibited provisioner (it over-excludes deletes of resources with only creation-time ones).
- A `removed` block leaves no trace: in `plan-removed-block.json` the string "removed" and the block's command
  ("echo removed") do not occur, and `terraform_data.gone` is a plain `delete` with
  `action_reason: delete_because_no_resource_config`. Deletes of unconfigured resources are refused in either mode
  until the S3 source scan exists (`ExclusionOptions.removedBlockScan`). ARCHITECTURE.md is updated.
- Plan JSON does not describe locals. `config-graph` models them as one opaque node per module that depends on
  everything in the module; any resource referencing a local is excluded whenever something in its module (or
  upstream of it) is. Provider configurations are not followed; the verification round catches what that misses.

Decisions taken conservatively where ARCHITECTURE.md was underspecified:

- Plan format versions accepted: exactly 1.0, 1.1, 1.2. Action lists accepted: the six single actions and the two
  replace orders; anything else refuses the plan. `errored: true` refuses it.
- `maxDestroy` (preconditions and tiers) counts deletes plus replaces; `changes` counts create, update, delete,
  replace and forget; `read` and `no-op` are not changes and are not fingerprinted.
- Scopes, deny rules, tiers and allow-lists match exactly (errtraq style, no wildcards). `modules` entries are `root`
  or a module path without instance keys and include nested modules.
- Fingerprints mask sensitive values (so a changed secret does not change the fingerprint) and render unknowns as
  `U` whether `after` omits the attribute or holds a placeholder.
- The job state machine adds `gate.opened` (PLANNED to AWAITING_APPROVAL), `apply.queued` (an auto job's ARMED to
  WAITING_LEASE with phase `apply`) and `plan.applied` (a plan job's ARMED to SUCCEEDED once an apply job applied it);
  ARCHITECTURE.md listed only the statuses.
- Preconditions: change windows are not modelled yet (TODO(S3)). A request's `allowedRefs` / `allowedModules` must
  be within the stack's; anything outside is an issue and is dropped from the merged result.
- `~> 1` reads as `>= 1.0.0, < 2.0.0`. A prerelease may only be named by an exact constraint; a prerelease version
  satisfies a set only if an exact constraint names it.
- Exclusion verification: a targeted plan that changes an instance absent from the analysed plan is refused at
  once; a slipped instance extends the exclusion through the graph, then widens to targets in the same or an
  enclosing module, for at most 3 rounds.

## 2026-12-23 — S1 follow-up: keyed fingerprints, decisions confirmed

The user confirmed the S1 open items:

- Fingerprints no longer mask sensitive values. Masking meant a plan differing only in a secret kept its fingerprint,
  so approvals would carry over to a change nobody reviewed. `changesFingerprint` / `planFingerprint` now take a
  `FingerprintKey` and return `hmac-sha256:<hex>` = HMAC(key, SHA-256(canonical lines)); sensitive values are rendered
  `S<value>`, so a changed secret or a changed sensitivity mark changes the fingerprint. The key is per deployment and
  held by the vault (KMS `HMAC_256`, `GenerateMac`, TODO(S4)); only the digest goes to the vault. `canonicalChange` is
  no longer exported since it contains secrets in clear.
- The `removed`-block and provisioner-`when` source scan stays in S3 (already in the milestone table).
- The job events `gate.opened`, `apply.queued`, `plan.applied` are accepted and now listed in ARCHITECTURE.md.
- `maxDestroy` keeps counting deletes plus replaces.
