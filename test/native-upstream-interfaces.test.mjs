import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as contract from '../.github/scripts/upstream-contract.mjs';
import { bindHostContext, loadHostAdapter, readAuthorizedRoutes } from '../src/host-adapter.js';

test('native export contracts follow separate registry and session package migrations', () => {
  assert.deepEqual(contract.contractExportsFor('0.2.2-rc.5'), contract.CONTRACT_EXPORTS);
  const alpha2 = contract.contractExportsFor('0.2.3-alpha.2');
  assert.deepEqual(alpha2['dsh-tool-executor-native'], ['NativeToolExecutor']);
  const alpha3 = contract.contractExportsFor('0.2.3-alpha.3');
  assert.equal(alpha3['dsh-tool-executor-native'], undefined);
  assert.deepEqual(alpha3['dsh-tool-registry-native'], ['NativeToolRegistry']);
  assert.equal(alpha3['dsh-session-store'], undefined);
  for (const version of ['0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0']) {
    const next = contract.contractExportsFor(version);
    assert.deepEqual(next['dsh-session-store'], ['SessionStore']);
    assert.deepEqual(next['dsh-session-data-persisted'], ['PersistedSessionDataService']);
    assert.equal(next['dsh-tool-executor-native'], undefined);
  }
});

test('rc.2 uses the registry pipeline and live model policy without admitting later API versions', async () => {
  const Context = { root: Symbol('root') };
  const modules = new Map([
    ['@deepseek-ai/cordis', { Context }],
    ['@deepseek-ai/dsh-scope', {}],
    ['@deepseek-ai/dsh-tools/pipeline', {}],
  ]);
  const load = name => modules.get(name);
  const adapter = await loadHostAdapter({ version: '0.3.0-rc.2', load });
  assert.equal(adapter.registry, true);
  assert.notEqual(adapter, await loadHostAdapter({ version: '0.3.0-rc.1', load }));
  let routes = [{ provider: 'fixture', model: 'one' }];
  const ctx = { [Context.root]: {}, subagentModelSelection: { allowedRoutes: () => routes } };
  bindHostContext(ctx, adapter);
  assert.deepEqual(readAuthorizedRoutes(ctx, {}), routes);
  routes = [];
  assert.deepEqual(readAuthorizedRoutes(ctx, {}), []);
  delete ctx.subagentModelSelection;
  assert.throws(() => readAuthorizedRoutes(ctx, {}), { code: 'HOST_CONTRACT_UNAVAILABLE' });
  await assert.rejects(loadHostAdapter({ version: '0.3.0-rc.3', load }), { code: 'UNSUPPORTED_HOST_API_VERSION' });
});

test('an absent host fails in setup before a product verdict is possible', t => {
  const lab = mkdtempSync(join(tmpdir(), 'dsh-contract-test-'));
  t.after(() => rmSync(lab, { recursive: true, force: true }));
  const receipt = join(lab, 'result.json');
  mkdirSync(join(lab, 'node_modules'));
  const run = spawnSync(process.execPath, ['scripts/probe-upstream-interfaces.mjs',
    '--modules', join(lab, 'node_modules'), '--plugin', resolve('.'), '--output', receipt], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  const result = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.equal(result.passed, false);
  assert.equal(result.stage, 'setup');
  assert.equal(result.status, 'infrastructure-error');
  assert.ok(result.errors.length > 0);
  assert.deepEqual(result.checks, []);
});
