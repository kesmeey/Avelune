import path from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeImage } from "../src/runtime-image.ts";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
console.log(
  JSON.stringify({ image: await new RuntimeImage(root).ensure(), ready: true }),
);
