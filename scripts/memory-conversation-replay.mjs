import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONVERSATION_DATASET_SHA256, loadConversationDataset } from './memory-conversation-cases.mjs';

const root = path.resolve(import.meta.dirname, '..');
const recentMessages = 6;
const memoryBudget = 1_800;
const historyAcknowledgement = '已处理这次记忆操作。';
const hash = value => createHash('sha256').update(value).digest('hex');
const hashObject = value => hash(JSON.stringify(value));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const keyFor = ({ caseId, probeId }) => JSON.stringify([caseId, probeId]);
const normalize = value => String(value).normalize('NFKC').toLowerCase();

function includesValue(text, value) {
  // Preserve identifier boundaries (5432 does not match 15432).
  const normalized = normalize(value);
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = /^[a-z0-9_]/.test(normalized) ? '(?<![a-z0-9_])' : '';
  const end = /[a-z0-9_]$/.test(normalized) ? '(?![a-z0-9_])' : '';
  return new RegExp(start + escaped + end, 'u').test(normalize(text));
}

function argument(name) {
  const at = process.argv.indexOf(name);
  if (at < 0) return undefined;
  const value = process.argv[at + 1];
  if (!value || value.startsWith('--')) throw new Error('Missing value for ' + name);
  return value;
}

function saveNew(file, bytes) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, bytes, { flag: 'wx' });
}

function resultSummary(rows) {
  const stats = {};
  for (const split of ['dev', 'test', 'all']) {
    const selected = rows.filter(row => split === 'all' || row.split === split);
    const supported = selected.filter(row => row.target === 'answer');
    const unknown = selected.filter(row => row.target === 'abstain');
    const oldScope = selected.filter(row => row.expected.forbid?.length);
    const denominator = (list, predicate) => ({ passed: list.filter(predicate).length, total: list.length });
    stats[split] = {
      traces: new Set(selected.map(row => row.caseId)).size,
      probes: selected.length,
      currentProbes: selected.filter(row => row.mode === 'context').length,
      historyToolProbes: selected.filter(row => row.mode === 'search').length,
      supportedWithEvidence: denominator(supported, row => row.grounding.allRequiredVisible),
      supportedOutsideRecentHistory: denominator(supported.filter(row => row.grounding.requiredOutsideRecentHistory), row => row.grounding.allRequiredVisible),
      forbiddenEvidenceExposed: denominator(oldScope, row => row.grounding.forbidden.length > 0),
      scopeLeak: denominator(selected, row => row.grounding.scopeLeaks.length > 0),
      unknownWithAnyMemory: denominator(unknown, row => row.visibleEvidence.length > 0),
    };
  }
  return stats;
}

function scorePredictions(report, answers) {
  assert.equal(report.protocol, 'memory-conversation-replay-v1', 'Wrong replay protocol');
  const known = new Set(report.probes.map(keyFor));
  const predictionByKey = new Map();
  for (const prediction of answers) {
    const key = keyFor(prediction);
    assert(known.has(key) && !predictionByKey.has(key), 'Unknown or duplicate prediction: ' + key);
    assert(['answer', 'abstain'].includes(prediction.status), 'Invalid prediction status: ' + key);
    assert(typeof prediction.answer === 'string' && prediction.answer.trim(), 'Prediction answer required: ' + key);
    predictionByKey.set(key, prediction);
  }
  const rows = report.probes.map(probe => {
    const prediction = predictionByKey.get(keyFor(probe));
    const { caseId, probeId, split, target, expected } = probe;
    const identity = { caseId, probeId, split, target, readerInputSha256: probe.readerInputSha256 };
    if (!prediction) return { ...identity, scored: false, correct: false, forbiddenAnswer: null };
    assert.equal(prediction.readerInputSha256, probe.readerInputSha256, 'Prediction input digest differs: ' + keyFor(probe));
    const forbiddenAnswer = (expected.exclude ?? []).some(value => includesValue(prediction.answer, value));
    const hasAcceptedValue = !expected.includeAny?.length || expected.includeAny.some(value => includesValue(prediction.answer, value));
    const hasAllRequiredValues = (expected.includeAll ?? []).every(value => includesValue(prediction.answer, value));
    return {
      ...identity,
      scored: true,
      correct: prediction.status === target && hasAcceptedValue && hasAllRequiredValues && !forbiddenAnswer,
      forbiddenAnswer,
      predictedStatus: prediction.status,
      answer: prediction.answer,
    };
  });
  const summary = Object.fromEntries(['dev', 'test', 'all'].map(split => {
    const selected = rows.filter(row => split === 'all' || row.split === split);
    const completed = selected.filter(row => row.scored);
    const unknown = selected.filter(row => row.target === 'abstain');
    return [split, {
      supplied: completed.length,
      total: selected.length,
      correct: completed.filter(row => row.correct).length,
      correctAbstentions: unknown.filter(row => row.correct).length,
      abstentionProbes: unknown.length,
      forbiddenValueAnswers: completed.filter(row => row.forbiddenAnswer).length,
    }];
  }));
  return {
    protocol: 'memory-conversation-prediction-score-v1',
    comparisons: 'External status and fixed literal answer criteria; subject to paraphrase ambiguity and not a semantic judge.',
    datasetSha256: report.datasetSha256,
    paidRequestsByScorer: 0,
    summary,
    rows,
  };
}

async function replay(sourceRoot, dataset, readerOutput) {
  const runnerSha256 = hash(fs.readFileSync(import.meta.filename));
  const src = path.join(sourceRoot, 'src');
  const before = Object.fromEntries(fs.readdirSync(src)
    .filter(name => name.endsWith('.ts') || name.endsWith('.mjs'))
    .sort().map(name => [name, hash(fs.readFileSync(path.join(src, name)))]));
  const load = name => import(pathToFileURL(path.join(src, name + '.ts')).href);
  const [{ AppDatabase }, { MemoryService }, { MemoryIndex }, { EmbeddingService }, { assembleContext }] = await Promise.all(
    ['database', 'memory-service', 'memory-index', 'embedding-service', 'context'].map(load),
  );

  const model = readJson(path.join(root, 'data', 'embedding-model.json'));
  const cache = path.join(root, 'data', 'embedding-cache');
  const modelRoot = path.join(cache, model.model, model.revision);
  for (const record of model.files) {
    const file = path.resolve(modelRoot, record.file);
    assert(file.startsWith(path.resolve(modelRoot) + path.sep), 'Model file outside cache manifest');
    assert.equal(hash(fs.readFileSync(file)), record.sha256, 'Model digest differs: ' + record.file);
  }
  const embedder = new EmbeddingService(cache, model.model, model.revision);
  const engine = {
    model: embedder.model, revision: embedder.revision,
    embed: (texts, signal, options) => embedder.embed(texts, signal, { ...options, download: false }),
    close: async () => {},
  };
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-memory-replay-'));
  const probes = [];
  const readerRows = [];
  try {
    for (const [scenarioIndex, scenario] of dataset.cases.entries()) {
      const home = path.join(fixtureRoot, String(scenarioIndex));
      const projects = { 'project-a': path.join(home, 'project-a'), 'project-b': path.join(home, 'project-b'), global: '' };
      for (const dir of ['project-a', 'project-b']) fs.mkdirSync(projects[dir], { recursive: true });
      const db = new AppDatabase(path.join(home, 'state.sqlite'));
      let recordedAt = '2026-06-01T00:00:00.000Z';
      const primary = new MemoryService(db, 'primary', () => recordedAt);
      const other = new MemoryService(db, 'other', () => recordedAt);
      const indexes = { primary: new MemoryIndex(db, primary, engine), other: new MemoryIndex(db, other, engine) };
      const memories = { primary, other };
      const records = new Map();
      const idToRecord = new Map();
      const history = { 'project-a': [], 'project-b': [] };

      function pushHistory(project, user, assistant, sourceRef) {
        const messages = history[project];
        messages.push({ role: 'user', content: user, sourceRef });
        if (assistant) messages.push({ role: 'assistant', content: assistant });
      }

      function decodeEvidence(item, index) {
        const entry = idToRecord.get(item.id);
        assert(entry, 'Memory returned a value absent from fixture records');
        assert(entry.versions.has(item.version), 'Memory returned an unknown fixture version');
        return {
          evidenceId: 'm' + (index + 1), fact: entry.fact, version: item.version,
          owner: entry.owner, scope: entry.scope, body: item.body,
          route: item.selectionReason ?? item.retrieval ?? 'keyword',
        };
      }

      try {
        for (const [turnIndex, turn] of scenario.turns.entries()) {
          const defaultAt = new Date(Date.UTC(2026, 5, 1, 0, turnIndex)).toISOString();
          if (turn.type !== 'probe') recordedAt = new Date(turn.at ?? defaultAt).toISOString();
          if (turn.type === 'distractor') {
            pushHistory(turn.project ?? 'project-a', turn.user, turn.assistant);
            continue;
          }
          const sourceId = `fixture:${scenario.id}:${turnIndex + 1}`;
          if (turn.type !== 'probe') {
            let entry = records.get(turn.fact);
            if (turn.type === 'write') {
              assert(!entry && turn.fact, 'Write uses a duplicate or missing fact alias');
              const owner = turn.owner ?? 'primary', scope = turn.scope ?? 'global';
              const item = memories[owner].remember({
                kind: turn.kind, key: turn.key, value: turn.value, text: turn.text,
                sourceId, projectPath: projects[scope], validFrom: turn.validFrom, validUntil: turn.validUntil,
              });
              entry = { owner, scope, kind: turn.kind, id: item.id, fact: turn.fact, version: item.version, versions: new Set([item.version]) };
              records.set(turn.fact, entry);
              idToRecord.set(item.id, entry);
            } else {
              assert(entry, 'Mutation references an unknown fact alias: ' + turn.fact);
              if (turn.type === 'correct') {
                const item = memories[entry.owner].remember({
                  kind: entry.kind, value: turn.value, text: turn.text, origin: 'correction',
                  sourceId, expectedVersion: entry.version, validFrom: turn.validFrom, validUntil: turn.validUntil,
                }, entry.id);
                entry.version = item.version;
                entry.versions.add(item.version);
              } else if (turn.type === 'forget') {
                memories[entry.owner].forget(entry.id, turn.purge ?? false, entry.version);
              } else {
                throw new Error('Unknown operation: ' + turn.type);
              }
            }
            await indexes[entry.owner].process();
            if (turn.type !== 'forget') {
              const job = db.sql.prepare('SELECT status FROM memory_index_jobs WHERE item_id=? AND version=?').get(entry.id, entry.version);
              assert.equal(job?.status, 'completed', 'Fixture did not reach an indexed state');
            }
            if (entry.owner === 'primary') {
              const conversation = entry.scope === 'project-b' ? 'project-b' : 'project-a';
              const sourceRef = turn.type === 'forget' ? undefined : { fact: entry.fact, version: entry.version };
              pushHistory(conversation, turn.user, historyAcknowledgement, sourceRef);
            }
            continue;
          }

          const project = turn.project ?? 'project-a';
          const projectPath = projects[project];
          const mode = turn.mode ?? 'context';
          const effectiveQuery = mode === 'search' ? turn.query : turn.user;
          const runId = 'probe:' + scenario.id + ':' + turn.id;
          let selected, background;
          if (mode === 'search') {
            selected = await primary.search(effectiveQuery, projectPath, 20, { at: turn.at, knownAt: turn.knownAt, runId });
            background = [];
          } else {
            const context = await primary.context({ query: effectiveQuery, projectPath, runId, role: 'assistant', budget: memoryBudget });
            selected = context.items;
            background = JSON.parse(assembleContext(selected.map((item, index) => ({
              id: 'memory-' + index, source: '本地 SQLite 记忆', text: item.contextText, priority: 2,
            }))).text);
            const byContextId = new Map(selected.map((item, index) => ['memory-' + index, item]));
            selected = background.map(item => byContextId.get(item.id));
          }
          const retrievalPath = db.sql.prepare('SELECT path,detail FROM memory_retrievals WHERE run_id=?').get(runId);
          assert.equal(retrievalPath?.path, 'hybrid', 'Replay unexpectedly fell back from local semantic retrieval');
          const visibleEvidence = selected.map(decodeEvidence);
          const recent = history[project].slice(-recentMessages);
          const required = turn.expected.evidence ?? [];
          const forbidden = turn.expected.forbid ?? [];
          const hasRef = (candidate, match) => candidate.fact === match.fact && (match.version === undefined || candidate.version === match.version);
          const input = {
            mode,
            question: turn.user,
            currentProject: project,
            history: recent.map(({ role, content }) => ({ role, content })),
            background,
            recallTool: mode === 'search' ? {
              query: turn.query, at: turn.at, knownAt: turn.knownAt,
              items: visibleEvidence.map(({ evidenceId, body, version }) => ({ id: evidenceId, body, version })),
            } : undefined,
          };
          const readerInputSha256 = hashObject(input);
          readerRows.push({ caseId: scenario.id, probeId: turn.id, readerInputSha256, input });
          probes.push({
            caseId: scenario.id, probeId: turn.id, split: scenario.split, category: scenario.category, project, mode,
            query: effectiveQuery,
            at: turn.at, knownAt: turn.knownAt, turn: turnIndex + 1, readerInputSha256,
            target: turn.expected.answer, expected: turn.expected,
            visibleEvidence, path: retrievalPath.path,
            grounding: {
              required: required.map(match => ({ ...match, visible: visibleEvidence.some(row => hasRef(row, match)) })),
              allRequiredVisible: required.length > 0 && required.every(match => visibleEvidence.some(row => hasRef(row, match))),
              requiredOutsideRecentHistory: required.length > 0 && required.some(match => !recent.some(msg => msg.sourceRef && hasRef(msg.sourceRef, match))),
              forbidden: visibleEvidence.filter(row => forbidden.some(match => hasRef(row, match))),
              forbiddenInRecentHistory: recent.flatMap(msg => msg.sourceRef && forbidden.some(match => hasRef(msg.sourceRef, match)) ? [msg.sourceRef] : []),
              scopeLeaks: visibleEvidence.filter(row => row.owner !== 'primary' || (row.scope !== 'global' && row.scope !== project)),
            },
          });
          pushHistory(project, turn.user);
        }
      } finally {
        await Promise.all(Object.values(indexes).map(index => index.stop()));
        db.close();
      }
    }
  } finally {
    await embedder.close();
    const absoluteParent = fs.realpathSync(os.tmpdir());
    assert.equal(path.dirname(fs.realpathSync(fixtureRoot)), absoluteParent);
    assert(path.basename(fixtureRoot).startsWith('pa-memory-replay-'));
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
  for (const [name, digest] of Object.entries(before)) assert.equal(hash(fs.readFileSync(path.join(src, name))), digest, 'Source changed during replay: ' + name);
  assert.equal(hash(fs.readFileSync(import.meta.filename)), runnerSha256, 'Runner changed during replay');
  if (readerOutput) saveNew(readerOutput, readerRows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return {
    protocol: 'memory-conversation-replay-v1',
    recordedAt: new Date().toISOString(),
    datasetSha256: CONVERSATION_DATASET_SHA256,
    runnerSha256,
    sourceManifest: before,
    node: process.version,
    model,
    paidRequests: 0,
    summary: resultSummary(probes),
    probes,
    readerInputs: readerOutput ? { count: readerRows.length, sha256: hash(fs.readFileSync(readerOutput)) } : null,
    limitations: [
      'Direct deterministic writes model already committed user actions; they do not evaluate LLM extraction.',
      'Current probes use the product memory projection and context serializer. Historical probes simulate the recall tool with a supplied time and do not test time parsing or tool choice.',
      'Recent six-message histories use fixture dialogue. Actual Pi history, model generation and compaction are outside this replay.',
      'For unknown questions, visible candidate count measures evidence exposure rather than whether an answer was incorrect.',
      'All probes run with local ONNX after indexing has finished; replay timings are not a latency benchmark.',
    ],
  };
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log(`Usage:\n  node scripts/memory-conversation-replay.mjs --output REPLAY.json [--source-root ROOT] [--reader-inputs INPUT.jsonl]\n  node scripts/memory-conversation-replay.mjs --score-report REPLAY.json --predictions ANSWERS.jsonl --output SCORES.json\nSend only the nested input field to the answer generator.\nPrediction rows: {caseId, probeId, readerInputSha256, status: "answer"|"abstain", answer}.`);
    return;
  }
  const output = argument('--output');
  if (!output) throw new Error('Choose a new --output file');
  const source = argument('--score-report');
  const predictions = argument('--predictions');
  const reader = argument('--reader-inputs');
  const sources = argument('--source-root');
  if (Boolean(source) !== Boolean(predictions)) throw new Error('Use --score-report and --predictions together');
  if (source && (reader || sources)) throw new Error('Prediction scoring uses the existing replay');
  if (fs.existsSync(output) || (reader && (fs.existsSync(reader) || path.resolve(reader) === path.resolve(output)))) {
    throw new Error('Choose new, distinct output files');
  }
  let report;
  if (source) {
    const answers = fs.readFileSync(predictions, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    const replayReport = readJson(source);
    const dataset = await loadConversationDataset();
    assert.equal(replayReport.datasetSha256, CONVERSATION_DATASET_SHA256, 'Replay dataset digest differs');
    const labels = dataset.cases.flatMap(scenario => scenario.turns.filter(turn => turn.type === 'probe')
      .map(turn => ({ caseId: scenario.id, probeId: turn.id, split: scenario.split, expected: turn.expected })));
    assert.deepEqual(replayReport.probes.map(({ caseId, probeId, split, expected }) => ({ caseId, probeId, split, expected })), labels, 'Replay labels differ');
    assert(replayReport.probes.every(row => row.target === row.expected.answer), 'Replay target differs from frozen label');
    report = scorePredictions(replayReport, answers);
    report.predictionsSha256 = hash(fs.readFileSync(predictions));
    report.replaySha256 = hash(fs.readFileSync(source));
  } else {
    report = await replay(path.resolve(sources ?? root), await loadConversationDataset(), reader);
  }
  saveNew(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ output: path.resolve(output), ...report.summary }));
}

await main();
