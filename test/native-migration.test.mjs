import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { migrationAssertions, migrationRecord, verifyRestoredTeam } from '../scripts/native-migration.mjs';

const sourceHead = 'a'.repeat(40);
function handoff() {
  const members = { implementer: randomUUID(), reviewer: randomUUID() };
  const ROOT = 'session-' + randomUUID();
  const task = { id: 'task-1', subject: 'Transfer', status: 'pending', revision: 2, ownerId: members.reviewer };
  return { ROOT, members, oldTasks: [task], taskId: task.id, defaults: { members: [{ name: 'reviewer' }] }, oldBinding: 'original' };
}

test('the three upgrade scenarios require distinct evidence and reject invalid phases', () => {
  for (const scenario of ['rc6-changed', 'rc6-unchanged', 'rc7-multi-role']) {
    assert.deepEqual(migrationAssertions(scenario, 'seed'), ['legacy-launch', 'owned-task']);
    assert.deepEqual(migrationAssertions(scenario, 'upgrade'), ['identity', 'task-owner', 'defaults',
      scenario === 'rc7-multi-role' ? 'explicit-add' : 'replacement', 'revocation', 'cold-resume']);
  }
  assert.throws(() => migrationAssertions('unknown', 'seed'));
  assert.throws(() => migrationAssertions('rc6-changed', 'control'));
});

test('the handoff is single-use for writing and binds the scenario, head, root and task identity', async t => {
  const lab = await mkdtemp(join(tmpdir(), 'team-handoff-'));
  t.after(() => rm(lab, { recursive: true, force: true }));
  const path = join(lab, 'record.json');
  const args = { path, sourceHead, scenario: 'rc7-multi-role' };
  const seed = handoff();
  const output = await migrationRecord(args, seed);
  assert.equal(output.recordSha256.length, 64);
  assert.deepEqual(await migrationRecord(args), output);
  await assert.rejects(migrationRecord(args, seed), { code: 'EEXIST' });
  await assert.rejects(migrationRecord({ ...args, sourceHead: 'b'.repeat(40) }));
  await assert.rejects(migrationRecord({ ...args, scenario: 'rc6-changed' }));
  const record = JSON.parse(await readFile(path, 'utf8'));
  for (const delta of [{ ROOT: '' }, { members: { ...seed.members, reviewer: seed.members.implementer } },
    { taskId: 'missing' }, { oldTasks: [{ ...seed.oldTasks[0], ownerId: undefined }] }, { oldBinding: null }]) {
    await writeFile(path, JSON.stringify({ ...record, ...delta }));
    await assert.rejects(migrationRecord(args));
  }
});

test('restoration needs real root, both original children and retained native ownership', () => {
  const seed = handoff();
  const observed = { root: seed.ROOT, children: Object.values(seed.members), tasks: seed.oldTasks };
  verifyRestoredTeam(seed, observed);
  for (const delta of [{ root: 'session-' + randomUUID() }, { children: [seed.members.implementer] },
    { children: [...observed.children, randomUUID()] }, { tasks: [] },
    { tasks: [{ ...seed.oldTasks[0], ownerId: seed.members.implementer }] }]) {
    assert.throws(() => verifyRestoredTeam(seed, { ...observed, ...delta }));
  }
});

test('a phase without its isolated lab must not fall back to ordinary acceptance', () => {
  for (const suite of ['multi-role', 'replacement']) {
    const run = spawnSync(process.execPath, ['scripts/accept-native-' + suite + '.mjs'], {
      encoding: 'utf8', env: { DSH_CROSS_HOST_PHASE: 'seed' },
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /MIGRATION_LAB_REQUIRED/);
  }
});

test('the rc.6 handoff distinguishes changed defaults and preserves exact old identity', async t => {
  const lab = await mkdtemp(join(tmpdir(), 'team-legacy-defaults-'));
  t.after(() => rm(lab, { recursive: true, force: true }));
  for (const scenario of ['rc6-changed', 'rc6-unchanged']) {
    const args = { path: join(lab, scenario), sourceHead: 'tgz-sha256:' + 'f'.repeat(64), scenario };
    const seed = handoff();
    seed.OLD = seed.members.implementer;
    seed.template = { members: [{ name: 'implementer', persona_prompt: 'original' }] };
    seed.defaults = structuredClone(seed.template);
    if (scenario === 'rc6-changed') seed.defaults.members[0].persona_prompt += '\nFUTURE DEFAULT ONLY';
    await assert.rejects(migrationRecord(args, { ...seed, OLD: seed.members.reviewer }));
    const malformed = structuredClone(seed);
    delete malformed.defaults.members[0].persona_prompt;
    await assert.rejects(migrationRecord(args, malformed));
    const swapped = structuredClone(seed);
    swapped.defaults.members[0].persona_prompt = scenario === 'rc6-changed' ? 'original' : 'other';
    await assert.rejects(migrationRecord(args, swapped));
    const written = await migrationRecord(args, seed);
    assert.deepEqual(await migrationRecord(args), written);
  }
});

test('fixture boot and teardown errors stay distinct from failed product assertions', async () => {
  const { migrationStep } = await import('../scripts/native-migration.mjs');
  for (const key of ['setupError', 'cleanupError']) {
    const migration = { failures: {} };
    const error = new Error('intentional fixture failure');
    const action = migrationStep(migration, key, async value => { if (value) throw error; return 42; });
    assert.equal(await action(false), 42);
    assert.deepEqual(migration.failures, {});
    await assert.rejects(action(true), error);
    assert.deepEqual(migration.failures, { [key]: true });
  }
});
