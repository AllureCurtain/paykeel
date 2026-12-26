import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  getArgFlag,
  getArgValue,
  listLatestRuns,
  readHistoryTail,
  SANDBOX_RUNS_DIR,
} from "./_state.mjs";

const asJson = getArgFlag("json");
const inspectTarget = getArgValue("run");

if (inspectTarget) {
  const candidates = [
    inspectTarget,
    join(SANDBOX_RUNS_DIR, inspectTarget),
    join(SANDBOX_RUNS_DIR, `${inspectTarget}.json`),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    console.error(`Run state file not found for "${inspectTarget}".`);
    process.exit(1);
  }
  const content = readFileSync(found, "utf8");
  console.log(content);
  process.exit(0);
}

const latest = listLatestRuns();
const history = readHistoryTail(15);

if (asJson) {
  console.log(
    JSON.stringify(
      {
        latest: latest.map((entry) => entry.state),
        recentHistory: history,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

console.log("=== Paykeel Sandbox / Live Verification Status ===\n");

if (latest.length === 0) {
  console.log("No recorded runs yet (.sandbox-runs/ is empty).");
  console.log("Run e.g. `node scripts/sandbox/stripe.mjs` or `node scripts/sandbox/creem.mjs`.");
  process.exit(0);
}

for (const { state } of latest) {
  const a = state.artifacts ?? {};
  const badge =
    state.status === "passed"
      ? "PASS"
      : state.status === "waiting_manual"
        ? "WAIT"
        : state.status === "failed"
          ? "FAIL"
          : state.status.toUpperCase();

  console.log(
    `[${badge}] ${state.provider}:${state.mode}  action=${state.action}  commit=${state.gitCommit}  updated=${state.updatedAt}`,
  );
  console.log(`       file=${state.runFile}`);
  const idParts = [];
  if (a.orderId) idParts.push(`orderId=${a.orderId}`);
  if (a.providerOrderId) idParts.push(`providerOrderId=${a.providerOrderId}`);
  if (a.lastOrderStatus) idParts.push(`orderStatus=${a.lastOrderStatus}`);
  if (a.amount !== undefined && a.currency) idParts.push(`amount=${a.amount} ${a.currency}`);
  if (a.refundId) idParts.push(`refundId=${a.refundId}`);
  if (a.providerRefundId) idParts.push(`providerRefundId=${a.providerRefundId}`);
  if (a.lastRefundStatus) idParts.push(`refundStatus=${a.lastRefundStatus}`);
  if (a.subscriptionId) idParts.push(`subscriptionId=${a.subscriptionId}`);
  if (a.lastRequestId) idParts.push(`requestId=${a.lastRequestId}`);
  if (idParts.length > 0) {
    console.log(`       ${idParts.join(" | ")}`);
  }

  const passedCount = (state.steps ?? []).filter((s) => s.status === "passed").length;
  const skippedCount = (state.steps ?? []).filter((s) => s.status === "skipped").length;
  const failedSteps = (state.steps ?? []).filter((s) => s.status === "failed");
  console.log(
    `       steps: ${passedCount} passed, ${skippedCount} skipped, ${failedSteps.length} failed`,
  );

  if (state.manualAction) {
    console.log(`       manual: ${state.manualAction.message}`);
    for (const cmd of state.manualAction.nextCommands ?? []) {
      console.log(`         -> ${cmd}`);
    }
  }
  if (state.error) {
    const failedName = failedSteps[0]?.name ?? "unknown";
    console.log(
      `       error @ ${failedName}: code=${state.error.code ?? "error"}` +
        `${state.error.isWriteUnknown ? " [WRITE_UNKNOWN]" : ""} — ${state.error.message}`,
    );
  }
  console.log("");
}

if (history.length > 0) {
  console.log(`=== Recent Run History (last ${history.length}) ===`);
  for (const h of history) {
    console.log(
      `  ${h.finishedAt}  ${h.provider}:${h.mode} (${h.action})  ${h.status}` +
        `${h.providerOrderId ? `  order=${h.providerOrderId}` : ""}` +
        `${h.lastOrderStatus ? ` [${h.lastOrderStatus}]` : ""}` +
        `${h.failedStep ? `  FAILED@${h.failedStep}(${h.errorCode ?? "err"})` : ""}`,
    );
  }
}
