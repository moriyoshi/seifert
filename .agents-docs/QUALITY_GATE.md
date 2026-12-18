# Quality gate

Run before declaring any change complete:

```
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint      # biome + scripts/check-layering.mjs
pnpm test
pnpm build     # tsc -b over every project in tsconfig.json
```

A new package must be added to `tsconfig.json` (references), to `tsconfig.tests.json` (`paths`, and `include` when
it is Web-standard) or `tsconfig.node-tests.json` (`include` when it uses Node), and must pass all of the above.
