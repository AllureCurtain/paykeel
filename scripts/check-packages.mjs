import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const PACKAGES = [
  "core",
  "provider-stripe",
  "provider-creem",
  "provider-alipay",
  "provider-wechat",
  "adapters",
  "testing",
  "paykeel",
];

function run(cmd, args, cwd = rootDir) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const workDir = mkdtempSync(join(tmpdir(), "paykeel-pkg-check-"));
const failures = [];

try {
  for (const dirName of PACKAGES) {
    const pkgDir = join(rootDir, "packages", dirName);
    const packDir = mkdtempSync(join(workDir, `${dirName}-`));

    try {
      // `pnpm pack` rewrites `workspace:*` references to concrete versions just like `pnpm publish`.
      run("pnpm", ["pack", "--pack-destination", packDir], pkgDir);
      const tarballs = readdirSync(packDir).filter((f) => f.endsWith(".tgz"));
      if (tarballs.length !== 1) {
        throw new Error(`Expected 1 tarball in ${packDir}, found ${tarballs.length}`);
      }
      const tarballPath = join(packDir, tarballs[0]);

      // Extract tarball so publint inspects the exact packed package.json + files.
      run("tar", ["-xzf", tarballPath, "-C", packDir]);
      const unpackedDir = join(packDir, "package");

      run("pnpm", ["exec", "publint", "--strict", unpackedDir], rootDir);
      run("pnpm", ["exec", "attw", "--profile", "esm-only", tarballPath], rootDir);

      console.log(`  OK  packages/${dirName} (publint --strict + attw esm-only)`);
    } catch (error) {
      const stdout = typeof error.stdout === "string" ? error.stdout.trim() : "";
      const stderr = typeof error.stderr === "string" ? error.stderr.trim() : "";
      const detail = [error.message, stdout, stderr].filter(Boolean).join("\n");
      failures.push({ pkg: `packages/${dirName}`, detail });
      console.error(`  FAIL packages/${dirName}`);
    }
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error("\nPackage verification failures:");
  for (const f of failures) {
    console.error(`\n--- ${f.pkg} ---\n${f.detail}`);
  }
  process.exit(1);
}

console.log(`Package verification passed for all ${PACKAGES.length} publishable packages.`);
