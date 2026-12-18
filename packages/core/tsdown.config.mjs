import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "internal/index": "src/internal/index.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  platform: "neutral",
});
