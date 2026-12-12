import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { MIGRATION_SCENARIOS, LEGACY_SHA256, isVerifiedMigration, captureSeed, assertPhase,
  claimApplication, cachedControl, hostIdentity } from '../.github/scripts/host-migration.mjs';
import { REVIEWED_HOSTS } from '../src/host-support.js';
import { REVIEWED_INSTALLERS } from '../.github/scripts/upstream-contract.mjs';
import { migrationAssertions } from '../scripts/native-migration.mjs';

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const scratch = async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'migration-test-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

function fixture(target) {
  const archives = REVIEWED_HOSTS[target === 'mac-arm64' ? 'darwin' : 'win32'];
  const seed = { version: '0.2.2-rc.5', archiveSha256: archives['0.2.2-rc.5'],
    installerSha256: REVIEWED_INSTALLERS[target].sha256, executableSha256: hash('old') };
  const upgrade = { version: '0.3.0-rc.1', archiveSha256: archives['0.3.0-rc.1'],
    installerSha256: hash('new-installer'), executableSha256: hash('new') };
  const scenarios = MIGRATION_SCENARIOS.map((name, i) => ({ name, legacySha256: LEGACY_SHA256[name],
    settingsCount: 1, sessionCount: 3, dataSha256: hash(i), recordSha256: hash(i+3),
    seedReceiptSha256: hash(i+6), upgradeReceiptSha256: hash(i+9), harnessSha256: hash(i+12), checks: i === 2 ? 6 : 14 }));
  return { target, ...upgrade, pluginSha256: hash('tgz'), isolatedDataRemoved: true,
    migrationCoverage: { status: 'verified', suites: [...MIGRATION_SCENARIOS], sourceHead: 'tgz-sha256:' + hash('tgz'),
      seed, upgrade, scenarios } };
}

for (const target of ['mac-arm64', 'win-x64']) test(target + ' requires two bound hosts and three independent migrations', () => {
  const raw = fixture(target);
  assert.ok(isVerifiedMigration(raw.migrationCoverage, raw));
  for (const mutate of [
    c => { c.seed = c.upgrade; }, c => { c.seed.installerSha256 = hash('other'); },
    c => { c.upgrade.executableSha256 = hash('wrong'); }, c => { c.upgrade.archiveSha256 = c.seed.archiveSha256; },
    c => { c.scenarios[2].legacySha256 = c.scenarios[0].legacySha256; }, c => { c.scenarios[2].checks = 1; },
    c => { c.scenarios[1].dataSha256 = c.scenarios[0].dataSha256; }, c => { c.scenarios[0].sessionCount = 0; },
    c => { c.scenarios.pop(); }, c => { c.sourceHead = 'unbound'; }, c => { c.scenarios[1] = null; },
  ]) {
    const coverage = structuredClone(raw.migrationCoverage);
    mutate(coverage);
    assert.equal(isVerifiedMigration(coverage, raw), false);
  }
  assert.equal(isVerifiedMigration(raw.migrationCoverage, { ...raw, isolatedDataRemoved: false }), false);
});

test('migration phase needs the actual child, handoff and complete assertions', () => {
  const { migrationCoverage: c } = fixture('win-x64');
  const scenario = c.scenarios[2], host = c.upgrade;
  const proof = { phase: 'upgrade', scenario: scenario.name, hostVersion: host.version,
    exeSha256: host.executableSha256, archiveSha256: host.archiveSha256, recordSha256: scenario.recordSha256,
    assertions: migrationAssertions(scenario.name, 'upgrade') };
  const receipt = { migration: proof, checks: Array.from({ length: 6 }, () => ({ passed: true })) };
  const verify = changes => assertPhase({ ...receipt, migration: { ...proof, ...changes } }, 'upgrade', scenario, host);
  verify({});
  for (const wrong of [{ phase: 'seed' }, { scenario: 'rc6-changed' }, { exeSha256: c.seed.executableSha256 },
    { hostVersion: c.seed.version }, { archiveSha256: c.seed.archiveSha256 },
    { recordSha256: hash('alien') }, { assertions: proof.assertions.slice(0, -1) }]) assert.throws(() => verify(wrong));
});

test('nonempty settings and exact root and member session histories bind each seed', async t => {
  const lab = await scratch(t), name = 'rc6-changed';
  const settings = join(lab, 'harness', 'profiles', 'replacement-rc6');
  const sessions = join(lab, 'harness', 'sessions', 'workspace-slug');
  const record = { ROOT: 'session-' + randomUUID(), members: { implementer: randomUUID(), reviewer: randomUUID() } };
  await mkdir(settings, { recursive: true });
  const patch = join(settings, 'cordis.patch.yml');
  await writeFile(patch, '  ');
  for (const id of [record.ROOT, ...Object.values(record.members)]) {
    const dir = join(sessions, id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'session.lock'), '');
    const rows = [{ type: 'session', id, cwd: join(lab, 'workspace') }, { type: 'turn/start' }];
    const data = Buffer.from(rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    if (zlib.zstdCompressSync) await writeFile(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(data));
    else await writeFile(join(dir, 'session.v4.jsonl'), data);
  }
  await assert.rejects(captureSeed(lab, name, record));
  await writeFile(patch, 'settings: true');
  const before = await captureSeed(lab, name, record);
  assert.equal(before.sessionCount, 3);
  await writeFile(patch, 'settings: false');
  assert.notEqual((await captureSeed(lab, name, record)).dataSha256, before.dataSha256);
  await assert.rejects(captureSeed(lab, name, { ...record, ROOT: 'session-' + randomUUID() }));
  const stale = join(sessions, record.members.reviewer);
  await rm(stale, { recursive: true });
  await mkdir(stale); await writeFile(join(stale, 'session.lock'), '');
  await assert.rejects(captureSeed(lab, name, record));
  await writeFile(join(stale, 'session.v4.jsonl'), '{}\n');
  await assert.rejects(captureSeed(lab, name, record));
});

test('exclusive application cleanup never removes a preexisting or replaced directory', async t => {
  const lab = await scratch(t), app = join(lab, 'Host.app');
  await mkdir(app);
  await assert.rejects(claimApplication(app), { code: 'EEXIST' });
  await rename(app, app + '.old');
  const release = await claimApplication(app);
  await rename(app, app + '.first');
  await mkdir(app);
  await assert.rejects(release());
  await writeFile(join(app, 'unrelated'), 'untouched');
  const other = await claimApplication(app + '.second');
  await other();
  await assert.rejects(readFile(app + '.second'), { code: 'ENOENT' });
});

test('reviewed installer is reused locally and a corrupted cache fails closed', async t => {
  const dir = await scratch(t), cache = join(dir, 'dsh-control');
  const asset = { format: 'dmg', sha256: hash('control') };
  let calls = 0;
  const save = async path => { calls++; await writeFile(path, 'control', { flag: 'wx' }); };
  const file = await cachedControl(cache, dir, asset, save);
  assert.equal(await cachedControl(cache, dir, asset, save), file);
  assert.equal(calls, 1);
  await writeFile(file, 'overwritten');
  await assert.rejects(cachedControl(cache, dir, asset, save));
  await assert.rejects(cachedControl(dir, dir, asset, save));
  assert.equal(calls, 1);
});

test('host identity rejects mismatched version and archive even with a valid executable', async t => {
  const dir = await scratch(t);
  const exe = join(dir, 'fake'); await writeFile(exe, 'fake');
  await writeFile(join(dir, 'app.asar'), 'fake archive');
  await assert.rejects(hostIdentity({ exe, resources: dir, installerSha256: hash('installer') }, '0.2.2-rc.5', 'win-x64'));
});

test('phase diagnostics retain the fault location without copying session or error text', async () => {
  const { migrationDiagnostic } = await import('../.github/scripts/host-migration.mjs');
  const outcome = { code: 1, signal: null, timedOut: false };
  const receipt = { cleanupError: true, checks: [{ passed: true },
    { passed: false, name: '/Users/private', error: { code: 'ERR_ASSERTION', message: 'secret' } }] };
  const summary = migrationDiagnostic('upgrade', 'rc7-multi-role', outcome, receipt);
  assert.deepEqual(summary, { phase: 'upgrade', scenario: 'rc7-multi-role', exitCode: 1, timedOut: false,
    step: 'cleanup', failedCheck: 2, code: 'ERR_ASSERTION' });
  assert.equal(migrationDiagnostic('seed', 'rc6-changed', outcome, undefined).step, 'missing-receipt');
});
