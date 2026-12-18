import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@paykeel/core/internal": resolve(rootDir, "packages/core/src/internal/index.ts"),
      "@paykeel/core": resolve(rootDir, "packages/core/src/index.ts"),
      "@paykeel/provider-stripe": resolve(rootDir, "packages/provider-stripe/src/index.ts"),
      "@paykeel/provider-creem": resolve(rootDir, "packages/provider-creem/src/index.ts"),
      "@paykeel/provider-alipay": resolve(rootDir, "packages/provider-alipay/src/index.ts"),
      "@paykeel/provider-wechat": resolve(rootDir, "packages/provider-wechat/src/index.ts"),
      "@paykeel/adapters": resolve(rootDir, "packages/adapters/src/index.ts"),
      "@paykeel/testing": resolve(rootDir, "packages/testing/src/index.ts"),
      "paykeel/core": resolve(rootDir, "packages/paykeel/src/core.ts"),
      "paykeel/stripe": resolve(rootDir, "packages/paykeel/src/stripe.ts"),
      "paykeel/creem": resolve(rootDir, "packages/paykeel/src/creem.ts"),
      "paykeel/alipay": resolve(rootDir, "packages/paykeel/src/alipay.ts"),
      "paykeel/wechat": resolve(rootDir, "packages/paykeel/src/wechat.ts"),
      "paykeel/adapters": resolve(rootDir, "packages/paykeel/src/adapters.ts"),
      "paykeel/testing": resolve(rootDir, "packages/paykeel/src/testing.ts"),
      paykeel: resolve(rootDir, "packages/paykeel/src/index.ts"),
    },
  },
  test: {
    include: ["packages/**/test/**/*.test.ts", "examples/**/test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      exclude: ["packages/paykeel/src/**/*.ts"],
      thresholds: {
        lines: 90,
        statements: 90,
        functions: 95,
        branches: 80,
      },
    },
  },
});
