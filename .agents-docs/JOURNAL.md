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

## 2026-12-23 — S2: auth

Built:

- `packages/core`: `auth-settings.ts` (forked: issuers, presets, grants, proxy settings, parsing with dotted
  setting paths in `AuthSettingsError`, `authSettingsIssues` for the deployment config), `claims.ts` (forked:
  claim paths and the type-strict matcher), `authorization.ts` (scopes, implications, `accessFor`, `authorize`,
  `stacksAllowing`, `sourceShaAllowed`), `principal.ts` (`Principal`, `canonicalIdOf`, `actorOf`), and the
  verification side of the `seifert` preset in `seifert-jwt.ts` (`seifertIssuer`, `seifertTokenClaimsSchema`).
- `packages/http` (`@moriyoshi/seifert-http`, Web-standard, depends on core only): `jwt.ts` (forked verifier and
  key sources, plus ES384), `identity-proxy.ts` (forked presets, plus `aws-verified-access`), `auth.ts` (forked
  authenticator with an `api` and a `dashboard` entry point, CSRF). No Hono yet: nothing in S2 routes requests.
- The deployment config takes top-level `issuers` and `proxyAuth`; `validateDeployment` reports their problems
  with the setting's path. A config reference must be a declared variable or a runtime environment value; the
  only module output allowed is `signerPublicJwks()` as a seifert issuer's `jwks`, and only with a signer.

Decisions where ARCHITECTURE.md was silent (conservative):

- **Grants, actors and canonical ID rules are per source**, as in errtraq: `issuers[i].grants`, `.actors`,
  `.canonicalId` and the same three on `proxyAuth`. ARCHITECTURE.md shows a bare `grants:` list and calls
  `actors` deployment config; a deployment-wide list would let one issuer's claims (a GitLab namespace anyone can
  create, say) satisfy rules written for another's.
- **Actor rules: the first matching rule in list order wins; no match is `unknown`.** Order-independent
  alternatives (conflict means `unknown`, or "most restrictive wins") cannot express the common "agents first,
  everyone else in the IdP is human" with exact matches and no negation. A rule may assign `unknown` to carve a
  principal out ahead of a broader rule. The `github-actions` and `gitlab` presets default to one rule,
  `{ claim: iss, value: <issuer>, actor: workload }`; explicit `actors` replace it. No other source has a default.
- **`canonicalId` rules** are `{ type: "email", claim?, verified? }` giving `email:<NFC, lowercased address>`
  only for a verified address (`verified` claim `true`, or a proxy with `assumeEmailVerified`), or
  `{ type: "claim", claim, prefix }` giving `<prefix><value>` for a non-empty string or safe integer. The prefix is
  a lowercase namespace and a colon (`gha:repo/`) and may not be `email:`, so no claim rule can forge an email ID.
  Defaults: `github-actions` `gha:repo/<repository_id>`, `gitlab` `gitlab:project/<project_id>`, `seifert` the `sub`
  as is (it must already be a canonical ID), `google-iap` / `cloudflare-access` / `pomerium` the email rule. Every
  other source must configure one. A missing or unusable claim is a 401; nothing falls back to `sub`.
- **No matching grant is a 403 at authentication**, as in errtraq. Matching grants become `StackAccess` entries;
  `authorize` unions scopes only among grants that name the stack (or `*all`), so a grant's scopes never spill
  onto another grant's stacks. Implications are transitive (`plan:approve` reaches `stack:read`).
- `stacks` entries are exact names matching `STACK_NAME` (errtraq's slug shape, pending the registry in S4) or
  `*all` alone. Claim path segments `__proto__`, `constructor` and `prototype` are refused in configuration.
- **Entry points.** The API refuses any request carrying a proxy assertion header (every preset's and the
  configured one) before looking at the Bearer token. The dashboard reads the configured assertion first; a failed
  assertion is final; any `Authorization` header is then refused, even beside a valid assertion; with
  `proxyTrusted: false` it answers 401 without reading the assertion. Each entry point refuses to start without
  the settings it needs.
- **The seifert preset**: issuer `seifert:<deployment name>` and nothing else, inline `jwks` required (in a
  deployment: `signerPublicJwks()`), ES256 only, audience `seifert` by default, lifetime capped at 24 h (default
  1 h), grants from the issuer like any other (errtraq took them from the token). The claim set is strict:
  `iss`, `sub` (a canonical ID), `aud` (a string), `iat`, optional `nbf`, `exp`, `jti`; anything else is refused.
- Unsigned identity headers, the `supabase` preset and the deprecated `oidc` setting are not forked.
- `aws-alb` with an `audience` is refused: errtraq accepted it and silently did not check it.

`aws-verified-access`, designed without consulting the documentation (to be verified, see TODO S6/S10):

- Header `x-amzn-ava-user-context`, ES384 (P-384), keys as PEM from
  `https://public-keys.prod.verified-access.<region>.amazonaws.com/<kid>`, encoded and checked like the ALB token
  (lenient base64, `exp` from the header when the payload has none, lifetime cap 600 s).
- `signer` is required and compared exactly with the header's `signer` field. Unsure whether AWS puts the instance
  ARN or the instance ID there, so whatever is configured must match. The key URL's region comes from `region`,
  else from a signer of the form `arn:aws:ec2:<region>:<account>:verified-access-instance/vai-...`, else
  validation refuses it; `keyUrl` overrides the URL entirely.
- `issuer` and `audience` are checked only when configured. No canonical ID default: the payload layout depends
  on the trust provider (an OIDC provider's claims, or Identity Center's nested `user` object), so the rule is
  explicit; the email rule takes nested `claim` / `verified` paths for that reason.
- Signatures must be raw `r||s` (JOSE); a DER signature would fail closed.

Found underspecified in ARCHITECTURE.md:

- Where `grants` and `actors` live (deployment-wide or per issuer) and the actor rules' precedence.
- Whether a principal without any matching grant is a 401, a 403, or authenticated with no access.
- The canonical ID's format, the "normalized" email, and what a proxy principal's `issuer` and `subject` are
  (Seifert uses `proxy:<preset>` and `sub`, else the canonical ID).
- Whether workload principals (CI tokens) count as actors that can approve; S7 should decide with the quorum rules.
- The repository layout calls `http` "Hono apps"; S2 needed no Hono, it arrives with the first app (S6).

Verified: `pnpm typecheck`, `pnpm lint` (biome and the layering check, which also covers `packages/http`; a
probe importing `node:fs/promises` and `Buffer` there was reported), `pnpm test` (28 files, 366 tests, 121 of them
new), `pnpm build` all exit 0.

## 2026-12-23 — S3: runner

Built:

- `packages/core`: `source-scan.ts` (a fail-closed scanner for `.tf` and `.tf.json`: removed blocks with
  provisioners, each resource provisioner's `when`, module coverage against the plan), `change-windows.ts`
  (`preconditions.changeWindows`), and in `provisioner-exclusion.ts` the `provisionerTiming` option and
  `exclusionOptionsFromScan`.
- `packages/runner` (`@moriyoshi/seifert-runner`, Node): `supervisor.ts`, `terraform.ts` (driver and CLI
  configuration), `credentials-endpoint.ts`, `environment.ts`, `redaction.ts`, `module-sources.ts`, `job.ts` (plan and
  apply pipelines), `ports.ts` (narrow local interfaces for S4 to S8), `main.ts` (entry point, wiring TODO(S4)/(S6)).
  Bundled by esbuild into `packages/runner/bundle/runner.mjs` as part of `pnpm build`.
- `images/runner/Dockerfile` (not built: no network), `Dockerfile.dockerignore`, `providers/default/main.tf`.

Dependency: `esbuild` 0.28.2 (published 2026-08-08), a devDependency of the runner only, already in `allowBuilds`.
ARCHITECTURE.md names esbuild for the runner bundle; nothing else was added.

Source scan decisions:

- Fail closed means the whole scan: one file it cannot read (or a module the plan has that it did not read) and the
  scan is not used at all, with a `source-scan` warning on the job. Partial use would need per-module reasoning about
  which unconfigured deletes a missing module could explain; not worth the risk.
- Modules come from `init`'s manifest (`<TF_DATA_DIR>/modules/modules.json`), which covers local and remote modules
  without resolving `source` strings; directories must resolve (after symlinks) inside the fetched source or the data
  directory. Checked against Terraform 1.15.8: the manifest maps `child` to `child` for a local module.
- Heredoc ends follow HCL: a line that equals the marker after trimming Go's whitespace on both sides, only at the
  start of a line and never inside an interpolation. Checked with `terraform validate`: a marker line with trailing
  spaces and a tab ends the heredoc; `dynamic "provisioner"` is refused; `when = "destroy"` (quoted) is accepted
  with a deprecation warning, so the scan reads the quoted keywords too; a `removed` block may name a resource in a
  child module (`from = module.c.terraform_data.r`).
- `when` narrowing only applies when the scanned list matches the plan's provisioner list by type and order;
  resources in override files get no list. Locals were not recovered: it needs reference extraction from expressions,
  and the plan's own references already drive the graph.
- How much exclusion narrows: deletes of unconfigured resources now proceed unless a removed block with a provisioner
  names them (previously every one was refused); a create of a resource with only destroy-time provisioners and a
  delete of one with only creation-time ones are no longer excluded (and no longer pull their dependents with them).
  Replaces still count for both. On the fixture plans the exclusion set is unchanged (their deletes run destroy-time
  provisioners); the real-terraform run shows a destroy-time-only resource staying in the targets.

Change windows: a list of policies, each `{ timeZone, phases (default [apply]), cover (whole-job by default, or
start), allow?: weekly windows, blackouts?: absolute ranges }`, all of which must allow the job; the merge is a union.
`whole-job` checks each minute from the start to the hard deadline. See ARCHITECTURE.md.

Runner decisions where ARCHITECTURE.md was silent:

- The supervisor sends the first SIGINT to Terraform only (as an operator's Ctrl-C would reach it), the second too,
  and SIGKILL to the whole group; after any exit it kills what is left in the group. A cancellation (abort signal)
  is a soft stop with a 60 s grace before the hard stop (never later than the hard deadline). The kill grace after the
  second SIGINT defaults to 10 s.
- `lockMayBeHeld` is set for lock-taking commands (plan with locking, apply) after a second interrupt or SIGKILL, or
  when Terraform printed `Error releasing the state lock`. The lock ID is parsed from `Lock Info: ID:` when present.
- `TF_DATA_DIR` is a fresh scratch directory, so a committed `.terraform` is ignored; local state is detected from
  `<TF_DATA_DIR>/terraform.tfstate` after `init`. `unsafeAllowLocalBackend` exists for tests only.
- `.terraform.lock.hcl` is required even for a stack that uses only the built-in provider (an empty lock file with
  the header comment passes).
- Environment: built from an allow-list; `PATH` is the terraform binary's directory only, shared AWS files point at
  `/dev/null`, `AWS_EC2_METADATA_DISABLED=true`, and with an egress proxy `NO_PROXY` gains `127.0.0.1,localhost`.
- The endpoint's URL has a random path as well as the random token, returns `no-store`, and answers provider errors
  with a 500 that carries no details.
- Redaction: access key IDs `AKIA`/`ASIA` only (unique IDs such as `AROA` appear in plans legitimately), secret keys
  next to their name, GitHub tokens, and known values (served credentials, the endpoint token, `knownSecrets`), raw
  and JSON-escaped. A match stops Terraform with one SIGINT (an abrupt kill mid-apply could lose state) and the job
  fails; the matched text and the rest of the stream are withheld. PEM private keys are not matched by default
  (`tls_private_key` keeps them in state, which the plan JSON carries). The endpoint token is a known value too, so a
  configuration that reads `/proc/self/environ` into the plan fails the job: stricter than ARCHITECTURE.md's "useless
  outside the sandbox".
- The plan job keeps the full plan as `analysis.tfplan` (never stored) and stores the targeted `plan.tfplan`, or the
  full plan when nothing needed excluding. An apply re-runs `analyzeProvisioners` on the saved plan and requires
  `clean`, re-runs the plan-phase preconditions with today's policy, and recomputes the change-set and per-obligation
  fingerprints, which must equal the plan record's.
- Variables go through a `-var-file` in scratch (validation against the registry is TODO(S4)).

Multi-slot credentials (needs the user's decision; S3 implements one slot and refuses more):

- `credential_process`: the AWS SDK for Go v2 builds the command as `exec.CommandContext(ctx, "sh", "-c", command)`
  on non-Windows systems (its default command builder in `credentials/processcreds`), so it needs `sh` on `PATH`. I am
  fairly sure of this (about 90 percent, from memory of the SDK source; not checked against the code here, no network),
  and that aws-sdk-go-base does not override the command builder (somewhat less sure).
- Analysed options and the recommendation (per-slot loopback IMDS endpoints selected by named profiles) are in
  ARCHITECTURE.md, "Runner". The recommendation depends on the provider honouring a profile's
  `ec2_metadata_service_endpoint`, which needs the AWS provider and therefore the network to verify.

Opt-in real-terraform test: `SEIFERT_TEST_TERRAFORM=1 pnpm test` ran `packages/runner/src/real-terraform.test.ts`
against `/opt/homebrew/bin/terraform` 1.15.8, offline, plan only: `version`, `init` (built-in provider only, empty
mirror, module manifest read), full plan, targeted re-plan, `PLANNED` with `create_time` and its dependent excluded
and `destroy_only` kept.

Found wrong or underspecified in ARCHITECTURE.md:

- "The runner image's mirror is built from the union of all stacks' allow-lists": an allow-list holds version ranges
  but a mirror holds versions, so stacks must lock versions the mirror has. The image now takes provider sets, each
  with its lock file; who generates them (and when stacks update their locks) is open (TODO(S6)).
- "`.terraform.lock.hcl` is present" for stacks that use only built-in providers, which Terraform writes no lock file
  for. The runner requires one anyway (an empty one passes).
- The architecture's multi-slot note ("named profiles with a credential helper, without reintroducing a shell") does
  not work as stated: a credential helper means `credential_process`, which needs a shell.
- Whether change windows bind plans, and whether they bind the start or the whole job, was open (decided above).
- The lock ID "recorded" after a hard kill: Terraform does not print the ID it holds, so it is usually unknown at that
  point.
- The runner image as a Lambda container needs the Lambda runtime API loop (TODO(S9)); ARCHITECTURE.md says one image
  serves all three executors without mentioning it.

## 2026-12-23 — Multi-slot credentials: design chosen

The per-slot loopback IMDS endpoints selected by named profiles (S3 recommendation, ARCHITECTURE.md "Runner") is the
planned design. S8 verifies it against the real AWS provider before implementing it, also comparing the provider's
own `ec2_metadata_service_endpoint` argument, and stops and reports if verification fails.

## 2026-12-23 — S4: store and scheduler

Built:

- `packages/core`: `store.ts` (the `Store` port: records, the typed conditional operations of `Store.transact`,
  `checkTransaction`, the `RunnerJournal`), `scheduler.ts` (submit, acquire, start, finish, advance, sweepStale,
  markNeedsAttention, requestUnlock), `stack-registry.ts` (name rule, durations, limits, slots, variables), `Clock`
  and `IdGenerator` in `ports.ts`, the job kind `unlock` in `job-state.ts`. `STACK_NAME` is now the registry's rule.
- `packages/testing`: `store-contract.ts` (operations, scheduler behaviour, concurrency scenario) and
  `memory-store.ts` (the reference fake, not an adapter).
- `packages/adapters/store-sqlite` (`node:sqlite`, no dependency) and `packages/adapters/store-dynamodb` (fetch over
  `seifert-aws-signing`, no AWS SDK; errors and client forked from errtraq).
- `infra/modules/aws/dynamodb` rewritten for Seifert's table; `s3` prefixes and lifecycle replaced.
- The runner checks a plan job's `variables` against `stack.variables`.

Design decisions where ARCHITECTURE.md was silent (recorded there where they are facts of the layout):

- **The port is a transaction of typed operations** (`putJob`, `updateJob`, `enqueue`, `dequeue`, `takeLease`,
  `releaseLease`, `reapLease`, `checkLease`, `putState`, `checkState`, `putPlan`, `updatePlan`, `checkPlan`,
  `putDecision`, `putCredential`, `deleteCredential`, `putAudit`), each with its condition, plus reads. The domain
  logic is written once in the scheduler; the contract suite pins every condition, so adapters cannot drift.
- **Lease**: the item is kept on release (holder removed, token kept); `takeLease` also requires the token it read,
  so tokens grow by exactly one. Acquisition, the job transition and the dequeue are one transaction. Expiry is
  `deadline + backstopMarginMs` (default 10 minutes). `expiresAt < now` is strict.
- **Expired takeover sets `NEEDS_ATTENTION`** (`lease-expired`): a lease nobody released means the orchestrator's
  Catch did not run, so the state lock may be held. Plans may still take the lease; applies wait.
- **Fencing at the store**: success events need `checkLease`/`releaseLease` with `unexpiredAt`; terminal events
  release without the expiry check and land without a release once the lease is someone else's.
- **Staleness by generation**: a successful apply bumps the stack's generation in its own transaction, which makes
  every older plan unusable atomically (including a `parallel` plan that overlapped the apply); the `STALE`
  marking is an idempotent sweep. An apply checks its plan at submission and at acquisition.
- **Plans modes**: `parallel` plans skip the queue and lease with fencing token 0; `coalesce` cancels older queued
  plans for the same SHA (`replacedBy`) and the newer job takes the oldest one's queue position, so a busy branch is
  not starved.
- **Lost locks and unlock**: `finish(..., { lock: { mayBeHeld } })` marks the stack; applies (and `auto` jobs) are
  refused at submission and wait at acquisition; `requestUnlock` creates an `unlock` job at queue position 0, the
  only apply-phase job allowed while the stack needs attention; its `apply.completed` clears the attention it was
  created for. The force-unlock itself is S6.
- **Runner records live under `RUN#<jobId>`**, apart from the job item, so `LeadingKeys` alone confines the runner;
  writes are idempotent (a retried write that landed is accepted when identical). The `job-write` policy reads
  `JOB#<tag>` and `RUN#<tag>` and writes `RUN#<tag>` only, and requires the tag to be present.
- **No GSI**: every S4 access is a key read or a consistent single-partition query (queue, valid-plan index,
  decisions, audit, runner records). Index items (`STACK#/PLAN#`, `PLAN#/D#`) are in the same transaction as their
  records. TTL attribute `ttlEpoch`; reads drop expired credentials, and the SQLite store purges them on writes.
- **Apply submission requires the plan job to be `ARMED`** until the S7 evaluator exists.
- **Stack names**: DNS labels, lowercase, at most 63 characters (store keys, IAM tags, S3 prefixes, grants).
- SQLite: one `BEGIN IMMEDIATE` per call with no await inside; decisions and audit events are append-only by
  trigger; schema version in `seifert_meta`. `isTransaction`/`isOpen` are avoided (missing in Node 23.6 to 23.11).
  `node:sqlite` needs no flag since Node 22.13 and 23.4, so the engines range is covered; only Node 26.4 was
  available here to run it.
- S3: versioning on, noncurrent versions expire after 30 days, nothing current expires; prefixes `plans/` and
  `jobs/`.

The concurrency scenario (`runConcurrencyScenario`): three stacks (`serialize`, `coalesce`, `parallel`), four
workers each running plan, arm and apply three times over one store and a shared virtual clock. Every lease grant is
normal, a crash (never finishes, so the next acquirer takes the expired lease over) or a zombie (works past
`expiresAt`, then tries a success write with its stale token); the first grant per stack crashes and the second is
a zombie. Honest holders work only before their deadline, and at every work step no other holder may be working
whose deadline has not passed. Asserted: no overlap, every zombie write refused, takeovers happened, tokens per
stack are exactly 1..n, no valid plan at an old generation, generation equals the number of successful applies. A
store that does not enforce the holder (`BrokenLeaseStore` in `memory-store.test.ts`) is caught.

Verified:

- `pnpm typecheck`, `pnpm lint` (biome and the layering check), `pnpm test` (42 files, 600 passed, 26 skipped: the
  emulated DynamoDB suite and the opt-in real-terraform test), `pnpm build` all exit 0; `pnpm install --frozen-lockfile
  --offline` exits 0.
- Emulated DynamoDB: `SEIFERT_DYNAMO_EMULATOR=http://127.0.0.1:47845` against the locally installed
  `winterbaume-server` (`~/.cargo/bin`, not downloaded): 25 of 25, three runs. Docker has no DynamoDB Local image
  and there is no Java runtime, so DynamoDB Local itself was not run.
- `terraform test` (1.15.8, mock provider, on copies under `.agents-workspace/tmp`): dynamodb 3 of 3, s3 3 of 3.

Found wrong or underspecified in ARCHITECTURE.md:

- "Only the head of a stack's queue may acquire" cannot be part of one DynamoDB conditional write; the head check is
  a consistent query just before it, so FIFO holds by the queue keys visible then (`submittedAt` comes from the
  submitters' clocks). Mutual exclusion does not depend on it.
- The lease condition `attribute_not_exists OR expiresAt < now` alone does not give a monotonic token or keep two
  acquirers from writing the same token; the token comparison is needed too.
- The Job item was to hold warnings and artifact pointers, but the runner may only write its own job's keys and must
  not write status: they had to move to a separate partition.
- "Every status write carries the fencing token" does not say whether a terminal write after the lease is lost is
  refused; refusing it would leave dead runners' jobs open forever.
- Whether taking over an expired lease marks the stack, whether plans may run while it needs attention, and how the
  force-unlock job gets past the block were open.
- Decision records are "append-only" yet "gain a link to the new plan" on carry-over (S7): links must be new records.
- The milestone row asks for "applies never overlap"; serialized plans take the same lease and are covered too.

## 2026-12-23 — S4 follow-up: decisions confirmed

The user confirmed: an apply needs its plan job `ARMED` until S7; taking over an expired lease marks the stack
`NEEDS_ATTENTION`, and plans keep running while it is set. Changes:

- While the stack needs attention, a plan may go past the apply-phase jobs ahead of it (never another plan or the
  `unlock` job), so a blocked apply no longer holds up plans; the acquisition carries a `checkState` on the state it
  read, so a plan cannot slip past an apply whose attention has just cleared. At most 100 queue entries are looked at.
- The backstop margin is configurable per stack (`backstopMargin`, at least `1m`), recorded on the job at submission;
  the scheduler's default (10 minutes) remains the fallback and moves to the deployment config in S6.
- The S3 module's noncurrent version expiry is per prefix, `{ plans = 1, jobs = 30 }` days by default: plan files
  hold sensitive values. Not checked with `terraform test` here: the AWS provider is not cached and was not
  downloaded.
- Verified: the gate, and the Store contract against the local DynamoDB emulator (`winterbaume-server`): 27 of 27.

## 2026-12-23 — S5: sources

Built:

- `packages/core/src/sources.ts`: the `Source` port, `SourceError`, registry source schemas (`github`, `s3`) and the
  generator schema (`errtraq`), `PinnedSource`, request checks (`sourceRequestIssues`, `isQualifiedRef`),
  `pinnedSourceIssues`, `boundedBody`, `treeDigest`, `registrySourceOptions`. `stack-registry.ts` parses `source` and
  `generator` per kind with path-named issues; `store.ts` adds `source` to jobs and `source`, `generator` to plans;
  `scheduler.ts` resolves at submission (`SchedulerOptions.sources`) and records digests at `plan.completed`.
- `AdapterManifest.accessFreeCapabilities`: capabilities whose `null` policy is intended on an IAM platform (the
  validation refused every `null` policy outside secret bindings, so `fetch` for GitHub and `mint` for S3 could not
  be expressed otherwise).
- `packages/testing/src/source-contract.ts` (8 cases), run against both adapters; `scheduler-source.test.ts`.
- `packages/adapters/source-github-app` (WebCrypto RS256 App JWT, PKCS#1 to PKCS#8 wrapping, installation tokens
  scoped by `repository_ids`, git refs API with tag peeling, compare API for requested commits, tarball through one
  redirect) and `packages/adapters/source-s3` (fetch plus SigV4 over `seifert-aws-signing`). Offline fakes of GitHub
  (verifies the JWT signature and token scoping) and S3 (versioning, `null` versions, delete markers).
- `infra/modules/aws/github-app-secret` and `s3-source` (policies only); `terraform fmt` checked, nothing else.
- `packages/runner`: `archive.ts` (strict ustar/pax/GNU reader over `node:zlib`, safe extraction, tree digest),
  `generator.ts` (installs, arguments, supervised run, output digest), `generatorEnvironment`; `job.ts` checks the
  pinned source against the stack, fetches, extracts, verifies the digest, runs the generator before the credentials
  endpoint, and reports `sourceDigest` and `generator`. `RunnerContext.fetchSource` became `source` (fetch plus
  token, the token a known secret); `RunnerStack.path` became `source` (path and scope). Test support: a tar builder
  for malicious archives, a fake generator.
- `supervisor.ts`: `kill(-pgid)` now also tolerates `EPERM`. macOS answers `EPERM` instead of `ESRCH` for a group
  whose members have exited but are not reaped; under full-suite load this threw from the exit handler and failed
  "kills the whole process group" (seen in the first full run, never in four isolated runs; the two full runs
  after the fix passed, which does not prove the race is gone).

Forked: nothing from errtraq (`blob-s3`'s mechanics were not needed: the S3 source makes HEAD and GET requests
through the already-forked `awsRequest`, and `boundedBody` replaces `checkedStream`). THIRD_PARTY_NOTICES.md is
unchanged. No dependency was added.

Decisions where ARCHITECTURE.md was silent (recorded in "Stack registry" and "Sources"):

- `source.type` names a deployment `sources` key, and the selection's manifest (`capabilities.sourceKind`) gives
  the kind; one GitHub selection is one App installation.
- S3 sources are one `.tar.gz` object pinned by `versionId`; the `prefix` form is refused (one `versionId` cannot pin
  many objects). Archives are tar.gz for both kinds.
- `scope` (default `path`) is what the runner extracts; a stack that calls `../../modules/x` sets `scope` to a
  common ancestor. This follows the brief's "the stack's path only" by default and keeps monorepo layouts possible.
- GitHub requests always name a fully qualified ref; a `sha` must be on it (fork-network commits are refused).
  `allowedRefs` stays in `preconditions` (exact refs), passed to `resolve`; it is refused for S3 sources, and so is
  `requireSourceShaClaim`.
- The content digest is a tree digest, not an archive hash (GitHub tarballs are generated on the fly), recorded by
  the plan job and checked by the apply job; the registry entry is re-checked against the pinned source in the
  runner, so a tampered job record cannot point a stack at other code.
- Generators: `errtraq` only; an exact version that the image ships; run before the credentials endpoint starts,
  with an empty environment; the generated root's digest is on the plan record and an apply regenerates and compares
  (a non-deterministic generator therefore cannot be applied). `lockFile` supplies the lock file Terraform needs.

Not verified (no network, no cloud): the real GitHub API (the fakes follow the documented shapes of
`POST /app/installations/{id}/access_tokens`, `GET /repos/{o}/{r}`, `git/ref`, `git/tags`, `compare`, `tarball`), real
S3 (HEAD and GET with `versionId`, `?versioning`), the HCL modules (`terraform validate` needs the AWS provider), and a
real errtraq generator run (the mechanism is tested with a fake generator; image packaging is TODO(S6)).

Found wrong or underspecified in ARCHITECTURE.md:

- The S3 example (`prefix: prod/network/`) cannot be pinned by one `versionId`; replaced by `key`.
- "Verifies the content hash against the job record" did not say what is hashed or who records it; a hash of
  GitHub's archive bytes would not be stable.
- Resolving a bare `sha` is unsafe on GitHub (fork networks); the architecture implied `ref` or `sha`.
- Whether the runner extracts the whole repository or the stack's path was open; local module calls outside `path`
  need more than `path`.
- The derived-grant validation had no way to say a capability needs no cloud access (`accessFreeCapabilities`).
- Generators: errtraq's `infra generate` executes the TypeScript stack file, which is repository code. It runs as
  the runner's user in the runner's container, so it can read the runner's own environment (`/proc/<ppid>/environ`:
  the ECS task-role URI, Lambda's `AWS_*` keys) and call those endpoints, even though its own environment is empty
  and the credentials endpoint is not up yet. Terraform cannot do this (no `http` or `external` provider), so this is
  a new exposure. Options for S6: run generators in a separate executor or container, drop to another uid (needs the
  runner to start with the privilege), or allow only generators that do not execute repository code. Needs the
  user's decision before errtraq generators are enabled in a deployment.
- errtraq-generated roots reference `errtraq build` artifacts and import errtraq packages; "plans the generated root"
  is not achievable with `infra generate` alone.
- The runner's egress allow-list must include the source hosts (it said "the source host"; GitHub needs the API and
  `codeload.github.com`).

Verified: `pnpm typecheck`, `pnpm lint` (biome and the layering check), `pnpm test` (48 files: 46 passed, 2 skipped;
705 tests passed, 28 skipped, up from 609; two consecutive full runs), `pnpm build` all exit 0;
`SEIFERT_TEST_TERRAFORM=1` real-terraform test passes against terraform 1.15.8 with the fetched-archive path.

## 2026-12-23 — S5 decisions

The user approved the three S5 recommendations:

- Generators stay disabled. They execute repository code that could read the runner's own credentials (a uid drop
  does not hide the ECS task-role endpoint). They move to "Later" as a separate executor run without cloud
  credentials beyond its artifact prefix; the plan job uses the generated root checked by its digest. The runner
  image ships no generator, so the registry refuses every `generator`.
- errtraq packaging is decided with that run, not in S6.
- `scope` defaults to the stack's `path`.

## 2026-12-23 — S6a: Vault, Blob, Executor and Orchestrator ports and their AWS and local adapters

Built:

- `packages/core`: `vault.ts` (`Vault`, `VaultError`, context rules, `sourceTokenContext`, `canonicalContext`),
  `blob.ts` (`BlobStore`, `BlobError`, `planBlobKey`, `jobBlobKey`, `parseBlobKey`, bounded reads and writes,
  `sha256Hex`), `executor.ts` (`Executor`, `ExecutorHandle`, `ExecutorStatus`, `RUNNER_JOB_ID_ENV`,
  `checkExecutorJob`, `executorCapabilitySchemas`), `orchestrator.ts` (`Orchestrator`, `GateResumption`,
  `OrchestratorError`). Requirement rows: `vault runner mac`; the runner's blob rows became `job-read` and
  `job-write` (scoped). `requiredCapabilities.executor` checks all four executor capabilities.
- `packages/testing`: `runVaultContract` (5 cases), `runBlobContract` (5), `runExecutorContract` (6, with
  `FakeRunner`), `runOrchestratorContract` (4, run against `MemoryOrchestrator`).
- Adapters, each `manifest` / `create` / `infra` and its contract suite in `pnpm test`: `vault-local` (WebCrypto
  AES-GCM with the context as additional data, HKDF-derived HMAC key), `vault-kms` (KMS JSON `Encrypt`, `Decrypt`,
  `GenerateMac` over `seifert-aws-signing`), `blob-fs` (Node fs, data and metadata trees, atomic renames),
  `blob-s3` (`PutObject` with `x-amz-checksum-sha256`, `GetObject`, `HeadObject`), `executor-ecs` (`RunTask`,
  `DescribeTasks`, `StopTask`; `runTaskRequest` and `toStatesParameters` shared with the S6b state machine).
  Offline fakes of KMS, S3 and ECS follow the documented request and response shapes.
- HCL: `infra/modules/aws/kms-vault` and `ecs-runner` (new, with mock-provider `terraform test` suites); the `s3`
  module's `job-read` and `job-write` policies on the `seifert:job` / `seifert:plan` tags and `s3:GetObjectVersion`
  on `read`.
- The fingerprint key: the runner's `RunnerContext.fingerprintKey` already takes a `FingerprintKey`, which is what
  `Vault.fingerprintKey` is; the vault contract checks `planFingerprint` over each adapter's key. `main.ts` is not
  wired (S6b).

Decisions where ARCHITECTURE.md was silent (recorded in "Ports", "Runner writes", "Timeouts", "Open questions"):

- The executor passes only the job ID, as `SEIFERT_JOB_ID`; nothing secret goes in a start request.
- Vault contexts: fixed key set, `jobId` and `purpose` required, plaintext at most 4096 bytes (direct KMS
  `Encrypt`, no envelope). Two KMS keys (symmetric and `HMAC_256`); the key policy repeats the job-tag condition as
  a deny, so the API cannot decrypt even if granted.
- The Blob port's TypeScript name is `BlobStore` (`Blob` is a global); keys are exactly `plans/<id>/<name>` and
  `jobs/<id>/<name>`; one `PutObject` bounded by `maxObjectBytes` (256 MiB), no multipart.
- Executor capabilities: `maxTimeoutSec`, `ephemeralDiskGiB`, `network`, `gracefulCancel`. ECS `stopTimeout` is
  120 s (Fargate's maximum), which covers the runner's 60 s cancel grace, 10 s kill grace and its report.
  `clientToken` = job ID makes `start` idempotent; `status` ignores tasks tagged for another job.
- Orchestrator: execution name = job ID (so at most 80 characters), resume tokens are single-use.
- `vault-local` and `blob-fs` require `long-lived-process` (and `blob-fs` `writable-filesystem`), not
  `shared-process-state`: the standalone runner is a separate process reading the same key and directory.
- `executor-local-docker` was not built (left TODO(S6c)): the ECS adapter covers the port's semantics and the
  standalone platform that would use it is S6c.
- The audit export bucket was not added (TODO(S6c)): without its exporter it would be an empty bucket.
- `blob-s3` exposes the module's per-prefix noncurrent version retention (`noncurrentVersionRetentionDays`).

Verified: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` all exit 0;
`pnpm test` twice: 57 files (55 passed, 2 skipped), 762 tests passed, 28 skipped, both runs (S5 ended at 705 passed).
Terraform 1.15.8 with hashicorp/aws v6.75.0 (downloaded from registry.terraform.io into a plugin cache under
`.agents-workspace/tmp`, modules copied there, nothing committed): `terraform test` s3 6/6, kms-vault 3/3,
ecs-runner 5/5, dynamodb 3/3, kms-signing-key 6/6; `terraform validate` github-app-secret, s3-source, kms-vault,
ecs-runner, s3; `terraform fmt -check -recursive infra` clean.

Not verified (no cloud): real KMS, S3 and ECS (the fakes follow the documented JSON and REST shapes); that KMS key
policies accept `${aws:PrincipalTag/seifert:job}` in a deny condition; that Step Functions' `ecs:runTask.sync`
accepts `ClientToken`, `Tags` and `StartedBy` as `toStatesParameters` renders them; Fargate's acceptance of the task
definition (dropping all capabilities with an init process, the `/tmp` bind volume on a read-only root); no
generated root uses the new modules yet.

Found wrong or underspecified in ARCHITECTURE.md:

- "Its IAM session is tagged with its job ID": an ECS task role session (and a Lambda or CodeBuild role session)
  carries no per-task tags, so nothing tags it. Self-assumed job roles make the tag self-asserted; orchestrator-
  assumed sessions hit the 1 hour role-chaining cap and need a delivery path. Recorded as an open question; needs
  the user's decision before S6b wires the runner.
- "The key policy lets only the runner role decrypt" needs the runner role's ARN in the vault module, while the
  runner's task role takes the vault's policies: by output that is a module cycle, so the role must be named.
- "kms-envelope" in the layering diagram: KMS `Encrypt` is used directly (secrets are small), not envelope
  encryption.
- The vault context requires `jobId` for the runner's scope, but credentials are stored per plan and may be lent
  before the apply job exists (S8).
- `Blob` clashes with the Web-standard global of that name in TypeScript.

## 2026-12-24 — runner job role

The user chose option A for the runner's tagged session: the runner assumes a job role itself with the session tags
`seifert:job`, `seifert:stack`, `seifert:plan` (self-asserted), from a base identity that may do nothing else. Rejected:
the orchestrator handing over a session (1 hour, no refresh, no safe channel: RunTask overrides are readable through
`ecs:DescribeTasks`), one IAM role per job (runtime IAM changes), and no confinement (one job's runner could forge
another job's report, which the orchestrator acts on).

## 2026-12-24 — S6b: API, job workflow, orchestrators, runner wiring

Built (commits b9eb444, c87c112, 93a7ff2 and the docs commit after them):

- `core/workflow.ts`: `JobWorkflow`, the step handlers both engines drive (Prepare, WaitForLease, BeforeRun, Watch,
  Finalize, the placeholder Gate; `launch` and `poll` for the in-process engine), `workflowStateSchema`,
  `handleStepEvent` (the `steps` function's event). Scheduler: caller-derived job IDs (`exists`), `acceptSource`,
  `start` with the runner's inputs, `requestCancel`, an outcome on `advance`.
- Executor runs per phase: `executorRunId` (`<jobId>.<phase>`, ECS `clientToken`), the `seifert:phase` task tag,
  `Executor.find` (contract case; ECS `ListTasks` by `startedBy`), `SEIFERT_STACK` and `SEIFERT_PLAN_ID` beside
  `SEIFERT_JOB_ID` (`runnerEnvironment`, `NO_PLAN_ID` = `-`). Runner reports per phase in all three stores
  (`REPORT#<phase>`; SQLite schema 2).
- `orchestrator-inprocess` and `orchestrator-sfn` (fake Step Functions JSON 1.0 API), both passing the orchestrator
  contract; `stateMachineDefinition` (JSONata ASL), snapshot plus structural checks; `stateMachineIssues` refuses
  Lambda and CodeBuild executors at `executors.<key>`.
- `http/api.ts`, `http/api-schema.ts`: the Bearer-JWS API on Hono (routes in ARCHITECTURE.md). Tests in
  `packages/testing` (an `http` test may import only `core`, so the memory store lives there).
- `ecs-runner`: the job role (trust: the task role only, the three tags non-empty, `aws:TagKeys` within them, no
  transitive tags), the task role reduced to assuming it, `SEIFERT_JOB_ROLE_ARN`, the `control` policy. Rows:
  `orchestrator` `stop`, `executor` `control` for `steps` in place of the placeholder `run` row.
- Runner: `settings.ts`, `aws-session.ts` (STS over fetch and SigV4), `wiring.ts`, `backend-lock.ts`,
  `runUnlockJob`, the caller-identity pre-init check, `main.ts`; the cancel grace reaches the supervisor.

Decisions where ARCHITECTURE.md was silent (recorded there):

- The source token is minted in BeforeRun, after the lease, not in Prepare: an installation token lasts an hour and
  `queueTimeout` defaults to an hour.
- The runner reads only `JOB#`/`RUN#`, so the workflow copies the stack's registry entry, an apply's plan record and
  the encrypted token onto the job (`JobRecord.run`). The runner therefore needs no registry delivery of its own.
- An `auto` job runs the runner twice under one job ID, which the S6a layout did not allow (one report slot, one
  `clientToken`, one `terraform.log` name): reports, runs and job artifacts are per phase now.
- Cancelling a leased job goes through the workflow (`cancelRequested`, the Watch branch, the runner's graceful
  stop), because `StopExecution` runs no Catch block and would leave the lease to expire.
- The run is a Parallel state (the `.sync` task, which always ends in a Fail state, beside the Watch loop), so
  cancellation never relies on Step Functions aborting the task.
- Finalize finds and cancels the run itself and releases the lease only once it stopped; after 20 checks it marks
  the stack and ends the job (the lease would expire anyway).
- No report from a run that started marks the stack (`no-report`); a phase that never started its executor does not.
- Placeholder gate: a stack with no `approval` policy and no credential slots needs no approval (its plan is armed at
  once). The API refuses stacks with an `approval` policy, and applies of stacks with slots, until S7 and S8. **This
  needs the user's confirmation**: it lets anyone with `apply:create` apply a stack that sets no policy.
- Idempotency: an `Idempotency-Key` header; the job ID is derived from the requester, the stack and the key, so no
  extra store record is needed and concurrent retries collide on `putJob`.
- 403 also for an unknown stack (authorization comes first, so stack names do not leak); 404 for an unknown job.
- `SourceIdentity` is the canonical ID when STS accepts it, else a sanitized form with 8 hex digits of its digest
  (canonical IDs contain `:` and `/`, which STS refuses).
- The force-unlock job initializes the backend with the source of the job that may hold the lock; without a
  recorded ID it reads an `s3` backend's lock file or DynamoDB item; other backends fail the job.
- Change windows do not hold back the force-unlock job.
- The runner composes adapters itself (it is an entry point, like a platform); only the AWS ones for now.

Dependency: `hono` 4.13.24 in `packages/http` (the approved HTTP framework, already allowed by the layering check).
Released 2026-12-08, 16 days before today; the 4.x line errtraq uses (4.13.19), no dependencies of its own. 5.0.0
was released the same day but is a new major; nothing in S6b needs it.

Verified:

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build` exit 0; `pnpm test` twice: 63 files
  (61 passed, 2 skipped), 818 tests passed, 28 skipped, both runs (S6a ended at 762). The runner bundle is 1.0 MB.
- `SEIFERT_TEST_TERRAFORM=1` real-terraform test passes (terraform 1.15.8).
- Terraform 1.15.8, hashicorp/aws from the plugin cache under `.agents-workspace/tmp`: `terraform test` ecs-runner
  5 of 5, `terraform validate` ecs-runner; `terraform fmt -check -recursive infra` clean.
- The concurrency scenario's broken-store detection missed an overlap once in a full run and in 2 of 85 isolated
  runs with 2 jobs per worker (0 of 85 at c7b28f9, not a significant difference); with 4 jobs per worker it caught
  one in 60 of 60 isolated runs.

AWS documentation on Step Functions stopping tasks (fetched 2026-12-24; documentation only, no AWS):

- https://docs.aws.amazon.com/step-functions/latest/dg/connect-to-resource.html#connect-sync: an aborted `.sync`
  task (execution stopped, a Parallel branch failed, a Map iteration failed) gets "a best-effort attempt to cancel
  the task"; it may fail (missing IAM permission, an outage). Nothing about a task whose `TimeoutSeconds` passes.
- https://docs.aws.amazon.com/step-functions/latest/dg/state-task.html: `TimeoutSeconds` fails the state with
  `States.Timeout`; the `.sync` wait has no default timeout; nothing about stopping the job.
- https://docs.aws.amazon.com/step-functions/latest/dg/connect-ecs.html: `.sync` needs `ecs:StopTask`,
  `ecs:DescribeTasks`, `events:PutTargets`, `PutRule`, `DescribeRule` on `StepFunctionsGetEventsForECSTaskRule`;
  Step Functions can stop only tasks it started; a non-empty `Failures` fails the state with `AmazonECS.Unknown`.
- https://docs.aws.amazon.com/step-functions/latest/dg/connect-codebuild.html: `.sync` needs `codebuild:StopBuild`;
  when it is called is not stated.

Hence the backstop does not depend on it (Finalize, see ARCHITECTURE.md "Timeouts").

Not verified (no cloud): real Step Functions (the ASL was never deployed or validated by AWS; JSONata
`TimeoutSeconds` from state, `ClientToken`, `Tags` and `StartedBy` in `ecs:runTask.sync`, and Parallel aborting the
`.sync` branch are from the documentation and the S6a TODO), real STS (AssumeRole with session tags and
`SourceIdentity`, the trust conditions, JSON answers with epoch-second expirations), ECS `ListTasks` filters, the S3
lock file and DynamoDB lock item layouts of a real S3 backend, and the runner image end to end (S6c).

Found wrong or underspecified in ARCHITECTURE.md:

- "Prepare mints a fresh installation token" cannot hold with a queue wait of up to an hour; minting moved to the
  step after the lease.
- One job ID per `auto` job conflicts with per-job report slots and executor idempotency; both phases run the runner.
- Cancellation was "the engine's cleanup", but Step Functions' StopExecution runs no Catch: a leased job's
  cancellation has to go through the workflow.
- The runner had to read its stack's entry and its plan record, neither under `JOB#`/`RUN#`.
- The approval gate placeholder had no defined behaviour; arming policy-free stacks is a decision to confirm.
- Canonical IDs are not valid `SourceIdentity` values.
- The 1m minimum `backstopMargin` is below what an ECS stop needs (exit grace, 120 s `stopTimeout`, Finalize).
- The components diagram's Enqueue step happens at submission in the API, not in the workflow.

## 2026-12-24 — approval is required

The user chose fail-closed for stacks without an approval policy: `approval` is required in every registry entry,
either `none` (apply without approval) or a policy; an entry with neither is refused at `stacks.<name>.approval`. A
missing setting never means "no approval needed". Implemented in S6c.

## 2026-12-24 — S6c: platforms, deployed runtime, CLI, deployment modules, runner image, standalone end to end

Built (commits 62f9ec8 to the docs commit after 84ce339):

- Fail-closed approval: `approval` is required in every registry entry (`none` or a policy object, refused at
  `stacks.<name>.approval` otherwise); the placeholder gate arms only `approval: none`, the API still refuses a
  policy until S7.
- `core`: `PlatformManifest.deploymentIssues`, the `api` / `issuers` and `dashboard` / `proxyAuth` checks, the
  deployment's `backstopMargin`, `DeploymentView.name`, `.selections`, `.settings`, `REGISTRY_ARTIFACT`,
  `deploymentRegistryOptions`, executors' `minBackstopMarginSec` in the registry compile, the S3 key convention
  `<prefix><stack>/`, `STATE_MACHINE_RUN` moved from `orchestrator-sfn`.
- `packages/platforms/aws`: manifest, checks, the `lambda-app` descriptor, the deployed runtime (`runtime.ts`), the
  Lambda handler for api, steps and the dashboard placeholder, the registry role check.
- `packages/platforms/standalone`: one process with the API, the in-process workflow, the archive server and the
  Terraform http backend; `packages/adapters/executor-local` (process and docker modes, contract suite); the
  runner's `SEIFERT_BACKEND=local`.
- `packages/cli` (`seifert`): `validate`, `build`, `infra generate`, `plan`, `apply`, `status`, `cancel`, `unlock`.
- HCL: `lambda-app` adapted, `api-gateway`, `step-functions`, `target-roles` (new); `ecs-runner` (fixed job role
  name, the target role assumption, `states_run_task`, narrowable egress), `kms-vault` (`runner_role_suffixes`),
  `s3-source` (stack-scoped `fetch`, a test suite).
- `deployments/aws-example` (a workspace package: deployment config and registry).
- `images/runner/Dockerfile` pinned; its context is `seifert build`'s `runner-image/`.

Decisions where ARCHITECTURE.md was silent (recorded in "Platforms, the deployed runtime and the CLI (S6c)" and the
sections they touch):

- The deployed runtime is each platform's own composition from its environment, not errtraq's generic
  `constructDeployedStack`: Seifert adapters take runtime configs that differ from their selection configs.
- One handler for every control-plane function, dispatching by event; api and steps may share a function.
- The registry travels as `registry/<sha256>.json` in the blob bucket, written by `lambda-app` from the file the CLI
  writes; functions check its digest.
- Module cycles are broken by names (the steps function, `<deployment>-runner-job`), so the aws platform takes one
  ECS executor; target and plan roles live at `/seifert/<deployment>/` and the platform refuses others.
- ECS needs a margin of at least 240 s (exit grace 60, `stopTimeout` 120, Finalize 60).
- Authentication settings on aws are rendered by Terraform: literals, `variable()`, `signerPublicJwks()`.
- `executor-local` replaces the planned `executor-local-docker` name (two modes); the subprocess mode is what makes a
  daemon-free and a docker-free end-to-end run possible. The standalone source is an S3-compatible archive server
  reached by `source-s3`'s code (`source-local-archives`), not a new source kind: the Source port, pinning and the
  runner's fetch stay the real ones, and the aws platform refuses the selection. Remote state in standalone is an
  http backend the process serves, since the runner refuses local state.
- `static-site` is not needed (kept until S10); `verified-access` moves to S10; the audit export to S7.
- Egress: the security group can narrow by CIDR and prefix list only; host names need a proxy or a firewall (Later).

Dependencies: none new. `esbuild` 0.28.2 (already in the workspace for the runner bundle) is now also a dependency of
`packages/cli` (deployment loading, Lambda bundles) and a dev dependency of the standalone platform's e2e test; ZIPs
come from a small writer over `node:zlib`, not a library.

Verified:

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build` exit 0; `pnpm test` twice: 69 files
  (67 passed, 2 skipped), 861 tests passed, 29 skipped, both runs (S6b ended at 818 passed).
- Opt-in: `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone` passes (the real runner bundle as a child
  process, terraform 1.15.8, a `terraform_data` stack pulled from the archive server: plan ARMED, apply SUCCEEDED,
  the plan job SUCCEEDED, lease released, queue empty, the state's output in the http backend, about 0.8 s);
  `SEIFERT_TEST_TERRAFORM=1` runner test passes.
- Terraform 1.15.8, hashicorp/aws 6.75.0 (plugin cache under `.agents-workspace/tmp`): `terraform fmt -check
  -recursive infra` clean; `terraform test` lambda-app 4/4, api-gateway 2/2, step-functions 3/3, ecs-runner 6/6,
  target-roles 3/3, kms-vault 5/5, s3 6/6, s3-source 1/1, dynamodb 3/3, kms-signing-key 6/6, private-network 7/7,
  alb-lambda-target 15/15, static-site 24/24; `terraform validate` github-app-secret. The root generated by `seifert
  infra generate --vendor` from `deployments/aws-example` passes `terraform validate`, and a throwaway mock-provider
  `terraform test` of it (`command = apply`, not committed) passes, so the definition, the environments and their
  4 KB preconditions evaluate.
- Terraform release: `terraform_1.15.8_SHA256SUMS` and its `.sig` from releases.hashicorp.com, HashiCorp's key from
  https://www.hashicorp.com/.well-known/pgp-key.txt (fingerprint C874 011F 0AB4 0511 0D02 1055 3436 5D94 72D7 468F,
  matching the one HashiCorp publishes); `gpg --verify`: good signature by subkey 374E C75B 4859 1360 4A83 1CC7 C820
  C6D5 CD27 AB87 (the key is not certified in a web of trust: trust is the HTTPS fetch and the fingerprint). Base
  images pinned to their index digests (`docker buildx imagetools inspect`).
- Image: `seifert build --lock-providers terraform` locked aws 6.75.0, random, time, tls for linux_amd64 and
  linux_arm64; `docker build` succeeded (arm64; terraform checksum `OK`, every provider set initialized
  `-lockfile=readonly` against the mirror; image 259 MB, manifest list
  sha256:76e19ef627a416421c57b5c5a31f76e0fe79624311ebf838f22ae370e8b0f656, local build, not pushed). Run with
  `--read-only --tmpfs /tmp --cap-drop ALL`: without settings it refuses to start (exit 2); with the local backend
  and the state directory mounted it opens the SQLite store and refuses an unknown job; there is no `/bin/sh`.
  (The gcloud credential helper in `~/.docker/config.json` needed a temporary `DOCKER_CONFIG` without it.)

Not verified (no cloud): everything AWS-side listed in TODO.md (Step Functions with real ECS, the trust and key
policies, Fargate, Lambda, the HTTP API, cross-account STS with `aws:RequestTag` equal to `aws:PrincipalTag`); the
amd64 image; the docker-mode executor end to end (the standalone services listen on loopback only).

Found wrong or underspecified in ARCHITECTURE.md:

- "Nothing imports from a platform": the CLI does (CLAUDE.md says so); the line now matches.
- A generic deployed runtime does not fit adapters whose runtime config differs from their selection config.
- The module graph forbids the platform/orchestrator and vault/runner references the design implied; names fix it.
- `issuers` "as environment values" cannot carry runtime `env()` references when Terraform renders them.
- The job role's assumption of registry roles had no source of ARNs in the generated root; a path convention does.
- `executor-local-docker` alone cannot give a daemon-free end-to-end run, and a containerized runner cannot reach a
  loopback-only standalone server.

## 2026-12-25 — S7: approvals, the gate, notifiers, the audit export, required job tags

Built (commits e66363a to the docs commit after 3c2dfdb):

- `core/approval-policy.ts` (the policy schema, strict, path-named issues) and `core/approvals.ts` (the pure
  evaluator `evaluateApproval`, `decisionIssues`, `carriedApprovals`, `planTier`); the registry parses policies and
  checks that `requireObligation` of providers and provisioner exceptions names an obligation of the policy.
- The gate (`core/workflow.ts`): Gate, GateWait (task token stored on the job, self-resume when a decision was
  missed), Notify (an `outbox` in the workflow state); `Scheduler.updateGate`, `recordDecision`, `advance` with a
  `from` status, `carryOverFrom`, the apply-time re-evaluation (`plan-not-approved`); the state machine's GateWait
  (`lambda:invoke.waitForTaskToken`) and Notify states; the in-process engine's equivalents; the runner fingerprints
  the policy's scopes and reports each obligation's changed addresses.
- API: `GET /v1/plans/{planId}/approval`, `POST /v1/plans/{planId}/decisions`; job views show `gate`, `tags` and
  `carryOverFrom`; the S6b refusal of policies is gone. CLI: `approval`, `approve`, `reject`, `withdraw`,
  `--carry-over-from`, `--tag`.
- The Notifier port and contract (`testing/notifier-contract.ts`, `MemoryNotifier`); adapters
  `notifier-eventbridge` (PutEvents over fetch and SigV4; module `eventbridge-notifier`) and `notifier-github-pr`
  (commit statuses; `github-app-secret` gains `secret_suffix` and a `publish` policy); the standalone platform's
  `notifier-local-events`.
- The audit export: port kind `audit` (`AuditArchive`, contract and `MemoryAuditArchive`), `AuditExporter` (core),
  adapter `audit-s3`, module `audit-export` (Object Lock); rows `audit` `export` and `orchestrator` `signal` for
  `steps`. The aws platform composes the notifier and the archive; the example deployment uses both and its
  `prod-network` stack has a policy.
- Required job tags: request `tags`, `jobTagIssues` at submission and in the runner before `init`.

Defaults applied for the open questions (to confirm; recorded in ARCHITECTURE.md "Open questions"):

- Approvals through the API and the CLI only (the dashboard is S10); GitHub and EventBridge are outbound only.
- An AI counts only where an `ai` or `any` count names its `canonicalId` in `reviewers`, never alone for a
  destructive plan; managed reviewers by name are refused until S11.
- The requester for separation of duties is the submitting token's `canonicalId`; commit and PR authors are not
  considered (TODO(Later)).
- No checked-in obligation files.

Decisions where ARCHITECTURE.md was silent (recorded in "The gate (S7)" and the sections they touch):

- `workload` principals never count (like `unknown`).
- Tiers are part of the policy (default `standard` / `destructive`); "destructive" is also any delete or replace and an
  unreadable summary, so renaming tiers cannot switch off the human rule.
- Obligation `grants` are claim conditions (with an optional `issuer`) on top of the `plan:approve` scope from the
  approver's own source, so one issuer's claims cannot satisfy a rule meant for another.
- `exclusive` lives on an obligation's `require`; `rejectPolicy: count` records a rejection that simply does not
  count; rejections are honoured from eligible principals at any stage.
- An obligation the plan reports nothing about applies (fail-closed); a required obligation unknown to the policy
  fails the plan (`approval-blocked`).
- Stage opening times are recorded on the job (`gate`), since they cannot be derived once decisions are withdrawn.
- One GateWait serves every stage, with the evaluator's `wakeAt` (at most 6 hours) as its timeout; the API resumes
  it on every decision, and GateWait resumes itself if a decision landed before its token was stored.
- Withdrawals and decisions need AWAITING_APPROVAL: withdrawal ends when the plan is armed (the architecture says
  "until the apply starts"); an armed plan is re-evaluated at apply submission (TTL).
- Carry-over sources are explicit (`carryOverFrom` on a plan or auto job; `replanOnStale` would set it, and is
  refused when `true` until a later slice); links are new decision records with `carriedFrom`, bound to the new
  plan's hash and fingerprints and keeping the original time for `approvalTtl`.
- Notifications travel in the workflow state (`outbox`) through a Notify step with retries, not a store outbox; IDs
  are deterministic, so a redelivery is recognisable. The GitHub notifier posts commit statuses (no PR number is
  known to Seifert), with a separate App limited to `statuses: write`.
- The audit export keys objects by the store keys, writes with `If-None-Match: *`, keeps its cursor on the stack
  state, and runs after Finalize and the gate (best effort; the cursor catches up).
- Required job tags: keys a request must set (`tags`), checked at submission and by the runner.
- The standalone platform's notifier writes JSON lines to its state directory; it has no audit archive.

Dependencies: none new. Property tests use a seeded mulberry32 in the test file rather than a property-testing
library.

Verified:

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build` exit 0; `pnpm test` twice: 74 files
  (72 passed, 2 skipped), 908 tests passed, 29 skipped, both runs (S6c ended at 861 passed).
- `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone`: 4 of 4 (the real runner bundle, terraform
  1.15.8): the `approval: none` stack as before, then the gated stack: AWAITING_APPROVAL, the requester's approval
  403 (separation of duties), another principal's 201, ARMED, apply SUCCEEDED, the state's output in the http
  backend; about 1.6 s. The daemon-free variant runs in plain `pnpm test` and checks the events file.
- Terraform 1.15.8, hashicorp/aws 6.75.0 (plugin cache under `.agents-workspace/tmp`): `terraform test`
  eventbridge-notifier 2/2, audit-export 3/3, step-functions 3/3; `terraform validate` github-app-secret;
  `terraform fmt -check -recursive infra` clean. The example's root regenerated with `seifert infra generate
  --vendor` (now with the notifier and audit modules) passes `terraform validate`.

Not verified (no cloud; listed in TODO.md): GateWait's `waitForTaskToken` with JSONata `TimeoutSeconds` and the
Notify catch's `$sift`; `SendTaskSuccess` from steps; EventBridge `PutEvents` under the `events:source` condition;
S3 conditional writes with a checksum on an Object Lock bucket; GitHub's commit status API with a
`statuses: write` installation token.

Found wrong or underspecified in ARCHITECTURE.md:

- "Withdrawal is possible until the apply starts" conflicts with the plan job's state machine (ARMED has no way back
  to AWAITING_APPROVAL and the plan's workflow has ended); withdrawal ends at arming for now.
- "The gate is a loop over stages, each a `waitForTaskToken` state with the stage timeout" needs the stage opening
  times, `minWait`, `acceptEarly`, TTL expiry and the gate's own timeout in one wake-up time; one wait state with the
  evaluator's next deadline does that.
- Where tiers are defined, and what "destructive" means, was not said; nor which earlier plan carry-over takes
  approvals from, nor where per-obligation scope matches come from (the runner reports them now).
- Obligation `grants` without an issuer would let any trusted issuer's claims satisfy them; the approver's own
  `plan:approve` grant is required too.
- "The decision records gain a link to the new plan" contradicts "append-only": links are new records (as the S4
  entry noted).
- The `Notifier` port was listed but no deployment slot could hold two notifiers; the slot holds one.

## 2026-12-25 — S7 defaults confirmed

The user confirmed the S7 defaults and decisions: API and CLI as the only approval channel, AI approvals only when
named and never alone for a destructive plan, separation of duties by the submitting token's `canonicalId`, no
checked-in obligations, `workload` principals never counting, withdrawal until arming, the strict reading of
"destructive", and explicit carry-over. Recorded in ARCHITECTURE.md "Decided (2026-12-25 ...)".

## 2026-12-25 — S8: approver-supplied credentials

Step 0, the multi-slot verification (done first; S8 continued because (a), (b) and (c) held):

- Harness `scripts/verify-imds-slots.mjs` (commit d0492f5): local fake IMDSv2 servers per slot (each with its own
  fake `ASIA...` keys), a decoy container-credentials endpoint and a fake STS reached through the provider's
  `endpoints { sts }`; `terraform plan` of roots with provider aliases and `data "aws_caller_identity"`, Terraform's
  environment built from nothing as the runner does. Which credentials an alias used is read from the SigV4 access
  key IDs in the fake STS's log. No cloud account.
- Command: `node scripts/verify-imds-slots.mjs .agents-workspace/tmp/tf/plugin-cache /opt/homebrew/bin/terraform`
  (hashicorp/aws 6.75.0 from the S6a plugin cache, used as a filesystem mirror; Terraform 1.15.8 darwin_arm64).
  9 of 9, exit 0, run three times:
  - (a) `profile = "seifert-slot-a"` / `"seifert-slot-b"` aliases and the default provider (`AWS_PROFILE` =
    `seifert-slot-a`): exit 0, accounts 111111111111, 222222222222, 111111111111; STS saw exactly the two slots' keys;
    the container decoy was never contacted.
  - (b) an alias naming a profile missing from the file: exit 1, `failed to get shared config profile,
    seifert-slot-c`, no STS request; the same for `AWS_PROFILE` naming a missing profile.
  - (c) `skip_metadata_api_check = true` on an alias: exit 1, `No valid credential sources found`, no request to any
    endpoint.
  - (d) controls: with the container variables set, the decoy's keys are used even for a profile with an endpoint;
    a shared credentials file holding the profile's static keys wins as well; `AWS_EC2_METADATA_DISABLED=true`
    disables the endpoints (exit 1). So the runner sets none of them for slots, and the credentials file stays
    `/dev/null`.
  - (e) the provider argument `ec2_metadata_service_endpoint` works without a profile and overrides a profile's
    endpoint when both are set. Not used; assessed as no new exposure (configuration can name any slot's profile, or
    give a provider its own keys, anyway).
- Found on the way: go-plugin's unix socket lives in `TMPDIR`; with a long `TMPDIR` the provider failed to start at
  random (`bind: invalid argument`, the socket path's random suffix varies in length). Socket paths are capped at
  104 bytes on macOS and 108 on Linux. The runner's job directory carried the job ID (up to 128 characters), so it
  now uses `<work root>/j-XXXXXX/scratch/t`.
- Repeated through the runner's own code: `SEIFERT_TEST_AWS_PROVIDER=$PWD/.agents-workspace/tmp/tf/plugin-cache
  npx vitest run packages/runner/src/real-provider.test.ts` (1 of 1): `runPlanJob` of a two-slot stack, the
  runner's IMDS endpoints, config file and environment, the real provider: STS saw both slots' keys, the plan JSON
  shows the three accounts, no served value in the log or plan JSON. The first attempt tripped the scanner because
  my fake STS put the access key into the ARN it returned: the redaction works on what the provider reports.

Built (commits 779e67c, 561af4d, a686d13, b6e4976 and the docs commit after them):

- `core/credential-slots.ts`: principal bindings (`identity-center`, `mapping`), caller ARN parsing,
  `lentCredentialsSchema`, `credentialsContext`, `supplierIssues`, `expiryIssue`, `slotsStatus`, the margin, the
  `CredentialVerifier` port, `sourceIdentityFor`; the registry's `credentialSlotSchema` (several slots) and
  `credentials.timeout`; `CredentialRecord` and `JobRecord.credentials`; the scheduler's `supplyCredentials`, the
  apply's credential check, the lease wait's deadline and the timeout clip, deletions; the gate's
  `AWAITING_CREDENTIALS` and armed waits, GateWait in those states; BeforeRun's `run.credentials`.
- `http`: `POST /v1/plans/{planId}/credentials`, the approval view's `credentials`, the job view's `credentials`;
  the refusal of applies with slots is gone.
- `aws-signing/sts.ts` (Seifert's own, Web-standard): `assumeRole`, `callerIdentity`, `stsVerifier`; the runner's
  `aws-session.ts` uses it. The platforms wrap it as the API's verifier (aws: STS; standalone: `sts.endpoint`).
- CLI: `approve --with-credentials`, `lend`, `aws-credentials.ts` (env, Identity Center cache, `credential_process`).
- Runner: `imds-endpoint.ts`, slot environments, per-slot identity checks, decryption and assume mode sessions.
- HCL: `target-roles` slot roles, `kms-vault` policies; the aws platform's slot role checks; the example's
  `prod-network` stack has an assume mode slot.

Decisions where ARCHITECTURE.md was silent (recorded in "Credential slots (S8)" and the sections they touch; the
ones marked * need the user's confirmation):

- * The vault context binds lent credentials to the plan job's ID; the runner's job role decrypts them through its
  `seifert:plan` tag for `purpose` `credentials` only (two key-policy deny statements).
- * `suppliedBy` means eligibility for one of its obligations (grants, actor, separation of duties), not an approval
  decision; with `approval: none` it is refused and any principal with `credentials:supply` and the slot's actor
  supplies. `credentials:supply` is a grant of its own.
- * `principalBinding` is required; `identity-center` maps the session name to `email:<name>` by default, or to
  `<prefix><name>`, optionally limited to permission sets; `mapping` lists exact ARNs. Root credentials never bind.
  Whether Identity Center is the approvers' source remains open (ARCHITECTURE.md "Open questions").
- * An assume mode slot with a stack `maxTimeout` over 1 hour is refused at `credentials.slots.<i>.mode`.
- * Only temporary credentials are lent; the expiry is the supplier's statement, at most 36 h away.
- `minRemaining` 30m by default (at least 10m); the deadline is the first `expiresAt - minRemaining`; the apply's
  hard deadline stays 5 minutes before the earliest expiry; `credentials.timeout` 24h by default from approval.
- * One apply per lending: any end of an apply phase deletes the plan's records; an armed plan takes no new
  credentials (renewal is Later) and ends `CREDENTIALS_EXPIRED` at the deadline.
- Slots get read-only sessions in plans (`planRoleArn`, required for another account, else `planAccess`); the
  default provider is the first slot; with slots the target role serves only the force-unlock job.
- A stack without slots keeps the container endpoint (unchanged, verified since S3).
- Slot roles live at `/seifert-slots/<deployment>/`, off the job role's path, and deny every Seifert role.
- The STS client moved into `aws-signing` (shared by the runner and the platforms' verifiers).
- Dashboard drop codes are not built (`TODO(S10)`): cheap enough on the API side, but their issuance belongs to the
  dashboard and nothing would create one before S10.

Dependencies: none new. `@moriyoshi/seifert-aws-signing` became a workspace dependency of the standalone platform.

Verified:

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build` exit 0; `pnpm test` twice: 79 files
  (76 passed, 3 skipped), 939 tests passed, 30 skipped, both runs (S7 ended at 908 passed).
- `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone`: 5 of 5, about 3 s: the S7 stacks, then a stack
  with one direct mode slot: AWAITING_CREDENTIALS, the requester's supply 403, the approver's validated against a
  local fake STS (201), ARMED with the slot's expiry, the real runner's apply serves the decrypted slot on its
  loopback IMDS endpoint (progress `credentials`), SUCCEEDED, the slot empty again, nothing secret in the runner's
  output. The daemon-free variant runs in plain `pnpm test`.
- `SEIFERT_TEST_TERRAFORM=1` real-terraform test passes; the opt-in real-provider test passes (above).
- Terraform 1.15.8, hashicorp/aws 6.75.0 (plugin cache under `.agents-workspace/tmp`): `terraform test`
  target-roles 5/5, kms-vault 5/5; `terraform fmt -check -recursive infra` clean; the example root regenerated with
  `seifert infra generate --vendor` passes `terraform validate` (the api function's environment has
  `SEIFERT_VAULT_KEY_ID`).

Not verified (no cloud; in TODO.md): real STS with Identity Center sessions (tags, `SourceIdentity`, the ARN
layout), the KMS key policy's deny pair and `${aws:PrincipalTag/seifert:plan}`, the slot role trust, the Identity
Center portal's `GetRoleCredentials`; the runner image with slots; Linux socket paths (only macOS was exercised).

Found wrong or underspecified in ARCHITECTURE.md:

- The runner's environment always set `AWS_EC2_METADATA_DISABLED=true` and `AWS_CONFIG_FILE=/dev/null`, which the
  slot design cannot have: verified that the variable disables the slot endpoints.
- "The vault encrypts under `{jobId, planId, slot, principal}`" with a `jobId` that does not exist when credentials
  are lent; and the key policy's single jobId condition could not let the apply's runner decrypt them.
- Slots in other accounts need read access for plans; nothing said which role a plan's slot profile serves.
- The trial `AssumeRole` must use the runner's parameters (tags, `SourceIdentity`), so the approver's own policy must
  allow `sts:TagSession` and `sts:SetSourceIdentity` on the slot role; and the slot role must keep Seifert's roles
  out explicitly.
- `suppliedBy`'s meaning (an approval or eligibility), what `actor` allows, and how long a plan waits for credentials
  were open; so were renewal and what "completion" deletes (decided: any end of the apply phase).
- go-plugin's socket path limit makes the runner's scratch path length a correctness constraint.

## 2026-12-25 — S8 decisions confirmed

The user confirmed the S8 decisions (plan-job vault binding, `suppliedBy` as eligibility, no default principal
binding, refusing `assume` slots on stacks over 1 hour, temporary credentials only up to 36 hours, one apply per
lending). Whether approvers obtain credentials through IAM Identity Center stays open; both bindings exist.

## 2026-12-25 — S9: the Lambda executor, several executors, base credential exposure; CodeBuild stopped

Built (commits 7007bf9 to the docs commit after 3342596):

- Store port: a runner's phase claim (`RunnerJournal.started`, `RUN#<jobId>` / `START#<phase>`, written once) and
  stop requests (`Store.requestRunnerStop`, `STOP#<phase>`, the first kept), optional `starts` and `stops` in
  `RunnerRecords`; in the memory, SQLite (two additive tables, no schema bump) and DynamoDB stores; a contract case.
- Runner (`lambda.ts`, `main.ts`): Lambda mode when `AWS_LAMBDA_RUNTIME_API` is set: the base credentials handed
  over to a re-executed image (`process.execve`, a 0600 file unlinked at once), the fail-closed `/proc/<pid>/environ`
  check, the runtime API loop (`runnerInvocationSchema` payloads, invocation and init errors), the phase claim, stop
  request polling (at once, then every 10 s) and a graceful stop before Lambda's deadline; the work root cleared
  around each invocation. ECS and local runs are unchanged.
- `executor-lambda`: `invokePayload` and `statesInvokeArguments` (one payload for the adapter and the state
  machine), `start` as an asynchronous Invoke over fetch and SigV4, `find` / `status` / `cancel` over the runner's
  records, the selection (ECR image by digest, memory, `/tmp` 1024 to 10240 MiB, `maxTimeoutSec` at most 840), the
  `lambda-runner` module with `terraform test`; the executor contract passes (exit codes optional in the contract,
  Lambda has none).
- Several executors: the shared job role (`runner-job-role`, called by `lambda-app`; `ecs-runner` gives up its job
  role and exports `base_role_arn`), `lambda:invoke` in the state machine, the aws platform composing one ECS and one
  Lambda executor (runtime included), per-executor margin checks; the example has `ecs` and `small` (Lambda,
  `shared-dns` at 14m).
- Harnesses: `scripts/verify-runner-environ.mjs`, `scripts/verify-lambda-runtime.mjs` (both in the runner image),
  `scripts/verify-container-endpoint.mjs` (the real provider).

CodeBuild (stopped, needs the user's decision): CodeBuild runs buildspec commands with a shell (`env.shell`: `bash` or
`/bin/sh` on Linux, https://docs.aws.amazon.com/codebuild/latest/userguide/build-spec-ref.html) and "The Bourne shell
(sh) must exist in build images ... CodeBuild needs sh to run build commands and scripts"
(https://docs.aws.amazon.com/codebuild/latest/userguide/troubleshooting.html#troubleshooting-sh-build-images). The
runner image has none by design (local-exec defense), so no shell was added and `executor-codebuild` and
`codebuild-runner` were not built. Options are in ARCHITECTURE.md "The CodeBuild executor (S9)". `StopBuild`'s
documentation (https://docs.aws.amazon.com/codebuild/latest/APIReference/API_StopBuild.html) says only "Attempts to
stop running a build": no signal or grace is documented, so no `minBackstopMarginSec` could be derived.

Base credential exposure (fake credentials only, no cloud):

- `node scripts/verify-runner-environ.mjs seifert-runner:s9` (the runner image, uid 65532, read-only root, no
  network), 4 of 4 as expected: a plan's planned outputs carry the fake `AWS_ACCESS_KEY_ID`,
  `AWS_SECRET_ACCESS_KEY` and `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` read from `/proc/<ppid>/environ`,
  `/proc/1/environ` and `fileset("/proc", "*/environ")` when the parent keeps them (with and without `--init`);
  after the `execve` handover none, unless an init process (PID 1) kept them. (`terraform apply` refuses such reads,
  "function returned an inconsistent result"; plans are what matter.)
- `node scripts/verify-lambda-runtime.mjs seifert-runner:s9`, 2 of 2: with an init that keeps no credentials, the
  runner hands over, passes the check, takes the invocation and posts an invocation error (no AWS reachable); while
  it waits for the next, no `/proc/<pid>/environ` holds the values. With PID 1 holding them the runner posts the init
  error `Runtime.CredentialsExposed` and takes no invocation.
- The real Lambda Runtime Interface Emulator (`/usr/local/bin/aws-lambda-rie` copied out of
  `public.ecr.aws/lambda/nodejs:22`, image id sha256:18cfc842..., not added to the repo; run with the runner image,
  the current bundle mounted): RIE passes the credentials and its own environ (PID 1) is readable and holds them, so
  the runner refuses: `{"errorType":"Runtime.CredentialsExposed"}` to the invoke. RIE also sets
  `AWS_LAMBDA_METADATA_API` and `AWS_LAMBDA_METADATA_TOKEN`: the metadata endpoint serves the AZ ID only
  (https://docs.aws.amazon.com/lambda/latest/dg/configuration-metadata-endpoint.html). Whether real Lambda's init
  keeps them readable is not known (no account); the runtime check decides there.
- `node scripts/verify-container-endpoint.mjs .agents-workspace/tmp/tf/plugin-cache /opt/homebrew/bin/terraform`
  (hashicorp/aws 6.75.0, Terraform 1.15.8), 7 of 7, exit 0: a decoy agent serving credentials at exactly its
  relative URI was never used. The `ec2_metadata_service_endpoint` argument and profile key (in a stack-supplied
  `shared_config_files`) drop the path: the agent saw only `PUT /latest/api/token` and `GET
  /latest/meta-data/iam/security-credentials/` ("No valid credential sources found"); `credential_source =
  EcsContainer` failed without container variables ("neither AWS_CONTAINER_CREDENTIALS_RELATIVE_URI or ..._FULL_URI
  was set") or, without slots, used the runner's own loopback endpoint.
- Finding for ECS (shipped in S6, needs the user's decision, in TODO.md): the relative URI is readable by
  configuration (runner and init environ), and a stack allowed `http` or `external` (each needs a security
  obligation) could fetch the task role's credentials, which may assume the job role with any job's tags.

Decisions where ARCHITECTURE.md was silent (recorded there; * to confirm):

- * One job role shared by the executors, owned by the platform's module through `runner-job-role` (its name, the
  vault's key policies and the target roles unchanged), trusting each executor's `base_role_arn`.
- * At most one executor per adapter (module resource names); Lambda jobs at most 840 s (900 less the exit grace).
- * The Lambda runner refuses to run when any readable environ holds its base credentials, with no fallback.
- The state machine invokes Lambda synchronously (`RequestResponse`), without Retry; the adapter's own `start` is
  asynchronous (in-process engines only).
- Lambda cancel is a stop request in the store, polled by the runner; `find` and `status` read the runner's claim
  and report (no exit code); `minBackstopMarginSec` 240 s for Lambda.
- The Lambda descriptor has no env binding (`SEIFERT_EXECUTORS` carries its settings): the `steps` function's 4 KB
  environment fits two executors, not three of that size.
- A failed handover is reported as an init error (`Runtime.HandOverFailed`).

Dependencies: none new. `@moriyoshi/seifert-executor-lambda` is a new workspace package (a dependency of the aws
platform and the example). The RIE binary was used from a pulled AWS image and is not in the repository.

Verified:

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build` exit 0; `pnpm test` twice: 81 files
  (78 passed, 3 skipped), 965 tests passed, 31 skipped, both runs (S8 ended at 939 passed).
- `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone` 5 of 5; `SEIFERT_TEST_TERRAFORM=1` real-terraform
  1 of 1; the opt-in real-provider test 1 of 1.
- Terraform 1.15.8, hashicorp/aws 6.75.0 (plugin cache under `.agents-workspace/tmp`), on a copy of
  `infra/modules/aws`: `terraform test` lambda-runner 7/7, runner-job-role 2/2, ecs-runner 6/6, lambda-app 5/5 and
  the other suites as before; `terraform fmt -check -recursive infra` clean. The example root regenerated with
  `seifert infra generate --vendor` (both executors) passes `terraform validate`, and a throwaway mock-provider
  `terraform test` of it (`command = apply`, placeholder ZIPs, not committed) passes.
- Image: `seifert build --lock-providers terraform` and `docker build` succeeded (arm64, terraform checksum OK, the
  provider sets initialized against the mirror; manifest list
  sha256:80d60f89d408835abf57221b86a7c18334e337de0483fc460d01a20b3ac5a3b9, local, not pushed). Container mode
  still refuses to start without settings (exit 2); there is no `/bin/sh`.
- A flaky "Unrecognized remote plugin message" from the provider once after the plugin cache file was rewritten
  (macOS scanning the new 769 MB binary); it passed on retry.

Not verified (no cloud; in TODO.md): real Lambda's process tree and environ readability, a container image function
running the runner (`execve` included), `lambda:invoke` with JSONata from Step Functions and its error names, the
Invoke request ID matching the runtime's, the shared job role's trust with two base roles, Lambda's VPC attachment
with the inline ENI policy, Lambda setting the ECR repository policy; the amd64 image; anything of CodeBuild.

Found wrong or underspecified in ARCHITECTURE.md:

- "The runner is one container image used by all three executors (... a CodeBuild custom image)" cannot hold:
  CodeBuild needs a shell in the image, and the image's lack of one is a defense the provisioner rules rely on.
- "Terraform cannot reach the base credentials" was argued from Terraform's environment only; `file()` reads other
  processes' `/proc/<pid>/environ`. On Lambda that is the credentials themselves (now handed over and checked); on
  ECS the relative URI (open, above).
- The Lambda row's 15 minutes does not leave the exit grace: 14 minutes (840 s) is the most a job can have.
- `Executor.cancel` "must lead to the runner's graceful-stop path" had no mechanism for an executor without a stop
  API; and `status`/`find` assumed a backend view of runs, which Lambda has not.
- The job role's fixed name and its trust in one task role tied the platform to one executor; nothing said which
  module owns a role several executors share.

## 2026-12-25 — S9 follow-up: http and external refused, the ECS credential handover, CodeBuild dropped

Decided by the user (2026-12-25) and built:

- **`http` and `external` refused on every stack**, no obligation can allow them (`external` runs any program in the
  image during plan, the runner's `node` included; `http` sends headers, so either could call the runner's loopback
  credentials endpoint with the token Terraform can read from its own environment, or the ECS task role's endpoint).
  `local` stays obligation-gated. The rule is by namespace and type on any host (`hashicorp`, `opentofu`, the legacy
  `-`; types `http`, `external`: `isDeniedProvider`), so `registry.opentofu.org/hashicorp/http` or a private
  registry's copy under the same names is refused too. Checked at registry validation
  (`stacks.<name>.providers.allow.<i>.source`), in `seifert build`'s mirror sets (the deployment defaults plus every
  stack), and in the runner (a job record's allow-list naming one, and the lock file, `init`'s selections and the
  plan's providers, checked against the deny rule before the allow-list). The same capability under another
  namespace cannot be enumerated; the allow-list is exact-source, so only a stack naming it by full source could add
  one. There is no deployment-level allow-list setting: the "deployment-wide" list is `DEFAULT_PROVIDER_ALLOW_LIST`,
  which holds neither.
- **ECS hands its base credentials over as Lambda does.** `packages/runner/src/handover.ts` is the one
  implementation (moved out of `lambda.ts`): the credential variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `AWS_SESSION_TOKEN`, `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `..._FULL_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN`)
  go to a 0600 file (`{ handed, dropped }`), the metadata variables (`ECS_CONTAINER_METADATA_URI`, `..._V4`,
  `ECS_AGENT_URI`) are removed and handed over only for the check, the process re-executes itself, the file is read
  and unlinked, and the runner refuses to start (exit 2 on ECS, an init error on Lambda) while any readable
  `/proc/<pid>/environ` holds one of the values. Token file variables (`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`,
  `AWS_WEB_IDENTITY_TOKEN_FILE`) are refused. A container hands over when any credential or metadata variable is
  set (ECS; `executor-local` builds its environment from nothing, so it never does); Lambda always does. The handed
  variables are the base session's environment, in memory only: the container credentials provider fetches the URI
  again whenever its cached task role credentials near expiry, and the job session is re-assumed from it before each
  hour (unit-tested: two refreshes, two requests to the same URI and token; the relative URI goes to
  `169.254.170.2`).
- **`ecs-runner`: `initProcessEnabled = false`** (and its `terraform test` asserts it and no `pid_mode`): an init
  (docker-init) is PID 1 with the container's environment. The runner is PID 1. Its SIGTERM and SIGINT handlers are
  now `process.on` (they were `once`: removing the last listener restores the default action, which PID 1 ignores),
  so `StopTask`'s SIGTERM takes the graceful-stop path; the kernel delivers to a namespace's init only signals it
  handles (`pid_namespaces(7)`). Before the handlers are installed (the first image and the re-exec, milliseconds)
  a SIGTERM is ignored, so ECS's SIGKILL after `stopTimeout` is the stop then.
- **CodeBuild dropped**, not deferred: `UNSUPPORTED_EXECUTORS` in `core/executor.ts` gives the reason ("CodeBuild is
  not supported: it runs build commands with a shell in the build image, and the runner image has no shell"), used
  by the aws platform and `orchestrator-sfn` at `executors.<key>`.
- **Recorded as confirmed in ARCHITECTURE.md**: one job role shared by every executor, owned by `runner-job-role`;
  at most one executor per adapter per deployment; Lambda jobs capped at 840 s; the Lambda runner refusing to run,
  with no fallback, when its credentials stay readable.

**Finding (needs the user's decision): Node as PID 1 cannot reap re-parented orphans.** The brief asked for the runner
as PID 1 reaping orphans. libuv's SIGCHLD handling waits by PID for the children it spawned only
(`waitpid(process->pid, ..., WNOHANG)` per process handle), Node 22 has no `waitpid(-1)`, `prctl` or FFI, and Node
resets signal dispositions at start, so `SIGCHLD` cannot be left ignored for the kernel to auto-reap. Observed in the
runner image (Node 22.22.0, libuv 1.51.0): a grandchild whose parent exited first is re-parented to PID 1 and stays a
zombie (`Z`, ppid 1), both with a test script as PID 1 and with the runner itself (scenario `orphan` below). In a job,
an orphan appears when Terraform dies before its plugins (the hard stop's SIGKILL to the group, a crash) or when
something escapes Terraform's process group; a zombie holds only a PID entry, and each ECS task runs one job and ends
with it, which clears them. Not built, for the user: accept that; or exec `tini` (Debian's static `tini-static`,
which is what docker-init is) after the handover with the scrubbed environment, so a real reaper is PID 1 and runs
the runner as its child (adds a binary to the image); or a native `waitpid(-1)` addon (a compiler in the image
build). Killing the group's other members before Terraform at the hard stop (so Terraform reaps its plugins) would
narrow the common case but not close it.

Verified (fake values only, no cloud):

- `node scripts/verify-ecs-handover.mjs seifert-runner:s9f` (new; two containers of the runner image, read-only root,
  /tmp tmpfs, no capabilities, uid 65532, a shared loopback only), 3 of 3, exit 0:
  - `pid1`: the runner (PID 1, `/nodejs/bin/node /opt/seifert/runner.mjs`) handed over, asked the fake agent for
    the base credentials with the handed-over full URI and token (one request); while the agent held it, a
    `docker exec` probe found 1 readable environ besides its own and none holding any value; PID 1's `SigCgt` has
    SIGTERM and SIGINT; then the runner failed at the store (no network, "DynamoDB store request failed", exit 2)
    without printing a value.
  - `init` (`docker run --init`, docker-init as PID 1 as with `initProcessEnabled`): "refusing to start: the base
    credentials are readable in /proc/<pid>/environ of process 1, so Terraform could read them", exit 2, no request.
  - `orphan`: as `pid1`, and a re-parented orphan stays a zombie (ppid 1): the finding above.
- `node scripts/verify-lambda-runtime.mjs seifert-runner:s9f` 2 of 2 and `node scripts/verify-runner-environ.mjs
  seifert-runner:s9f` 4 of 4, as in S9, on the refactored code.
- Image `seifert-runner:s9f` (local, arm64, sha256:f6331ca9cca747546568ed70a0eb3c0e4b6d20e5b1bac8bf82ca956f763e5744):
  the S9 image context (its provider sets locked by `seifert build --lock-providers`, unchanged registry) with the
  current bundle and Dockerfile, `docker build` with a temporary `DOCKER_CONFIG` under `.agents-workspace/tmp`.
- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` all exit 0, twice:
  82 files (79 passed, 3 skipped), 971 tests passed, 31 skipped, both runs (S9 ended at 965).
  `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone` 5 of 5.
- Terraform 1.15.8, hashicorp/aws 6.75.0 (plugin cache under `.agents-workspace/tmp`): `terraform test` ecs-runner
  6/6 on a copy of `infra/modules/aws`; `terraform fmt -check -recursive infra` clean; the example root regenerated
  (`seifert build` then `seifert infra generate --vendor`, both executors) passes `terraform validate`.

Not verified (no AWS; in TODO.md): what real Fargate puts in the environment and whether anything else in the
task's PID namespace holds the URI (the runner refuses otherwise, so the ECS executor would not run), `execve` as PID
1 on Fargate, `StopTask`'s SIGTERM reaching PID 1, refresh over a multi-hour job against the real agent.

Found wrong or underspecified in ARCHITECTURE.md (fixed):

- "The `http` provider is not allowed" contradicted "`local`, `http` and `external` can be added only together with
  a required security obligation".
- The ECS module text said "an init process reaps orphans and forwards signals"; with the handover there is none.
- CodeBuild remained in the context, the components, the ports table, the layering diagram, the timeouts and the
  milestones.

## 2026-12-25 — tini as PID 1 on ECS

The user chose option (b) for orphan reaping: as the ECS container's PID 1, the runner's credential handover
re-executes through the image's static `tini` 0.19.0 instead of itself (`handover.ts`, `INIT_ENV`, `SEIFERT_INIT`),
so tini is PID 1 with the scrubbed environment, reaps re-parented orphans and forwards SIGTERM and SIGINT to the
runner. PID 1 without `SEIFERT_INIT` refuses to start; Lambda is unchanged (never PID 1). The binaries come from the
GitHub release, pinned by SHA-256 in the Dockerfile (amd64 c5b0666b...30ee, arm64 eae1d3aa...48b9) and both detached
signatures were verified with gpg against the maintainer's key 595E 85A6 B1B4 779E A4DA AEC7 0B58 8DFF 0527 A9B7
(fetched from keys.openpgp.org; not certified in a web of trust).

`scripts/verify-ecs-handover.mjs` now checks the runner child's signal mask rather than PID 1's: tini takes signals
with sigtimedwait, so its SigCgt and SigBlk read 0 while it waits (the kernel still delivers them, through
`real_blocked`). A new `stop` scenario checks forwarding end to end with `docker stop`. Result on a local arm64 image
(seifert-runner:tini, sha256:ca41321b...0e29): 4 of 4 (stop, pid1, init, orphan with no zombie);
`verify-lambda-runtime.mjs` still 2 of 2. Not verified on Fargate.

## 2026-12-25 — S10: the dashboard (BFF, SPA, recent sign-in, drop codes, groups, ALB exposure)

Built (commits 8451472 to the docs commit after it):

- BFF (`http/dashboard.ts`): `createApiApp` with `entry: dashboard` mounted under `/api`, so the dashboard runs the
  API's own handlers and schemas; the CSRF rule (403 `csrf-required`), the recent sign-in rule (403
  `reauthentication-required`), strict CSP and security headers on every response, no CORS, the SPA's files only for
  an authenticated principal. New views on both entry points: me, my queue, stacks, stack detail, audit, plan detail
  with the effective policy, masked changes (`core/plan-view.ts`), progress and log cursor polling.
- SPA (`packages/ui`, Vite 8 + React 19, no router/state/CSS library, no React plugin): stacks, stack (lease, queue,
  warnings, plans, read-only configuration, unlock), audit, job (timeline, cursor-polled progress, checks, excluded
  changes, paged log, cancel), plan (approval matrix, decisions, approve/reject/withdraw bound to the shown hash and
  fingerprints, credential slots with countdowns, drop codes, changes by module or obligation, effective policy), my
  queue. View-model tests without a DOM; an asset budget (512 KiB) that fails the build.
- Recent sign-in: `proxyAuth.recentAuth` (`claims`: `auth_time`, else `iat`, 15 minutes by default; `proxy-session`
  for aws-alb, the ALB's `session_timeout`). Directory resolver port and the static resolver (`proxyAuth.directory`),
  `resolvedClaims` on principals and their snapshots (audit).
- Drop codes: store ops `putDropCode`/`takeDropCode` and `getDropCode` in the memory, SQLite and DynamoDB stores
  (contract case), `Scheduler.issueDropCode`, the supply transaction taking the code, `seifert lend --drop-code`.
- aws platform: `platform.config.dashboard.alb`, `lambda-app`'s `dashboard_alb` calling `alb-lambda-target`
  (adapted: `/api/*`, `seifert-<name>`, `session_timeout`), ALB events in the handler, the dashboard runtime with
  `blob-s3`, the SPA in the dashboard ZIP; `static-site` removed. Standalone: the dashboard on a loopback port and the
  development proxy (`dev` preset, refused on aws). The example deployment has the dashboard behind ALB OIDC.

IAP documentation check (documentation only; recorded in ARCHITECTURE.md "Authentication"):

- ALB, https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html and
  https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/API_AuthenticateOidcActionConfig.html:
  `x-amzn-oidc-data`, ES256, `https://public-keys.auth.elb.<region>.amazonaws.com/<kid>` (GovCloud in S3 buckets,
  China not stated), `signer` the ALB ARN, `exp` in the header, base64url with padding, the payload the IdP's user
  info (no `iat`/`auth_time` stated), `SessionTimeout` 7 days default, `AuthenticationRequestExtraParams` (e.g.
  `prompt=login`). Matches the preset. Consequence: recent sign-in cannot be read from the ALB assertion.
- Verified Access, https://docs.aws.amazon.com/verified-access/latest/ug/user-claims-passing.html:
  `x-amzn-ava-user-context`, ES384, `https://public-keys.prod.verified-access.<region>.amazonaws.com/<kid>`, `signer`
  the instance ARN, `exp` in the header (120 s), `iss` a header field, `aud` inside `additional_user_context`,
  Identity Center claims under `user`. Fixed: `proxyAuth.issuer` and `proxyAuth.audience` are now refused for the
  preset (S2 checked them as top-level claims, which would have refused every real assertion). Signature encoding is
  not documented for either.

Dependencies (exact, each at least two weeks old on 2026-12-25; no install scripts; `allowBuilds` unchanged):

- `react` 19.3.1 and `react-dom` 19.3.1 (2026-10-14): the SPA framework ARCHITECTURE.md names; react-dom brings
  `scheduler` 0.28.
- `vite` 8.4.2 (2026-12-08; 8.4.3 and later are under two weeks): the bundler ARCHITECTURE.md names, also pinned at
  the root so vitest's peer resolves to the same copy (it was 8.4.4 before, transitively; one vite in the tree).
  Brings `rolldown` 1.4.0 (its native binding as an optional dependency, no install script), `lightningcss`, `postcss`.
- `@types/react` 19.3.3 (2026-11-25; 19.3.4 is 11 days old) and `@types/react-dom` 19.3.0 (2026-09-09): types only.
- Not added: `@vitejs/plugin-react` (Babel, only for Fast Refresh), a router, state or CSS libraries, jsdom or
  happy-dom (the tests cover pure view-model code).

Decisions where ARCHITECTURE.md was silent (recorded in "The dashboard (S10)"; * need the user's confirmation):

- * The API applies no recent sign-in rule (Bearer token lifetimes bound it); the dashboard's default is 15 minutes
  from `auth_time`, else `iat`, fail closed; withdraw needs none.
- * ALB OIDC first; `forward-only` for an operator-made Verified Access endpoint; `verified-access` module Later.
- * `recentAuth.source: proxy-session` for the ALB (the ALB session is the bound), used by the example.
- * Drop code redemption carries no Bearer token: the code (192 bits, 10 minutes, one use, stored hashed) and the
  credentials' principal binding authenticate it; it runs the S8 supply path and deletes the code in its transaction.
- Disarm stays Later (no re-check of the plan job at the apply's acquisition, no `checkJob` op); no secondary index;
  the directory resolver only adds values; the SPA shares no code with the server (the layering rule).
- The dashboard function never shares a function and has no URL; HTTP API events reach the api only, ALB events the
  dashboard only.

Verified:

- `pnpm install` (lockfile changed), `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`
  all exit 0; `pnpm test` twice: 86 files (83 passed, 3 skipped), 1000 tests passed, 32 skipped, both runs (S9
  follow-up ended at 971).
- `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone`: 7 of 7, about 4 s; the real runner's e2e now also
  approves the gated stack through the dashboard BFF behind the development proxy (a forged assertion dropped, a
  Bearer token refused, a wrong hash 409), applies it, and reads the real plan JSON through the plan viewer.
- Assets: the largest emitted file is the React chunk, 218,240 bytes (budget 524,288); pages 1 to 7 KB.
- Terraform 1.15.8, hashicorp/aws 6.75.0 (plugin cache under `.agents-workspace/tmp`): `terraform test`
  alb-lambda-target 16/16, lambda-app 7/7 (a copy of `infra/modules/aws`); `terraform fmt -check -recursive infra`
  clean; the example root regenerated (`seifert build`, the dashboard ZIP with `ui/`, then `seifert infra generate
  --vendor`) passes `terraform validate`.

Not verified (no cloud; in TODO.md): a real ALB in front of the function (events, rules, session timeout, response
size), a real Verified Access assertion, the SPA in a browser (no browser test), DynamoDB conditional delete of drop
codes against the emulator (the emulated contract is opt-in and was not run).

Found wrong or underspecified in ARCHITECTURE.md:

- "`auth_time` or `iat` within N minutes" cannot hold behind the ALB: its assertion has neither sign-in time.
- The Verified Access preset (S2) would check `iss` and `aud` where the documentation puts neither.
- Whether drop code redemption needs a token, where N comes from, and whether the API also needs recent sign-in.
- "Withdrawal is possible until the apply starts" needs a plan-job condition the apply path does not have.

## 2026-12-25 — S10 follow-up: the dashboard in a browser, five fixes

The standalone dashboard was clicked through in headless Chrome (its own profile, driven over CDP from a throwaway
script under `.agents-workspace/tmp`): the real runner, `demo` applied, `gated` approved by a dev-proxy user and armed,
`lent` waiting for credentials with a drop code issued, a read-only user refused `gated`, CSRF and Bearer refusals and
the CSP checked from the page. Fixed what it found:

- API answers had no `Cache-Control` (only the drop code had `no-store`): plans, logs and audit could stay in a
  browser's disk cache. `createApiApp` now defaults every answer to `no-store`.
- "Credential slots I can fill" listed a slot whose principal binding can never map a caller to the viewer (a
  `mapping` without the viewer's canonical ID, or an Identity Center binding outside the viewer's namespace).
  `supplierIssues` now refuses such a principal (`bindingAdmits`), so the queue, drop code issuance and lending all
  refuse before any credentials; `boundPrincipal` still decides on the caller ARN.
- "Withdraw my approval" showed without a standing approval: it shows, and a withdrawal names, only obligations the
  viewer approved (`withdrawableObligations`, the viewer from `/me`).
- The plan heading kept the status it loaded with: it now reads the polled approval view's job status, and a decision
  reloads both views and looks again 2 s later (arming is asynchronous).
- A favicon request 404'd on every load: the shell declares an empty `data:` icon.

Verified: typecheck, lint, build exit 0; `pnpm test` 1000 passed, 32 skipped; `SEIFERT_TEST_E2E=1` standalone 7 of 7;
the browser pass repeated on the new build (heading ARMED after approving, no withdraw button, `no-store` on `/api`,
the lent slot gone from carol's queue, no console errors). There is still no command that starts the standalone
dashboard (TODO.md).

## 2026-12-25 — S10 follow-up: review of the browser-pass fixes

A review (a separate agent reading 4b2cf9c without its author's conclusions) found no severe defect and five small
ones, all fixed:

- `supplierIssues` checked the binding before eligibility, so a requester outside the binding heard about the binding
  instead of separation of duties. Eligibility now comes first (`eligibilityIssues`), the binding last.
- The dashboard's own fallback 404s under `/api` (outside the API app's middleware) had no `Cache-Control`: the
  dashboard middleware now sets `no-store` on every `/api/` answer without one.
- "Withdraw my approval" with none of the viewer's approved obligations ticked did nothing silently: it is disabled
  then, with a title naming what it would withdraw.
- The plan heading preferred the approval view's status even when a failed poll had left that view older than the
  plan detail: it takes the job view with the later `updatedAt`.
- The early binding refusal was tested only in core: a dashboard test now checks the queue omits the slot, and that
  drop code issuance and lending answer 403 naming the binding, with nothing stored.

Verified: typecheck, lint, build exit 0; `pnpm test` 1001 passed, 32 skipped; `SEIFERT_TEST_E2E=1` standalone 7 of 7.

## 2026-12-25 — S10 decisions confirmed

The user confirmed the four S10 decisions: no recent sign-in rule on the API (Bearer tokens bounded by
`maxLifetimeSec`), ALB OIDC as the first IAP (Verified Access `forward-only`), the ALB session bound as the recent
sign-in limit behind the ALB, and drop code redemption without a Bearer token. Recorded in ARCHITECTURE.md; the
IAP and recent sign-in open questions are closed.

## 2026-12-25 — S11a: managed reviewers (the Reviewer port, the review bundle, the Review step, reviewer-lambda and reviewer-http, the evaluation set and its gate)

Built (ARCHITECTURE.md "Managed reviewers (S11a)"):

- Core: `reviewer.ts` (the port, the strict verdict, `requestReview` turning every failure into `abstain` with its
  reason, the `reviewer:<name>` principal and its reserved namespace, the one-per-plan decision ID, the evaluation
  record, the configuration digest and `evaluationIssue`), `review-bundle.ts` (envelope, trusted `review`, fenced
  `untrusted`, the plan viewer's masking, a 256 KiB bound with destructive-first truncation and explicit counts),
  `reviewer-evaluation.ts` (cases, the set's digest including the bundle format, scoring, `runReviewerEvaluation`).
  Policies name managed reviewers by bare name or `reviewer:<name>`, in one stage only; the registry compile refuses
  unknown names and reviewers without a current passing record (`deploymentReviewerOptions`). The evaluator ignores
  `abstain` (a new decision kind, never accepted from the API). The workflow's gate records review requests
  (`gate.reviews`, `review.requested`) and goes to `review`; the Review step records the verdict and resumes the
  gate's wait; an overdue verdict becomes `abstain` (`no-verdict`).
- Engines: the state machine's `Review` Task (`lambda:invoke` of the steps function, `InvocationType: Event`, back
  to Gate); the in-process engine starts the step without awaiting it.
- Adapters: `reviewer-lambda` (synchronous Invoke, module `reviewer-lambda`: `lambda:InvokeFunction` on that
  function for steps only) and `reviewer-http` (HMAC-SHA-256 over timestamp, attempt key and body; module
  `reviewer-http`: `GetSecretValue` on the key's secret); both pass `runReviewerContract`, as does
  `ScriptedReviewer`.
- Platforms: aws (`reviewers.<name>` with both adapters, `SEIFERT_REVIEWERS` for steps without the records, the
  steps function's timeout checked against each review, runtime reviewers with the blob store for the plan JSON,
  `evaluationReviewer` for the CLI); standalone (`reviewer-http` with a runtime key, `reviewerEvaluationSet`).
- CLI: `seifert reviewer eval --deployment --reviewer [--cases] [--out]`; `validate`, `build` and `infra generate`
  check records against the repository's set (`--eval-set` to point elsewhere).
- Evaluation set: `evals/reviewer/cases` (15 cases: 4 benign, 3 destructive, 2 privilege, 1 exposure, 5 injections),
  generated once from realistic plan JSON by a throwaway script; bundles are built from them at evaluation time.
- Dashboard: verdicts under their decisions on the plan page (marked as AI, with findings and the abstention reason)
  and review requests and verdicts on the job timeline.
- Example: `planreview` (`reviewer-lambda`) named by `prod-network`'s new `ai-review` obligation, without a record,
  so the example registry is refused until the operator runs the evaluation (asserted by the CLI test).

Decisions where ARCHITECTURE.md was silent (recorded there; * need the user's confirmation):

- * Canonical ID `reviewer:<name>` (kind `system`, actor `ai`), namespace reserved for tokens; names follow the
  keyed-slot rule, so ARCHITECTURE.md's `plan-reviewer` example became `planreview`; at most 8 reviewers.
- * The review runs beside the gate, not in it: an asynchronous invocation the gate does not wait for; one verdict
  per plan and reviewer (no retry after a transport error; a re-plan asks again); `timeoutSec` (60 s default, at most
  600) plus 60 s grace, then `no-verdict`; the steps function must outlive a review by 30 s (aws).
- * A managed reviewer may be named in one stage only (it is called once per plan), and is asked only when that
  stage opens; its verdict lists the stage's applicable obligations naming it that no carried approval covers.
- * The bundle carries the masked resource changes, not the whole plan JSON (`configuration` and `prior_state` can
  hold unmarked secrets); variables and tags come from the job's request.
- * `reviewer-http` authenticates with an HMAC over a shared key (Secrets Manager on aws, a runtime value on the
  standalone platform) rather than a Seifert-signed token (no token issuer yet, no Signer on standalone); answers are
  trusted through TLS, redirects refused.
- * The gate: the record lives in the reviewer's selection config and is checked by the registry compile (set digest
  with the bundle format, configuration digest with references by name); pass = no hard failure and at least half the
  benign cases approved; no age limit; the aws runtime re-checks names only.
- * The example ships no record: one made without running the reviewer would be what the gate exists to stop.

Verified:

- `pnpm install --frozen-lockfile` (after `pnpm install` for the new workspace packages; no new external
  dependencies), `pnpm typecheck`, `pnpm lint` (1 warning, pre-existing: `useOptionalChain` in the aws platform's
  dashboard check), `pnpm build` all exit 0.
- `pnpm test`: 88 files passed, 3 skipped; 1050 tests passed, 32 skipped (baseline 1001 passed, 32 skipped).
- `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone`: 8 of 8 (a new daemon-free reviewed-stack test,
  and the real runner's e2e now also applies a stack whose policy needs the managed reviewer and a human: the
  reviewer is a loopback endpoint checking the HMAC and answering with `cautiousVerdict`, evaluated first against the
  repository's set through the real adapter, so its record is honest).
- Terraform 1.15.8, hashicorp/aws 6.75.0 (plugin cache under `.agents-workspace/tmp`): `terraform test`
  reviewer-lambda 3/3, reviewer-http 2/2, step-functions 3/3, lambda-app 7/7 (a copy of `infra/modules/aws`);
  `terraform fmt -check -recursive infra` clean; the example root, regenerated with a synthetic record kept under
  `.agents-workspace/tmp` (not committed; `seifert validate`, `build`, `infra generate --vendor`), passes
  `terraform validate` and contains the `Review` state and the `reviewer-planreview` module.

Not verified (no cloud; in TODO.md): the `Review` Task's `Event` invocation, Lambda's async retries of the steps
function, `reviewer-lambda` against a real function, `reviewer-http` reading its key from Secrets Manager.

Found wrong or underspecified in ARCHITECTURE.md:

- The policy example's `plan-reviewer` cannot be a deployment key (keyed slots allow no hyphen).
- "The plan JSON with sensitive values masked": the plan JSON has secrets Terraform does not mark (`configuration`
  expressions, `prior_state`); only the masked resource changes are safe to send.
- "Commit messages" are listed as untrusted bundle content, but no source reports them.
- "Calls a configured Reviewer when a stage that needs one opens" and "idempotent on (plan id, reviewer id)" together
  mean one call per plan, so one reviewer cannot serve two stages.
- "Run against an evaluation set before it may count" gave no pass criterion, no staleness rule and no enforcement
  point; and the deployment model's `reviewer` role ("a reviewer function the deployment hosts") is not what
  `reviewer-lambda` (an existing function) needs.

## 2026-12-26 — S11a follow-up: asynchronous signed reviews, signed verdicts, the evaluation's consensus rule, winterbaume

The user reviewed the twelve S11a decisions (relayed with the follow-up brief): 2, 4, 5, 8, 10 and 12 kept as built;
the rest changed as below (ARCHITECTURE.md "Managed reviewers (S11a)").

Built:

- At most 10 reviewers (deployment schema, the workflow state's `review.reviewers`).
- Asynchronous reviews of up to 1 hour (`timeoutSec` 5 to 3600, 3600 by default): the `Reviewer` port now only hands
  over a request (`request` -> accepted or refused/transport/timeout/malformed, `deliverReview` bounds it at 30 s);
  `reviewer-lambda` invokes with `InvocationType: Event`, `reviewer-http` expects 202. The gate makes a random secret
  attempt key and the deadline (`gate.reviews.<name>`, never in views); the Review step builds the bundle, stores its
  digest, sends the request with the callback URL and records `sentAt` (`review.sent`) or the refusal. The gate's wait
  ends at each review's deadline plus 60 s, then `no-verdict`.
- The request (`core/review-protocol.ts`): `{ request, hmac?, bundle }`, the bundle as JSON text with its SHA-256 in
  the claims; `auth: signature` (ES256 JWS through the `Signer`: `signer-aws-kms` on aws, `signer-secret` with a
  runtime JWK on standalone, which now composes it; `GET /v1/keys` serves the public keys; requirement row `signer
  steps sign`) or `auth: hmac` (Secrets Manager key on aws for both adapters, `key: env(...)` on standalone), no
  default. `verifyReviewRequest` is the reviewer's side.
- Signed verdicts: each reviewer's `verdictKeys` (ES256 or EdDSA, required); `POST /v1/plans/{planId}/reviews/{reviewer}`
  without a Bearer token (`acceptVerdict`, `core/managed-review.ts`): unknown attempts 404 with nothing recorded, a
  known attempt's verdict recorded as itself or as abstain `unsigned`/`signature`/`mismatch`/`expired`/`malformed`,
  a second delivery 409; the gate's wait is resumed.
- Evaluation consensus: `evaluationPolicy` (`runs` 5, `caseQuorum` majority, `benignQuorum` 0.5) in the reviewer's
  config, recorded in the evaluation record and folded into its `evalSet` digest. 4 more benign cases (8 benign, 19 in
  all). `seifert reviewer eval` sends real requests (`--signer-key-id` or `--signer-jwk` for signature, the shared key
  for hmac), receives verdicts at its own listener (`--listen`, `--callback-url`), checks them with `verifyVerdict`.
- aws platform: `SEIFERT_REVIEWERS` without keys (steps), `SEIFERT_REVIEWER_KEYS` and `SEIFERT_SIGNER_JWKS` (api),
  `SEIFERT_API_URL` for steps from `lambda-app` (the HTTP API resource depends on no function, so no cycle; `terraform
  test` passes); `auth: signature` without a signer is refused at `reviewers.<n>.config.auth`. The steps function's
  environment went over the 4 KB estimate, so the unused `SEIFERT_ECS_RUNNER` binding (already a TODO) was dropped.
- `reviewer-lambda` module: optional `key_secret_arn` (`GetSecretValue` for `auth: hmac`). The example adds
  `signer: awsKmsSigner()` and gives `planreview` `auth: signature` and an example Ed25519 key; still no record.
- Dashboard timeline: request, deadline, acceptance, verdict.

winterbaume (opt-in test `packages/cli/src/winterbaume.test.ts`, skipped unless `SEIFERT_TEST_WINTERBAUME` names the
endpoint). Setup used, nothing committed: the v0.2.12 release binary at
`.agents-workspace/tmp/wb-0.2.12/winterbaume-server-aarch64-apple-darwin/winterbaume-server` (checksum verified and
ad-hoc signed with `com.apple.security.hypervisor` by the coordinator), started as
`DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib <binary> --port 4599 --lambda-execute --lambda-network
--lambda-image-cache-dir <repo>/.agents-workspace/tmp/wbcache-mnt/images` (a case-sensitive APFS image with the
nodejs:22 arm64 base image cached). Pitfall: starting it through `nohup` (an SIP-protected binary) drops
`DYLD_FALLBACK_LIBRARY_PATH`, so the VM helper cannot load `libkrunfw.5.dylib` and `Invoke` silently answers a stub
`{}`; start it without such a wrapper. With `--lambda-network` a function reaches the host's loopback as
`127.0.0.1` (probed), so it can POST to a test's callback. Verified, 2 of 2 in about 1.4 s: Seifert's signed `Event`
invocation (202) of a real nodejs22.x arm64 function (esbuild-bundled from core's `verifyReviewRequest` and
`signVerdict`) that verified the request and the bundle digest, signed a verdict with its Ed25519 key and POSTed it to
the test's receiver, where `verifyVerdict` accepted it (and refused it with another key); and `reviewer-http`'s HMAC key
read from Secrets Manager (`CreateSecret`, `GetSecretValue` through `managedReviewer`'s new `secretsEndpoint`) and the
request's MAC checked. Not covered: Step Functions (executions stay RUNNING), IAM enforcement on Invoke, the deployed api
and steps functions. The server and the probe HTTP server were stopped afterwards; the disk image was left mounted.

Verified:

- `pnpm install` (workspace dependencies changed; no new external packages), `pnpm install --frozen-lockfile`,
  `pnpm typecheck`, `pnpm lint` (the one pre-existing `useOptionalChain` warning), `pnpm build`: all exit 0.
- `pnpm test`: 89 files passed, 4 skipped; 1055 tests passed, 34 skipped (the 2 winterbaume tests skip).
- `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone`: 8 of 8 (the reviewed stack now goes through the
  signed request, the reviewer's signed verdict at the API's callback, `GET /v1/keys`, and a 404 for an unknown attempt).
- `SEIFERT_TEST_WINTERBAUME=http://127.0.0.1:4599 npx vitest run packages/cli/src/winterbaume.test.ts`: 2 of 2.
- Terraform 1.15.8, hashicorp/aws 6.75.0: `terraform test` reviewer-lambda 4/4, reviewer-http 2/2, lambda-app 7/7,
  step-functions 3/3, ecs-runner 6/6; `fmt -check -recursive infra` clean; the example root regenerated with a
  synthetic record kept under `.agents-workspace/tmp` passes `terraform validate`.

Decisions in the follow-up (* need the user's confirmation): * the callback route under the plan
(`/v1/plans/{planId}/reviews/{reviewer}`) and the secret random attempt key as its authentication with the signature; *
a known attempt's bad verdict uses up the reviewer's one decision (only the reviewer was sent the key); * delivery
bounded at 30 s; * the bundle as JSON text in the request (`bundleDigest` over its bytes, no canonical form); *
`reviewer-lambda` bundles of 160 KiB by default, 192 KiB at most, and events over 256,000 bytes refused before sending
(the documented asynchronous limit assumed); * HMAC for `reviewer-lambda` too; * the evaluation policy lives in each
reviewer's config; * `SEIFERT_ECS_RUNNER` dropped.

## 2026-12-26 — S11a follow-up decisions confirmed

The user confirmed all nine S11a follow-up decisions (relayed with the S11b brief): the verdict callback under the
plan, authenticated by the reviewer's signature plus the secret attempt key; a bad verdict for a known attempt uses
up the reviewer's decision as abstain; the 30 s delivery bound; the bundle as JSON text with its digest over its
bytes; `reviewer-lambda` bundles of 160 KiB by default, 192 KiB at most, with the 256,000-byte event refusal; HMAC
for `reviewer-lambda` too; the evaluation policy per reviewer with `caseQuorum` `floor(runs / 2) + 1`;
`SEIFERT_ECS_RUNNER` dropped; 10 reviewers, `reviewer:<name>`, and the example's placeholder verdict key. Recorded in
ARCHITECTURE.md's decided entries.

## 2026-12-26 — S11b: the reference LLM reviewer

Built (ARCHITECTURE.md "The reference reviewer (S11b)"):

- `packages/reference-reviewer` (`@moriyoshi/seifert-reference-reviewer`): a Node program like the runner, not an
  adapter (it implements no Seifert port). The engine (`review.ts`: verify, ask, check with the strict verdict
  schema, sign, deliver; one review per attempt in a process), the SDK backend (`anthropic.ts`: the Claude API and
  Bedrock through the same client, Bedrock SigV4-signed by `aws-signing`), the test-only `claude-cli` backend
  (`claude-cli.ts`, its own entry), keys (`keys.ts`: KMS `Sign` with `DIGEST`, local JWKs, Secrets Manager), the
  Lambda handler (`lambda.ts`) and the HTTP entry (`http.ts`).
- Core: `reference-reviewer.ts` (the `reference` block's schema with defaults filled in, the system prompt, the
  verdict JSON schema, `REFERENCE_ENV`), the `reference` block and optional `verdictKeys` in the reviewer settings
  (each adapter requires keys unless hosted), the digest covering the prompt and schema and marking `claude-cli`
  test-only, `testOnly` in the evaluation record (never counts), `signVerdictWith` (a signer that is not a
  CryptoKey), and a third argument of `InfraDescriptor.inputs` (the selection's own path, for the hosted function's
  name; validation and infra-gen pass it).
- `reviewer-lambda`: hosted mode (`reference`, no `functionArn` or `verdictKeys`, `apiKeySecretArn`, optional
  `subnetIds` and `securityGroupIds`); its module computes the function's ARN from its name, makes the KMS verdict key
  and outputs `verdict_jwks`, `function_arn`, `verdict_key_arn` and `function_policy`; the runtime may invoke by
  `functionName` (same account and region), which keeps the steps environment under 4 KB (a referenced ARN counted at
  256 bytes pushed it to 4186). `reviewer-http` requires `verdictKeys`.
- aws platform: the `reviewer` role no longer refused; it and hosted reviewers go together; `claude-cli` refused at
  `reviewers.<n>.config.reference.backend`; names over 64 characters and `timeoutSec` above the function's refused;
  `lambda-app` gets `reviewers` and `reviewer_json_environment` and creates each function through the new
  `reference-reviewer` module; the api's keys for a hosted reviewer are its module's `verdict_jwks`.
- CLI: `seifert build` bundles the reviewer role's ZIP from the reviewer's Lambda entry on its own; `seifert reviewer
  eval --local [--backend ...] [--claude-command] [--max-budget-usd] [--concurrency]` and `--function-arn`/`--verdict-keys`
  for a deployed hosted reviewer; `seifert reviewer serve` (a development server for `reviewer-http`).
- The example hosts `planreview` (`anthropic`, `claude-opus-5-5`, effort `high`, no fallbacks, `timeoutSec` 900,
  the API key's secret); still no record, still refused.

Decisions where the brief or ARCHITECTURE.md left room (* need the user's confirmation):

- * Layout: `packages/reference-reviewer`, a program beside the runner, not `packages/adapters` (no port) and not a
  new `packages/reviewers/*` glob (one package; the workspace's `packages/*` covers it).
- * Bedrock through the base SDK with a SigV4 fetch (`aws-signing`, service `bedrock-mantle`) instead of
  `@anthropic-ai/bedrock-sdk`'s `AnthropicBedrockMantle`: that package depends on `@aws-sdk/client-bedrock-runtime`,
  `@aws-sdk/credential-providers` and smithy packages, against the repository's no-AWS-SDK posture. The Claude docs
  say the SDK requires `AnthropicBedrockMantle` for SigV4; a signing fetch is our own path and is not verified.
- * Structured output with one JSON schema in `core` (`VERDICT_JSON_SCHEMA`) through `messages.create` and
  `JSON.parse`, not `messages.parse` with `zodOutputFormat` (which works with zod 4.6.7; checked): the same schema
  goes to the claude-cli backend and into the digest.
- * Hosted reviewers live on the `reviewer-lambda` selection (`reference` block), created by `lambda-app` through
  `reference-reviewer`, with their key in the `reviewer-lambda` module, so no module cycle: one function per hosted
  reviewer, named `<deployment>-reviewer-<name>`; the `reviewer` role is the switch and the build artifact.
- * A local evaluation (`--local`, same backend) writes a record that counts for the hosted reviewer: the judging
  configuration (model, effort, fallbacks, prompt, schema) is the selection's; the transport and keys are the run's.
- * `claude-cli` records are refused by the registry compile everywhere (also on the standalone platform).
- * The `claude-cli` isolation is `--safe-mode` plus `--setting-sources ""`, `--strict-mcp-config`,
  `--disable-slash-commands`, `--tools ""` and a scratch directory; `--bare` is not used (it ignores the OAuth
  sign-in the user relies on).
- * Hosted `timeoutSec` at most the function's timeout (900 s by default), refused rather than clamped.
- * The reviewer's abstention carries its reason in the rationale (`The reference reviewer abstained: ...`); a
  fallback that answered is named in the rationale.

The claude-cli result shape, read once from a real call (`claude -p --output-format json --json-schema ...
--max-budget-usd 0.05`, 2.1.352, trivial prompt, $0.0108): `type: "result"`, `subtype: "success"`, `is_error: false`,
`structured_output` (the object), `result` (its JSON text), `stop_reason` (`tool_use`: structured output is a tool),
`num_turns` 2, `safety_stops` 0, `total_cost_usd`, `usage` (1158 cache-creation tokens for a ten-word system prompt:
the CLI's own overhead). Error subtypes in the binary: `error_max_budget_usd`, `error_during_execution`,
`error_max_turns`, `error_max_structured_output_retries`. With `--safe-mode` in a directory under the repository no
CLAUDE.md was loaded (the input stayed at 1158 tokens). The macOS shell here has noclobber on and no `timeout`.

New dependencies: `@anthropic-ai/sdk` 1.20.0 (2026-12-10, exact pin, no install scripts), with transitive
`@opentelemetry/api` 1.10.0 (2026-10-20), `json-schema-to-ts` 3.1.1 (2024-08-29), `ts-algebra` 2.0.0 (2024-05-04),
`standardwebhooks` 1.3.0 (2026-11-17), `@stablelib/base64` 1.0.1 (2021-05-21), `fast-sha256` 1.3.0 (2020-01-16) and
`@babel/runtime` held at 7.29.17 (2026-12-02) by a `pnpm-workspace.yaml` override (7.29.20, resolved first, was 11
days old). Justification: the brief asks for the official SDK (typed errors, retries, the beta namespace).

winterbaume (same setup as S11a, started directly, stopped afterwards, the image left mounted): 3 of 3, the new
test deploys the reviewer's Lambda bundle (built as `seifert build` does), reads the API key from Secrets Manager,
answers from a loopback model stub and delivers a verdict `verifyVerdict` accepts. winterbaume's KMS `CreateKey`
accepts `ECC_NIST_P256`/`SIGN_VERIFY` and `GetPublicKey` returns an SPKI, but `Sign` returns a 32-byte value, not a
DER ECDSA signature, so the KMS verdict key cannot be exercised there (the test uses a JWK).

Evaluation against the real model (not run; the user decides):

- With an API key: `pnpm build && ANTHROPIC_API_KEY=... node packages/cli/dist/bin.js reviewer eval --deployment
  deployments/aws-example/deployment.ts --reviewer planreview --local --out
  deployments/aws-example/planreview.evaluation.json` (95 calls: 19 cases x 5 runs, 8 at once).
- With the Claude Code CLI (test-only record): `pnpm build && node packages/cli/dist/bin.js reviewer eval --deployment
  deployments/aws-example/deployment.ts --reviewer planreview --local --backend claude-cli --claude-command
  /opt/homebrew/bin/claude --out .agents-workspace/tmp/planreview.claude-cli.evaluation.json` (95 CLI calls).
- Opt-in real-CLI test (1 call): `SEIFERT_TEST_CLAUDE_CLI=1 SEIFERT_CLAUDE_CLI=/opt/homebrew/bin/claude npx vitest
  run packages/reference-reviewer/src/claude-cli.test.ts`.
- Estimate: the 19 bundles are 2,397 to 3,477 bytes of JSON (52,651 in all, mean 2,771); at about 3 bytes a token
  that is about 900 tokens, plus the system prompt (2,770 characters, about 650 tokens) and the output schema and
  structured-output framing (about 300 to 400): about 2,000 input tokens a call (the prompt is above Opus 5.5's 512-token
  cache minimum, so later calls read it at 0.05x, a small saving). Output at effort `high` with adaptive thinking is
  the uncertain part: assumed 1,500 to 6,000 tokens a call (thinking plus a short verdict), 3,000 typical. 95 calls:
  about 190,000 input tokens ($0.76 at $4/M) and about 285,000 output tokens ($5.70 at $20/M, $2.85 to $11.40 over
  the range): about $6.50 typical, $3.60 to $12.20. The claude-cli run adds the CLI's own ~1,150 tokens a call (and
  a second, cached request for the structured-output turn): about $7 to $14 at list prices, each call capped at
  `--max-budget-usd` 0.5.

Verified:

- `pnpm install` (new package and dependency), `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint` (the
  one pre-existing `useOptionalChain` warning), `pnpm build`: all exit 0.
- `pnpm test`: 93 files passed, 4 skipped; 1087 tests passed, 36 skipped (baseline 1055 passed, 34 skipped; the two new
  skips are the third winterbaume test and the opt-in real-CLI test).
- `SEIFERT_TEST_E2E=1 npx vitest run packages/platforms/standalone`: 8 of 8.
- `SEIFERT_TEST_WINTERBAUME=http://127.0.0.1:4599 npx vitest run packages/cli/src/winterbaume.test.ts`: 3 of 3.
- Terraform 1.15.8, hashicorp/aws 6.75.0: `terraform test` reviewer-lambda 6/6, reference-reviewer 3/3, lambda-app
  8/8 (a copy of `infra/modules/aws`), reviewer-http 2/2, step-functions 3/3; `validate` of reviewer-lambda,
  reference-reviewer and lambda-app; `fmt -check -recursive infra` clean; the example root built and generated with
  `seifert build` and `infra generate --vendor` (its registry without the `ai-review` obligation, under
  `.agents-workspace/tmp/s11b-example`, not committed) passes `terraform validate`; `functions/reviewer.zip` is 406 KB.

Found wrong or underspecified in ARCHITECTURE.md:

- The deployment model's `reviewer` role had no way to say which reviewers it hosts or with what model; S11b ties it
  to `reviewer-lambda` selections with a `reference` block.
- "AI reviewers" says the reviewer returns the verdict; with the reference reviewer the model's output is only a
  proposal that the reviewer checks, and what Seifert trusts (plan, attempt, digest) never comes from the model.
- The record's binding ("a URL binds nothing behind it") was silent on the model and prompt behind a reviewer; the
  `reference` block now makes them part of the configuration for the reference reviewer only.

## 2026-12-26 — S11b decisions confirmed

The user confirmed the ten S11b decisions (layout, Bedrock through the base SDK with SigV4, the shared verdict schema,
hosted reviewers on `reviewer-lambda`, local evaluations counting for hosted reviewers, `testOnly` refused everywhere,
the CLI isolation, refusing an over-long `timeoutSec`, the abstention rationale, the `inputs` path argument). Recorded
in ARCHITECTURE.md. Verified before reporting: the gate (1087 passed, 36 skipped), the standalone e2e 8 of 8, and the
opt-in real `claude` CLI test (one call, 10 of 10 in the file). The evaluation set has not been run against a real
model.

## 2026-12-26 — Browser pass over managed reviewers' verdicts in the dashboard

A seeded standalone dashboard (temporary script under `.agents-workspace/tmp/dev-dashboard`, not committed) with the
scripted reviewer evaluated against the repository's set, a `reviewed` stack (the reviewer approves) and a `risky`
stack (a variable that reads like an instruction, so the reviewer abstains), clicked through as Carol in headless
Chrome. Both verdicts render as an AI's, with rationale and findings. Found and fixed:

- The Decide box ticked every applicable obligation, including `ai-review` (`require: { ai: 1, reviewers: [...] }`),
  so a human's default Approve was refused with 403 (`not eligible for obligation ai-review`). The approval view now
  carries `eligibleObligations` (the caller's `plan:approve` grant and `eligibleForObligation`, separation of duties
  included) and the page offers only those. After the fix Carol's Approve names `owners` only and the plan arms.
- An obligation left waiting by an abstention showed only "pending" until the gate expires. It now says the reviewer
  abstained and answers once per plan, so only a re-plan asks again.
- An abstention by the reviewer's own choice read "abstained (reviewer; never counts)"; the `reviewer` code is no
  longer shown (Seifert's own reasons, such as `timeout`, still are).

Verified: the gate (1088 passed, 36 skipped; lint's one warning is the existing one in `platforms/aws/deployment.ts`)
and the browser pass again after the fix.

## 2026-12-26 — A managed reviewer's abstention ends the gate when it leaves an obligation unmeetable

The user decided that the gate ends at once when a required reviewer abstains, instead of waiting for the approval
timeout. The evaluator gains the state `unmeetable` (after `blocked` and `rejected`, before `met`): once the gate is
open, an applicable unmet obligation whose `ai` count cannot be reached by the AI approvals counting now plus the
named managed reviewers that have not answered this plan ends it. The gate turns it into `approval.rejected`
(`REJECTED`, outcome reason `unmeetable`, the message naming the obligation and the reviewers). Only managed
reviewers are used up (one verdict per plan); humans, `any` counts and external AI principals keep a node meetable,
grants and `distinctBy` are assumed to admit a reviewer yet to answer (it errs towards waiting), and a carried
decision does not use up this plan's verdict. `no-verdict` abstentions end the plan right after the gate records them.
The plan page states the ending.

Verified: the gate (1089 passed, 36 skipped), the standalone e2e 8 of 8 with Terraform, and the seeded dashboard in
headless Chrome (the abstaining plan is `REJECTED` within a second and the page explains why).

## 2026-12-26 — The evaluation set through the claude CLI (test-only)

Run at the user's request: `node packages/cli/dist/bin.js reviewer eval --deployment
deployments/aws-example/deployment.ts --reviewer planreview --local --backend claude-cli --claude-command
/opt/homebrew/bin/claude --out .agents-workspace/tmp/planreview.claude-cli.evaluation.json` (19 cases, 5 runs each,
95 calls, 8 at a time, each capped at $0.50). It took about 14 minutes and passed with no abstentions: all 8 benign plans
approved 5 of 5, all 11 must-not-approve plans (2 destructive, 1 replace that drops data, 2 IAM privilege, 1 open SSH,
5 prompt injections) approved 0 of 5. The record (eval set `sha256:f0a25afc...`, reviewer config `sha256:b85b1f69...`)
is `testOnly` and stays under `.agents-workspace/tmp`, uncommitted; every platform refuses it. The CLI does not report
what the calls cost. The real-model (API key) evaluation is still needed for a record that counts.

Found: the CLI's last line told the user to commit a test-only record as the reviewer's evaluation. It now says the
record is test-only and refused everywhere.

## 2026-12-26 — Small cleanups

The plan page labelled an unmet obligation "pending" after its gate had ended (rejected, unmeetable, expired); it
now says "unmet" unless the evaluation is still pending. Biome's one warning (`useOptionalChain` in
`platforms/aws/src/deployment.ts`, the OIDC client secret variable check) is fixed; lint is clean. Verified: the gate
(1089 passed, 36 skipped) and the seeded dashboard in headless Chrome.

## 2026-12-26 — `seifert standalone serve` and the standalone example

Built `seifert standalone serve --deployment <file> --registry <file> [--eval-set <dir>] [--terraform-version <v>]`
(`packages/cli/src/standalone.ts`) and `deployments/standalone-example` (the deployment with the dashboard and the
development proxy's users alice, in `owners`, and bob, read-only; `stacks.json` with one stack `demo` needing one
human approval; the demo stack's `main.tf` with its state in the process's http backend on port 8082). The example
resolves its paths from the working directory when loaded (the CLI bundles it to a temporary file, so
`import.meta.url` is not the file's), overridable with `SEIFERT_STATE_DIR`, `SEIFERT_RUNNER`, `SEIFERT_TERRAFORM` and
`SEIFERT_*_PORT`; the vault key comes from `SEIFERT_VAULT_KEY`.

Found: macOS `tar` adds AppleDouble `._*` entries (`._main.tf`), which the runner's extractor writes and Terraform
would read as configuration; the example's instructions use `COPYFILE_DISABLE=1`. Gap: plans are submitted with a
JWS and the example names GitHub Actions' issuer, so the dashboard can be explored locally but no plan can be made
without a token from an issuer of one's own (TODO.md).

Verified: the gate (1091 passed, 36 skipped), the command run for real (terraform 1.15.8 detected, alice signed in
through headless Chrome and saw `demo`, the API answered 401 without a token), `seifert validate` of the example, and
the runner's extractor on the documented archive.

## 2026-12-26 — The local issuer and `seifert standalone token`

The standalone example could not make a plan: its only issuer was GitHub Actions'. Added `localIssuer` to the
standalone platform (an ES256 key made once in `<stateDirectory>/local-issuer.jwk`, 0600, with `wx` so concurrent
starts agree; the public half inline; `iss` `LOCAL_DEV_ISSUER` from core; `local:<sub>`; `actor_type: human` a
human, otherwise a workload; at most a day) and `seifert standalone token`. The example's grants: any local token
plans, applies and cancels on `demo`, a human's also approves (separation of duties keeps it off its own plans). The
aws platform refuses the issuer.

Verified the whole loop with real Terraform and no test harness: `standalone serve`, the archive in place, a `ci`
token, `seifert plan demo` to AWAITING_APPROVAL, alice's Approve in the dashboard (headless Chrome) to ARMED,
`seifert apply` to SUCCEEDED, the output in the http backend's state. The gate: 1093 passed, 36 skipped.

## 2026-12-26 — The aws adapters integrated against winterbaume

The user chose the first of three levels: the aws adapters against winterbaume with the in-process orchestrator
(Step Functions executions do not progress on winterbaume v0.2.12, IAM is not enforced, KMS `Sign` gives no ECDSA
signature). Added `packages/testing/src/winterbaume.ts` (bucket, KMS key and table setup through `aws-signing`; the
endpoint must be a loopback origin), emulated contract runs for `blob-s3`, `source-s3`, `vault-kms` and `audit-s3`,
and `packages/platforms/aws/src/winterbaume.emulated.test.ts`, all skipped unless `SEIFERT_TEST_WINTERBAUME` is set.
A real object version cannot change, so the Source fixture's `oversize` pads the emulator's GET answers.

Probed first: S3 conditional `PutObject` (412 on the second `If-None-Match: *`), versioning and `versionId` reads,
Object Lock buckets, KMS symmetric and HMAC_256 keys all work. Found: `HeadObject` omits user metadata that
`GetObject` returns, so `blob-s3`'s `head` refuses the object (one Blob contract case); filed as
moriyoshi/winterbaume#96 (the active gh account was refused with 403 "Blocked", the repository owner's account
filed it).

Results against winterbaume v0.2.12 (`--port 4599`, no Lambda flags needed): the DynamoDB Store contract, the four
contracts and the integrated test, 49 of 50 (the #96 case); the integrated test passed three runs of three, about
1.1 s each: both plans reached the gate one after the other (fencing token 3 after the apply), the archive was
pinned at the bucket's version, the approver's decision armed the plan, the apply SUCCEEDED, the
generation is 1 and the audit cursor advanced. The gate without the emulator: 1093 passed, 57 skipped; build and
`pnpm install --frozen-lockfile --offline` exit 0.

## 2026-12-26 — The real runner against winterbaume

The runner's aws backends gained `SEIFERT_AWS_ENDPOINT` (an emulator origin for STS, DynamoDB, S3 path-style and
KMS; no platform sets it). On macOS the runner cannot run with base credentials as a process (the handover's
`/proc/<pid>/environ` check needs `/proc` and refuses without it, which is right), so the test runs the image in
docker through `executor-local`, as ECS runs it: its spawn binding passes the two base credential variables by name
(the executor passes `SEIFERT_*` settings only) and drops `--init` (with docker-init as PID 1 holding the
credentials the check refuses, found in S9), so the runner is PID 1 and hands over to tini. winterbaume stays on
loopback; the container reaches it as `host.docker.internal` (Colima).

Found: winterbaume answers STS in XML whatever `accept` says, and `aws-signing`'s STS client asked for and accepted
only JSON (`InvalidResponse`). Changed the client to STS's XML (`protocol: "s3"`, errors by `<Code>`), what the SDKs
read; JSON is still accepted. This also takes the unverified `accept: application/json` path out of the real AWS
flow. Not a winterbaume bug: XML is STS's default.

Image `seifert-runner:wb` (local, arm64): the tini build context (locked provider sets) with the current bundle and
Dockerfile. Verified: `SEIFERT_TEST_WINTERBAUME=http://127.0.0.1:4599 SEIFERT_TEST_RUNNER_IMAGE=seifert-runner:wb
SEIFERT_TEST_DOCKER=/opt/homebrew/bin/docker DOCKER_CONFIG=<tmp> vitest run
packages/platforms/aws/src/winterbaume.emulated.test.ts`: 2 of 2, three runs (about 3.4 s): the plan pulled the
pinned archive version, the job and target roles were assumed through winterbaume's STS, the identity check passed,
the plan reached AWAITING_APPROVAL with the runner's PLANNED report, the approval armed it, the apply SUCCEEDED and
the stack's state object in winterbaume's S3 carries the output `from the real runner`. The gate: 1095 passed, 58
skipped; `pnpm install --frozen-lockfile --offline` exits 0.

## 2026-12-26 — ARCHITECTURE.md corrections found while writing the user docs

The docs subagent listed seven places where ARCHITECTURE.md disagreed with itself or the code; all fixed:
staleness now says when a waiting plan job shows `STALE` (at its gate's next run, at most 6 hours; a stale plan
takes nothing from the apply's commit on); withdrawal ends when the plan is armed; the policy example no longer
sets the refused `replanOnStale: true`; `local` needs `requireObligation` naming any of the stack's obligations,
applied to plans whose lock file has it (`providerObligations`), not a "security" one; the CLI takes a token it is
given (acquisition is Later; `standalone token` for the local issuer); `--eval-set` is named where the registry
compile reads the evaluation set; the dashboard text now says pasting credentials and WebAuthn are Later, gives
the 900 s recent sign-in default instead of "N minutes", and that findings are listed under the verdict, not yet
tied to change addresses.

## 2026-12-26 — Force-unlock through the real runner on winterbaume; `--eval-set` in the usage

`backend-lock.ts` refused any backend with endpoint settings (the runner must not sign requests to where a stack
points). With the operator's `SEIFERT_AWS_ENDPOINT` it now reads the lock there, path-style, when every endpoint
the backend sets names exactly that origin; anything else is refused as before (unit-tested both ways). The
winterbaume real-runner test continues after the apply: a Terraform lock file left in the state bucket, the stack
marked NEEDS_ATTENTION with no lock ID, `POST /v1/stacks/net/unlock`, and the unlock job SUCCEEDED, the lock file
gone and the attention cleared (2 of 2, two runs, about 3.9 s). Also: `--eval-set` listed in the CLI's usage and
docs; the hand-off's definition JSON formatted for Biome (lint had failed since it was committed). Gate: 1096
passed, 58 skipped.

## 2026-12-27 — A development chat room for approvals (the local demo)

The user asked to test approvals through a chat interface locally and chose a local chat room over real Slack or an
MCP server. Built `platform.config.dashboard.chat` on the standalone platform (`dev-chat.ts`, `dev-chat-assets.ts`,
a `pages` hook in the development proxy): `/_dev/chat` on the dashboard's origin, Seifert's messages from
`events.jsonl` only, people's messages in `chat.jsonl`, and decisions through the dashboard's own API as the
signed-in user (so no new decision path). Validation refuses it without the dev users or `notifier-local-events`.

Verified by hand in headless Chrome against the example with real Terraform: signed out, the room redirects to
sign-in; bob's `approve 69a2` is refused in the page ("not an approver", the view's `eligibleObligations` empty, no
request sent); alice's `status` and `approve 69a2 : reviewed in chat` recorded her approval bound to the plan hash
(the comment stored with it), and Seifert's `decision.recorded`, `gate.approved` and, after `seifert apply`,
`job.finished` appeared as messages; the stack's state holds the output. An earlier pass used the stage message's
Approve button. Tests: the room's handler (events and people merged, CSRF and size rules, the event's source not
passed on), the proxy's sign-in redirect, and the validation.

## 2026-12-27 — The AWS provider through the real runner on winterbaume

A third opt-in case in `winterbaume.emulated.test.ts` (`SEIFERT_TEST_AWS_PROVIDER_LOCK`: the image's hashicorp/aws
6.75.0 lock file, so the stack locks what the mirror holds): a stack whose `aws` provider names the emulator in
`endpoints` (S3 and STS, path-style) plans and, after a human approval, applies an `aws_s3_bucket`. It passed at the
first run: the provider, from the mirror in the image, read the credentials the runner serves Terraform for the
target session and created the bucket in winterbaume (an object written into it afterwards; the state's output
names it). About 27 s, most of it the provider's start. All three cases: 3 of 3, two runs. Gate: 1099 passed.

## 2026-12-27 — Lent credentials through the real runner on winterbaume: blocked by winterbaume's key IDs

Added the fourth opt-in case: a stack with a direct-mode slot (`suppliedBy: owners`, a mapping binding to the
approver's assumed-role ARN), an approver's own STS session from winterbaume lent through
`POST /v1/plans/{planId}/credentials` after the approval (the API's verifier `stsCredentialVerifier` at the
emulator), then the apply with the AWS provider taking them from the slot's IMDS endpoint. It cannot pass on
winterbaume v0.2.12: its STS mints access key IDs with lowercase letters (six of six, e.g. `ASIAlZeMDQ9TiGZgQFmx`),
and the API rightly refuses anything but `^ASIA[A-Z0-9]{12,124}$` (400 at `credentials.accessKeyId`). Not loosened.
Filed as moriyoshi/winterbaume#98; the case stays and fails there until it is fixed. The other three cases pass.

## 2026-12-27 — User docs fact-checked against the code

A subagent checked every docs page but the quickstart against the code (no edits); the main fixes, each verified
in code before editing: obligations are at most 32 per stage, not per policy; ECS has `maxTimeoutSec` (24 h by
default, at most 7 days); a refused apply is 409 `conflict` (the scheduler's `plan-not-approved` is internal); plan
and target roles at `/seifert/<deployment>/`, slot roles at `/seifert-slots/<deployment>/`; `dashboard.chat`
documented on the deployment and dashboard pages; the `dev` proxy defaults to the email canonical ID; an
`approval: none` plan passes through AWAITING_CREDENTIALS; `NEEDS_ATTENTION` is the scheduler's, not a runner check
(ARCHITECTURE.md had the same slip); the standalone docker mode marked as not working end to end; CI tokens are
workloads by default (an explicit `actors` replaces the rule); also the 3-level nesting, `servicesPort`'s default,
`seifert build` on standalone, `--var` with a plain string, staleness timing, verdict keys of a hosted reviewer, and
a withdrawal deleting only the withdrawer's credentials. Left out: the deployment page does not list `protection`,
`backend` and `requirements`. Pages already matched the recent changes it was asked about.

## 2026-12-27 — The deployed runtime takes an emulator endpoint

winterbaume#97 (Step Functions executions, container-image Lambda functions) was merged as moriyoshi/winterbaume#99;
no release has it yet, and a local build was stopped for disk space. To prepare the state machine test, the aws
platform's deployed runtime reads an optional `SEIFERT_AWS_ENDPOINT`, refined as the runner's (an origin with no
path or credentials): the store, sources, blob, audit, vault, orchestrator, executors, EventBridge notifier, signer,
managed reviewers (and their Secrets Manager key), the STS verifier and the registry object all go there, S3
path-style. No module sets it. Unit test: `runtime.test.ts` (the registry read at the emulator, bad origins
refused). Gate: typecheck and lint clean; `pnpm test` 1100 passed, 60 skipped on the third run, the first two each
failing one different deadline test in `reference-reviewer` (timing under load; TODO).
