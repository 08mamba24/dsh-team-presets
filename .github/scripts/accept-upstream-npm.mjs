// Early package/interface checks run independently of Desktop feed availability.
// This worker has no write credentials and never treats npm success as Desktop readiness.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, cp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isolatedEnvironment, download, hashFile, run } from './accept-upstream-host.mjs';
import { classifyProbe } from './upstream-contract.mjs';

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'npm installation is restricted to disposable GitHub runners');
  assert.equal(process.platform, 'linux');
  const c = JSON.parse(process.env.COMPAT_CASE);
  assert.match(c.version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)?$/);
  assert.equal(c.probe, 'npm');
  const output = resolve(process.env.COMPAT_RESULT_DIR ?? 'compat-result');
  await mkdir(output, { recursive: true });
  const result = { fingerprint: c.fingerprint, version: c.version, target: 'npm', commit: c.commit,
    plugin: c.plugin, validation: c.validation, entrypoint: c.entrypoint, probe: 'npm',
    status: 'infrastructure-error', stage: 'prepare', checkedAt: new Date().toISOString(),
    isolatedDataRemoved: false };
  const lab = await mkdtemp(join(tmpdir(), 'dsh-npm-'));
  try {
    for (const dir of ['home', 'tmp', 'runtime', 'plugin', 'harness', 'agents']) await mkdir(join(lab, dir));
    await writeFile(join(lab, 'npmrc'), '', { flag: 'wx' });
    await writeFile(join(lab, 'global-npmrc'), '', { flag: 'wx' });
    const env = isolatedEnvironment(lab, join(lab, 'resources'));
    const npm = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const runtime = join(lab, 'runtime'), pluginDirectory = join(lab, 'plugin'), pluginTgz = join(lab, 'plugin.tgz');
    await writeFile(join(runtime, 'package.json'), JSON.stringify({ private: true, type: 'module' }) + '\n');
    result.stage = 'dependency-install';
    await run(process.execPath, [npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact',
      '@deepseek-ai/dsh@' + c.version], { env, cwd: runtime, timeout: 300000, log: join(output, 'npm-install.log') });
    result.dependencyDigest = await hashFile(join(runtime, 'package-lock.json'));
    await cp(join(runtime, 'package-lock.json'), join(output, 'runtime-package-lock.json'));
    result.stage = 'package';
    if (c.plugin.kind === 'release') result.pluginSha256 = await download(c.plugin.url, pluginTgz, c.plugin.sha256);
    else {
      await run(process.execPath, [npm, 'pack', '--ignore-scripts', '--pack-destination', pluginDirectory],
        { env, cwd: resolve('candidate'), log: join(output, 'candidate-pack.log') });
      const packed = (await readdir(pluginDirectory)).filter(name => name.endsWith('.tgz'));
      assert.equal(packed.length, 1);
      await cp(join(pluginDirectory, packed[0]), pluginTgz);
      result.pluginSha256 = await hashFile(pluginTgz);
    }
    await run('/usr/bin/tar', ['-xzf', pluginTgz, '-C', pluginDirectory], { env, cwd: lab });
    const sourceHead = 'tgz-sha256:' + result.pluginSha256;
    const harness = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'probe-upstream-interfaces.mjs');
    const receipt = join(output, 'interfaces.json');
    result.stage = 'interfaces';
    result.outcome = await run(process.execPath, [harness, '--modules', join(runtime, 'node_modules'),
      '--plugin', join(pluginDirectory, 'package'), '--output', receipt, '--source-head', sourceHead],
    { env, cwd: lab, timeout: 120000, allowFailure: true, log: join(output, 'interfaces.log') });
    result.interfaceProbe = JSON.parse(await readFile(receipt, 'utf8'));
    result.receiptSha256 = await hashFile(receipt);
    result.harnessSha256 = await hashFile(harness);
    assert.equal(result.interfaceProbe.hostVersion, c.version, 'npm resolved a different Host version');
    const classification = classifyProbe(result.outcome, result.interfaceProbe, sourceHead);
    result.stage = result.interfaceProbe.stage;
    if (classification === 'passed') {
      result.status = 'needs-review'; result.interfaceChecksPassed = true;
      result.reason = 'npm interface checks passed; Desktop admission and complete native lifecycle remain separate checks';
    } else {
      result.status = classification;
      result.reason = result.interfaceProbe.errors?.[0]?.message ?? 'npm interface checks did not complete';
    }
  } catch (error) {
    result.status = 'infrastructure-error';
    result.reason = String(error.message).replaceAll(lab, '<isolated-lab>').slice(0, 500);
  } finally {
    try { await rm(lab, { recursive: true }); result.isolatedDataRemoved = true; }
    catch (error) { result.status = 'infrastructure-error'; result.stage = 'cleanup'; result.reason = 'Isolated cleanup failed: ' + error.code; }
    await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ target: result.target, version: result.version, entrypoint: result.entrypoint,
      status: result.status, stage: result.stage }));
    if (['incompatible', 'infrastructure-error'].includes(result.status)) process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
