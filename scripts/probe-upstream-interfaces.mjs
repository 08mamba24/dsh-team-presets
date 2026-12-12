/** Early, bounded probe using a published npm Host, without Desktop admission,
 * account state, persistence, model traffic or a full Team launch. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { access, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { contractExportsFor, classifyProbe } from '../.github/scripts/upstream-contract.mjs';
import { describeNativeError } from './native-error.mjs';

export async function probeInterfaces({ modules, plugin, sourceHead = 'working-tree' }) {
  const report = { sourceHead, deferredEntries: ['./current-entry.js (requires physical Desktop host)'], hostVersion: null, passed: false, stage: 'setup',
    status: 'infrastructure-error', packages: [], checks: [], errors: [], modelCalls: 0,
    boundary: 'Exact npm Host imports, real ToolsService and native registry, official list body with in-memory services; no Desktop profile or full Team lifecycle' };
  const require = createRequire(join(dirname(resolve(modules)), 'package.json'));
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
  const product = name => import(pathToFileURL(join(resolve(plugin), name)).href);
  let loaded, root, fixture;
  try {
    report.hostVersion = JSON.parse(await readFile(require.resolve('@deepseek-ai/dsh-tools/package.json'), 'utf8')).version;
    loaded = new Map();
    for (const [name, exports] of Object.entries(contractExportsFor(report.hostVersion))) {
      const metadata = JSON.parse(await readFile(require.resolve('@deepseek-ai/' + name.split('/')[0] + '/package.json'), 'utf8'));
      const module = await load(name);
      assert.ok(exports.every(key => typeof module[key] === 'function'), 'Host public exports unavailable: ' + name);
      assert.ok(name === 'cordis' || metadata.version === report.hostVersion, 'Mixed Host versions: ' + name);
      report.packages.push({ name: '@deepseek-ai/' + name, version: metadata.version, exports });
      loaded.set(name, module);
    }
    const { Context } = loaded.get('cordis');
    root = new Context();
    root.provide('systemPrompt', { tools() { return () => {}; } });
    await root.plugin(loaded.get('dsh-tools').ToolsService);
    assert.ok(root.tools, 'Native ToolsService fixture did not mount');
    const registry = loaded.get('dsh-tool-registry-native');
    if (registry) root.tools.setRoot(new registry.NativeToolRegistry());
    else root.tools.setExecutor(new (loaded.get('dsh-tool-executor-native').NativeToolExecutor)(root));
    await root.plugin({ name: 'npm-interface-probe', inject: ['tools'], apply(ctx) { fixture = ctx; } });
    assert.ok(fixture, 'Injected tool fixture did not mount');
  } catch (error) {
    report.setupError = describeNativeError(error); report.errors.push(report.setupError);
    try { await root?.fiber.dispose(); } catch (cleanup) { report.cleanupError = describeNativeError(cleanup); }
    return report;
  }
  const check = async (name, fn) => {
    try { await fn(); report.checks.push({ name, passed: true }); }
    catch (error) {
      const described = describeNativeError(error);
      report.checks.push({ name, passed: false, error: described });
      report.errors.push(described);
    }
  };
  report.stage = 'entrypoint';
  await check('plugin-entries', async () => {
    const manifest = JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8'));
    assert.equal(manifest.name, 'dsh-subagent-live-rc2-local');
    for (const entry of ['./index.js', './launcher-entry.js', './launcher-role.js']) {
      const module = await product(entry);
      assert.equal(typeof module.apply, 'function', 'Plugin apply export missing: ' + entry);
    }
  });
  report.stage = 'product';
  await check('role-tool-catalog', async () => {
    const { defineTool } = loaded.get('dsh-tools');
    let dispose;
    try {
      let hasAdapter = true;
      try { await access(join(plugin, 'src', 'host-adapter.js')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; hasAdapter = false; }
      if (hasAdapter) {
        const { loadHostAdapter, bindHostContext } = await product('src/host-adapter.js');
        const adapter = await loadHostAdapter({ version: report.hostVersion,
          load: specifier => import(pathToFileURL(require.resolve(specifier)).href) });
        bindHostContext(fixture, adapter);
      }
      dispose = fixture.tools.register(defineTool({ name: 'read', description: 'Isolated read fixture',
        parameters: {}, output: { schema: { type: 'string' }, render: () => [] },
        execute: async () => 'fixture' }));
      const { roleToolCatalog } = await product('src/role-tools.js');
      const agent = { id: 'npm-probe-root', ctx: fixture, session: { id: 'npm-probe-root' } };
      const catalog = roleToolCatalog(fixture, agent);
      assert.ok(catalog.some(tool => tool.name === 'read'), 'Real native work tool was absent from role catalog');
      assert.ok(!catalog.some(tool => tool.name === 'run_code'), 'PTC transport cannot become a delegated work capability');
    } finally { dispose?.(); }
  });
  await check('native-member-list', async () => {
    const control = await load('dsh-tool-subagent-control');
    const { projectLogicalTeamAgents } = await product('src/team-addressing.js');
    const definitions = new Map(), disposers = [], root = { id: 'npm-probe-root', status: 'inactive' };
    const ctx = {
      tools: { register: definition => { definitions.set(definition.name, definition); return () => {}; } },
      agents: { get: id => id === root.id ? root : undefined },
      subagents: { rootOf: () => root, capacityOf: () => ({ running: 0, limit: 8 }), listDescendants: async () => [] },
      systemPrompt: { context: () => {}, getContextOrder: () => 0 },
      effect: fn => { const dispose = fn(); disposers.push(dispose); return dispose; },
    };
    try {
      await control.apply(ctx, { interrupt: false });
      const native = await definitions.get('list_agents').execute({}, { agent: root, signal: new AbortController().signal });
      const projected = projectLogicalTeamAgents(undefined, native);
      assert.deepEqual(projected, native, 'Unmanaged member listing or native capacity was changed');
    } finally { for (const dispose of disposers.reverse()) dispose?.(); }
  });
  try { await root.fiber.dispose(); }
  catch (error) { report.cleanupError = describeNativeError(error); }
  report.passed = !report.cleanupError && report.checks.every(check => check.passed);
  report.stage = report.passed ? 'complete' : report.checks[0]?.passed ? 'product' : 'entrypoint';
  report.status = report.passed ? 'needs-review' : classifyProbe({ code: 1 }, report, sourceHead);
  return report;
}

async function main() {
  const args = process.argv.slice(2), values = {};
  for (let i = 0; i < args.length; i += 2) {
    assert.ok(['--modules', '--plugin', '--output', '--source-head'].includes(args[i]) && args[i + 1], 'Invalid probe arguments');
    assert.equal(values[args[i]], undefined, 'Duplicate probe argument'); values[args[i]] = args[i + 1];
  }
  assert.ok(values['--modules'] && values['--plugin'] && values['--output']);
  const report = await probeInterfaces({ modules: values['--modules'], plugin: values['--plugin'], sourceHead: values['--source-head'] });
  await writeFile(values['--output'], JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, stage: report.stage, passed: report.passed, hostVersion: report.hostVersion }));
  process.exitCode = report.passed ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
