import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { AppDatabase } from "../src/database.ts";
import { PolicyService } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { MemoryService } from "../src/memory-service.ts";
import { ToolService } from "../src/tool-service.ts";
export const project = path.resolve(import.meta.dirname, "..");
export const hash = value => createHash("sha256").update(value).digest("hex");
export const clock = () => performance.now();
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export function stats(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    const p = q => sorted.length ? sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] : null;
    return { n: sorted.length, min: sorted[0] ?? null, p50: p(.5), p95: p(.95), max: sorted.at(-1) ?? null, mean: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null };
}
export function rate(passed, total) {
    if (!total)
        return { passed, total, rate: null, wilson95: null };
    const p = passed / total, z = 1.96, den = 1 + z * z / total, center = (p + z * z / (2 * total)) / den, half = z * Math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / den;
    return { passed, total, rate: p, wilson95: [Math.max(0, center - half), Math.min(1, center + half)] };
}
export function save(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n"); }
export function fixture(name) {
    const parent = path.join(project, "data", "experiments");
    fs.mkdirSync(parent, { recursive: true });
    const root = fs.mkdtempSync(path.join(parent, name + "-")), workspace = path.join(root, "project");
    fs.mkdirSync(workspace);
    const db = new AppDatabase(path.join(root, "state.sqlite")), policy = new PolicyService(db), memory = new MemoryService(db, "synthetic-experiment"), runs = new RunService(db, policy, "synthetic-experiment", workspace);
    const tools = new ToolService(db, policy, x => x, path.join(root, "artifacts"));
    return { root, workspace, db, policy, memory, runs, tools, begin: (mode = "coding") => runs.begin({ mode, budget: { maxToolCalls: 5000 } }),
        async close() { await runs.shutdown(); db.close(); const relative = path.relative(parent, root); if (relative.startsWith("..") || path.isAbsolute(relative))
            throw Error("fixture escaped"); fs.rmSync(root, { recursive: true, force: true }); } };
}
export function failure(error) {
    let details = error?.details;
    if (!details)
        try {
            details = JSON.parse(error.message).error;
        }
        catch { }
    return { name: error?.name ?? "Error", code: details?.code ?? (error?.name === "ConflictError" ? "CONFLICT" : "UNCLASSIFIED"), category: details?.category ?? null, outcome: details?.outcome ?? null };
}
export async function collectDefinitions() {
    const previous = {};
    const values = { PI_LOCAL_SERVICES: "1", PI_SANDBOX_BACKEND: "docker", PI_RUN_MODE: "coding", PI_RUN_ROLE: "assistant", PI_PROJECT_ROOT: project, PI_CONNECTORS: "[]" };
    for (const [key, value] of Object.entries(values)) {
        previous[key] = process.env[key];
        process.env[key] = value;
    }
    const registered = new Map(), events = [];
    const pi = { registerTool: t => registered.set(t.name, t), on: (event, fn) => events.push([event, fn]), registerCommand: () => { }, setActiveTools: () => { } };
    try {
        for (const file of ["runtime-tools", "delegate-tools", "time-tools"]) {
            const mod = await import(`../workspace/.pi/extensions/${file}.ts`);
            mod.default(pi);
        }
    }
    finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined)
                delete process.env[key];
            else
                process.env[key] = value;
        }
    }
    return [...registered.values()].map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
}
