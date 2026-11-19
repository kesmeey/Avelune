import { parentPort, workerData } from "node:worker_threads";
import { pipeline, env } from "@huggingface/transformers";
import path from "node:path";
const { cacheDir, model, revision, download } = workerData;
env.cacheDir = cacheDir;
env.allowRemoteModels = download === true;
env.allowLocalModels = true;
if (env.backends.onnx.wasm) env.backends.onnx.wasm.numThreads = 1;
let extractor: any;
let loading: Promise<any> | undefined;
parentPort!.on("message", async ({ id, texts }) => {
  try {
    const source = download
      ? model
      : path.join(cacheDir, model, revision).replaceAll("\\", "/");
    loading ??= pipeline("feature-extraction", source, {
      revision,
      cache_dir: cacheDir,
      dtype: "q8",
      device: "cpu",
      local_files_only: download !== true,
    });
    extractor ??= await loading;
    const tensor = await extractor(texts, {
      pooling: model.includes("bge-") ? "cls" : "mean",
      normalize: true,
      truncation: true,
      max_length: 256,
    });
    parentPort!.postMessage({ id, vectors: tensor.tolist() });
  } catch (error) {
    parentPort!.postMessage({
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
