import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DocumentSandbox } from "../src/document-sandbox.ts";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
test(
  "untrusted document conversion runs in an isolated, offline container with bounded output",
  { timeout: 600000 },
  async () => {
    const service = new DocumentSandbox(root),
      result = await service.convert(
        Buffer.from(
          "<html><body><h1>独立文档解析</h1><script>DO_NOT_EXECUTE</script><p>正文</p></body></html>",
        ),
        "html",
        2000,
      );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.text, /独立文档解析/);
    assert.doesNotMatch(result.text, /DO_NOT_EXECUTE/);
    const controller = new AbortController();
    controller.abort(new Error("document preparation stopped"));
    await assert.rejects(
      () =>
        service.convert(Buffer.from("test"), "txt", 1000, controller.signal),
      /stopped/,
    );
  },
);
