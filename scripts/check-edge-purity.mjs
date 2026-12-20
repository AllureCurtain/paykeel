import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const packagesDir = join(rootDir, "packages");
const exampleSrcDir = join(rootDir, "examples", "cloudflare-worker", "src");

const BARE_BUILTINS = new Set(
  builtinModules.map((mod) => (mod.startsWith("node:") ? mod.slice(5) : mod)),
);
const BARE_BUILTIN_ROOTS = new Set([...BARE_BUILTINS].map((mod) => mod.split("/")[0]));

function isNodeBuiltinSpecifier(specifier) {
  if (specifier.startsWith("node:")) return true;
  if (BARE_BUILTINS.has(specifier)) return true;
  const slashIdx = specifier.indexOf("/");
  if (slashIdx > 0 && BARE_BUILTIN_ROOTS.has(specifier.slice(0, slashIdx))) {
    return true;
  }
  return false;
}

const GLOBAL_HOST_OBJECTS = new Set(["globalThis", "self", "window", "global"]);

const FORBIDDEN_IDENTIFIERS = new Map([
  ["Buffer", "Node global Buffer usage"],
  ["process", "Node global process usage"],
  ["__dirname", "CommonJS __dirname global"],
  ["__filename", "CommonJS __filename global"],
]);

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry) && !/\.d\.(ts|mts|cts)$/.test(entry)) {
      out.push(fullPath);
    }
  }
  return out;
}

const violations = [];
let scannedCount = 0;

function addViolation(file, sourceFile, node, rule) {
  const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const rawLines = sourceFile.text.split(/\r?\n/);
  violations.push({
    file: relative(rootDir, file),
    line: line + 1,
    rule,
    snippet: (rawLines[line] ?? "").trim().slice(0, 120),
  });
}

function getStringLiteralValue(node) {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
    return node.text;
  }
  return undefined;
}

/**
 * Returns true when an identifier node is a property key or declaration name rather than a
 * reference to a global runtime binding. `globalThis.Buffer` / `globalThis.process` are NOT
 * skipped because they explicitly access the host global object.
 */
function isPropertyOrDeclarationName(node) {
  const parent = node.parent;
  if (!parent) return false;

  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    const target = parent.expression;
    if (ts.isIdentifier(target) && GLOBAL_HOST_OBJECTS.has(target.text)) {
      return false;
    }
    return true;
  }
  if (ts.isQualifiedName(parent) && parent.right === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isMethodSignature(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isEnumMember(parent) && parent.name === node) return true;
  if (ts.isImportSpecifier(parent) && parent.propertyName === node) return true;
  if (ts.isExportSpecifier(parent) && (parent.propertyName === node || parent.name === node)) {
    return true;
  }
  if (ts.isBindingElement(parent) && (parent.propertyName === node || parent.name === node)) {
    return true;
  }
  if (ts.isVariableDeclaration(parent) && parent.name === node) return true;
  if (ts.isParameter(parent) && parent.name === node) return true;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return true;
  if (ts.isFunctionExpression(parent) && parent.name === node) return true;
  if (ts.isClassDeclaration(parent) && parent.name === node) return true;
  if (ts.isClassExpression(parent) && parent.name === node) return true;
  if (ts.isInterfaceDeclaration(parent) && parent.name === node) return true;
  if (ts.isTypeAliasDeclaration(parent) && parent.name === node) return true;
  if (ts.isEnumDeclaration(parent) && parent.name === node) return true;
  if (ts.isLabeledStatement(parent) && parent.label === node) return true;
  if (ts.isBreakOrContinueStatement(parent) && parent.label === node) return true;
  if (ts.isImportClause(parent) && parent.name === node) return true;
  if (ts.isNamespaceImport(parent) && parent.name === node) return true;
  if (ts.isImportEqualsDeclaration(parent) && parent.name === node) return true;
  return false;
}

function scanFile(file, options = {}) {
  scannedCount++;
  const source = readFileSync(file, "utf8");
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

  function checkSpecifier(node, specifier, kind) {
    if (isNodeBuiltinSpecifier(specifier)) {
      addViolation(file, sourceFile, node, `forbidden Node builtin ${kind} ("${specifier}")`);
    } else if (
      options.forbidInternalImport &&
      (specifier === "@paykeel/core/internal" || specifier.startsWith("@paykeel/core/internal/"))
    ) {
      addViolation(
        file,
        sourceFile,
        node,
        'forbidden application import of internal subpath ("@paykeel/core/internal")',
      );
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const specifier = getStringLiteralValue(node.moduleSpecifier);
      if (specifier !== undefined) checkSpecifier(node, specifier, "import");
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const specifier = getStringLiteralValue(node.moduleSpecifier);
      if (specifier !== undefined) checkSpecifier(node, specifier, "export");
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (ts.isExternalModuleReference(ref)) {
        const specifier = getStringLiteralValue(ref.expression);
        if (specifier !== undefined) checkSpecifier(node, specifier, "import require");
      }
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynamicImport) {
        const specifier = getStringLiteralValue(node.arguments[0]);
        if (specifier !== undefined) {
          checkSpecifier(node, specifier, isRequire ? "require" : "dynamic import");
        }
      }
    } else if (ts.isIdentifier(node)) {
      const rule = FORBIDDEN_IDENTIFIERS.get(node.text);
      if (rule && !isPropertyOrDeclarationName(node)) {
        addViolation(file, sourceFile, node, rule);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
}

for (const pkgName of readdirSync(packagesDir)) {
  const pkgDir = join(packagesDir, pkgName);
  if (!statSync(pkgDir).isDirectory()) continue;

  const pkgJsonPath = join(pkgDir, "package.json");
  try {
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    const deps = Object.keys(pkgJson.dependencies ?? {});
    for (const dep of deps) {
      if (!dep.startsWith("@paykeel/")) {
        violations.push({
          file: relative(rootDir, pkgJsonPath),
          line: 1,
          rule: "zero external runtime dependencies",
          snippet: `Forbidden external runtime dependency "${dep}"`,
        });
      }
    }
  } catch {
    // Ignore non-package directories
  }

  for (const sub of ["src", "dist"]) {
    const target = join(pkgDir, sub);
    try {
      if (!statSync(target).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const file of walkFiles(target)) {
      scanFile(file);
    }
  }
}

// Also verify the Cloudflare Worker example contains zero Node-only APIs, builtin imports,
// or internal `@paykeel/core/internal` imports.
try {
  if (statSync(exampleSrcDir).isDirectory()) {
    for (const file of walkFiles(exampleSrcDir)) {
      scanFile(file, { forbidInternalImport: true });
    }
  }
} catch {
  // Example directory absent
}

if (scannedCount === 0) {
  console.error("Edge purity check failed: no source or dist files found.");
  process.exit(1);
}

if (violations.length > 0) {
  console.error(
    "Edge purity violations detected (runtime code must be 100% Web Standard API with zero external runtime deps in packages/*):",
  );
  for (const v of violations) {
    console.error(`  - ${v.file}:${v.line} [${v.rule}] -> ${v.snippet}`);
  }
  process.exit(1);
}

console.log(
  `Edge purity check passed (${scannedCount} source/dist/example files scanned via TypeScript AST, zero Node-only APIs, zero external runtime dependencies).`,
);
