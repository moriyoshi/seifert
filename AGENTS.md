# Documents for both humans and coding agents

* [ARCHITECTURE.md](./ARCHITECTURE.md) ... system architecture (canonical): context, layering, ports, auth, jobs, approvals, credentials, dashboard, deployment config, milestones. **Read it before any task.** If a task brief conflicts with it, stop and say so instead of guessing.

# Documents for coding agents

* [./.agents-docs/JOURNAL.md](./.agents-docs/JOURNAL.md) ... findings, decisions and review history.
* [./.agents-docs/TODO.md](./.agents-docs/TODO.md) ... open to-do items. Check and update it when picking up or finishing work.
* [./.agents-docs/QUALITY_GATE.md](./.agents-docs/QUALITY_GATE.md) ... the verification gate to run before declaring a change complete.

# Rules and protocols

## General

* Seifert runs Terraform on behalf of its users: a control plane (API, Step Functions orchestrator, dashboard) and a runner on Lambda, ECS or CodeBuild. It follows errtraq's model: ports and adapters, and one typed deployment config that wires the runtime and generates the Terraform that provisions it.
* **Layering**: `packages/core` and `packages/http` use only their own ports and Web-standard APIs (fetch, WebCrypto, streams, URL, TextEncoder). No `node:*` imports, no Node globals (`Buffer`, `process`), no cloud SDKs. They must also run inside Oganesson. `packages/runner` is a Node program and is exempt.
* Adapters (`packages/adapters/*`) depend on `core`, never on each other. Platforms (`packages/platforms/*`) compose adapters; only the CLI imports platforms.
* Every adapter package exports exactly the triple `manifest`, `create(config, bindings)`, `infra`. No Terraform logic in TypeScript beyond the declarative `infra` descriptor; real resources live in `infra/modules/<provider>/<component>` as HCL.
* Code forked from errtraq starts with a provenance note (source path and commit) and is listed in `THIRD_PARTY_NOTICES.md`. The fork is not kept in sync with errtraq.
* No silent degradation: reject unsupported combinations at validation, naming the setting's path.
* Do exactly the task slice in the brief (for example "S0"). Do not start the next slice. Leave a `TODO(<slice>)` comment where a later slice plugs in.

## File management

* Summary documents go under `./.agents-docs`. Temporary files go under `./.agents-workspace/tmp` (git-ignored), not `/tmp`.
* Never delete user files without permission.
* Stay inside this repository. Do not touch cloud accounts or run `terraform apply`.

## Building

* pnpm workspace, TypeScript strict, ESM only, Node `^22.18.0 || >=23.6.0`. Package names are `@moriyoshi/seifert-<name>`.
* Validation: zod. HTTP: Hono. Keep dependencies minimal and justify each new one. Install scripts run only for packages listed under `allowBuilds` in `pnpm-workspace.yaml`.
* The standard gate for any change:
  ```
  pnpm typecheck
  pnpm lint
  pnpm test
  ```

## Testing

* Tests: vitest, colocated as `*.test.ts`.
* An adapter is not done until the matching contract suite from `packages/testing` passes against it.
* `pnpm test` must run without external daemons, network access or cloud credentials. Tests that need an emulator are opt-in and skip when it is absent.

## Git

* Commit coherent units of work that pass the gate. Message format: `<slice>: <summary>` (for example `S0: fork the infra provisioner`).
* Stage only the files you changed (`git add <paths>`), never `git add -A`. Do not rewrite history. Push only when asked.

## Documentation

* Finish every task with a short report: what was built, what was verified (commands and results), and anything found wrong or underspecified in `ARCHITECTURE.md`.
* Append durable findings to the end of `./.agents-docs/JOURNAL.md` as a dated `## YYYY-MM-DD — <title>` entry.
* Repo-authored documentation uses half-width parentheses and colons only.
