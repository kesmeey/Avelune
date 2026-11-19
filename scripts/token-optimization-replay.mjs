import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { compactWorkerContext } from "../src/worker-context.ts";
import { previewToolResult, toolPreviewBudget } from "../src/tool-output.ts";
import { prepareReviewEvidence } from "../src/review-context.ts";
import { AppDatabase } from "../src/database.ts";

const root = path.resolve(import.meta.dirname, ".."), args = process.argv.slice(2);
const arg = (key, fallback) => args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const previous = path.resolve(arg("--previous-workspace", "D:/gal/personal-agent-swe-20261117"));
const runRoot = path.join(previous, "bench/swe/runs/swe-tools-20261117-v2");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const sha = value => createHash("sha256").update(value).digest("hex");
const outcomes = read(path.join(runRoot, "outcomes.json")).filter(row => row.purpose === "formal");
const totals = { recordedModelCompletions: 0, beforeChars: 0, afterChars: 0, projectionsWithChanges: 0, replacedResultsAcrossProjections: 0 };
const cases = [], shell = { observedSuccessfulOrFailedResults: 0, beforeChars: 0, afterChars: 0 };
for (const outcome of outcomes) {
  const arm = outcome.arms.pruned;
  if (!arm?.caseRoot || !arm.provider?.requests) continue;
  const caseRoot = path.resolve(arm.caseRoot), relative = path.relative(runRoot, caseRoot);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw Error("Case evidence escapes the frozen run");
  const sessions = path.join(caseRoot, "app/memory/worker-sessions");
  const stats = { instanceId: outcome.instanceId, sessions: 0, skippedSessions: 0, recordedModelCompletions: 0, beforeChars: 0, afterChars: 0, projectionsWithChanges: 0, replacedResultsAcrossProjections: 0 };
  for (const name of fs.readdirSync(sessions).filter(name => name.endsWith(".jsonl"))) {
    const bytes = fs.readFileSync(path.join(sessions, name));
    const entries = bytes.toString("utf8").trim().split(/\r?\n/).map(JSON.parse);
    const children = new Map();
    for (const row of entries) if (row.parentId) children.set(row.parentId, (children.get(row.parentId) ?? 0) + 1);
    if (entries.some(row => row.type === "compaction") || [...children.values()].some(count => count > 1)) { stats.skippedSessions++; continue; }
    stats.sessions++;
    const messages = [];
    for (const entry of entries) {
      if (entry.type !== "message" || !entry.message) continue;
      const message = entry.message;
      if (message.role === "system") continue; // The SDK context hook excludes system messages.
      if (message.role === "assistant" && typeof message.usage?.input === "number" && message.usage.input > 0) {
        const before = JSON.stringify(messages), projection = compactWorkerContext(messages, { role: "worker" });
        if (JSON.stringify(messages) !== before) throw Error("Projection mutated the original recorded history");
        stats.recordedModelCompletions++;
        stats.beforeChars += projection.stats.beforeChars; stats.afterChars += projection.stats.afterChars;
        stats.projectionsWithChanges += Number(projection.stats.replacedResults > 0);
        stats.replacedResultsAcrossProjections += projection.stats.replacedResults;
      }
      if (message.role === "toolResult" && message.toolName === "bash" && message.content?.length === 1 && message.content[0]?.type === "text") {
        try {
          const value = JSON.parse(message.content[0].text);
          if (value.artifactId) {
            const preview = previewToolResult("bash", value, toolPreviewBudget("bash", 18000), value.artifactId);
            shell.observedSuccessfulOrFailedResults++; shell.beforeChars += JSON.stringify(value).length; shell.afterChars += JSON.stringify(preview).length;
          }
        } catch { /* Non-JSON tool failures are retained; no inferred replacement. */ }
      }
      messages.push(message);
    }
    // Hashes permit verification without publishing session contents or source code.
    stats.sourceSessions ??= []; stats.sourceSessions.push({ name, sha256: sha(bytes) });
  }
  for (const key of Object.keys(totals)) totals[key] += stats[key];
  cases.push(stats);
}

// Repack already captured handoffs, without invoking a reviewer or claiming
// that the replay establishes the correctness of any generated patch.
const replayRoot = path.join(root, "bench/token-optimization/replay");
fs.mkdirSync(replayRoot, { recursive: true });
const database = new AppDatabase(path.join(replayRoot, "evidence.sqlite")), reviews = [];
try {
  for (const outcome of outcomes) {
    const resultFile = outcome.arms.pruned?.caseRoot && path.join(outcome.arms.pruned.caseRoot, "app-result.json");
    if (!resultFile || !fs.existsSync(resultFile)) continue;
    for (const job of read(resultFile).jobs ?? []) {
      const identity = { runId: "replay-" + job.id, owner: "offline-replay", conversationId: "offline-replay", projectPath: job.cwd, mode: "research", role: "reviewer", actions: [] };
      const evidence = prepareReviewEvidence({ jobId: job.id, status: job.status, report: job.report, terminal: job.lastOutput ?? "" }, { database, identity, artifactRoot: path.join(replayRoot, "artifacts"), redact: value => value });
      const oldChars = `CA 报告（待核实）：${JSON.stringify(job.report ?? {}).slice(0, 20000)}\n\n终端快照（待核实）：\n${(job.lastOutput ?? "").slice(-12000)}`.length;
      reviews.push({ instanceId: outcome.instanceId, baselineHandoffChars: oldChars, optimizedHandoffChars: evidence.text.length, fullCapturedEvidenceChars: evidence.stats.fullChars, removedRepeatedTerminalLines: evidence.stats.removedRepeatedTerminalLines });
    }
  }
} finally { database.close(); }
const report = { measuredAt: new Date().toISOString(), paidRequests: 0, sourceRun: "swe-tools-20261117-v2", population: "All eight original environment-valid formal tasks, current/pruned arm; previously observed development traces",
  units: "Model-visible content JSON character accounting, not provider tokens, costs or a new solved-rate measurement",
  limitations: ["Request-only projection over previously saved linear sessions; branches/compactions are explicitly skipped", "Original traces predate medium-read archival, so only already recoverable results can be removed", "History and shell-preview reductions are separate diagnostics and cannot be added", "Handoff repacking includes new reference/trust metadata and may grow a short input", "No model sees the projected history in this replay; quality requires separate live tests"],
  history: { ...totals, reduction: totals.beforeChars ? 1 - totals.afterChars / totals.beforeChars : null }, shellPreviewOnly: { ...shell, reduction: shell.beforeChars ? 1 - shell.afterChars / shell.beforeChars : null }, cases, handoffs: reviews };
const output = path.join(root, "docs/benchmarks/token-efficiency-20261117/offline-replay.json");
fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ output, paidRequests: 0, history: report.history, shellPreviewOnly: report.shellPreviewOnly, handoffs: reviews.length }, null, 2));
