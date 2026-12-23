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
