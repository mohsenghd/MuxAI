# Dependency audit

Run 2026-12-23 against the public npm registry (`https://registry.npmjs.org/`), pnpm 12.25.1.
It sends package names and versions only. An advisory database changes daily: re-run before every
release.

Re-run the same day after `undici` 8.14.1 became a direct dependency of `packages/gateway` (it was
already installed as a development dependency): the four commands gave the same results, and
`undici` is now listed as a production package (MIT) in `licences.md` and the SBOM.

Re-run on 2026-12-24 (local time), nothing installed: the four commands gave the same results.

## Result

| Command | Result |
|---|---|
| `pnpm audit` | 4 advisories: **0 critical**, 2 high, 2 moderate |
| `pnpm audit --prod` | No known vulnerabilities found |
| `pnpm audit signatures` | 961 packages have verified registry signatures |
| `pnpm audit deprecations` | 1: `node-abort-controller` 3.1.1 (via `bullmq`), obsolete polyfill, no security advisory |

All four come from development dependencies. None is imported by the API, worker or web code.
Two of them sit under the Prisma CLI, which `start.ps1` does run (`generate`, `migrate deploy`), so
they are part of operation, not only of development.

## Triage

| Severity | Package | Path | Advisory | Reachable in MuxAI? | Action |
|---|---|---|---|---|---|
| high | `effect` 3.20.0 (patched 3.22.1) | `@muxai/database > prisma > @prisma/config > effect` | [GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw): ReDoS in a compiled `Schema.TemplateLiteral` regex | No. The CLI only reads the repository's own `prisma.config.ts`, and no user input reaches it. `@prisma/config` 7.10.1 does not contain `TemplateLiteral` | Not overridden in this release (below) |
| high | `mysql2` 3.24.4 (patched 3.25.0) | `@muxai/database > prisma > mysql2` | [GHSA-f763-mv98-7rv9](https://github.com/advisories/GHSA-f763-mv98-7rv9): SQL injection when the MySQL server uses `NO_BACKSLASH_ESCAPES` | No. MuxAI connects to PostgreSQL only; no MySQL connection exists | Not overridden in this release (below) |
| moderate | `minimatch` 9.0.9 (patched 11.x) | `@muxai/api > @swc/cli > minimatch` | [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249): denial of service in glob expansion | No. Build step only; its patterns come from the command line in `package.json` and `start.ps1` | None. No patched 9.x exists and `@swc/cli` 0.8.2 (latest) requires `^9` |
| moderate | `minimatch` 9.0.9 | same | [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4): `minimatch.escape()` output can over- or under-match | No. Same build step | None, as above |

## Decision (ASTRA, 2026-12-23 20:15Z): no overrides in this release

The two proposed overrides are **not** applied: there is no critical finding, `pnpm audit --prod` is
clean, all four findings are development-only and unreachable, and both overrides would replace
versions that Prisma 7.10.1 pins exactly (the migration tooling). This is a residual risk, to be
re-checked at every release.

## Upgrades considered

1. The overrides, for `pnpm-workspace.yaml`:

   ```yaml
   overrides:
     'effect@3.20.0': 3.22.6
     'mysql2@<3.25.0': 3.27.0
   ```

   Both override exact versions that Prisma 7.10.1 pins (the latest 7.x), so `prisma generate`,
   `prisma migrate deploy` on the Phase 1 upgrade fixture and `pnpm build` must be re-run.
2. Prisma 8 (latest 8.0.1) is a major version and is not proposed. Its `@prisma/config` still
   depends on `effect` 3.20.0.
3. `minimatch`: wait for an `@swc/cli` release that moves to a patched line.

## Not covered by `pnpm audit`

The bundled PostgreSQL 18.7 (with OpenSSL 3.5.9, libcurl 8.23.0 and the other libraries listed in
`licences.md`), Microsoft Garnet 2.2.14 and its .NET assemblies, Node.js and the .NET runtime are
not npm packages. They were **not** checked against any vulnerability database. An operator must
track their advisories or use their own patched PostgreSQL and Redis.

## Regenerate

```
pnpm audit
pnpm audit --prod
pnpm audit signatures
pnpm audit deprecations
node scripts/supply-chain.mjs
```

The last command rewrites `licences.md` and `sbom.cdx.json` (CycloneDX 1.7 from `pnpm sbom`, plus
the two bundled binaries; development dependencies carry `"scope": "excluded"`).
