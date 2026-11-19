import { createHash } from "node:crypto";

export interface WorkerContextOptions {
  role?: string;
  enabled?: boolean;
  /** Model-visible characters, not an estimate of provider tokens. */
  triggerChars?: number;
  targetChars?: number;
  minimumResultChars?: number;
  keepRecentTurns?: number;
}

export interface WorkerContextStats {
  version: 1;
  beforeChars: number;
  afterChars: number;
  triggerChars: number;
  targetChars: number;
  replacedResults: number;
  artifactReceipts: number;
  duplicateReadReceipts: number;
  keptRecentResults: number;
  keptErrorResults: number;
  keptLatestReads: number;
  keptWithoutReference: number;
  overTarget: boolean;
}

type Message = Record<string, any>;
interface Call { index: number; turn: number; name: string }
interface Result {
  index: number;
  call: Call;
  id: string;
  name: string;
  data: Record<string, any>;
  text: string;
  chars: number;
  readKey?: string;
}

const defaults = { triggerChars: 32000, targetChars: 24000, minimumResultChars: 3000, keepRecentTurns: 4 };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const artifactId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,160}$/.test(value);
const errorOutput = /\b(?:FAIL(?:ED|URE|URES)?|ERRORS?|Traceback|AssertionError|\w*Exception|unverified|unknown)\b|失败|异常|未通过|未验证|permission denied|not found/iu;

/** Only content/arguments are model-visible. SDK details, usage and timestamps are not. */
function visibleChars(message: Message): number {
  const content = message.content;
  return (typeof content === "string" ? content.length : JSON.stringify(content ?? []).length)
    + String(message.role ?? "").length + String(message.toolName ?? "").length + String(message.toolCallId ?? "").length;
}

function readKey(data: Record<string, any>): string | undefined {
  if (typeof data.path !== "string" || typeof data.hash !== "string" || !data.hash
    || !integer(data.offset) || !integer(data.nextOffset) || typeof data.text !== "string") return;
  return JSON.stringify([data.path, data.hash, data.offset, data.nextOffset, data.totalLines, sha(data.text)]);
}

function resultOf(message: Message, index: number, call: Call): Result | undefined {
  if (message.role !== "toolResult" || message.isError !== false || message.toolName !== call.name
    || !["read", "bash"].includes(call.name) || !Array.isArray(message.content)
    || message.content.length !== 1 || message.content[0]?.type !== "text"
    || typeof message.content[0].text !== "string") return;
  const text = message.content[0].text;
  let data: unknown;
  try { data = JSON.parse(text); } catch { return; }
  if (!object(data) || data.error || data.ok === false || data.contextReceipt) return;
  if (call.name === "bash" && (data.ok !== true || data.exitCode !== 0
    || typeof data.output !== "string" || errorOutput.test(data.output))) return;
  const key = call.name === "read" ? readKey(data) : undefined;
  if (call.name === "read" && !key) return;
  return { index, call, id: message.toolCallId, name: call.name, data, text, chars: text.length, readKey: key };
}

/**
 * A request-only projection of worker history. Never edits user/assistant/system
 * messages, persisted sessions, tool call arguments, write receipts or failures.
 * Old successful bodies are replaceable only when an artifact can recover them,
 * or a later retained read has exactly the same path/version/range/body.
 * It is deliberately a soft budget: evidence wins over fitting the target.
 */
export function compactWorkerContext<T extends Message>(
  messages: readonly T[], options: WorkerContextOptions = {},
): { messages: T[]; stats: WorkerContextStats } {
  const config = { ...defaults, ...options };
  for (const key of ["triggerChars", "targetChars", "minimumResultChars", "keepRecentTurns"] as const) {
    if (!integer(config[key]) || config[key] < 1) throw new Error("Invalid worker context budget: " + key);
  }
  if (config.targetChars > config.triggerChars) throw new Error("Worker context target exceeds trigger");
  const beforeChars = messages.reduce((sum, message) => sum + visibleChars(message), 0);
  const stats: WorkerContextStats = {
    version: 1, beforeChars, afterChars: beforeChars, triggerChars: config.triggerChars, targetChars: config.targetChars,
    replacedResults: 0, artifactReceipts: 0, duplicateReadReceipts: 0,
    keptRecentResults: 0, keptErrorResults: 0, keptLatestReads: 0, keptWithoutReference: 0,
    overTarget: beforeChars > config.targetChars,
  };
  const output = [...messages];
  if (options.role !== "worker" || options.enabled === false || beforeChars <= config.triggerChars) return { messages: output, stats };

  const calls = new Map<string, Call>(), duplicateIds = new Set<string>(), resultCounts = new Map<string, number>();
  let turns = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role === "assistant") {
      if (Array.isArray(message.content)) for (const content of message.content) {
        if (content?.type !== "toolCall" || typeof content.id !== "string" || typeof content.name !== "string") continue;
        if (calls.has(content.id)) duplicateIds.add(content.id);
        else calls.set(content.id, { index, turn: turns, name: content.name });
      }
      turns++;
    }
    if (message.role === "toolResult" && typeof message.toolCallId === "string")
      resultCounts.set(message.toolCallId, (resultCounts.get(message.toolCallId) ?? 0) + 1);
  }
  const results: Result[] = [], latestPath = new Map<string, number>(), duplicateRead = new Map<string, Result>();
  for (const [index, message] of messages.entries()) {
    if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    let body: any;
    if (Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === "text") {
      try { body = JSON.parse(message.content[0].text); } catch { /* Unknown formats stay intact. */ }
    }
    const failed = (data: any) => object(data) && (data.ok === false || data.error
      || (message.toolName === "bash" && (typeof data.exitCode === "number" && data.exitCode !== 0
        || typeof data.output === "string" && errorOutput.test(data.output))));
    if (message.isError || failed(message.details) || failed(body)) {
      stats.keptErrorResults++;
      continue;
    }
    const call = calls.get(message.toolCallId);
    if (!call || call.index >= index || duplicateIds.has(message.toolCallId) || resultCounts.get(message.toolCallId) !== 1) continue;
    const result = resultOf(message, index, call);
    if (!result) continue;
    results.push(result);
    if (result.name === "read") {
      latestPath.set(result.data.path, index);
      duplicateRead.set(result.readKey!, result);
    }
  }
  // Keep the final exact read in each duplicate group as a real body; never make
  // a chain of references to another elided result or to an earlier file version.
  const canonicalReads = new Set([...duplicateRead.values()].map(result => result.index));
  const protectedIndexes = new Set<number>();
  for (const result of results) {
    if (result.call.turn >= turns - config.keepRecentTurns) { protectedIndexes.add(result.index); stats.keptRecentResults++; }
    if (result.name === "read" && latestPath.get(result.data.path) === result.index) {
      protectedIndexes.add(result.index); stats.keptLatestReads++;
    }
  }
  for (const result of results) {
    if (stats.afterChars <= config.targetChars) break;
    if (result.chars < config.minimumResultChars || protectedIndexes.has(result.index)) continue;
    const laterRead = result.readKey ? duplicateRead.get(result.readKey) : undefined;
    const duplicate = laterRead && laterRead.index > result.index && canonicalReads.has(laterRead.index);
    const archive = artifactId(result.data.artifactId) ? result.data.artifactId : undefined;
    // A canonical body referenced by an older duplicate must stay in the input.
    if (canonicalReads.has(result.index) && !archive) { stats.keptWithoutReference++; continue; }
    if (!archive && !duplicate) { stats.keptWithoutReference++; continue; }
    // If both bodies have archives, use the real artifact rather than a transcript reference.
    // Retain a canonical read body whenever another result relies on it.
    if (canonicalReads.has(result.index) && results.some(other => other.index < result.index
      && other.readKey === result.readKey && !artifactId(other.data.artifactId))) continue;
    const metadata: Record<string, unknown> = { tool: result.name, toolCallId: result.id, originalContentChars: result.chars, contentSha256: sha(result.text) };
    if (result.name === "read") for (const key of ["path", "hash", "offset", "nextOffset", "totalLines", "truncated"]) {
      const value = result.data[key];
      if ((typeof value === "string" && value.length <= 2000) || typeof value === "number" || typeof value === "boolean") metadata[key] = value;
    }
    if (result.name === "bash") { metadata.ok = true; metadata.exitCode = 0; }
    const reference = archive
      ? { type: "artifact", tool: "artifact_read", id: archive, offset: 0, limit: 6000 }
      : { type: "retained_tool_result", toolCallId: laterRead!.id };
    const receipt = JSON.stringify({
      contextReceipt: { version: 1, ...metadata, reference },
      note: "旧工具正文已移出本次工作上下文，原会话保留。回执只记录当时结果，不证明当前文件或测试状态；需要原文时读取引用。",
    });
    const projected = { ...messages[result.index], content: [{ type: "text", text: receipt }] };
    const saved = visibleChars(messages[result.index]) - visibleChars(projected);
    if (saved <= 0) continue;
    output[result.index] = projected;
    stats.afterChars -= saved;
    stats.replacedResults++;
    if (archive) stats.artifactReceipts++; else stats.duplicateReadReceipts++;
  }
  stats.overTarget = stats.afterChars > config.targetChars;
  return { messages: output, stats };
}
