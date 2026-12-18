/** Cross-host handoff for the two native acceptance suites. The supervisor
 * owns the temporary labs, validates both package trees and launches one
 * genuine Desktop process per phase. No session data is built from this file. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative } from 'node:path';
import { assertHostExecutable, hostVersionForArchive } from '../src/host-support.js';

// Keep `upgrade` equal to MIGRATION_TARGETS in the supervisor; a test compares both.
export const MIGRATION_HOSTS = Object.freeze({ seed: Object.freeze(['0.2.2-rc.5']),
  upgrade: Object.freeze(['0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4']) });
const roles = 'rc7-multi-role';

export async function verifyRetiredTurn({ ctx, root, childId, text, signal, timeoutMs, ownSessionEvents, pollReplacement }) {
  // Before delivery the retired member can already be cold. Only a new
  // rejection after this root's exact probe proves the permission check ran.
  const before = (await ownSessionEvents(ctx, childId, signal)).at(-1)?.seq ?? -1;
  await ctx.subagents.sendMessage(root, childId, [{ type: 'text', text }], { signal });
  await pollReplacement(signal, timeoutMs, async () => {
    if (ctx.agents.get(childId) !== undefined) return;
    const events = await ownSessionEvents(ctx, childId, signal);
    const delivery = events.find(event => event.seq > before && event.type === 'agent/inbox/spliced'
      && event.data?.inserted?.some(item => item.source?.senderSessionId === root.session.id
        && item.content?.some(block => block.type === 'text' && block.text === text)));
    if (!delivery) return;
    const end = events.find(event => event.seq > delivery.seq && event.type === 'turn/end');
    if (!end) return;
    assert.equal(end.data?.reason?.kind, 'blocked');
    return true;
  }, 'RETIRED_RESUME_NOT_SETTLED');
}

export function migrationAssertions(scenario, phase) {
  assert.ok(['rc6-changed', 'rc6-unchanged', roles].includes(scenario), 'unknown migration scenario');
  assert.ok(Object.hasOwn(MIGRATION_HOSTS, phase), 'unknown migration phase');
  return phase === 'seed' ? ['legacy-launch', 'owned-task'] :
    ['identity', 'task-owner', 'defaults', scenario === roles ? 'explicit-add' : 'replacement', 'revocation', 'cold-resume'];
}

export function changedLegacyDefaults(template) {
  const changed = structuredClone(template);
  changed.members[0].persona_prompt += '\nFUTURE DEFAULT ONLY';
  return changed;
}

// Preserve failures from the real fixture even if cleanup fails after a
// business assertion. The monitor treats either flag as infrastructure.
export function migrationStep(migration, kind, run) {
  if (!migration) return run;
  return async (...args) => {
    try { return await run(...args); }
    catch (error) { migration.failures[kind] = true; throw error; }
  };
}

function verifyRecord(record, { sourceHead, scenario }) {
  assert.equal(record.schema, 1);
  assert.equal(record.scenario, scenario);
  assert.equal(record.sourceHead, sourceHead);
  assert.match(record.ROOT, /^session-[a-f0-9-]{36}$/);
  assert.deepEqual(Object.keys(record.members).sort(), ['implementer', 'reviewer']);
  const ids = Object.values(record.members);
  for (const id of ids) assert.match(id, /^(?:session-)?[a-f0-9-]{36}$/);
  assert.equal(new Set([...ids, record.ROOT]).size, 3);
  assert.ok(Array.isArray(record.oldTasks));
  assert.ok(record.taskId && record.oldTasks.some(task =>
    task.id === record.taskId && task.ownerId === record.members.reviewer), 'missing native reviewer task');
  assert.ok(record.defaults.members.length > 0);
  if (scenario === roles) assert.ok(typeof record.oldBinding === 'string' && record.oldBinding.length);
  else {
    assert.equal(record.OLD, record.members.implementer);
    assert.ok(record.template.members.length > 0);
    assert.ok(typeof record.template.members[0].persona_prompt === 'string' && record.template.members[0].persona_prompt);
    const expected = scenario === 'rc6-unchanged' ? record.template : changedLegacyDefaults(record.template);
    assert.equal(record.defaults.members[0].persona_prompt, expected.members[0].persona_prompt, 'unexpected legacy defaults');
  }
}

export async function migrationRecord({ path, sourceHead, scenario }, seed) {
  let bytes;
  if (seed) {
    const record = { ...seed, schema: 1, scenario, sourceHead };
    verifyRecord(record, { sourceHead, scenario });
    bytes = Buffer.from(JSON.stringify(record) + '\n');
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  } else bytes = await readFile(path);
  const record = JSON.parse(bytes);
  verifyRecord(record, { sourceHead, scenario });
  return { record, recordSha256: createHash('sha256').update(bytes).digest('hex') };
}

// Launch receipts can name seed roles without assigning a native task. Make
// the responsibility observable in the old host before taking the snapshot.
export async function seedTeam(ctx, root, launch, signal) {
  assert.equal(launch.members.length, 2);
  const members = Object.fromEntries(launch.members.map(row => [row.name, row.id]));
  assert.ok(members.reviewer);
  const task = await ctx.agentTeams.createTask(root, {
    subject: 'Cross-host review', description: 'Keep the original reviewer across the upgrade.',
  }, signal);
  await ctx.agentTeams.updateTask(root, {
    taskId: task.id, expectedRevision: task.revision, action: 'reassign', owner: members.reviewer,
  }, signal);
  assert.equal(ctx.agentTeams.getTask(root, task.id).ownerId, members.reviewer);
  return { ROOT: root.session.id, members, taskId: task.id, oldTasks: structuredClone(ctx.agentTeams.listTasks(root)) };
}

export function verifyRestoredTeam(seed, { root, children, tasks }) {
  assert.equal(root, seed.ROOT);
  assert.deepEqual([...children].sort(), Object.values(seed.members).sort());
  // Compare the same persisted task fields across host versions. JSON
  // serialization removes absent optional fields from the seed snapshot.
  assert.deepEqual(JSON.parse(JSON.stringify(tasks)), seed.oldTasks);
  assert.equal(tasks.find(task => task.id === seed.taskId)?.ownerId, seed.members.reviewer);
}

async function digest(path) {
  const hash = createHash('sha256');
  const { createReadStream } = createRequire(import.meta.url)('original-fs');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function beginMigration({ lab, runtime, legacyPlugin, sourceHead, scenario }) {
  const { DSH_CROSS_HOST_PHASE: phase, DSH_CROSS_HOST_RECORD: path } = process.env;
  if (phase === undefined && path === undefined) return;
  assert.ok(lab && isAbsolute(lab), 'MIGRATION_LAB_REQUIRED');
  const required = migrationAssertions(scenario, phase);
  assert.ok(path && isAbsolute(path) && legacyPlugin);
  assert.equal(relative(join(lab, 'record.json'), path), '');
  assert.equal(relative(join(lab, 'workspace'), process.cwd()), '');
  assert.equal(process.env.DSH_HOME, join(lab, 'harness'));
  assert.equal(process.env.HOME, join(lab, 'home'));
  assert.match(sourceHead, /^(?:[a-f0-9]{40}|tgz-sha256:[a-f0-9]{64})$/);
  const manifest = JSON.parse(await readFile(join(legacyPlugin, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'dsh-subagent-live-rc2-local');
  assert.equal(manifest.version, scenario === roles ? '0.5.0-rc.7' : '0.5.0-rc.6');
  const archive = assertHostExecutable();
  assert.equal(relative(join(archive, 'dsh'), runtime), '');
  const [exeSha256, archiveSha256] = await Promise.all([digest(process.execPath), digest(archive)]);
  const hostVersion = hostVersionForArchive(archiveSha256);
  // The supervisor has already pinned this phase's archive to one reviewed Host.
  assert.ok(MIGRATION_HOSTS[phase].includes(hostVersion), 'wrong migration host');
  const host = createRequire(join(runtime, 'package.json'));
  assert.equal(JSON.parse(await readFile(host.resolve('@deepseek-ai/dsh-tools/package.json'), 'utf8')).version, hostVersion);
  const binding = { path, sourceHead, scenario };
  const prior = phase === 'upgrade' ? await migrationRecord(binding) : undefined;
  const assertions = [];
  const proof = { phase, scenario, exeSha256, archiveSha256, hostVersion, recordSha256: prior?.recordSha256, assertions };
  return {
    seed: phase === 'seed', previous: prior?.record, proof, failures: {},
    async save(data) {
      assert.equal(phase, 'seed');
      proof.recordSha256 = (await migrationRecord(binding, data)).recordSha256;
    },
    mark(...names) { assertions.push(...names); },
    complete() {
      assert.match(proof.recordSha256, /^[0-9a-f]{64}$/);
      assert.deepEqual(assertions, required);
    },
  };
}
