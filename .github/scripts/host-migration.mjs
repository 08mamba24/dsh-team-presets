/** Plain Node supervisor. Only the official Desktop child imports a Host runtime.
 * The reporter consumes digests and counts, never the private handoff or profiles. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { REVIEWED_INSTALLERS, LEGACY_MIGRATION_SUITES, classifyProbe } from './upstream-contract.mjs';
import { REVIEWED_HOSTS } from '../../src/host-support.js';
import { migrationAssertions, migrationRecord } from '../../scripts/native-migration.mjs';

const OLD = '0.2.2-rc.5';
// Desktop Hosts that restore what the reviewed rc.5 Host persisted. Each needs
// its own archive admission, and the in-Host harness lists the same versions.
export const MIGRATION_TARGETS = Object.freeze(['0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4']);
const isTarget = version => MIGRATION_TARGETS.includes(version);
export const MIGRATION_SCENARIOS = ['rc6-changed', 'rc6-unchanged', 'rc7-multi-role'];
const rc6 = '2cf65d1b843ead3b5fc051df2f1b6f8027022c4ecabb1d9d0375173cfd47f03d';
export const LEGACY_SHA256 = { 'rc6-changed': rc6, 'rc6-unchanged': rc6,
  'rc7-multi-role': 'e87677e91b24ac51505b22c64e81674f12c9c460452ad2e3c084db0d2c97ba16' };
const minChecks = name => name === 'rc7-multi-role' ? 6 : 14;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const migrationDigests = ['dataSha256', 'recordSha256', 'seedReceiptSha256', 'upgradeReceiptSha256'];
const archives = target => target === 'mac-arm64' ? REVIEWED_HOSTS.darwin
  : target === 'win-x64' ? REVIEWED_HOSTS.win32 : undefined;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export async function hashFile(path, algorithm = 'sha256', encoding = 'hex') {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest(encoding);
}

// Both a successful migration and a product assertion need a validated old
// profile and the corresponding native harness running on the new host.
function migrationEvidence(c, result, control) {
  const hashes = archives(result?.target), current = result?.version;
  if (!hashes || !isTarget(current) || result.isolatedDataRemoved !== true
    || !digest(result.pluginSha256) || c?.sourceHead !== 'tgz-sha256:' + result.pluginSha256
    || c.seed?.version !== OLD || c.seed.archiveSha256 !== hashes[OLD] || !digest(c.seed.executableSha256)
    || c.seed.installerSha256 !== REVIEWED_INSTALLERS[result.target].sha256
    || c.upgrade?.version !== current || c.upgrade.archiveSha256 !== hashes[current]
    || !['archiveSha256', 'executableSha256', 'installerSha256'].every(k => digest(result[k]) && c.upgrade[k] === result[k])
    || !Array.isArray(result.suites)) return;
  const core = result.suites.filter(s => !LEGACY_MIGRATION_SUITES.includes(s?.name));
  const harnesses = ['replacement', 'multi-role'].map(name => {
    const matches = core.filter(s => s?.name === name);
    const [probe] = matches;
    if (matches.length === 1 && probe.passed === true && probe.sourceHead === c.sourceHead
      && digest(probe.receiptSha256) && digest(probe.harnessSha256)) return probe.harnessSha256;
  });
  if (!harnesses.every(digest) || harnesses[0] === harnesses[1]) return;
  // The legacy aliases on an upgraded Host intentionally mirror upgrade receipts. On rc.5
  // both legacy probes are independent runs of the replacement harness.
  if (!Array.isArray(control?.suites ?? [])) return;
  const baseline = [...(control?.suites ?? [])];
  // A failed native control records its final suite only in failureProof.
  const failure = control?.failureProof;
  if (failure?.stage === 'native') baseline.push({ ...failure, name: failure.suite });
  for (const suite of baseline) {
    const name = suite?.name;
    if ((name === 'replacement' || LEGACY_MIGRATION_SUITES.includes(name)) && suite.harnessSha256 !== harnesses[0]
      || name === 'multi-role' && suite.harnessSha256 !== harnesses[1]) return;
  }
  // Identical addressing or classification results can recur across Hosts.
  // Require distinct core receipts per row, then reserve both rows for phases.
  const seen = new Set();
  for (const [suites, checks] of [[core, result.classificationChecks], [baseline, control?.classificationChecks]]) {
    const receipts = new Set(suites.map(s => s?.receiptSha256));
    if (receipts.size !== suites.length || !Array.isArray(checks ?? [])) return;
    for (const receipt of receipts) seen.add(receipt);
    for (const check of checks ?? []) seen.add(check?.receiptSha256);
  }
  return (name, scenario) => {
    const harness = harnesses[name === 'rc7-multi-role' ? 1 : 0];
    if (scenario?.legacySha256 !== LEGACY_SHA256[name] || scenario.settingsCount !== 1
      || scenario.sessionCount !== 3 || scenario.harnessSha256 !== harness) return false;
    for (const key of migrationDigests) {
      if (!digest(scenario[key]) || seen.has(scenario[key])) return false;
      seen.add(scenario[key]);
    }
    return true;
  };
}

export function isVerifiedMigration(c, result, control) {
  const verify = migrationEvidence(c, result, control);
  if (!verify || c.status !== 'verified' || !Array.isArray(c.suites) || !Array.isArray(c.scenarios)
    || c.suites.length !== MIGRATION_SCENARIOS.length || c.scenarios.length !== MIGRATION_SCENARIOS.length) return false;
  return MIGRATION_SCENARIOS.every((name, i) => {
    const scenario = c.scenarios[i];
    return c.suites[i] === name && scenario?.name === name && Number.isSafeInteger(scenario.checks)
      && scenario.checks >= minChecks(name) && verify(name, scenario);
  });
}

export function isMigrationFailure(proof, result, control) {
  const c = proof?.migration, verify = migrationEvidence(c, result, control);
  if (!verify || proof.stage !== 'native' || !MIGRATION_SCENARIOS.includes(proof.suite)
    || c.phase !== 'upgrade' || c.scenario !== proof.suite || c.sourceHead !== proof.sourceHead
    || c.harnessSha256 !== proof.harnessSha256 || c.upgradeReceiptSha256 !== proof.receiptSha256) return false;
  const diagnostic = result.migrationDiagnostic;
  if (diagnostic !== undefined && (diagnostic?.phase !== c.phase || diagnostic.scenario !== c.scenario
    || diagnostic.step !== 'validate' || diagnostic.exitCode !== 1 || diagnostic.timedOut !== false)) return false;
  return verify(proof.suite, c);
}

// Scan the effective version matrix, including cached observations. A digest
// shared by migrations implicates both. Ordinary receipts may repeat, but a
// migration cannot borrow one. No result takes precedence by arrival order.
export function migrationConflicts(state, targets) {
  const owners = new Map(), conflicts = new Set();
  if (!isTarget(state.version)) return conflicts;
  function claim(hash, migration) {
    if (!digest(hash)) return;
    if (!owners.has(hash)) owners.set(hash, migration);
    else {
      const first = owners.get(hash);
      if (first) conflicts.add(first);
      if (migration) conflicts.add(migration);
    }
  }
  // The top-level published observations are aliases in v2.
  for (const entry of Object.values(state.entrypoints ?? [state])) {
    claim(entry?.npm?.receiptSha256);
    for (const target of targets) {
      const observations = entry?.observations, result = observations?.[target];
      const coverage = result?.migrationCoverage;
      const failed = result?.status === 'incompatible' && MIGRATION_SCENARIOS.includes(result.failureProof?.suite);
      for (const row of [entry?.controls?.[target], result]) {
        if (!row) continue;
        for (const suite of Array.isArray(row.suites) ? row.suites : []) {
          if (row === result && LEGACY_MIGRATION_SUITES.includes(suite?.name)) continue;
          claim(suite?.receiptSha256);
        }
        for (const check of Array.isArray(row.classificationChecks) ? row.classificationChecks : []) claim(check?.receiptSha256);
        if (row !== result || !failed) claim(row.failureProof?.receiptSha256);
      }
      const scenarios = failed ? [result.failureProof.migration]
        : coverage?.status === 'verified' && Array.isArray(coverage.scenarios) ? coverage.scenarios : [];
      const owner = { observations, target };
      for (const scenario of scenarios) for (const key of migrationDigests) claim(scenario?.[key], owner);
    }
  }
  return conflicts;
}

// mkdir is the exclusive claim. Never clean a pathname based on an earlier
// absence check, and never follow a replacement directory or symlink.
export async function claimApplication(path) {
  await mkdir(path);
  const owner = await lstat(path);
  assert.ok(owner.isDirectory());
  return async () => {
    const now = await lstat(path);
    assert.ok(now.isDirectory() && owner.dev === now.dev && owner.ino === now.ino, 'Host directory ownership changed');
    await rm(path, { recursive: true });
  };
}

// Shared only by paired jobs on this one disposable runner. A cache hit never
// substitutes for checking the reviewed installer bytes before extraction.
export async function cachedControl(cache, temporary, asset, save) {
  assert.ok(temporary && resolve(cache) === resolve(temporary, 'dsh-control'), 'Wrong job cache location');
  try { await mkdir(cache, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  assert.ok((await lstat(cache)).isDirectory());
  const path = join(cache, asset.sha256 + '.' + asset.format);
  try { assert.ok((await lstat(path)).isFile()); }
  catch (error) { if (error.code !== 'ENOENT') throw error; await save(path); }
  assert.equal(await hashFile(path), asset.sha256, 'Cached control digest mismatch');
  return path;
}

export async function hostIdentity({ exe, resources, installerSha256 }, version, target) {
  const archiveSha256 = await hashFile(join(resources, 'app.asar'));
  assert.equal(archiveSha256, archives(target)?.[version], 'Unexpected host archive');
  if (version === OLD) assert.equal(installerSha256, REVIEWED_INSTALLERS[target].sha256);
  return { version, installerSha256, archiveSha256, executableSha256: await hashFile(exe) };
}

async function localFile(path) {
  assert.equal(relative(path, await realpath(path)), '', 'Untrusted link inside migration seed');
  assert.ok((await lstat(path)).isFile());
  return readFile(path);
}

export async function captureSeed(lab, name, record) {
  const root = join(lab, 'harness'), roles = name === 'rc7-multi-role';
  const settings = await localFile(join(root, 'profiles', roles ? 'multi-role-rc7' : 'replacement-rc6', 'cordis.patch.yml'));
  assert.ok(settings.toString().trim().length > 0, 'No persisted settings');
  const sessions = join(root, 'sessions');
  const entries = await readdir(sessions, { withFileTypes: true });
  const spaces = entries.filter(d => d.isDirectory());
  assert.equal(spaces.length, 1, 'Expected one isolated session workspace');
  const ids = [record.ROOT, record.members.implementer, record.members.reviewer];
  assert.equal(new Set(ids).size, 3);
  const files = [sha(settings)];
  for (const id of ids) {
    assert.match(id, /^(?:session-)?[a-f0-9-]{36}$/);
    const directory = join(sessions, spaces[0].name, id);
    const logs = (await readdir(directory)).filter(n => /^session\.v4\.jsonl(?:\.zstd)?$/.test(n));
    assert.equal(logs.length, 1, 'Expected an actual session history');
    const path = join(directory, logs[0]), bytes = await localFile(path);
    const decoded = logs[0].endsWith('.zstd') ? zlib.zstdDecompressSync(bytes) : bytes;
    const rows = decoded.toString('utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(rows[0]?.type === 'session' && rows[0].id === id && relative(join(lab, 'workspace'), rows[0].cwd) === ''
      && rows.slice(1).some(r => r?.type && r.type !== 'session'), 'Empty or unrelated session');
    files.push([relative(root, path), sha(bytes)]);
  }
  return { settingsCount: 1, sessionCount: ids.length, dataSha256: sha(JSON.stringify(files)) };
}

function assertBinding(proof, phase, scenario, host) {
  assert.equal(proof?.phase, phase);
  assert.equal(proof.scenario, scenario.name);
  assert.equal(proof.hostVersion, host.version);
  assert.equal(proof.archiveSha256, host.archiveSha256);
  assert.equal(proof.exeSha256, host.executableSha256);
  assert.equal(proof.recordSha256, scenario.recordSha256);
}

export function assertPhase(receipt, phase, scenario, host) {
  assertBinding(receipt.migration, phase, scenario, host);
  assert.deepEqual(receipt.migration.assertions, migrationAssertions(scenario.name, phase));
  assert.ok(receipt.checks.length >= (phase === 'seed' ? 2 : minChecks(scenario.name))
    && receipt.checks.every(c => c.passed === true), 'Incomplete migration checks');
}

// Commit to the files extracted from the two published TGZs and the candidate.
// The CLI's installation may add its own files; every package file must match.
async function packageFiles(root) {
  const files = [];
  async function visit(dir) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) await visit(path);
      else {
        assert.ok(item.isFile(), 'Unexpected package link');
        files.push([relative(root, path), await hashFile(path)]);
      }
    }
  }
  await visit(root);
  return files;
}

export async function bindPackage(directory, tgz, sha256) {
  const files = await packageFiles(directory);
  assert.ok(files.some(([name]) => name === 'package.json'));
  return async (path = directory) => {
    assert.equal(await hashFile(tgz), sha256, 'Plugin archive changed');
    for (const [name, hash] of files) assert.equal(await hashFile(join(path, name)), hash, 'Plugin file changed');
  };
}

export function migrationDiagnostic(phase, scenario, outcome, receipt, step = 'validate') {
  const failed = receipt?.checks?.findIndex(c => c.passed === false) ?? -1;
  const code = receipt?.checks?.[failed]?.error?.code ?? receipt?.errors?.[0]?.code;
  return { phase, scenario, step: receipt?.cleanupError ? 'cleanup' : receipt?.setupError ? 'setup'
    : outcome && !receipt ? 'missing-receipt' : step,
    ...(outcome && { exitCode: outcome.code, timedOut: outcome.timedOut }),
    ...(failed >= 0 && { failedCheck: failed + 1 }),
    ...(/^[A-Z][A-Z0-9_]{1,63}$/.test(code) && { code }) };
}

// Run ALL seeds before releasing rc.5. The caller switches the actual desktop
// installation once, then resumes each isolated profile using its original cwd.
export async function prepareMigration({ lab, target, version, sourceHead, plugin, checkPlugin, legacy, run, isolatedEnvironment, requireProof }) {
  assert.ok(isTarget(version), 'Not a migration target');
  const scenarios = [];
  const coverage = { sourceHead, suites: MIGRATION_SCENARIOS, scenarios };
  async function phaseRun(phase, desktop, currentPlugin) {
    const seed = phase === 'seed';
    const host = await hostIdentity(desktop, seed ? OLD : version, target)
      .catch(error => { error.diagnostic = { phase, step: 'host-identity' }; throw error; });
    coverage[phase] = host;
    for (const [i, name] of MIGRATION_SCENARIOS.entries()) {
      let outcome, receipt, step = 'prepare';
      try {
        const multi = name === 'rc7-multi-role', baseline = multi ? legacy.rc7 : legacy.rc6;
        const dir = join(lab, name), cwd = join(dir, 'workspace'), path = join(dir, 'record.json');
        const script = multi ? 'accept-native-multi-role.mjs' : 'accept-native-replacement.mjs';
        const harness = fileURLToPath(new URL('../../scripts/' + script, import.meta.url));
        const receiptPath = join(dir, phase + '.json');
        if (seed) {
          await mkdir(dir);
          for (const sub of ['home', 'harness', 'agents', 'workspace', 'tmp']) await mkdir(join(dir, sub));
          scenarios.push({ name, legacySha256: LEGACY_SHA256[name], harnessSha256: await hashFile(harness) });
        }
        const scenario = scenarios[i];
        assert.equal(scenario.harnessSha256, await hashFile(harness));
        step = 'package';
        await baseline.check(); await checkPlugin(currentPlugin);
        const verifyData = async () => {
          const { record, recordSha256 } = await migrationRecord({ path, sourceHead, scenario: name });
          return { ...await captureSeed(dir, name, record), recordSha256 };
        };
        if (!seed) {
          step = 'continuity';
          const input = await verifyData();
          assert.equal(input.dataSha256, scenario.dataSha256, 'Migration input was replaced');
          assert.equal(input.recordSha256, scenario.recordSha256, 'Migration handoff was replaced');
        }
        const runtime = join(desktop.resources, 'app.asar', 'dsh');
        const env = { ...isolatedEnvironment(dir, desktop.resources),
          DSH_PRIMARY_RUNTIME: join(desktop.resources, 'runtime', 'primary-runtime'),
          [multi ? 'DSH_MULTI_ROLE_ACCEPT_LAB' : 'DSH_REPLACEMENT_ACCEPT_LAB']: dir,
          DSH_CROSS_HOST_PHASE: phase, DSH_CROSS_HOST_RECORD: path };
        step = 'start';
        outcome = await run(desktop.exe, ['--expose-internals', harness, runtime, currentPlugin, receiptPath,
          sourceHead, baseline.plugin, ...(name === 'rc6-unchanged' ? ['unchanged'] : [])], { env, cwd, allowFailure: true });
        step = 'validate';
        const bytes = await localFile(receiptPath);
        receipt = JSON.parse(bytes);
        assert.equal(receipt.isolationOwner, 'supervisor');
        assert.equal(relative(runtime, receipt.runtime), '');
        if (seed) {
          assert.equal(classifyProbe(outcome, receipt, sourceHead), 'passed', 'Old package could not create migration seed');
          step = 'persisted-data';
          Object.assign(scenario, await verifyData());
        } else {
          assert.equal(await hashFile(path), scenario.recordSha256, 'Handoff changed during upgrade');
          assertBinding(receipt.migration, phase, scenario, host);
          assert.ok(!outcome.timedOut && outcome.signal === null && outcome.code === (receipt.passed ? 0 : 1));
          try {
            await requireProof(outcome, receipt, sourceHead, receiptPath, 'native', name, harness);
          } catch (error) {
            if (error.compatibilityFailure && error.failureProof) {
              // The supervisor owns these fields. No child payloads, paths or profile contents are copied.
              const { name: scenarioName, ...seedEvidence } = scenario;
              error.failureProof.migration = { phase, scenario: scenarioName, sourceHead, seed: coverage.seed,
                upgrade: host, ...seedEvidence, upgradeReceiptSha256: sha(bytes) };
            }
            throw error;
          }
          scenario.checks = receipt.checks.length;
        }
        assertPhase(receipt, phase, scenario, host);
        scenario[phase + 'ReceiptSha256'] = sha(bytes);
      } catch (error) {
        error.diagnostic = migrationDiagnostic(phase, name, outcome, receipt, step);
        throw error;
      }
    }
  }
  return {
    async seed(desktop) { await phaseRun('seed', desktop, plugin); },
    async upgrade(desktop, installed) {
      assert.equal(scenarios.length, MIGRATION_SCENARIOS.length);
      await phaseRun('upgrade', desktop, installed);
      return { ...coverage, status: 'verified' };
    },
  };
}
