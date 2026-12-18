# Journal

## 2026-12-18 — S0 started

- Workspace scaffolded after errtraq's layout (pnpm 12, TypeScript 5.9, Biome 2.5, Vitest 5). `minimumReleaseAge`
  is set to one day in `pnpm-workspace.yaml`.
- Fork base: errtraq `49f7ff726f9be0533f1f8999ad5fd6e897b5d3a1`. `packages/aws-signing` is forked verbatim except
  the default `RoleSessionName` (`seifert`).
- `scripts/layering.mjs` is adapted from errtraq without the Workers bundle checks; `core` and `http` may import
  only `zod`, `hono` and `@moriyoshi/seifert-core`.
