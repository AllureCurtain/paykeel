import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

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

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "of",
]);

/**
 * Strips JavaScript/TypeScript line and block comments while keeping newlines intact
 * and leaving string literals, template literal text, and regex literals untouched.
 */
function stripCommentsPreserveLines(source) {
  const out = [];
  const len = source.length;
  let i = 0;
  let canStartRegex = true;
  const templateBraceDepth = [];

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      out.push(ch);
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      out.push(" ", " ");
      i += 2;
      while (i < len && source[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < len) {
        if (source[i] === "*" && i + 1 < len && source[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < len) {
        const c = source[i];
        out.push(c);
        i++;
        if (c === "\\" && i < len) {
          out.push(source[i]);
          i++;
        } else if (c === quote) {
          break;
        }
      }
      canStartRegex = false;
      continue;
    }

    // Template literal
    if (ch === "`") {
      out.push(ch);
      i++;
      while (i < len) {
        const c = source[i];
        out.push(c);
        i++;
        if (c === "\\" && i < len) {
          out.push(source[i]);
          i++;
        } else if (c === "`") {
          canStartRegex = false;
          break;
        } else if (c === "$" && i < len && source[i] === "{") {
          out.push("{");
          i++;
          templateBraceDepth.push(0);
          canStartRegex = true;
          break;
        }
      }
      continue;
    }

    // Track braces inside template literal `${...}`
    if (templateBraceDepth.length > 0) {
      if (ch === "{") {
        templateBraceDepth[templateBraceDepth.length - 1]++;
        out.push(ch);
        i++;
        canStartRegex = true;
        continue;
      }
      if (ch === "}") {
        const depth = templateBraceDepth[templateBraceDepth.length - 1];
        if (depth === 0) {
          templateBraceDepth.pop();
          out.push(ch);
          i++;
          // Resume template literal text
          while (i < len) {
            const c = source[i];
            out.push(c);
            i++;
            if (c === "\\" && i < len) {
              out.push(source[i]);
              i++;
            } else if (c === "`") {
              canStartRegex = false;
              break;
            } else if (c === "$" && i < len && source[i] === "{") {
              out.push("{");
              i++;
              templateBraceDepth.push(0);
              canStartRegex = true;
              break;
            }
          }
          continue;
        }
        templateBraceDepth[templateBraceDepth.length - 1] = depth - 1;
        out.push(ch);
        i++;
        canStartRegex = false;
        continue;
      }
    }

    // Regex literal
    if (ch === "/" && canStartRegex) {
      out.push(ch);
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        out.push(c);
        i++;
        if (c === "\\" && i < len) {
          out.push(source[i]);
          i++;
        } else if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          while (i < len && /[a-z]/i.test(source[i])) {
            out.push(source[i]);
            i++;
          }
          break;
        } else if (c === "\n") {
          break;
        }
      }
      canStartRegex = false;
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) {
        i++;
      }
      const word = source.slice(start, i);
      out.push(word);
      canStartRegex = REGEX_PREV_KEYWORDS.has(word);
      continue;
    }

    // Punctuation
    out.push(ch);
    i++;
    canStartRegex = "([{:;,=!?&|+-*%^~<>".includes(ch);
  }

  return out.join("");
}

/**
 * Replaces string literal contents (outside import/export/require specifiers) only when checking
 * bare identifier globals like `Buffer` so legitimate error messages do not trigger false positives.
 */
function maskStringLiterals(line) {
  return line
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, "``");
}

const IMPORT_SPECIFIER_RE =
  /(?:\b(?:import|export)\b[^"'`]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;

const FORBIDDEN_GLOBALS = [
  {
    name: "Node global Buffer usage",
    regex: /\bBuffer\b/,
  },
  {
    name: "Node global process usage",
    regex:
      /\bprocess\.(?:env|cwd|nextTick|argv|exit|platform|versions|version|stdout|stderr|stdin|hrtime|pid|ppid|kill|binding|dlopen)\b/,
  },
  {
    name: "CommonJS __dirname / __filename globals",
    regex: /\b(?:__dirname|__filename)\b/,
  },
];

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (/\.(ts|mts|js|mjs|cjs)$/.test(entry) && !/\.d\.(ts|mts|cts)$/.test(entry)) {
      out.push(fullPath);
    }
  }
  return out;
}

const violations = [];
let scannedCount = 0;

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function scanFile(file, options = {}) {
  scannedCount++;
  const rawContent = readFileSync(file, "utf8");
  const stripped = stripCommentsPreserveLines(rawContent);
  const rawLines = rawContent.split(/\r?\n/);
  const lines = stripped.split(/\r?\n/);

  // Scan full comment-stripped text so multi-line `import {\n  ...\n} from "node:..."`
  // declarations are always caught.
  IMPORT_SPECIFIER_RE.lastIndex = 0;
  for (
    let match = IMPORT_SPECIFIER_RE.exec(stripped);
    match !== null;
    match = IMPORT_SPECIFIER_RE.exec(stripped)
  ) {
    const specifier = match[1];
    const lineNum = lineNumberAt(stripped, match.index);
    if (isNodeBuiltinSpecifier(specifier)) {
      violations.push({
        file: relative(rootDir, file),
        line: lineNum,
        rule: `forbidden Node builtin import/require ("${specifier}")`,
        snippet: (rawLines[lineNum - 1] ?? "").trim().slice(0, 120),
      });
    } else if (options.forbidInternalImport && specifier === "@paykeel/core/internal") {
      violations.push({
        file: relative(rootDir, file),
        line: lineNum,
        rule: 'forbidden application import of internal subpath ("@paykeel/core/internal")',
        snippet: (rawLines[lineNum - 1] ?? "").trim().slice(0, 120),
      });
    }
  }

  lines.forEach((line, index) => {
    const codeOnly = maskStringLiterals(line);
    for (const rule of FORBIDDEN_GLOBALS) {
      if (rule.regex.test(codeOnly)) {
        violations.push({
          file: relative(rootDir, file),
          line: index + 1,
          rule: rule.name,
          snippet: rawLines[index].trim().slice(0, 120),
        });
      }
    }
  });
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
  `Edge purity check passed (${scannedCount} source/dist/example files scanned, zero Node-only APIs, zero external runtime dependencies).`,
);
