/** Budgets are serialized JSON characters, not estimated model tokens. */
export const SHELL_PREVIEW_CHARS = 6000;
export const READ_ARTIFACT_THRESHOLD_CHARS = 6000;

const size = (value: unknown) => JSON.stringify(value).length;
const object = (value: any): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Never cut between the UTF-16 halves of a Unicode code point.
function prefix(text: string, length: number): string {
  let end = Math.max(0, Math.min(length, text.length));
  if (end && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, end);
}
function suffix(text: string, length: number): string {
  let start = Math.max(0, text.length - length);
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  return text.slice(start);
}

function shellExcerpt(text: string, length: number): string {
  if (length >= text.length) return text;
  const marker = "\n[…中间日志已省略；完整内容见 artifact_read]\n";
  if (length < marker.length + 20) return suffix(text, length);
  const remaining = length - marker.length;
  const headLength = Math.floor(remaining * 0.2);
  const match = /(?:^|\n)[^\n]{0,240}\b(?:FAILED|ERROR|Traceback|AssertionError|Exception|fatal)\b/i.exec(text);
  let diagnosticStart = match ? Math.max(0, match.index - 80) : -1;
  if (diagnosticStart > 0 && /[\uDC00-\uDFFF]/.test(text[diagnosticStart])) diagnosticStart++;
  const diagnosticLength = Math.floor(remaining * 0.2);
  const tailLength = remaining - headLength - diagnosticLength;
  if (diagnosticStart > headLength && diagnosticStart + diagnosticLength < text.length - tailLength) {
    const diagnostic = prefix(text.slice(diagnosticStart), diagnosticLength);
    return prefix(text, headLength) + marker + diagnostic + "\n[…]\n" + suffix(text, tailLength);
  }
  return prefix(text, headLength) + marker + suffix(text, remaining - headLength);
}

/** Find a preview by its serialized size, including escaping and metadata. */
function fit(build: (length: number) => any, maximum: number, budget: number): any {
  let low = 0, high = maximum;
  let best = build(0);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2), value = build(middle);
    if (size(value) <= budget) { best = value; low = middle + 1; }
    else high = middle - 1;
  }
  return best;
}

function minimum(value: any, artifactId: string): any {
  const result: any = { truncated: true, artifactId, requiresArtifact: true };
  for (const key of ["ok", "exitCode", "status", "outcome", "errorCode", "backend", "readOnly", "hash", "offset", "totalLines", "totalBytes", "id"]) {
    const item = value?.[key];
    if (item !== undefined && size(item) < 200) result[key] = item;
  }
  return result;
}

export function toolPreviewBudget(name: string, contractBudget: number): number {
  return name === "bash" ? Math.min(contractBudget, SHELL_PREVIEW_CHARS) : contractBudget;
}

export function needsFullResultArtifact(name: string, value: unknown, budget: number): boolean {
  return size(value) > budget || (name === "read" && size(value) > READ_ARTIFACT_THRESHOLD_CHARS);
}

/**
 * Preview only after a redacted full result is durably stored and readable through
 * artifact_read. This does not decide success, authorize actions or alter a receipt.
 * read pagination advances only over complete returned lines; artifact pagination
 * advances only over the actual returned UTF-8 bytes.
 */
export function previewToolResult(name: string, value: any, budget: number, artifactId: string): any {
  if (!Number.isSafeInteger(budget) || budget < 256) throw new Error("工具预览预算必须至少为256字符");
  if (!artifactId) throw new Error("缩减工具结果前必须保存完整产物");
  const attached = object(value) ? { ...value, artifactId } : value;
  if (size(attached) <= budget) return attached;
  const fallback = minimum(value, artifactId);
  let preview: any;
  if (name === "bash" && object(value) && typeof value.output === "string") {
    const metadata: any = {
      ...fallback,
      totalOutputChars: value.totalOutputChars ?? value.output.length,
    };
    delete metadata.requiresArtifact;
    const sourceArtifact = value.artifactId;
    if (sourceArtifact && sourceArtifact !== artifactId) metadata.sourceArtifactId = sourceArtifact;
    preview = fit(length => ({ ...metadata, output: shellExcerpt(value.output, length) }), value.output.length, budget);
  } else if (name === "read" && object(value) && typeof value.text === "string" && Number.isSafeInteger(value.offset)) {
    const metadata: any = { ...fallback, path: value.path, hash: value.hash, totalChars: size(value) };
    delete metadata.requiresArtifact;
    const lines = value.text.split("\n");
    preview = fit(count => ({
      ...metadata,
      returnedLines: count,
      nextOffset: Math.min(value.nextOffset ?? value.offset + count, value.offset + count),
      ...(count ? {} : { requiresArtifact: true }),
      text: lines.slice(0, count).join("\n"),
    }), lines.length, budget);
  } else if (name === "artifact_read" && object(value) && typeof value.text === "string" && Number.isSafeInteger(value.offset)) {
    preview = fit(length => {
      const text = prefix(value.text, length);
      const nextOffset = value.offset + Buffer.byteLength(text, "utf8");
      return { ...fallback, nextOffset, eof: nextOffset >= value.totalBytes, text };
    }, value.text.length, budget);
  } else {
    const field = object(value) && typeof value.text === "string" ? "text"
      : object(value) && typeof value.output === "string" ? "output" : "preview";
    const text = field === "preview" ? JSON.stringify(value) : value[field];
    const retained: any = { ...fallback, totalChars: size(value) };
    if (object(value)) for (const [key, item] of Object.entries(value)) {
      if (key !== field && key !== "artifactId" && size(item) < 1000 && size({ ...retained, [key]: item }) < budget / 2) retained[key] = item;
    }
    preview = fit(length => ({ ...retained, [field]: prefix(text, length) }), text.length, budget);
  }
  if (size(preview) <= budget) return preview;
  // An unusually long path/metadata must remain recoverable, never cause a write
  // that already happened to be reported as failed by the output formatter.
  if (name === "read") Object.assign(fallback, { nextOffset: value.offset, returnedLines: 0, text: "" });
  if (size(fallback) <= budget) return fallback;
  const critical: any = { truncated: true, artifactId };
  // Status wins over descriptive metadata. Never erase a known failed/unknown
  // outcome just because long status labels, paths or backend fields do not fit.
  for (const key of ["ok", "exitCode", "outcome", "status"]) {
    const item = value?.[key];
    if ((typeof item === "boolean" || typeof item === "number" || item === null
      || typeof item === "string" && item.length <= 40)
      && size({ ...critical, [key]: item }) <= budget) critical[key] = item;
  }
  const remaining = name === "read"
    ? { nextOffset: value.offset, returnedLines: 0, text: "", requiresArtifact: true }
    : { requiresArtifact: true };
  for (const [key, item] of Object.entries(remaining)) {
    if (size({ ...critical, [key]: item }) <= budget) critical[key] = item;
  }
  return critical;
}
