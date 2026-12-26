# Seifert

Seifert runs Terraform on behalf of its users. Clients such as GitHub Actions ask it to plan or apply a stack.
Seifert pulls the stack's source itself, runs Terraform in an isolated runner, and applies a plan only after the
approvals its policy requires. Job state lives on the server, so several people and pipelines can work on the same
stacks at once.

- **Server-side jobs.** Each stack has a queue and a lease, so applies never overlap. Plans that a later apply
  makes stale stop counting. Every change is tied to an audit trail.
- **No uploads.** A client names a stack and a ref or version. The runner pulls a pinned commit from GitHub, or a
  pinned object version from S3. Nothing a client sends is executed.
- **Token authentication.** Clients present a JWS, such as a GitHub Actions OIDC token, and are authorized by its
  claims, stack by stack and scope by scope.
- **Approvals by humans and AIs.** Policies have stages and obligations, with quorums, separation of duties, risk
  tiers and timeouts. Managed AI reviewers judge a redacted review bundle and sign their verdicts. An AI never
  approves a destructive plan alone.
- **Lent credentials.** An approver can lend short-lived credentials for a slot of a plan. They are encrypted, bound
  to that plan, and never pass through the browser.
- **Guard rails.** Each stack has a provider allow-list. The `local-exec`, `remote-exec` and `file` provisioners are
  excluded by default, and the `http` and `external` providers are always refused.
- **A dashboard** behind an identity-aware proxy, for reviewing plans, approving them, and following jobs.

Seifert is a control plane (an API, a Step Functions workflow and the dashboard) plus a runner on AWS Lambda or ECS.
One typed deployment config wires the runtime and generates the Terraform that provisions Seifert itself.
A standalone platform runs everything in one local process.

## Status

Seifert is under active development and not yet released. Every planned milestone is built and tested. On AWS,
though, most behaviour is still unverified: Step Functions, IAM, KMS key policies, the deployed functions and the
dashboard behind a real load balancer. Some of it has been run against the [winterbaume](https://github.com/moriyoshi/winterbaume)
AWS emulator. [`.agents-docs/TODO.md`](./.agents-docs/TODO.md) lists what is not verified and what is planned.

## Try it locally

You need Node `^22.18.0 || >=23.6.0`, pnpm, `terraform` 1.15 or later on your `PATH`, and `openssl`. Run these from
the repository root:

```sh
pnpm install
pnpm build                                     # packages, the runner bundle and the dashboard

export SEIFERT_VAULT_KEY="$(openssl rand -base64 32)"   # keep it: it decrypts what the vault stores
node packages/cli/dist/bin.js standalone serve \
  --deployment deployments/standalone-example/deployment.ts \
  --registry deployments/standalone-example/stacks.json
```

That starts the API on `127.0.0.1:8080` and the dashboard on `127.0.0.1:8081`. In a second terminal, put the demo
stack in place, mint a token from the example's local issuer, and plan:

```sh
mkdir -p .seifert/standalone/archives/local-stacks/stacks/demo
COPYFILE_DISABLE=1 tar -czf .seifert/standalone/archives/local-stacks/stacks/demo/stack.tar.gz \
  -C deployments/standalone-example/stacks/demo .

export SEIFERT_URL=http://127.0.0.1:8080
export SEIFERT_TOKEN="$(node packages/cli/dist/bin.js standalone token \
  --deployment deployments/standalone-example/deployment.ts --sub ci)"
node packages/cli/dist/bin.js plan demo --var message='"hello"'
```

The plan waits for one human approval. Sign in at `http://127.0.0.1:8081/_dev/login?user=alice`, open the plan and
approve it, or approve it from the development chat room at `http://127.0.0.1:8081/_dev/chat` (its **Approve**
button, or `approve <plan>`). Then apply it:

```sh
node packages/cli/dist/bin.js apply demo --plan <planId>
```

The [quickstart](./docs/content/docs/quickstart.mdx) walks through each step.

## Documentation

- **User documentation:** [`docs/`](./docs), a Fumadocs site. Run `pnpm --filter @moriyoshi/seifert-docs dev` to
  serve it, or `pnpm --filter @moriyoshi/seifert-docs build` to write it to `docs/out/`. It covers concepts,
  deployment, authentication, GitHub Actions, the dashboard and the CLI.
- **Architecture:** [`ARCHITECTURE.md`](./ARCHITECTURE.md) is the canonical design: layering, ports, authentication,
  jobs, approvals, credentials, the dashboard and the deployment config.
- **Examples:** [`deployments/aws-example`](./deployments/aws-example) is an AWS deployment;
  [`deployments/standalone-example`](./deployments/standalone-example) is the local one above.

## Repository layout

```
packages/
  core/            domain model, ports, approval evaluator, job workflow (Web-standard APIs only)
  http/            the API and the dashboard's backend (Hono)
  runner/          the Terraform runner (Node), shipped as an image for Lambda and ECS
  ui/              the dashboard (Vite + React)
  cli/             the seifert CLI: API client and operator commands
  adapters/        one package per port implementation (DynamoDB, S3, KMS, Step Functions, ECS, Lambda, ...)
  platforms/       aws and standalone: compose adapters into a runtime
  aws-signing/     SigV4 requests over fetch, the credential chain and STS (no AWS SDK)
  infra-gen/       deployment config -> Terraform root
  testing/         contract suites and fakes for every port
  reference-reviewer/  Seifert's own AI plan reviewer (Claude)
infra/modules/     the Terraform modules Seifert is provisioned with
images/runner/     the runner image
deployments/       example deployment configs
evals/reviewer/    the evaluation set a managed AI reviewer must pass
docs/              user documentation
```

## Development

```sh
pnpm typecheck
pnpm lint      # Biome and the layering check
pnpm test      # no daemons, network or cloud credentials needed
pnpm build
```

Tests against emulators and real tools are opt-in and skipped without their variables. They include an end-to-end
run with real Terraform (`SEIFERT_TEST_E2E=1`) and the AWS adapters and the real runner against winterbaume
(`SEIFERT_TEST_WINTERBAUME`, `SEIFERT_TEST_RUNNER_IMAGE`). [`.agents-docs/QUALITY_GATE.md`](./.agents-docs/QUALITY_GATE.md)
is the full gate.

## License

MIT; see [LICENSE](./LICENSE). Code forked from errtraq is listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
