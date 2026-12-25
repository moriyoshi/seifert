# Quality gate

Run before declaring any change complete:

```
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint      # biome + scripts/check-layering.mjs
pnpm test
pnpm build     # tsc -b over every project in tsconfig.json, the runner bundle, the dashboard SPA (vite build,
               # which fails when an asset exceeds the 512 KiB budget)
```

A new package must be added to `tsconfig.json` (references), to `tsconfig.tests.json` (`paths`, and `include` when
it is Web-standard) or `tsconfig.node-tests.json` (`include` when it uses Node), and must pass all of the above.

The dashboard SPA (`packages/ui`) is the exception: it is bundled by Vite, not built by `tsc -b`, so it is
typechecked by its own `packages/ui/tsconfig.json` (part of `pnpm typecheck`) and its tests run in `pnpm test`.
