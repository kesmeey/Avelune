import test from "node:test";
import assert from "node:assert/strict";
import Ajv from "ajv";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { memoryToolSchemas } from "../src/memory-tool-schema.ts";
import { toolContracts } from "../src/tool-contracts.ts";
import { preferenceSchema } from "../src/preferences.ts";
import { collectDefinitions, fixture, failure } from "./experiment-common.mjs";
const validators = Object.fromEntries(Object.entries(memoryToolSchemas).map(([name, schema]) => [
    name,
    new Ajv({ strict: false, allErrors: true }).compile(schema),
]));
const base = { kind: "preference", text: "用户明确要求先给结论", scope: "global" };
test("model declarations and host memory validation share exactly one schema", async () => {
    const definitions = await collectDefinitions();
    for (const [name, schema] of Object.entries(memoryToolSchemas)) {
        const definition = definitions.find((tool) => tool.function.name === name);
        const contract = toolContracts.find((tool) => tool.name === name);
        assert(definition && contract);
        assert.deepEqual(definition.function.parameters, schema);
        assert.deepEqual(contract.input, schema);
        assert.deepEqual(new Set(schema.properties.value.anyOf.map((branch) => branch.type)), new Set(["string", "boolean", "number", "array", "object", "null"]));
        assert.equal(validators[name]({
            ...base,
            ...(name === "memory_correct" ? { id: "known-memory", expectedVersion: 3 } : {}),
        }), true);
    }
});
test("known preference values obey service types without requiring optional key/value", () => {
    const values = {
        "profile.displayName": "李雷",
        "profile.timezone": "Asia/Shanghai",
        "communication.language": "中文",
        "communication.concise": true,
        "communication.conclusionFirst": true,
        "technology.languages": ["TypeScript", "Rust"],
        "technology.frameworks": ["Vue"],
    };
    assert.deepEqual(Object.keys(values).sort(), Object.keys(preferenceSchema).sort());
    for (const [key, value] of Object.entries(values)) {
        assert.equal(validators.remember({ ...base, key, value }), true, key);
        const invalid = typeof value === "boolean" ? "true" : 42;
        assert.equal(validators.remember({ ...base, key, value: invalid }), false, key);
        assert.equal(validators.remember({ ...base, key }), true, "Optional value: " + key);
    }
    assert.equal(validators.remember(base), true);
    assert.equal(validators.remember({ ...base, key: "technology.languages", value: [" "] }), false);
    assert.equal(validators.remember({ ...base, key: "profile.timezone", value: "Asia/Shanghai", scope: "project" }), false);
    assert.equal(validators.remember({ ...base, text: " \n\t" }), false);
});
test("custom attributes retain nested JSON values, corrections and proposals retain required fields", () => {
    for (const value of ["quoted text", 17, true, null, [1, "text", { nested: [false, null] }], { nested: { values: ["x", 1] } }]) {
        assert.equal(validators.remember({ ...base, key: "custom.preference", value }), true);
    }
    assert.equal(validators.memory_correct({ ...base, id: "known" }), false);
    assert.equal(validators.memory_correct({ ...base, id: "known", expectedVersion: 3 }), true);
    assert.equal(validators.memory_propose({ text: "推断候选", kind: "fact" }), true);
    assert.equal(validators.memory_propose({ text: "推断候选" }), false);
});
test("the installed pi validator accepts the shared schema and preserves custom JSON", () => {
    const tool = { name: "remember", parameters: memoryToolSchemas.remember };
    const valid = { ...base, key: "communication.conclusionFirst", value: true };
    assert.deepEqual(validateToolArguments(tool, { arguments: valid }), valid);
    assert.throws(() => validateToolArguments(tool, {
        arguments: { ...valid, value: "结论先行" },
    }), /Validation failed/);
    for (const value of [null, { nested: [false, null] }, [1, "x", { nested: [false, null] }]]) {
        const args = { ...base, key: "custom.preference", value };
        assert.deepEqual(validateToolArguments(tool, { arguments: args }), args);
    }
});
test("wrong typed values are rejected before a write effect; valid values persist", async () => {
    const f = fixture("schema-selftest"), run = f.begin();
    let effects = 0;
    try {
        const invalid = [
            { ...base, key: "communication.conclusionFirst", value: "结论先行" },
            { ...base, key: "technology.frameworks", value: "Vue" },
            { ...base, text: " " },
        ];
        for (const [i, params] of invalid.entries()) {
            let error;
            try {
                await f.tools.execute({ name: "remember", params, identity: run.identity, callId: "invalid-" + i }, async () => {
                    effects++;
                    return {};
                });
            }
            catch (caught) {
                error = failure(caught);
            }
            assert.equal(error?.code, "INVALID_ARGUMENT");
        }
        assert.equal(effects, 0);
        assert.equal(Number(f.db.sql.prepare("SELECT count(*) n FROM tool_operations").get().n), 0);
        const params = { ...base, key: "communication.conclusionFirst", value: true };
        const result = await f.tools.execute({ name: "remember", params, identity: run.identity, callId: "valid" }, async () => {
            effects++;
            return f.memory.remember({ ...params, sourceId: "schema-test" });
        });
        assert.equal(result.value, true);
        assert.equal(result.body, params.text);
        assert.equal(effects, 1);
        f.runs.finish(run, { ok: true });
    }
    finally {
        await f.close();
    }
});
