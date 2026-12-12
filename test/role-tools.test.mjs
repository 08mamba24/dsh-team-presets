import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { captureRoleToolAuthority, defaultWorkTemplate, roleToolCatalog, selectableRoleTool } from '../src/role-tools.js';
import { bindRc5Fixture } from './fixtures/host-contract.mjs';

const bundled = JSON.parse(await readFile(new URL('../examples/team-template.json', import.meta.url), 'utf8'));

test('unsaved work defaults use registered tools including the available Windows shell, without changing the example', () => {
  const definitions = ['read', 'write', 'grep', 'pwsh', 'skill'].map(name => ({ name, description: name }));
  const ctx = bindRc5Fixture({ tools: { definitions: () => definitions } });
  const before = structuredClone(bundled);
  const next = defaultWorkTemplate(ctx, {}, bundled);
  for (const member of next.members) {
    assert.ok(member.native_tool_allowlist.includes('read'));
    assert.ok(member.native_tool_allowlist.includes('write'));
    assert.ok(member.native_tool_allowlist.includes('pwsh'));
    assert.ok(member.native_tool_allowlist.includes('send_message'));
    assert.equal(member.native_tool_allowlist.includes('bash'), false, 'an absent shell must not be invented');
  }
  assert.deepEqual(bundled, before);
});

test('unconditional root Preset tools are available to the role bridge, while conditional local tools are excluded', () => {
  const global = [{ name: 'read', description: 'shared' }, { name: 'write', description: 'shared' }];
  const local = [global[0], { name: 'write', description: 'root shadow' }, { name: 'root_only', description: 'local' }];
  const ctx = bindRc5Fixture({ tools: { definitions: scope => scope === undefined ? global : local,
    executable: name => local.find(tool => tool.name === name && name !== 'root_only') } });
  const names = roleToolCatalog(ctx, {}).map(tool => tool.name);
  assert.ok(names.includes('read'));
  assert.equal(names.includes('write'), true); assert.equal(names.includes('root_only'), false);
  assert.ok(names.includes('wait_agent'), 'native control Preset tools are declared separately from the root view');
});

test('actual native management and recursive tool names cannot enter a role allowlist', () => {
  for (const name of ['plugin_manager', 'workflow', 'ralph', 'subagent_fork', 'run_code', 'spawn_agent']) {
    assert.equal(selectableRoleTool(name), false, name);
  }
});

test('a delegated local definition cannot lose its unconditional registration during Host reconfiguration', () => {
  const root = {}, child = {}, definition = { name: 'read' };
  let local = true;
  const ctx = bindRc5Fixture({ tools: {
    definitions: scope => scope === undefined ? local ? [] : [definition] : [definition],
    executable: () => local ? definition : undefined,
  } });
  const authority = captureRoleToolAuthority(ctx, root, [['read']]);
  const exec = { agent: child, name: 'read' };
  assert.equal(authority.allows(exec), true);
  local = false; // Same definition is now a shared conditional registration.
  assert.throws(() => authority.assertAvailable(), { code: 'TEAM_TOOL_UNAVAILABLE' });
  assert.equal(authority.allows(exec), false);
});
