import { execSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../..", import.meta.url));
export const SANDBOX_RUNS_DIR = join(rootDir, ".sandbox-runs");

export function getArgFlag(name, argv = process.argv.slice(2)) {
  const flag = name.startsWith("--") ? name : `--${name}`;
  return argv.includes(flag);
}

export function getArgValue(name, argv = process.argv.slice(2)) {
  const flag = name.startsWith("--") ? name : `--${name}`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flag) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        return next.trim();
      }
      return undefined;
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim();
    }
  }
  return undefined;
}

export function parsePositiveIntArg(name, fallback, argv = process.argv.slice(2)) {
  const raw = getArgValue(name, argv);
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer for --${name.replace(/^--/, "")}: "${raw}".`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`--${name.replace(/^--/, "")} must be a positive safe integer.`);
  }
  return value;
}

function getGitCommitShort() {
  try {
    return execSync("git rev-parse --short HEAD", {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

function ensureRunsDir() {
  if (!existsSync(SANDBOX_RUNS_DIR)) {
    mkdirSync(SANDBOX_RUNS_DIR, { recursive: true });
  }
}

function atomicWriteJson(filePath, data) {
  ensureRunsDir();
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

/**
 * Produces a log-safe error object (never includes upstream `raw` payloads or secrets).
 */
export function serializeErrorSafe(error) {
  if (error && typeof error === "object") {
    if (typeof error.toJSON === "function") {
      try {
        const serialized = error.toJSON();
        if (serialized && typeof serialized === "object") {
          return serialized;
        }
      } catch {
        // Fallback below.
      }
    }
    return {
      name: typeof error.name === "string" ? error.name : "Error",
      message: typeof error.message === "string" ? error.message : String(error),
      ...(typeof error.code === "string" ? { code: error.code } : {}),
      ...(typeof error.provider === "string" ? { provider: error.provider } : {}),
      ...(typeof error.statusCode === "number" ? { statusCode: error.statusCode } : {}),
      ...(typeof error.providerCode === "string" ? { providerCode: error.providerCode } : {}),
      ...(typeof error.requestId === "string" ? { requestId: error.requestId } : {}),
      ...(typeof error.isWriteUnknown === "boolean"
        ? { isWriteUnknown: error.isWriteUnknown }
        : {}),
    };
  }
  return { name: "Error", message: String(error) };
}

export function getLatestRunPath(provider, mode) {
  return join(SANDBOX_RUNS_DIR, `latest-${provider}-${mode}.json`);
}

export function loadLatestRun(provider, mode) {
  const filePath = getLatestRunPath(provider, mode);
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

export function listLatestRuns() {
  if (!existsSync(SANDBOX_RUNS_DIR)) return [];
  return readdirSync(SANDBOX_RUNS_DIR)
    .filter((name) => name.startsWith("latest-") && name.endsWith(".json"))
    .sort()
    .map((name) => {
      const fullPath = join(SANDBOX_RUNS_DIR, name);
      try {
        return { file: name, fullPath, state: JSON.parse(readFileSync(fullPath, "utf8")) };
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
}

export function readHistoryTail(limit = 15) {
  const historyPath = join(SANDBOX_RUNS_DIR, "history.jsonl");
  if (!existsSync(historyPath)) return [];
  const lines = readFileSync(historyPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines
    .slice(-limit)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
}

class StepSkippedSignal {
  constructor(reason) {
    this.reason = reason;
  }
}

/**
 * Durable incremental state recorder for sandbox and live-money verification runs.
 * Flushes state atomically to `.sandbox-runs/` before and after every step so crashes,
 * timeouts (`isWriteUnknown: true`), or manual browser checkout pauses never lose IDs.
 */
export function createRunRecorder({ provider, mode, action = "smoke", initialArtifacts = {} }) {
  ensureRunsDir();
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "Z");
  const rand = Math.random().toString(36).slice(2, 6);
  const runId = `${provider}_${mode}_${stamp}_${rand}`;
  const runFilePath = join(SANDBOX_RUNS_DIR, `${runId}.json`);
  const latestFilePath = getLatestRunPath(provider, mode);
  const historyFilePath = join(SANDBOX_RUNS_DIR, "history.jsonl");

  const state = {
    schemaVersion: 1,
    runId,
    runFile: `.sandbox-runs/${runId}.json`,
    provider,
    mode,
    action,
    status: "running",
    gitCommit: getGitCommitShort(),
    startedAt: now.toISOString(),
    updatedAt: now.toISOString(),
    finishedAt: null,
    artifacts: { ...initialArtifacts },
    steps: [],
    manualAction: null,
    error: null,
  };

  let historyAppended = false;

  function flush() {
    state.updatedAt = new Date().toISOString();
    atomicWriteJson(runFilePath, state);
    atomicWriteJson(latestFilePath, state);
  }

  function appendHistoryOnce() {
    if (historyAppended) return;
    historyAppended = true;
    const summary = {
      runId: state.runId,
      runFile: state.runFile,
      provider: state.provider,
      mode: state.mode,
      action: state.action,
      status: state.status,
      gitCommit: state.gitCommit,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt ?? state.updatedAt,
      orderId: state.artifacts.orderId ?? null,
      providerOrderId: state.artifacts.providerOrderId ?? null,
      refundId: state.artifacts.refundId ?? null,
      providerRefundId: state.artifacts.providerRefundId ?? null,
      subscriptionId: state.artifacts.subscriptionId ?? null,
      lastOrderStatus: state.artifacts.lastOrderStatus ?? null,
      lastRefundStatus: state.artifacts.lastRefundStatus ?? null,
      lastRequestId: state.artifacts.lastRequestId ?? null,
      failedStep: state.steps.find((s) => s.status === "failed")?.name ?? null,
      errorCode: state.error?.code ?? null,
      isWriteUnknown: state.error?.isWriteUnknown ?? false,
    };
    appendFileSync(historyFilePath, `${JSON.stringify(summary)}\n`, "utf8");
  }

  function mergeArtifacts(patch) {
    if (!patch || typeof patch !== "object") return;
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) {
        state.artifacts[key] = value;
      }
    }
    flush();
  }

  function onSignal(sig) {
    if (state.status === "running") {
      state.status = "interrupted";
      state.finishedAt = new Date().toISOString();
      state.error = { name: "Signal", message: `Interrupted by ${sig}` };
      flush();
      appendHistoryOnce();
      console.error(
        `\n[${provider}:${mode}] Interrupted (${sig}). State saved to ${state.runFile}`,
      );
    }
    process.exit(130);
  }

  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));

  // Persist initial state immediately before any network traffic.
  flush();
  console.log(`[${provider}:${mode}] Run ${runId} (action=${action}, log=${state.runFile})`);

  return {
    runId,
    runFilePath,
    state,
    mergeArtifacts,

    async step(name, fn, options = {}) {
      const index = state.steps.length + 1;
      if (options.beforeArtifacts) {
        mergeArtifacts(options.beforeArtifacts);
      }

      const startedMs = Date.now();
      const entry = {
        index,
        name,
        status: "running",
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: null,
        durationMs: null,
        requestId: null,
        detail: null,
        error: null,
      };
      state.steps.push(entry);
      flush();

      const ctx = {
        note(detail) {
          entry.detail = detail;
        },
        setRequestId(requestId) {
          if (requestId) {
            entry.requestId = requestId;
            state.artifacts.lastRequestId = requestId;
          }
        },
        mergeArtifacts(patch) {
          mergeArtifacts(patch);
        },
        skip(reason) {
          throw new StepSkippedSignal(reason);
        },
      };

      console.log(`[${provider}:${mode}] Step ${index}: ${name}...`);
      try {
        const result = await fn(ctx);
        entry.status = "passed";
        entry.finishedAt = new Date().toISOString();
        entry.durationMs = Date.now() - startedMs;
        flush();
        const reqSuffix = entry.requestId ? ` [requestId=${entry.requestId}]` : "";
        const detailSuffix =
          typeof entry.detail === "string"
            ? ` — ${entry.detail}`
            : entry.detail
              ? ` — ${JSON.stringify(entry.detail)}`
              : "";
        console.log(`  PASS (${entry.durationMs}ms)${reqSuffix}${detailSuffix}`);
        return result;
      } catch (err) {
        if (err instanceof StepSkippedSignal) {
          entry.status = "skipped";
          entry.finishedAt = new Date().toISOString();
          entry.durationMs = Date.now() - startedMs;
          entry.detail = err.reason;
          flush();
          console.log(`  SKIP — ${err.reason}`);
          return undefined;
        }
        const safeErr = serializeErrorSafe(err);
        entry.status = "failed";
        entry.finishedAt = new Date().toISOString();
        entry.durationMs = Date.now() - startedMs;
        if (safeErr.requestId) {
          entry.requestId = safeErr.requestId;
          state.artifacts.lastRequestId = safeErr.requestId;
        }
        entry.error = safeErr;
        state.status = "failed";
        state.finishedAt = entry.finishedAt;
        state.error = safeErr;
        flush();
        appendHistoryOnce();

        console.error(
          `  FAIL (${entry.durationMs}ms) code=${safeErr.code ?? "error"}` +
            `${safeErr.statusCode ? ` http=${safeErr.statusCode}` : ""}` +
            `${safeErr.requestId ? ` requestId=${safeErr.requestId}` : ""}` +
            `${safeErr.isWriteUnknown ? " [WRITE_UNKNOWN — RECONCILE BEFORE RETRY!]" : ""}`,
        );
        console.error(`  Message: ${safeErr.message}`);
        console.error(`  Full run state recorded at: ${state.runFile}`);
        if (safeErr.isWriteUnknown) {
          console.error(
            `  ACTION REQUIRED: Upstream write outcome is indeterminate. Run reconcile/status first instead of creating a new order/refund.`,
          );
        }
        throw err;
      }
    },

    async recordDiagnostics(diagFn) {
      return this.step("preflight.diagnostics", async (ctx) => {
        const result = await diagFn();
        const errors = result.checks.filter((c) => c.level === "error");
        const warns = result.checks.filter((c) => c.level === "warn");
        const passes = result.checks.filter((c) => c.level === "pass");
        ctx.mergeArtifacts({ diagnostics: result });
        for (const warn of warns) {
          console.log(`  WARN [${warn.id}] ${warn.message}${warn.hint ? ` (${warn.hint})` : ""}`);
        }
        if (!result.ok) {
          const summary = errors.map((e) => `[${e.id}] ${e.message}`).join("; ");
          throw new Error(`Offline config diagnostics failed: ${summary}`);
        }
        ctx.note(`ok (${passes.length} pass, ${warns.length} warn, 0 error)`);
        return result;
      });
    },

    markWaitingManual(message, nextCommands = []) {
      state.status = "waiting_manual";
      state.manualAction = { message, nextCommands };
      flush();
      appendHistoryOnce();
      console.log(`\n[${provider}:${mode}] WAITING FOR MANUAL ACTION: ${message}`);
      if (nextCommands.length > 0) {
        console.log("  Next commands:");
        for (const cmd of nextCommands) {
          console.log(`    ${cmd}`);
        }
      }
      console.log(`  State recorded at: ${state.runFile}`);
      console.log("  Inspect anytime:   node scripts/sandbox/status.mjs");
    },

    finishPassed(summary = "") {
      state.status = "passed";
      state.finishedAt = new Date().toISOString();
      flush();
      appendHistoryOnce();
      console.log(
        `\n[${provider}:${mode}] PASSED${summary ? ` — ${summary}` : ""} (state: ${state.runFile})`,
      );
    },
  };
}
