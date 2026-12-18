## Summary

- What changed and why?

## Paykeel Invariants Checklist

- [ ] No `node:*` imports, `Buffer`, `process.*`, or external runtime `dependencies` introduced (`pnpm run check:edge`).
- [ ] All monetary amounts remain strictly validated positive safe integers in minor currency units.
- [ ] Mutating HTTP calls never auto-retry and surface `isWriteUnknown: true` on timeout/network failure.
- [ ] Webhook verification operates strictly on unmodified raw wire bytes before JSON parsing or decryption.
- [ ] Added or updated unit tests covering both Node.js and Cloudflare `workerd` (`pnpm run test` & `pnpm run test:workers`).
- [ ] `pnpm run check` passes completely.
- [ ] Added a changeset (`pnpm changeset`) if this change affects a published package.
