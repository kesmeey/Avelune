import fs from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

export const CONVERSATION_DATASET_FILE = new URL(
  '../docs/benchmarks/memory-conversations-20261118/dataset.json',
  import.meta.url,
);
// Line endings normalize for Windows checkouts. Edits to the data or labels require a new revision.
export const CONVERSATION_DATASET_SHA256 = 'efcae126ecb53141689059407063c3bd0e9ccf621ab26d81753e930499563785';

const scopes = ['global', 'project-a', 'project-b'];
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function checkReference(reference, versions, versionRequired, where) {
  assert(versions.has(reference.fact), `${where} refers to a fact that has not been written`);
  if (versionRequired || reference.version !== undefined) {
    assert(Number.isInteger(reference.version) && reference.version >= 1
      && reference.version <= versions.get(reference.fact), `${where} has an invalid version`);
  }
}

function validateDataset(dataset) {
  assert.equal(dataset.schemaVersion, 1);
  assert.equal(dataset.cases.length, 13);
  assert.equal(dataset.cases.filter(scenario => scenario.split === 'dev').length, 4);
  assert.equal(dataset.cases.filter(scenario => scenario.split === 'test').length, 9);
  assert.equal(new Set(dataset.cases.map(scenario => scenario.id)).size, dataset.cases.length);
  for (const scenario of dataset.cases) {
    const probes = new Set();
    const versions = new Map();
    const inactive = new Set();
    assert(nonempty(scenario.id) && nonempty(scenario.category));
    assert(scenario.turns.filter(turn => turn.type === 'distractor').length >= 4);
    for (const [index, turn] of scenario.turns.entries()) {
      const where = `${scenario.id}:${index + 1}`;
      assert(nonempty(turn.user), `${where} has no user message`);
      for (const date of ['at', 'knownAt', 'validFrom', 'validUntil']) {
        if (turn[date] !== undefined) assert(Number.isFinite(Date.parse(turn[date])), `${where} has invalid ${date}`);
      }
      switch (turn.type) {
        case 'write':
          assert(nonempty(turn.fact) && !versions.has(turn.fact), `${where} has a duplicate fact`);
          assert(['fact', 'preference'].includes(turn.kind) && nonempty(turn.text), `${where} has an invalid write`);
          assert(turn.owner === undefined || ['primary', 'other'].includes(turn.owner), `${where} has an invalid owner`);
          assert(scopes.includes(turn.scope ?? 'global'), `${where} has an invalid scope`);
          versions.set(turn.fact, 1);
          break;
        case 'correct':
        case 'forget':
          assert(versions.has(turn.fact) && !inactive.has(turn.fact), `${where} targets an inactive or unknown fact`);
          if (turn.type === 'forget') inactive.add(turn.fact);
          else {
            assert(nonempty(turn.text), `${where} has no replacement text`);
            versions.set(turn.fact, versions.get(turn.fact) + 1);
          }
          break;
        case 'distractor':
          assert(nonempty(turn.assistant), `${where} has no distractor response`);
          break;
        case 'probe': {
          assert(nonempty(turn.id) && !probes.has(turn.id), `${where} has an invalid probe ID`);
          probes.add(turn.id);
          assert(nonempty(turn.query), `${where} has no retrieval query`);
          assert(['project-a', 'project-b'].includes(turn.project ?? 'project-a'), `${where} has an invalid project`);
          assert(['context', 'search'].includes(turn.mode ?? 'context'), `${where} has an invalid mode`);
          if (turn.mode === 'search') assert(turn.at && turn.knownAt, `${where} must fix both historical times`);
          else assert(turn.at === undefined && turn.knownAt === undefined, `${where} has unused historical times`);
          const expected = turn.expected;
          assert(['answer', 'abstain'].includes(expected.answer), `${where} has an invalid answer label`);
          if (expected.answer === 'answer') {
            assert(expected.includeAny?.length && expected.evidence?.length, `${where} has no answer anchors or evidence`);
          }
          for (const field of ['includeAny', 'includeAll', 'exclude']) {
            assert((expected[field] ?? []).every(nonempty), `${where} has an invalid ${field} anchor`);
          }
          for (const reference of expected.evidence ?? []) checkReference(reference, versions, true, where);
          for (const reference of expected.forbid ?? []) checkReference(reference, versions, false, where);
          break;
        }
        default:
          assert.fail(`${where} has an unknown turn type`);
      }
    }
    assert.equal(probes.size, 2, `${scenario.id} must have two separately scored probes`);
  }
}

export function loadConversationDataset() {
  const contents = fs.readFileSync(CONVERSATION_DATASET_FILE, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(createHash('sha256').update(contents).digest('hex'), CONVERSATION_DATASET_SHA256,
    'Frozen conversation dataset changed');
  const dataset = JSON.parse(contents);
  validateDataset(dataset);
  return dataset;
}
