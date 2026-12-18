import { defineConfig } from "tsdown";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/core.ts",
    "src/stripe.ts",
    "src/creem.ts",
    "src/alipay.ts",
    "src/wechat.ts",
    "src/adapters.ts",
    "src/testing.ts",
  ],
  format: ["esm"],
  dts: true,
  clean: true,
  platform: "neutral",
  deps: {
    neverBundle: [
      "@paykeel/core",
      "@paykeel/provider-stripe",
      "@paykeel/provider-creem",
      "@paykeel/provider-alipay",
      "@paykeel/provider-wechat",
      "@paykeel/adapters",
      "@paykeel/testing",
    ],
  },
});
