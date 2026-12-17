import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, parse } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { classifyProbe, failureAssertions, CLASSIFICATION_PROBES, suitesFor, migrationCoverageFor, legacyMigrationSuites, REVIEWED_INSTALLERS } from './upstream-contract.mjs';

import { bindPackage, cachedControl, claimApplication, hashFile, isVerifiedMigration, isMigrationFailure, MIGRATION_SCENARIOS,
  MIGRATION_TARGETS, LEGACY_SHA256, prepareMigration } from './host-migration.mjs';
export { hashFile };

import { REVIEWED_HOSTS } from '../../src/host-support.js';

export function isolatedEnvironment(lab, resources, platform = process.platform, source = process.env) {
  const home = join(lab, 'home'), temporary = join(lab, 'tmp');
  const system = source.SystemRoot ?? source.SYSTEMROOT;
  if (platform === 'win32' && !system) throw new Error('Windows SystemRoot is required');
  return {
    ...(system ? { SystemRoot: system, WINDIR: system, ComSpec: join(system, 'System32', 'cmd.exe') } : {}),
    PATH: platform === 'win32' ? [join(resources, 'runtime', 'bin'), join(system, 'System32'), system].join(';')
      : [join(resources, 'runtime', 'bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HOME: home, USERPROFILE: home,
    ...(platform === 'win32' ? { HOMEDRIVE: parse(home).root.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
    APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
    XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'),
    TMPDIR: temporary, TEMP: temporary, TMP: temporary,
    DSH_HOME: join(lab, 'harness'), DSH_AGENTS_HOME: join(lab, 'agents'), DSH_TELEMETRY_DISABLED: '1',
    ELECTRON_RUN_AS_NODE: '1', npm_config_userconfig: join(lab, 'npmrc'),
    npm_config_globalconfig: join(lab, 'global-npmrc'), npm_config_store_dir: join(lab, 'pnpm-store'),
    npm_config_enable_global_virtual_store: 'false',
  };
}

export async function download(url, destination, expected, algorithm = 'sha256', encoding = 'hex') {
  const response = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!response.ok) throw new Error('Download HTTP ' + response.status);
  // GitHub release downloads redirect to its release-assets origin. Official
  // installers must remain on the official HTTPS origin, including redirects.
  const final = new URL(response.url), original = new URL(url);
  assert.equal(final.protocol, 'https:');
  if (original.hostname === 'download.deepseek.com') assert.equal(final.hostname, original.hostname);
  else assert.ok(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(final.hostname));
  let bytes = 0;
  const limit = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    callback(bytes > 2 * 1024 ** 3 ? new Error('Installer exceeds 2 GiB') : null, chunk);
  } });
  await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(destination, { flags: 'wx' }));
  assert.equal(await hashFile(destination, algorithm, encoding), expected, 'Downloaded artifact digest mismatch');
  return hashFile(destination);
}

export async function run(executable, args, { env, cwd, log, timeout = 180000, allowFailure = false } = {}) {
  const child = spawn(executable, args, { env, cwd, detached: process.platform !== 'win32',
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', expired = false, killing;
  const record = data => { output = (output + data).slice(-1024 * 1024); };
  child.stdout.on('data', record); child.stderr.on('data', record);
  const timer = setTimeout(() => {
    expired = true;
    if (process.platform === 'win32' && child.pid) {
      killing = new Promise(done => {
        const killer = spawn(join(env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
          { env, windowsHide: true, stdio: 'ignore' });
        killer.once('error', done); killer.once('close', done);
      });
    } else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } }
  }, timeout);
  const { code, signal } = await new Promise((done, reject) => {
    child.once('error', reject); child.once('close', (code, signal) => done({ code, signal }));
  }).finally(() => clearTimeout(timer));
  if (killing) await killing;
  if (log) await writeFile(log, output, { flag: 'wx' });
  if ((code !== 0 || expired) && !allowFailure) throw Object.assign(new Error(`${executable.split(/[\\/]/).at(-1)} failed (${expired ? 'timeout' : code ?? signal})`), { executionFailed: true });
  return { code, signal, timedOut: expired };
}

async function readProof(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { return undefined; }
}
async function requireProof(outcome, receipt, sourceHead, path, stage, suite, harness) {
  const status = classifyProbe(outcome, receipt, sourceHead);
  if (status !== 'passed') throw Object.assign(new Error(`${suite}: ${status}; ${receipt?.errors?.[0]?.message ?? 'no complete successful source-bound receipt'}`),
    { compatibilityFailure: status === 'incompatible', ...(status === 'incompatible' ? { failureProof: {
      stage, suite, sourceHead, receiptSha256: await hashFile(path), harnessSha256: await hashFile(harness),
      assertions: failureAssertions(receipt) } } : {}) });
}

const MAC_APP = '/Applications/DeepSeek Harness.app';
const MAC_RESOURCES = join(MAC_APP, 'Contents', 'Resources');

async function extractDesktop(dir, asset, env, scope) {
  const payload = join(dir, 'payload'), install = join(dir, 'install');
  await mkdir(payload); await mkdir(install);
  const save = path => download(asset.url, path, asset.sha512 ?? asset.sha256,
    asset.sha512 ? 'sha512' : 'sha256', asset.sha512 ? 'base64' : 'hex');
  const cache = process.env.COMPAT_CONTROL_CACHE;
  const control = REVIEWED_INSTALLERS[scope.target];
  let installer;
  if (cache && asset.url === control.url && asset.sha256 === control.sha256) {
    installer = await cachedControl(cache, process.env.RUNNER_TEMP, control, save);
  } else {
    installer = join(dir, 'official.' + (asset.format ?? (process.platform === 'darwin' ? 'zip' : 'exe')));
    await save(installer);
  }
  const installerSha256 = await hashFile(installer);
  const installerSha512 = await hashFile(installer, 'sha512', 'base64');
  const options = { env, cwd: dir };
  if (process.platform === 'darwin') {
    if (asset.format === 'dmg') {
      const mount = join(dir, 'mount');
      await mkdir(mount);
      await run('/usr/bin/hdiutil', ['attach', installer, '-readonly', '-nobrowse', '-mountpoint', mount], options);
      scope.mounted = mount;
    } else await run('/usr/bin/ditto', ['-x', '-k', installer, payload], options);
    const base = scope.mounted ?? payload;
    assert.deepEqual((await readdir(base)).filter(n => n.endsWith('.app')), ['DeepSeek Harness.app']);
    const source = join(base, 'DeepSeek Harness.app');
    assert.ok((await lstat(source)).isDirectory());
    return { source, exe: join(MAC_APP, 'Contents', 'MacOS', 'DeepSeek Harness'), resources: MAC_RESOURCES,
      executableSha256: await hashFile(join(source, 'Contents', 'MacOS', 'DeepSeek Harness')),
      archiveSha256: await hashFile(join(source, 'Contents', 'Resources', 'app.asar')), installerSha256, installerSha512 };
  }
  const sevenZip = 'C:\\Program Files\\7-Zip\\7z.exe';
  await run(sevenZip, ['x', installer, '-o' + payload, '-y', '$PLUGINSDIR/app-64.7z'], options);
  await run(sevenZip, ['x', join(payload, '$PLUGINSDIR', 'app-64.7z'), '-o' + install, '-y'], options);
  const resources = join(install, 'resources');
  return { exe: join(install, 'DeepSeek Harness.exe'), resources,
    executableSha256: await hashFile(join(install, 'DeepSeek Harness.exe')),
    archiveSha256: await hashFile(join(resources, 'app.asar')), installerSha256, installerSha512 };
}

async function activateDesktop(desktop, scope, options) {
  if (desktop.source) {
    scope.release = await claimApplication(MAC_APP);
    for (const name of await readdir(desktop.source)) {
      await cp(join(desktop.source, name), join(MAC_APP, name),
        { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    }
    if (scope.mounted) {
      await run('/usr/bin/hdiutil', ['detach', scope.mounted], options);
      delete scope.mounted;
    }
  }
  assert.equal(await hashFile(join(desktop.resources, 'app.asar')), desktop.archiveSha256);
  assert.equal(await hashFile(desktop.exe), desktop.executableSha256);
}

async function legacyPackage(lab, env, scenario) {
  const version = scenario === 'rc7-multi-role' ? '0.5.0-rc.7' : '0.5.0-rc.6';
  const dir = join(lab, version), tgz = dir + '.tgz', plugin = join(dir, 'package');
  await mkdir(dir);
  const url = 'https://github.com/08mamba24/dsh-team-presets/releases/download/v' + version
    + '/dsh-subagent-live-rc2-local-' + version + '.tgz';
  await download(url, tgz, LEGACY_SHA256[scenario]);
  await run(process.platform === 'win32' ? join(env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar',
    ['-xzf', tgz, '-C', dir], { env, cwd: lab });
  const metadata = JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8'));
  assert.equal(metadata.name, 'dsh-subagent-live-rc2-local');
  assert.equal(metadata.version, version);
  return { plugin, check: await bindPackage(plugin, tgz, LEGACY_SHA256[scenario]) };
}

// Classify the original errors first. The public receipt is intentionally
// limited to diagnostic codes and module names, never paths or actual values.
function publicError(error) {
  return { message: 'Native check failed',
    ...(/^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) && { code: error.code }),
    ...(error.name && { name: /^(?:@deepseek-ai\/[-a-z0-9/]+|[A-Za-z]+Error)$/.test(error.name) ? error.name : 'NativeError' }),
    ...(Array.isArray(error.provenance) && { provenance: error.provenance.map(publicError) }) };
}

export function publicReceipt(result) {
  if (result.contract?.errors) result.contract.errors = result.contract.errors.map(publicError);
  if (result.contract?.setupError) result.contract.setupError = publicError(result.contract.setupError);
  for (const check of [result, ...(result.classificationChecks ?? [])]) {
    if (check.failureProof) check.failureProof.assertions = check.failureProof.assertions.map(publicError);
  }
  return result;
}

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Real Host installation is restricted to disposable GitHub runners');
  const c = JSON.parse(process.env.COMPAT_CASE);
  const output = resolve(process.env.COMPAT_RESULT_DIR ?? 'compat-result');
  await mkdir(output, { recursive: true });
  const result = { fingerprint: c.fingerprint, version: c.version, target: c.target, commit: c.commit,
    plugin: c.plugin, validation: c.validation, entrypoint: c.entrypoint, probe: c.probe,
    status: 'infrastructure-error', stage: 'prepare', checkedAt: new Date().toISOString(),
    isolatedDataRemoved: false, suites: [] };
  // Windows TEMP may use an 8.3 alias. One canonical path prevents duplicate
  // native module/Service identities across CLI, Loader and child fixtures.
  const lab = await realpath(await mkdtemp(join(tmpdir(), 'dsh-upstream-')));
  const scope = { target: c.target };
  let stage = 'prepare';
  try {
    assert.ok(c.target === 'mac-arm64' && process.platform === 'darwin' && process.arch === 'arm64'
      || c.target === 'win-x64' && process.platform === 'win32' && process.arch === 'x64', 'Wrong platform runner');
    if (!c.artifact) {
      result.status = c.pendingReason?.startsWith('Official ') && c.pendingReason.includes('has not published') ? 'needs-review' : 'infrastructure-error';
      result.reason = c.pendingReason; result.stage = 'artifact';
      return;
    }
    for (const dir of ['home', 'tmp', 'harness', 'agents', 'workspace', 'plugin']) await mkdir(join(lab, dir));
    await writeFile(join(lab, 'npmrc'), '', { flag: 'wx' });
    await writeFile(join(lab, 'global-npmrc'), '', { flag: 'wx' });
    const env = isolatedEnvironment(lab, process.platform === 'darwin' ? MAC_RESOURCES : join(lab, 'install', 'resources'));
    stage = 'extract';
    const desktop = await extractDesktop(lab, c.artifact, env, scope);
    const { exe, resources, installerSha256, installerSha512, archiveSha256 } = desktop;
    Object.assign(result, { installerSha256, installerSha512, archiveSha256 });
    const runtime = join(resources, 'app.asar', 'dsh');
    const pluginDirectory = join(lab, 'plugin');
    const pluginTgz = join(lab, 'plugin.tgz');
    stage = 'plugin';
    if (c.plugin.kind === 'release') result.pluginSha256 = await download(c.plugin.url, pluginTgz, c.plugin.sha256);
    else {
      const candidate = resolve('candidate');
      // npm sees only the laboratory environment; lifecycle scripts are disabled.
      const npm = process.platform === 'win32'
        ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
        : join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      await run(process.execPath, [npm, 'pack', '--ignore-scripts', '--pack-destination', pluginDirectory],
        { env, cwd: candidate, log: join(lab, 'candidate-pack.log') });
      const packed = (await readdir(pluginDirectory)).filter(name => name.endsWith('.tgz'));
      assert.equal(packed.length, 1);
      await cp(join(pluginDirectory, packed[0]), pluginTgz);
      result.pluginSha256 = await hashFile(pluginTgz);
    }
    await run(process.platform === 'win32' ? join(env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar',
      ['-xzf', pluginTgz, '-C', pluginDirectory], { env, cwd: lab });
    const plugin = join(pluginDirectory, 'package');
    const { hostVersionForArchive } = await import(pathToFileURL(join(plugin, 'src', 'host-support.js')).href);
    result.admission = hostVersionForArchive(result.archiveSha256) === c.version ? 'reviewed' : 'unreviewed';
    const sourceHead = 'tgz-sha256:' + result.pluginSha256;
    let migration;
    if (MIGRATION_TARGETS.includes(c.version) && result.admission === 'reviewed') {
      // Both migration Hosts are pinned from this checkout's table, while admission
      // above used the candidate's own copy. They must name the same archive.
      assert.equal(REVIEWED_HOSTS[process.platform][c.version], result.archiveSha256, 'Runner and candidate archive tables disagree');
      stage = 'migration';
      const dir = join(lab, 'seed'); await mkdir(dir);
      const baseline = await extractDesktop(dir, REVIEWED_INSTALLERS[c.target], env, scope);
      const legacy = { rc6: await legacyPackage(lab, env, 'rc6-changed'), rc7: await legacyPackage(lab, env, 'rc7-multi-role') };
      migration = await prepareMigration({ lab, target: c.target, version: c.version, sourceHead, plugin, run, requireProof,
        checkPlugin: await bindPackage(plugin, pluginTgz, result.pluginSha256), legacy, isolatedEnvironment });
      await activateDesktop(baseline, scope, { env, cwd: lab });
      await migration.seed(baseline);
      await scope.release?.();
      delete scope.release;
    }
    stage = 'extract';
    await activateDesktop(desktop, scope, { env, cwd: lab });
    result.executableSha256 = desktop.executableSha256;
    stage = 'contract';
    const contractReceipt = join(lab, 'runtime-contract.json');
    const inspector = join(dirname(fileURLToPath(import.meta.url)), 'inspect-upstream-runtime.mjs');
    const inspected = await run(exe, ['--expose-internals', inspector,
      runtime, contractReceipt, '', sourceHead], { env, cwd: lab, log: join(lab, 'contract.log'), allowFailure: true });
    result.contract = await readProof(contractReceipt);
    await requireProof(inspected, result.contract, sourceHead, contractReceipt, 'contract', 'contract', inspector);
    if (result.admission !== 'reviewed') {
      result.status = 'needs-review'; result.reason = 'Unknown app.asar: public API surface inspected; product allowlist and business execution were not changed.';
      result.stage = 'admission'; return;
    }
    // Genuine native CLI installation; the monitor's harness independently
    // exercises those installed bytes. No empty Preset is substituted.
    stage = 'install';
    const cli = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
    const cliRun = async (label, args) => run(exe, ['--expose-internals', cli, 'plugin', '--profile', 'desktop', ...args],
      { env, cwd: join(lab, 'workspace'), log: join(lab, label + '.log') });
    stage = 'profile';
    await run(exe, ['--expose-internals', inspector,
      runtime, join(lab, 'profile-initialization.json'), join(lab, 'harness', 'profiles', 'desktop'), sourceHead],
      { env, cwd: lab, log: join(lab, 'profile-initialization.log') });
    stage = 'install';
    await cliRun('install', ['add', 'file:' + pluginTgz, '--offline', '--ignore-scripts']);
    const installed = join(lab, 'harness', 'profiles', 'desktop', 'node_modules', 'dsh-subagent-live-rc2-local');
    const metadata = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
    const expectedVersion = c.plugin.kind === 'release' ? c.plugin.tag.slice(1)
      : JSON.parse(await readFile(resolve('candidate', 'package.json'), 'utf8')).version;
    assert.equal(metadata.version, expectedVersion, 'CLI installed a different plugin version');
    const profile = JSON.parse(await readFile(join(lab, 'harness', 'profiles', 'desktop', 'package.json'), 'utf8'));
    result.install = { passed: metadata.name === 'dsh-subagent-live-rc2-local', name: metadata.name,
      version: metadata.version, bundleActivated: profile.dsh?.profile?.bundles?.includes(metadata.name) === true };
    assert.ok(result.install.passed);
    assert.ok(result.install.bundleActivated);
    const baseline = suitesFor(c.version).includes('legacy-changed') ? await legacyPackage(lab, env, 'rc6-changed') : undefined;
    stage = 'native';
    const suites = [ ['admission', 'accept-native-admission.mjs'], ['store', 'accept-native-replacement-store.mjs'],
      ['addressing', 'probe-native-team-addressing.mjs'], ['role-tools', 'probe-native-role-tools.mjs'],
      ['multi-role', 'accept-native-multi-role.mjs'], ['replacement', 'accept-native-replacement.mjs'],
      ['legacy-changed', 'accept-native-replacement.mjs', baseline?.plugin],
      ['legacy-unchanged', 'accept-native-replacement.mjs', baseline?.plugin, 'unchanged'] ]
      .filter(([name]) => suitesFor(c.version).includes(name));
    for (const [name, script, ...extra] of suites) {
      const receipt = join(lab, name + '.json');
      const harness = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', script);
      const executed = await run(exe, ['--expose-internals', harness, runtime, installed, receipt,
        'tgz-sha256:' + result.pluginSha256, ...extra], { env, cwd: join(lab, 'workspace'), log: join(lab, name + '.log'), allowFailure: true });
      const evidence = await readProof(receipt);
      await requireProof(executed, evidence, sourceHead, receipt, 'native', name, harness);
      assert.ok(evidence.checks.length > 0 && evidence.checks.every(check => check.passed === true));
      result.suites.push({ name, passed: true, checks: evidence.checks.length,
        sourceHead: evidence.sourceHead, receiptSha256: await hashFile(receipt), harnessSha256: await hashFile(harness),
        ...(evidence.migrationCoverage ? { migrationCoverage: evidence.migrationCoverage } : {}) });
      if (name === 'addressing') {
        result.classificationChecks = [];
        for (const [label, fault, expected] of CLASSIFICATION_PROBES) {
          const faultReceipt = join(lab, label + '.json');
          const outcome = await run(exe, ['--expose-internals', harness, runtime, installed, faultReceipt, sourceHead, fault],
            { env, cwd: join(lab, 'workspace'), log: join(lab, label + '.log'), allowFailure: true });
          const proof = await readProof(faultReceipt);
          assert.equal(outcome.code, 1); assert.equal(outcome.signal, null); assert.equal(outcome.timedOut, false);
          assert.equal(proof?.sourceHead, sourceHead); assert.equal(proof.passed, false);
          if (fault === '--setup-failure') assert.equal(proof.setupError?.code, 'ERR_ASSERTION');
          if (fault === '--cleanup-failure') assert.equal(proof.cleanupError?.code, 'ERR_ASSERTION');
          if (fault === '--nested-io-failure') {
            assert.equal(proof.checks.at(-1).error.code, 'ERR_ASSERTION');
            assert.ok(proof.checks.at(-1).error.provenance.some(error => error.code === 'EPERM'));
          }
          const actual = classifyProbe(outcome, proof, sourceHead);
          assert.equal(actual, expected, label);
          let failureProof;
          try { await requireProof(outcome, proof, sourceHead, faultReceipt, 'native', 'addressing', harness); }
          catch (error) {
            assert.equal(error.compatibilityFailure, expected === 'incompatible'); failureProof = error.failureProof;
          }
          if (expected === 'incompatible') assert.ok(failureProof?.assertions.length > 0);
          result.classificationChecks.push({ name: label, passed: true, expected, actual, sourceHead,
            receiptSha256: await hashFile(faultReceipt), ...(failureProof ? { failureProof } : {}) });
        }
      }
    }
    if (migration) {
      stage = 'migration';
      result.migrationCoverage = await migration.upgrade(desktop, installed);
      result.suites.push(...legacyMigrationSuites(result.migrationCoverage));
    }
    stage = 'uninstall';
    await cliRun('uninstall', ['remove', 'dsh-subagent-live-rc2-local']);
    result.status = 'verified'; result.stage = 'complete';
    result.nativeChecksPassed = true;
    result.migrationCoverage ??= migrationCoverageFor(c.version);
    if (result.migrationCoverage.status !== 'verified') {
      result.status = 'needs-review'; result.candidateChecksPassed = true;
      result.reason = 'Native core checks passed; cross-version legacy migration remains not verified';
    }
  } catch (error) {
    result.status = error.compatibilityFailure === true ? 'incompatible' : 'infrastructure-error';
    if (error.failureProof) result.failureProof = error.failureProof;
    if (error.diagnostic) result.migrationDiagnostic = error.diagnostic;
    result.stage = error.failureProof?.stage ?? stage;
    result.reason = result.status === 'incompatible'
      ? 'Source-bound assertion failed in ' + error.failureProof.suite
      : 'Isolated check failed at ' + stage + (/^[A-Z_]+$/.test(error.code) ? ' (' + error.code + ')' : '');
  } finally {
    try {
      try { await scope.release?.(); }
      finally {
        if (scope.mounted) await run('/usr/bin/hdiutil', ['detach', scope.mounted],
          { env: isolatedEnvironment(lab, MAC_RESOURCES), cwd: lab });
        await rm(lab, { recursive: true });
      }
      result.isolatedDataRemoved = true;
      if (result.status === 'verified' && MIGRATION_TARGETS.includes(c.version)) {
        assert.ok(isVerifiedMigration(result.migrationCoverage, result), 'Incomplete migration receipt');
      } else if (result.status === 'incompatible' && MIGRATION_SCENARIOS.includes(result.failureProof?.suite)) {
        assert.ok(isMigrationFailure(result.failureProof, result), 'Incomplete migration failure proof');
      }
    } catch {
      result.status = 'infrastructure-error';
      result.reason = result.isolatedDataRemoved ? 'Incomplete migration receipt' : 'Isolated cleanup failed';
      delete result.migrationCoverage;
      delete result.failureProof;
    }
    await writeFile(join(output, 'result.json'), JSON.stringify(publicReceipt(result), null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ target: result.target, version: result.version, status: result.status, stage: result.stage, migrationDiagnostic: result.migrationDiagnostic }));
    if (['incompatible', 'infrastructure-error'].includes(result.status)) process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
