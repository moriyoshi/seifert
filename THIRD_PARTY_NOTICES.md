# Third-party notices

## errtraq

Parts of Seifert are forked from [errtraq](https://github.com/moriyoshi/errtraq) at commit
`49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1` (2026-12-18). Each forked or adapted file starts with a note naming its
errtraq source path. The fork is deliberate and is not kept in sync; see "Founding decisions" in
[ARCHITECTURE.md](./ARCHITECTURE.md).

Forked so far:

- `packages/aws-signing` (from `packages/aws-signing`)
- `scripts/layering.mjs` (adapted from `scripts/layering.mjs`)
- `packages/core/src/deployment-*.ts`, `deployment.ts` (from `packages/core/src/stack-*.ts`, `stack.ts`), with the
  test suite `deployment.test.ts` (from `stack.test.ts`)
- `packages/core/src/ports.ts` (`Logger` and `SecretSource` from `packages/core/src/ports.ts`)
- `packages/core/src/token-signer.ts`, `seifert-jwt.ts` (from `token-signer.ts`, `errtraq-jwt.ts`) and
  `token-signer.test.ts`
- `packages/infra-gen` (from `packages/infra-gen`)
- `packages/testing/src/token-signer-contract.ts`, `fake-kms.ts` (from `packages/testing/src`, AWS parts only)
- `packages/adapters/signer-aws-kms`, `packages/adapters/signer-secret` (from `packages/adapters`)
- `packages/core/src/auth-settings.ts` and `claims.ts` (from `packages/core/src/auth-settings.ts`), with
  `grants.test.ts` (from `packages/core/src/grants.test.ts`)
- `packages/http/src/jwt.ts`, `identity-proxy.ts`, `auth.ts` (from `packages/http/src`), with `jwt.test.ts`
  (from `packages/testing/src/auth-jwt.test.ts`), `auth.test.ts` (adapted from
  `packages/testing/src/auth-api.test.ts` and `auth-issuers.test.ts`) and `test-support/jwt-fixtures.ts` (from
  `packages/testing/src/jwt-fixtures.ts`)
- `infra/modules/aws/{lambda-app,dynamodb,s3,kms-signing-key,alb-lambda-target,private-network}` and
  `infra/modules/aws/output-shapes.json` (from `infra/modules/aws`, unchanged apart from provenance headers; the
  shapes file is trimmed to these modules); in S4 `dynamodb` was rewritten for Seifert's table and `s3` lost
  errtraq's prefixes and lifecycle rules, and in S6c `lambda-app` was adapted to Seifert's control plane
  (errtraq's triggers, bootstrap, image functions, URLs, auth, UI and ALB inputs removed, the registry object and
  the HTTP API added) and its test suite rewritten, and in S10 `alb-lambda-target` was adapted to the dashboard
  (`/api/*`, the `seifert-<name>` cookie, `session_timeout`) and `lambda-app` gained its `dashboard_alb` input;
  in S11b `lambda-app` gained its hosted `reviewers` (through Seifert's own `reference-reviewer` module);
  errtraq's `static-site` was forked in S0 and removed in S10 (the dashboard function serves its own assets),
  keeping their provenance headers
- `infra/modules/aws/reviewer-lambda/main.tf` (S11b): the public key's JWK extraction, copied from
  `kms-signing-key` (from errtraq's `infra/modules/aws/kms-signing-key/main.tf`)
- `packages/adapters/store-dynamodb/src/errors.ts` (from `packages/adapters/store-dynamodb/src/errors.ts`),
  `client.ts` (the endpoint check and request mapping of `runtime.ts`, the item size check of
  `repository-base.ts`) and `contract.emulated.test.ts` (adapted from the same file and
  `scripts/aws-emulated/shapes.mjs`)

```
MIT License

Copyright (c) 2026 Moriyoshi Koizumi

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
