# Contributing to Paykeel

Thank you for your interest in contributing to Paykeel!

## Prerequisites

- Node.js `>= 22.0.0` for the local development and build toolchain (matches `engines.node` in root `package.json`; Node 22 LTS recommended). Built package artifacts support Node.js `>= 20.0.0` at runtime.
- pnpm `>= 9.0.0` (Corepack will automatically match `packageManager` in root `package.json`)

> **Runtime support:** Published packages target Node.js `>= 20`, Cloudflare Workers (without `nodejs_compat`), Deno, and Bun. CI exercises the built `dist/` smoke suite on Node 20, Cloudflare `workerd`, Deno, and Bun.

## Setup

```bash
pnpm install
pnpm run check
```

## Non-Negotiable Architecture Rules

1. **Zero Node-only runtime dependencies or APIs:** Packages under `packages/*` (and `examples/cloudflare-worker/src`) must use strictly Web Standard APIs (`fetch`, `crypto.subtle`, `TextEncoder`, `URLSearchParams`, etc.) with zero `node:*` imports, zero `Buffer`, zero `process.*`, and zero external npm runtime `dependencies`.
2. **Integer minor units only:** Never represent monetary amounts as floats.
3. **Never auto-retry payment writes:** Always use `edgeFetchRaw` with `operation: "write"` for mutating gateway calls so timeouts/drops surface `PaymentError { code: "network_error", isWriteUnknown: true }`.
4. **Keep `@paykeel/core/internal` internal:** Never re-export WebCrypto internals from `paykeel` or `paykeel/core`.
5. **Verify raw bytes first:** Webhook verification must authenticate unmodified raw wire bytes before parsing or decrypting.
6. **Follow Biome formatting and linting:** Run `pnpm run lint:fix` before opening a pull request.

## Verification Scripts

- `pnpm run lint` — Biome lint & formatting check.
- `pnpm run build` — Build ESM bundles and `.d.ts` files for all 8 packages via `tsdown`.
- `pnpm run typecheck` — Strict TypeScript checking across all packages and examples.
- `pnpm run check:edge` — TypeScript Compiler AST scan ensuring zero Node builtins/globals and zero external runtime dependencies.
- `pnpm run test` — Vitest suite on Node.js.
- `pnpm run test:workers` — Vitest suite on real Cloudflare `workerd` (without `nodejs_compat`).
- `pnpm run test:dist` — Direct Node ESM smoke test importing compiled `dist/` outputs without Vite aliases.
- `pnpm run check:packages` — Packs all 8 packages with `pnpm pack` and runs `publint --strict` and `attw --profile esm-only`.
- `pnpm run check:example` — Runs `wrangler deploy --dry-run` on `examples/cloudflare-worker`.
- `pnpm run test:coverage` — Runs Vitest with V8 coverage reporting.
- `pnpm run check` — Runs the complete CI gate.

## Versioning & Changesets

Paykeel uses [Changesets](https://github.com/changesets/changesets) with fixed versioning across all 8 publishable packages. For user-facing changes, run:

```bash
pnpm run changeset
```
