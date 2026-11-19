import { readFileSync } from "node:fs";
import { convertDocument, sniffDocExt } from "./docparse.ts";
try {
  const meta = JSON.parse(readFileSync("/input/request.json", "utf8")),
    buffer = readFileSync("/input/document");
  if (buffer.length > 20 * 1024 * 1024) throw new Error("文档大小超限");
  const result = await convertDocument(
    buffer,
    meta.ext || sniffDocExt(buffer) || "",
    {
      maxChars: Math.min(60000, meta.maxChars),
      workDir: "/tmp",
      pdftotext: "/usr/bin/pdftotext",
    },
  );
  process.stdout.write(JSON.stringify(result));
} catch {
  process.stdout.write(
    JSON.stringify({ ok: false, reason: "隔离解析失败或文档超出资源上限" }),
  );
  process.exitCode = 1;
}
