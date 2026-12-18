import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../..", import.meta.url));

function parseEnvLine(rawLine) {
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) return null;
  const eqIdx = line.indexOf("=");
  if (eqIdx <= 0) return null;
  const key = line.slice(0, eqIdx).trim();
  let value = line.slice(eqIdx + 1).trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    const quote = value[0];
    value = value.slice(1, -1);
    if (quote === '"') {
      value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"');
    }
  } else {
    value = value.replace(/\\n/g, "\n");
  }
  return [key, value];
}

export function loadSandboxEnv(filename = ".env.sandbox") {
  const filePath = join(rootDir, filename);
  if (existsSync(filePath)) {
    const content = readFileSync(filePath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const parsed = parseEnvLine(line);
      if (!parsed) continue;
      const [key, value] = parsed;
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } else {
    console.warn(`Note: ${filename} not found at ${filePath}; reading from process.env only.`);
  }
}

export function requireEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(
      `Missing required environment variable "${name}". Copy .env.sandbox.example to .env.sandbox and populate it.`,
    );
  }
  return val;
}

export function normalizePem(value) {
  return value.replace(/\\n/g, "\n").trim();
}

export function makeOrderId(prefix) {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `pk_${prefix}_${stamp}_${rand}`;
}

export function ensureDistBuilt() {
  const distIndex = join(rootDir, "packages", "paykeel", "dist", "index.js");
  if (!existsSync(distIndex)) {
    throw new Error("Built dist/ artifacts not found. Run `pnpm run build` first.");
  }
}
