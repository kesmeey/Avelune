import {
  readFileSync,
  writeFileSync,
  renameSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CredentialStore } from "../src/credential-store.ts";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  file = path.join(root, "config.json"),
  config = JSON.parse(readFileSync(file, "utf8")),
  store = new CredentialStore(path.join(root, "data", "secrets"));
let count = 0;
for (const [object, key, id] of [
  [config.gui, "token", "gui:owner"],
  [config.pi, "tavilyKey", "search:tavily"],
  [config.pi, "aliyunKey", "model:aliyun"],
])
  if (
    typeof object?.[key] === "string" &&
    object[key] &&
    !object[key].startsWith("credential:")
  ) {
    object[key] = store.put(id, object[key]);
    count++;
  }
if (count) {
  const temporary = file + ".credentials-tmp";
  writeFileSync(temporary, JSON.stringify(config, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  const fd = openSync(temporary, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, file);
}
console.log(
  `已将 ${count} 项凭据改为加密存储引用；重启应用后生效。未输出或保留明文备份。`,
);
