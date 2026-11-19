import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { project, hash } from "./experiment-common.mjs";
export async function baselineModules(directory) {
    const bundle = JSON.parse(fs.readFileSync(path.join(project, "docs/benchmarks/optimization-20261115-memory-baseline-source.json"), "utf8"));
    fs.mkdirSync(directory, { recursive: true });
    for (const [name, item] of Object.entries(bundle.source)) {
        if (hash(item.text) !== item.sha256)
            throw Error("Baseline source changed: " + name);
        const text = item.text.replace(/(from\s+["'])\.\/([^"']+)/g, (_all, prefix, file) => prefix + pathToFileURL(path.join(project, "src", file)).href);
        fs.writeFileSync(path.join(directory, name), text);
    }
    return { ...await import(pathToFileURL(path.join(directory, "memory-service.ts")).href), ...await import(pathToFileURL(path.join(directory, "memory-index.ts")).href) };
}
