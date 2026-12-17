import { nativeRuntime, pluginHostAdapter } from './native-runtime.mjs';
/** Native registry/executor and skill lifecycle probes; no Host daemon or model. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describeNativeError } from './native-error.mjs';

/** CLI: node --expose-internals scripts/probe-native-role-tools.mjs
 * <runtime> <plugin> <receipt> <sourceHead>. Imported callers own isolation. */
async function main() {
  const runtime = resolve(process.argv[2]);
  const plugin = resolve(process.argv[3]);
  const receipt = resolve(process.argv[4]);
  const sourceHead = process.argv[5] ?? 'working-tree';
  const result = { sourceHead, runtime, passed: false, checks: [], errors: [] };
  const inheritedLab = process.env.DSH_ROLE_TOOLS_PROBE_LAB;
  if (inheritedLab) {
    try {
      assert.equal(process.env.DSH_HOME, join(inheritedLab, 'harness'));
      const probe = await probeNativeRoleTools({ runtime, plugin, workspace: join(inheritedLab, 'workspace') });
      Object.assign(result, probe, { checks: probe.checks.map(name => ({ name, passed: true })) });
    } catch (error) { result.errors.push(describeNativeError(error)); }
    await writeFile(receipt, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    if (!result.passed) process.exitCode = 1;
    return;
  }
  const lab = await realpath(await mkdtemp(join(tmpdir(), 'dsh-native-role-tools-')));
  let code = 1;
  try {
    for (const name of ['home', 'tmp', 'harness', 'agents', 'workspace']) await mkdir(join(lab, name));
    const resources = dirname(dirname(runtime));
    const system = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    assert.ok(process.platform !== 'win32' || system, 'Windows SystemRoot is required');
    const environment = {
      ...(system ? { SystemRoot: system, WINDIR: system, ComSpec: join(system, 'System32', 'cmd.exe') } : {}),
      PATH: process.platform === 'win32'
        ? [join(resources, 'runtime', 'bin'), join(system, 'System32'), system].join(';')
        : '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: join(lab, 'home'), USERPROFILE: join(lab, 'home'),
      APPDATA: join(lab, 'home', 'AppData', 'Roaming'), LOCALAPPDATA: join(lab, 'home', 'AppData', 'Local'),
      XDG_CONFIG_HOME: join(lab, 'home', 'config'), XDG_CACHE_HOME: join(lab, 'home', 'cache'),
      XDG_DATA_HOME: join(lab, 'home', 'data'), XDG_STATE_HOME: join(lab, 'home', 'state'),
      TMPDIR: join(lab, 'tmp'), TEMP: join(lab, 'tmp'), TMP: join(lab, 'tmp'),
      DSH_HOME: join(lab, 'harness'), DSH_AGENTS_HOME: join(lab, 'agents'), DSH_TELEMETRY_DISABLED: '1',
      DSH_PRIMARY_RUNTIME: join(resources, 'runtime', 'primary-runtime'),
      ELECTRON_RUN_AS_NODE: '1', DSH_ROLE_TOOLS_PROBE_LAB: lab,
    };
    const childReceipt = join(lab, 'receipt.json');
    const child = spawn(process.execPath, ['--expose-internals', fileURLToPath(import.meta.url),
      runtime, plugin, childReceipt, sourceHead],
    { cwd: join(lab, 'workspace'), env: environment, stdio: 'inherit', windowsHide: true });
    code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', code => done(code ?? 1)); });
    Object.assign(result, JSON.parse(await readFile(childReceipt, 'utf8')));
    if (code !== 0) result.passed = false;
  } catch (error) { result.passed = false; result.setupError = describeNativeError(error); }
  finally {
    try { await rm(lab, { recursive: true, force: true }); result.isolatedDataRemoved = true; }
    catch (error) { result.passed = false; result.isolatedDataRemoved = false; result.cleanupError = describeNativeError(error); }
    await writeFile(receipt, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks.length, isolatedDataRemoved: result.isolatedDataRemoved }));
  }
  if (code !== 0 || !result.passed || !result.isolatedDataRemoved) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

export async function probeNativeRoleTools({ runtime, plugin, workspace }) {
  const require = createRequire(join(runtime, 'package.json'));
  const load = name => import(pathToFileURL(require.resolve(name)).href);
  const native = await nativeRuntime(name => load('@deepseek-ai/' + name));
  const hostBinding = await pluginHostAdapter(runtime, plugin);
  const [{ Context }, { ToolsService, defineTool }, { createScope }, { SkillRegistry },
    { AgentRegistry }, { SessionProjectionRegistry }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'),
    load('@deepseek-ai/dsh-scope'), load('@deepseek-ai/dsh-skill'), load('@deepseek-ai/dsh-agent'),
    load('@deepseek-ai/dsh-session-projection'),
  ]);
  const rolePlugin = await import(pathToFileURL(join(plugin, 'launcher-role.js')).href);
  const { roleToolCatalog, captureRoleToolAuthority } = await import(pathToFileURL(join(plugin, 'src', 'role-tools.js')).href);
  const { applyTeamConfigurator } = await import(pathToFileURL(join(plugin, 'src', 'team-configure.js')).href);
  const ctx = new Context(), checks = [];
  hostBinding?.bind(ctx);
  const scopes = [], agentDisposers = [], presetContexts = new WeakMap();
  let describeSettings = () => [];
  ctx.provide('settings', {
    describe: (...args) => describeSettings(...args),
    update() { throw new Error('probe must not persist settings'); },
  });
  ctx.provide('systemPrompt', { tools() { return () => {}; }, section() { return () => {}; } });
  if (native.ToolStep) ctx.provide('subagentModelSelection', { allowedRoutes: () => undefined });
  await native.installSessionData(ctx);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(AgentRegistry);
  new ToolsService(ctx); new SkillRegistry(ctx);
  native.installTools(ctx);
  let bodyWrites = 0;
  const allowed = join(workspace, 'native-role-tool-probe.txt');
  const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };
  ctx.tools.register(defineTool({ name: 'read', description: 'Read the isolated probe file.',
    parameters: {}, output, execute: () => readFile(allowed, 'utf8') }));
  ctx.tools.register(defineTool({ name: 'write', description: 'Write the isolated probe file.',
    parameters: { content: { type: 'string', required: true } }, output,
    async execute(args) { bodyWrites++; await writeFile(allowed, args.content); return args.content; } }));
  for (const name of ['team_task_get', 'team_task_update', 'spawn_agent']) {
    ctx.tools.register(defineTool({ name, description: `Catalog-only probe: ${name}`, parameters: {}, output,
      execute() { throw new Error('catalog-only capability must not execute'); } }));
  }
  const root = { id: 'session-native-probe-root', session: { id: 'session-native-probe-root', header: {} } };
  const parent = createScope(ctx, root); scopes.push(parent); root.ctx = parent.ctx;
  agentDisposers.push(await ctx.agents.register(root));
  const modelSelection = { provider: 'probe', model: 'no-model-is-called' };
  const signal = new AbortController().signal;
  let sequence = 0;
  async function child(role, tools) {
    // Native standing Presets have their own generation scope, rather than
    // inheriting an unrelated root Agent's scoped registrations.
    const presetKey = {}, preset = createScope(ctx, presetKey); scopes.push(preset);
    await preset.ctx.plugin(rolePlugin, {
      ownedSessionId: root.id, roleName: role, personaPrompt: 'Native tool probe.', tools,
    });
    const id = `session-native-probe-${role}`;
    const agent = { id, session: { id, header: { origin: 'subagent', parentSession: root.id } } };
    const scope = createScope(ctx, agent, { parent: presetKey }); scopes.push(scope); agent.ctx = scope.ctx;
    presetContexts.set(agent, preset.ctx);
    agentDisposers.push(await ctx.agents.register(agent));
    return agent;
  }
  async function call(agent, name, args = {}) {
    const toolSet = await native.capture(ctx.tools, agent, modelSelection, signal);
    try {
      const batch = await ctx.tools.execute({ agent, signal, ...toolSet.input,
        calls: [{ type: 'tool-call', id: `probe-${++sequence}`, name, arguments: JSON.stringify(args) }] });
      return batch.results[0].result;
    } finally { toolSet.dispose(); }
  }
  try {
    const writer = await child('implementer', ['read', 'write']);
    const reader = await child('reviewer', ['read']);
    assert.deepEqual(native.declarations(ctx.tools, writer).map(row => row.name).sort(), ['read', 'write']);
    assert.deepEqual(native.declarations(ctx.tools, reader).map(row => row.name), ['read']);
    if (['0.3.0-rc.3', '0.3.0-rc.4'].includes(hostBinding?.adapter.version)) {
      let localCalls = 0;
      const remove = reader.ctx.tools.register(defineTool({
        name: 'late_local_probe', description: 'An unselected tool contributed directly to this agent.',
        parameters: {}, output, execute() { localCalls++; return 'unexpected'; },
      }));
      try {
        assert.deepEqual(native.declarations(ctx.tools, reader).map(row => row.name), ['read']);
        assert.equal(ctx.tools.get('late_local_probe', reader), undefined);
        assert.equal((await call(reader, 'late_local_probe')).isError, true);
        assert.equal(localCalls, 0);
        assert.deepEqual(native.declarations(ctx.tools, writer).map(row => row.name).sort(), ['read', 'write']);
      } finally { remove(); }
      checks.push('late-agent-local-tool-cannot-widen-a-team-role');
    }
    assert.ok(!(await call(writer, 'write', { content: 'native executor wrote this' })).isError);
    assert.equal(await readFile(allowed, 'utf8'), 'native executor wrote this');
    const read = await call(reader, 'read');
    assert.ok(!read.isError && JSON.stringify(read.content).includes('native executor wrote this'));
    checks.push('native-scoped-role-tools-execute-real-temporary-file-io');
    assert.equal((await call(reader, 'write', { content: 'must not run' })).isError, true);
    assert.equal(bodyWrites, 1);
    checks.push('unselected-native-tool-never-reaches-body');
    const deny = writer.ctx.tools.guard(exec => exec.name === 'write' ? { reason: 'native permission probe refusal' } : undefined);
    assert.equal((await call(writer, 'write', { content: 'must not run' })).isError, true);
    assert.equal(bodyWrites, 1);
    assert.equal(await readFile(allowed, 'utf8'), 'native executor wrote this');
    deny(); checks.push('native-final-guard-refusal-is-preserved');
    const rootRestriction = root.ctx.tools.restrict({ deny: ['write'] });
    assert.equal(roleToolCatalog(ctx, root).some(tool => tool.name === 'write'), false);
    assert.equal((await call(writer, 'write', { content: 'must not run' })).isError, true);
    assert.equal(bodyWrites, 1);
    rootRestriction();
    const restrict = presetContexts.get(writer).tools.restrict({ deny: ['write'] });
    assert.equal((await call(writer, 'write', { content: 'must not run' })).isError, true);
    assert.equal(bodyWrites, 1); restrict();
    checks.push('native-preset-mask-intersection-and-root-catalog-restriction');

    const authority = captureRoleToolAuthority(ctx, root, [['write']]);
    const toolSet = await native.capture(ctx.tools, writer, modelSelection, signal);
    const release = root.ctx.tools.restrict({ deny: ['write'] });
    assert.throws(() => authority.assertAvailable(), { code: 'TEAM_TOOL_UNAVAILABLE' });
    const afterAdmission = await ctx.tools.execute({ agent: writer, signal, ...toolSet.input,
      calls: [{ type: 'tool-call', id: 'root-revoked-after-admission', name: 'write',
        arguments: JSON.stringify({ content: 'must not run' }) }] });
    assert.equal(afterAdmission.results[0].result.isError, true); assert.equal(bodyWrites, 1);
    release(); toolSet.dispose();
    checks.push('native-independent-preset-rechecks-root-authority-after-step-admission');

    let approvalCalls = 0, liftApprovalRestriction;
    ctx.provide('approval', { async request() {
      approvalCalls++; await new Promise(resolve => setImmediate(resolve));
      liftApprovalRestriction = root.ctx.tools.restrict({ deny: ['write'] });
      return 'allowed-once';
    } });
    const ask = writer.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'write' ? { kind: 'ask' } : next());
    const afterApproval = await call(writer, 'write', { content: 'must not run' });
    assert.equal(approvalCalls, 1); assert.equal(afterApproval.isError, true); assert.equal(bodyWrites, 1);
    liftApprovalRestriction(); ask();
    checks.push('native-approval-pipeline-rechecks-root-revocation-after-isolated-allow-once-answer');

    const base = JSON.parse(await readFile(join(plugin, 'examples', 'team-template.json'), 'utf8'));
    describeSettings = () => [{ ns: 'dsh-native-current-team', revision: 1, value: { template: base, replacementRecords: {} } }];
    ctx.provide('llm', { listProviders: () => [] });
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) });
    const old = ctx.plugin({ name: 'previous-skill-probe', apply(inner) {
      inner.skills.register({ name: 'dsh-team-configure', source: 'runtime', description: 'Previous bundled skill', content: 'PREVIOUS_SKILL_BODY' });
    } });
    await old;
    assert.equal((await ctx.skills.get('dsh-team-configure', { scope: root })).content, 'PREVIOUS_SKILL_BODY');
    await old.dispose();
    assert.equal(await ctx.skills.get('dsh-team-configure', { scope: root }), undefined);
    const current = ctx.plugin({ name: 'current-skill-probe', inject: ['sessionProjections'], async apply(inner) {
      await applyTeamConfigurator(inner, { assertRoot: () => {}, defaultTemplate: () => base, hasBinding: () => false },
        { defineTool, approveEscalation() { throw new Error('probe must not request approval'); } });
    } });
    await current;
    const loaded = await ctx.skills.get('dsh-team-configure', { scope: root });
    assert.ok(loaded.content.includes('native_tool_allowlist'));
    assert.equal((await ctx.skills.list({ scope: root })).filter(skill => skill.name === 'dsh-team-configure').length, 1);
    checks.push('native-skill-cache-replaces-unloaded-old-body-with-bundled-new-body');
    const captured = ctx.tools.get('dsh_team_configure', root);
    const exec = { agent: root, callId: 'configuration-probe', signal };
    const catalog = JSON.parse(await captured.execute({ action: 'tools' }, exec));
    assert.ok(catalog.ok && catalog.tools.some(tool => tool.name === 'read'));
    assert.equal(catalog.tools.some(tool => ['spawn_agent', 'dsh_team_configure'].includes(tool.name)), false);
    const preview = JSON.parse(await captured.execute({ action: 'preview', expectedRevision: 1,
      members: [{ name: 'reviewer', native_tool_allowlist: ['read'] }] }, exec));
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.deepEqual(preview.template.members[1].native_tool_allowlist, ['read']);
    assert.equal(preview.persisted, false); assert.deepEqual(preview.metadataValidated, []);
    checks.push('native-configuration-array-schema-and-shared-tool-catalog');
    await current.dispose();
    assert.equal(await ctx.skills.get('dsh-team-configure', { scope: root }), undefined);
    assert.equal(ctx.tools.get('dsh_team_configure', root), undefined);
    const stale = JSON.parse(await captured.execute({ action: 'inspect' }, { agent: root, callId: 'stale', signal }));
    assert.equal(stale.code, 'UNLOADING');
    checks.push('native-plugin-disposal-removes-skill-and-editor-and-closes-captured-handler');
    checks.push(...await probeWebPresetTools({ load, plugin, workspace, hostBinding }));
    if (native.ToolStep) checks.push(...await probePtcRegistryTools({ load, plugin, native, hostBinding }));
    return { passed: true, checks, boundary: 'Physical native registry/executor/Scope/SkillRegistry; isolated identities and temporary files. Web-style standard Preset uses actual native file/search/shell modules, LocalFileSystem and LocalSubprocessRuntime; file and foreground shell bodies execute. Search schemas are checked without a search process. No Host daemon, provider, user profile or persistent Session. Local probe backends do not confine; OS sandbox backends and paid model execution are not claimed.' };
  } finally {
    for (const dispose of agentDisposers.reverse()) await dispose();
    for (const scope of scopes.reverse()) await scope.dispose();
    await ctx.fiber.dispose();
  }
}

/** The model keeps the real PTC entry while Team's internal orchestration uses
 * the same scoped native bindings through the official execution pipeline.
 * No TypeScript interpreter or model is substituted for these registry checks. */
async function probePtcRegistryTools({ load, plugin, native, hostBinding }) {
  assert.ok(hostBinding, 'the registry candidate must provide its own Host adapter');
  const [{ Context }, { ToolsService, defineTool }, { createScope }, { PtcToolRegistry }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'),
    load('@deepseek-ai/dsh-scope'), load('@deepseek-ai/dsh-tool-registry-ptc'),
  ]);
  const { roleToolCatalog, captureRoleToolAuthority } = await import(pathToFileURL(join(plugin, 'src/role-tools.js')).href);
  const ctx = new Context(), scopes = [], checks = [];
  hostBinding.bind(ctx);
  ctx.provide('systemPrompt', { tools() { return () => {}; }, section() { return () => {}; }, getSectionOrder() { return 1; } });
  await ctx.plugin(ToolsService);
  native.installTools(ctx);
  const standardKey = {}, standard = createScope(ctx, standardKey); scopes.push(standard);
  await standard.ctx.plugin({ name: 'ptc-root-probe', inject: ['tools', 'systemPrompt'], apply(inner) {
    new PtcToolRegistry(inner, { name: 'run_code' }).mountRoot();
  } });
  const harness = ctx.plugin({ name: 'ptc-role-tool-probe', inject: ['tools'], apply() {} });
  await harness;
  const access = harness.ctx, adapter = hostBinding.adapter;
  const agent = { id: 'session-ptc-probe-root', session: { id: 'session-ptc-probe-root', header: {} } };
  const scope = createScope(access, agent, { parent: standardKey }); scopes.push(scope); agent.ctx = scope.ctx;
  let writes = 0, conditionalCalls = 0;
  const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };
  const definition = (name, execute) => defineTool({ name, description: `Isolated PTC registry ${name}.`, parameters: {}, output, execute });
  const read = definition('read', () => 'read-ok'), write = definition('write', () => { writes++; return 'write-ok'; });
  ctx.tools.register(read);
  let unregisterWrite = ctx.tools.register(write);
  const active = new native.AgentToolRegistry();
  active.register(definition('activation_probe', () => { conditionalCalls++; return 'active'; }));
  ctx.tools.include(active); active.set(agent, ['activation_probe']);
  const signal = new AbortController().signal;
  let frame;
  try {
    assert.deepEqual(access.tools.getAll(agent).map(tool => tool.name), ['run_code']);
    assert.ok(roleToolCatalog(access, agent).some(tool => tool.name === 'read'));
    const authority = captureRoleToolAuthority(access, agent, [['read', 'write', 'activation_probe']]);
    authority.assertAvailable();
    frame = await adapter.capture(access, agent, { provider: 'probe', model: 'no-model' }, signal);
    assert.ok(frame.names.includes('read') && frame.names.includes('write') && frame.names.includes('activation_probe'));
    const call = async (name, id) => (await adapter.execute(access, frame, { agent, signal,
      calls: [{ type: 'tool-call', id, name, arguments: '{}' }] })).results[0].result;
    assert.equal((await call('write', 'ptc-internal-write')).isError, false); assert.equal(writes, 1);
    assert.deepEqual(access.tools.getAll(agent).map(tool => tool.name), ['run_code']);
    checks.push('native-ptc-parent-retains-run-code-while-role-catalog-and-internal-pipeline-use-leaf-tools');

    const directFrame = await native.capture(access.tools, agent, { provider: 'probe', model: 'no-model' }, signal);
    try {
      const direct = await access.tools.execute({ agent, signal, ...directFrame.input,
        calls: [{ type: 'tool-call', id: 'ptc-forbidden-direct-leaf', name: 'write', arguments: '{}' }] });
      assert.equal(direct.results[0].result.isError, true); assert.equal(writes, 1);
    } finally { directFrame.dispose(); }
    checks.push('native-ptc-model-direct-leaf-call-remains-rejected');

    const revoke = agent.ctx.tools.restrict({ deny: ['write'] });
    try {
      assert.throws(() => authority.assertAvailable(), { code: 'TEAM_TOOL_UNAVAILABLE' });
      assert.equal((await call('write', 'ptc-revoked-leaf')).isError, true); assert.equal(writes, 1);
    } finally { revoke(); }
    active.set(agent, []);
    assert.throws(() => authority.assertAvailable(), { code: 'TEAM_TOOL_UNAVAILABLE' });
    assert.equal((await call('activation_probe', 'ptc-withdrawn-activation')).isError, true);
    assert.equal(conditionalCalls, 0);
    checks.push('native-ptc-captured-orchestration-rechecks-root-restrictions-and-agent-activation');

    unregisterWrite();
    unregisterWrite = ctx.tools.register(definition('write', () => { writes++; return 'replaced'; }));
    assert.equal((await call('write', 'ptc-replaced-definition')).isError, true); assert.equal(writes, 1);
    checks.push('native-ptc-captured-orchestration-rejects-same-name-definition-replacement');
    return checks;
  } finally {
    frame?.dispose(); unregisterWrite();
    for (const scope of scopes.reverse()) await scope.dispose();
    await ctx.fiber.dispose();
  }
}

/** Reproduce the official Web composition: work tools belong to a standard
 * Preset, not the shared registry; role Presets remain independent. */
async function probeWebPresetTools({ load, plugin, workspace, hostBinding }) {
  const native = await nativeRuntime(name => load('@deepseek-ai/' + name));
  const [{ Context }, { ToolsService }, { createScope, scopeOf },
    { SkillRegistry }, { LocalFileSystem }, { LocalSubprocessRuntime }, fsTools, searchTools,
    shellTools, shellBackend, { ShellEnvRegistry }, { approveEscalation }, { defineTool },
    { AgentRegistry }, { SessionProjectionRegistry }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'),
    load('@deepseek-ai/dsh-scope'), load('@deepseek-ai/dsh-skill'), load('@deepseek-ai/dsh-fs-local'),
    load('@deepseek-ai/dsh-subprocess-local'), load('@deepseek-ai/dsh-tool-fs'), load('@deepseek-ai/dsh-tool-fs-search'),
    load(process.platform === 'win32' ? '@deepseek-ai/dsh-tool-pwsh' : '@deepseek-ai/dsh-tool-bash'),
    load(process.platform === 'win32' ? '@deepseek-ai/dsh-pwsh-local' : '@deepseek-ai/dsh-bash-local'),
    load('@deepseek-ai/dsh-shell-env'),
    load('@deepseek-ai/dsh-sandbox'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-agent'),
    load('@deepseek-ai/dsh-session-projection'),
  ]);
  const { roleToolCatalog, defaultWorkTemplate } = await import(pathToFileURL(join(plugin, 'src/role-tools.js')).href);
  const rolePlugin = await import(pathToFileURL(join(plugin, 'launcher-role.js')).href);
  const { applyTeamConfigurator } = await import(pathToFileURL(join(plugin, 'src/team-configure.js')).href);
  const ctx = new Context(), scopes = [], agentDisposers = [], checks = [], presetContexts = new WeakMap();
  hostBinding?.bind(ctx);
  const shell = process.platform === 'win32' ? 'pwsh' : 'bash';
  let revision = 1, value = { replacementRecords: {} };
  ctx.provide('settings', { describe: () => [{ ns: 'dsh-native-current-team', revision, value }],
    update(ns, next, expected) { assert.equal(ns, 'dsh-native-current-team'); assert.equal(expected, revision);
      value = { ...value, ...structuredClone(next) }; revision++; } });
  const root = { id: 'session-web-probe-root', session: { id: 'session-web-probe-root', header: { cwd: workspace } } };
  ctx.provide('systemPrompt', { tools() { return () => {}; }, section() { return () => {}; }, getSectionOrder() { return 1; } });
  ctx.provide('workingDirectory', { get: () => workspace,
    async ensure(_agent, signal) { signal?.throwIfAborted(); return workspace; } });
  if (native.ToolStep) ctx.provide('subagentModelSelection', { allowedRoutes: () => undefined });
  await native.installSessionData(ctx);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(AgentRegistry);
  new ToolsService(ctx); new SkillRegistry(ctx); native.installTools(ctx);
  new LocalFileSystem(ctx, { cwd: workspace, diffBasisMaxBytes: 10 * 1024 * 1024 });
  new LocalSubprocessRuntime(ctx);
  new ShellEnvRegistry(ctx, { dshHome: workspace });
  const variable = value => ({ get: () => value });
  const shellConfig = Object.fromEntries(Object.entries({ cwd: workspace, timeoutMs: 5000, maxTimeoutMs: 5000,
    maxOutputBytes: 64000, maxSpillBytes: 1048576, graceMs: 100, ...shell === 'pwsh' ? { pwshPath: undefined } : {},
  }).map(([key, value]) => [key, variable(value)]));
  new shellBackend.default(ctx, shellConfig);
  const standardKey = {}, standard = createScope(ctx, standardKey); scopes.push(standard);
  const rootScope = createScope(ctx, root, { parent: standardKey }); scopes.push(rootScope); root.ctx = rootScope.ctx;
  agentDisposers.push(await ctx.agents.register(root));
  try {
    fsTools.apply(standard.ctx, fsTools.Config({ readImage: false, applyPatch: false }));
    searchTools.apply(standard.ctx, searchTools.Config({ sampleOverCapGlobResults: false }));
    shellTools.apply(standard.ctx, { enableRunInBackground: false });
    const nativeNames = ['edit', 'glob', 'grep', 'read', 'write', shell].sort();
    assert.deepEqual(native.declarations(ctx.tools).map(tool => tool.name), []);
    assert.deepEqual(native.declarations(ctx.tools, root).map(tool => tool.name).sort(), nativeNames);
    const bundled = JSON.parse(await readFile(join(plugin, 'examples/team-template.json'), 'utf8'));
    const defaults = defaultWorkTemplate(ctx, root, bundled);
    for (const member of defaults.members) for (const name of nativeNames) assert.ok(member.native_tool_allowlist.includes(name));
    assert.ok(roleToolCatalog(ctx, root).some(tool => tool.name === 'read'));
    checks.push('native-web-preset-local-work-tools-appear-in-catalog-and-unsaved-defaults');

    ctx.provide('llm', { listProviders: () => [] });
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) });
    await ctx.plugin({ name: 'web-configuration-probe', inject: ['sessionProjections'], apply(inner) {
      return applyTeamConfigurator(inner, { assertRoot() {}, defaultTemplate: () => defaults, hasBinding: () => false },
        { defineTool, approveEscalation });
    } });
    const editor = ctx.tools.get('dsh_team_configure', root), signal = new AbortController().signal;
    const members = [{ name: 'implementer', native_tool_allowlist: ['read', 'write', shell] },
      { name: 'reviewer', native_tool_allowlist: ['read'] }];
    const edit = { action: 'preview', expectedRevision: revision, members };
    const preview = JSON.parse(await editor.execute(edit, { agent: root, callId: 'web-preview', signal }));
    assert.equal(preview.ok, true);
    const saved = JSON.parse(await editor.execute({ ...edit, action: 'apply', expectedFingerprint: preview.fingerprint },
      { agent: root, callId: 'web-apply', signal }));
    assert.equal(saved.persisted, true); assert.deepEqual(value.template.members[0].native_tool_allowlist, ['read', 'write', shell]);
    checks.push('native-web-preset-local-role-lists-preview-and-save-with-native-approval-rules');

    async function child(role, tools) {
      const key = {}, preset = createScope(ctx, key); scopes.push(preset);
      await preset.ctx.plugin(rolePlugin, {
        ownedSessionId: root.id, roleName: role, personaPrompt: 'Web tool probe.', tools,
      });
      const id = `session-web-probe-${role}`;
      const agent = { id, session: { id,
        header: { origin: 'subagent', parentSession: root.id, cwd: workspace } } };
      const scope = createScope(ctx, agent, { parent: key }); scopes.push(scope); agent.ctx = scope.ctx;
      presetContexts.set(agent, preset.ctx);
      agentDisposers.push(await ctx.agents.register(agent));
      assert.deepEqual(native.declarations(ctx.tools, agent).map(row => row.name).sort(), [...tools].sort());
      return agent;
    }
    const writer = await child('implementer', members[0].native_tool_allowlist);
    const reader = await child('reviewer', members[1].native_tool_allowlist);
    assert.equal(ctx.agents.get(root.id), root);
    assert.equal(ctx.agents.get(writer.id), writer);
    assert.ok(Array.isArray(root.ctx.settings.describe({ redactSecrets: true })));
    let sequence = 0;
    async function call(agent, name, args) {
      const toolSet = await native.capture(ctx.tools, agent, { provider: 'probe', model: 'no-model' }, signal);
      try { return (await ctx.tools.execute({ agent, signal, ...toolSet.input,
        calls: [{ type: 'tool-call', id: `web-probe-${++sequence}`, name, arguments: JSON.stringify(args) }] })).results[0].result; }
      finally { toolSet.dispose(); }
    }
    const filename = join(workspace, 'native-web-preset.txt');
    const written = await call(writer, 'write', { file_path: filename, content: 'native Web Preset bridge' });
    assert.notEqual(written.isError, true, JSON.stringify(written));
    assert.equal(await readFile(filename, 'utf8'), 'native Web Preset bridge');
    const read = await call(reader, 'read', { file_path: filename });
    assert.notEqual(read.isError, true, JSON.stringify(read));
    assert.ok(JSON.stringify(read.content).includes('native Web Preset bridge'));
    const command = shell === 'pwsh' ? 'Write-Output "native-role-shell-ok"' : 'printf native-role-shell-ok';
    const ran = await call(writer, shell, { description: 'Print the isolated acceptance marker.', command });
    assert.notEqual(ran.isError, true, JSON.stringify(ran));
    assert.ok(JSON.stringify(ran.content).includes('native-role-shell-ok'));
    checks.push('native-web-preset-role-schemas-and-real-file-and-foreground-shell-bodies');

    const resumed = { id: 'session-web-probe-recomposed', session: { id: 'session-web-probe-recomposed',
      header: { origin: 'subagent', parentSession: root.id, cwd: workspace } } };
    const resumedScope = createScope(ctx, resumed, { parent: scopeOf(presetContexts.get(writer)) });
    scopes.push(resumedScope); resumed.ctx = resumedScope.ctx;
    agentDisposers.push(await ctx.agents.register(resumed));
    assert.deepEqual(native.declarations(ctx.tools, resumed).map(row => row.name).sort(), [...members[0].native_tool_allowlist].sort());
    assert.notEqual((await call(resumed, 'read', { file_path: filename })).isError, true);
    checks.push('native-web-role-preset-recomposition-reuses-exact-delegated-definitions');

    assert.equal((await call(reader, 'write', { file_path: filename, content: 'must not run' })).isError, true);
    const revoke = root.ctx.tools.restrict({ deny: ['write'] });
    assert.equal((await call(writer, 'write', { file_path: filename, content: 'must not run' })).isError, true);
    assert.equal(await readFile(filename, 'utf8'), 'native Web Preset bridge'); revoke();
    checks.push('native-web-preset-root-revocation-and-unselected-role-tools-refuse-before-body');

    for (const context of [writer.ctx, presetContexts.get(writer)]) {
      const lift = context.tools.restrict({ allow: [] });
      const masked = await call(writer, 'write', { file_path: filename, content: 'must not run' });
      assert.equal(masked.isError, true);
      assert.equal(await readFile(filename, 'utf8'), 'native Web Preset bridge'); lift();
    }
    checks.push('native-web-preset-work-tools-obey-child-and-preset-deny-all-intersection');
    for (const context of [writer.ctx, presetContexts.get(writer)]) {
      let lift, answers = 0;
      const approval = ctx.plugin({ name: 'isolated-mask-approval', apply(inner) {
        inner.provide('approval', { async request() {
          answers++; await new Promise(resolve => setImmediate(resolve));
          lift = context.tools.restrict({ allow: [] }); return 'allowed-once';
        } });
      } });
      await approval;
      const ask = writer.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'write' ? { kind: 'ask' } : next());
      const masked = await call(writer, 'write', { file_path: filename, content: 'must not run' });
      assert.equal(answers, 1); assert.equal(masked.isError, true);
      assert.equal(await readFile(filename, 'utf8'), 'native Web Preset bridge');
      lift(); ask(); await approval.dispose();
    }
    checks.push('native-web-preset-work-tools-obey-child-and-preset-masks-added-during-approval');
    return checks;
  } finally {
    for (const dispose of agentDisposers.reverse()) await dispose();
    for (const scope of scopes.reverse()) await scope.dispose();
    await ctx.fiber.dispose();
  }
}
