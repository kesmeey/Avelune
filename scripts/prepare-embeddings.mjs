import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { EmbeddingService, EMBEDDING_MODEL } from "../src/embedding-service.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const origin = "https://huggingface.co";
const metadataResponse = await fetch(
  `${origin}/api/models/${EMBEDDING_MODEL}?blobs=true`,
  { signal: AbortSignal.timeout(30000) },
);
if (!metadataResponse.ok)
  throw new Error(`公开模型元数据请求失败：${metadataResponse.status}`);
const metadata = await metadataResponse.json(),
  revision = metadata.sha;
if (!/^[a-f0-9]{40}$/.test(revision))
  throw new Error("公开模型没有有效提交标识");
const required = [
  "config.json",
  "tokenizer_config.json",
  "tokenizer.json",
  "special_tokens_map.json",
  "onnx/model_quantized.onnx",
];
const cache = path.join(root, "data", "embedding-cache");
const records = [];
function digest(file, algorithm, gitBlob = false) {
  const body = fs.readFileSync(file),
    hash = createHash(algorithm);
  if (gitBlob) hash.update(`blob ${body.length}\0`);
  return hash.update(body).digest("hex");
}
for (const name of required) {
  const entry = metadata.siblings?.find((file) => file.rfilename === name);
  if (
    !entry ||
    !Number.isSafeInteger(entry.size) ||
    entry.size < 1 ||
    entry.size > 150 * 1024 * 1024
  )
    throw new Error(`模型文件元数据无效：${name}`);
  const algorithm = entry.lfs ? "sha256" : "sha1",
    expected = entry.lfs?.sha256 ?? entry.blobId;
  if (
    typeof expected !== "string" ||
    !new RegExp(`^[a-f0-9]{${entry.lfs ? 64 : 40}}$`).test(expected)
  )
    throw new Error(`模型文件缺少可信哈希：${name}`);
  const target = path.join(cache, EMBEDDING_MODEL, revision, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const valid = () =>
    fs.existsSync(target) &&
    fs.statSync(target).size === entry.size &&
    digest(target, algorithm, !entry.lfs) === expected;
  if (!valid()) {
    const temporary = target + ".download-" + randomBytes(6).toString("hex");
    let fd;
    try {
      const response = await fetch(
        `${origin}/${EMBEDDING_MODEL}/resolve/${revision}/${name}`,
        { signal: AbortSignal.timeout(300000) },
      );
      if (!response.ok || !response.body)
        throw new Error(`模型文件下载失败：${name} (${response.status})`);
      fd = fs.openSync(temporary, "wx", 0o600);
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > entry.size)
          throw new Error(`模型文件超过声明大小：${name}`);
        fs.writeSync(fd, chunk);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      if (
        bytes !== entry.size ||
        digest(temporary, algorithm, !entry.lfs) !== expected
      )
        throw new Error(`模型文件完整性校验失败：${name}`);
      fs.renameSync(temporary, target);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  records.push({
    file: name,
    size: entry.size,
    sha256: digest(target, "sha256"),
  });
  console.log(`已校验 ${name} (${entry.size} bytes)`);
}
// Runtime verification is offline. The worker receives no proxy or account credentials.
const embedding = new EmbeddingService(cache, EMBEDDING_MODEL, revision);
try {
  const [vector] = await embedding.embed(["本地中文语义检索准备"], undefined, {
    timeoutMs: 120000,
  });
  if (
    vector.length < 128 ||
    vector.length > 1024 ||
    !vector.every(Number.isFinite)
  )
    throw new Error("本地语义模型输出无效");
  const manifest = {
    version: 1,
    model: EMBEDDING_MODEL,
    revision,
    dimensions: vector.length,
    preparedAt: new Date().toISOString(),
    source: origin,
    files: records,
  };
  const manifestFile = path.join(root, "data", "embedding-model.json"),
    temporary = manifestFile + ".tmp-" + randomBytes(6).toString("hex");
  fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  fs.renameSync(temporary, manifestFile);
  console.log(
    JSON.stringify({
      model: EMBEDDING_MODEL,
      revision,
      dimensions: vector.length,
      ready: true,
      offlineVerification: true,
    }),
  );
} finally {
  await embedding.close();
}
