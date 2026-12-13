import { beginMigration, migrationStep, seedTeam, verifyRestoredTeam } from './native-migration.mjs';
import { nativeRuntime, nativeAgentRows, setNativeRoutes } from './native-runtime.mjs';
/** Official Web profile multi-member acceptance with a local scripted provider and temporary data. */
import assert from 'node:assert/strict';
import { describeNativeError } from './native-error.mjs';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { copyFile, mkdtemp, mkdir, readFile, realpath, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const plugin = resolve(process.argv[3] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const runtime = resolve(process.argv[2] ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh');
const receipt = resolve(process.argv[4] ?? 'native-multi-role.json');
const sourceHead = process.argv[5] ?? 'working-tree';
const legacyPlugin = process.argv[6] && resolve(process.argv[6]);
const unchangedLegacyDefaults = process.argv[7] === 'unchanged';

const migration = await beginMigration({ lab: process.env.DSH_MULTI_ROLE_ACCEPT_LAB, runtime, legacyPlugin, sourceHead,
  scenario: 'rc7-multi-role' });
const activePlugin = migration?.seed ? legacyPlugin : plugin;

// Profile boot resolves home paths and environment-backed providers during
// import. Relaunch before importing runtime modules, with only laboratory
// paths and OS essentials; the operator's profile and credentials are absent.
if (process.env.DSH_MULTI_ROLE_ACCEPT_LAB === undefined) {
  const lab = await realpath(await mkdtemp(join(tmpdir(), 'dsh-native-multi-role-')));
  let code = 1;
  let result = { sourceHead, runtime, isolatedDataRemoved: false, passed: false, checks: [], errors: [] };
  try {
    for (const name of ['home', 'harness', 'agents', 'workspace', 'tmp']) await mkdir(join(lab, name));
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
      ELECTRON_RUN_AS_NODE: '1', DSH_MULTI_ROLE_ACCEPT_LAB: lab,
    };
    const childReceipt = join(lab, 'native-result.json');
    const args = [runtime, plugin, childReceipt, sourceHead];
    if (legacyPlugin) args.push(legacyPlugin);
    if (unchangedLegacyDefaults) args.push('unchanged');
    const child = spawn(process.execPath, ['--expose-internals', fileURLToPath(import.meta.url), ...args],
      { cwd: join(lab, 'workspace'), env: environment, stdio: 'inherit', windowsHide: true });
    code = await new Promise((done, reject) => {
      child.once('error', reject); child.once('close', code => done(code ?? 1));
    });
    result = JSON.parse(await readFile(childReceipt, 'utf8'));
    if (code !== 0) {
      result.passed = false;
      result.errors.push({ message: `Acceptance child exited with code ${code}.` });
    }
  } catch (error) {
    result.passed = false;
    result.errors.push(describeNativeError(error));
  } finally {
    // Windows retains both cwd and native-addon file locks until process exit.
    // This supervisor imported no runtime code and owns the final cleanup and
    // receipt, so a successful child never reports unverified data removal.
    try {
      await rm(lab, { recursive: true, force: true });
      result.isolatedDataRemoved = true;
    } catch (error) {
      result.passed = false;
      result.errors.push(describeNativeError(error));
    }
    await writeFile(receipt, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    process.stdout.write(JSON.stringify(result) + '\n');
  }
  process.exit(code === 0 && result.passed && result.isolatedDataRemoved ? 0 : 1);
}
const require = createRequire(join(runtime, 'package.json'));
const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
const native = await nativeRuntime(load);
if (migration) assert.equal(Boolean(native.ToolStep), !migration.seed, 'unexpected host tool API');
const [boot, { PROFILE_TEMPLATES }, { runProfile }, { createLaunchEnvironmentSnapshot }, { defineTool }] = await Promise.all([
  load('dsh-app-boot'), load('dsh-official-bundles'), load('dsh/profile-boot'), load('dsh-launch-environment'), load('dsh-tools'),
]);
const fromPlugin = path => import(pathToFileURL(join(plugin, path)).href);
const [{ REPLACEMENT_OWNER }, { pollReplacement, ownSessionEvents }, roleTemplates] = migration?.seed
  ? [{ REPLACEMENT_OWNER: 'dsh-native-current-team' }, {}, undefined]
  : await Promise.all([
  fromPlugin('src/replacement-store.js'), fromPlugin('src/replacement-native.js'), fromPlugin('src/role-templates.js'),
]);
const lab = process.env.DSH_MULTI_ROLE_ACCEPT_LAB, workspace = join(lab, 'workspace');
assert.equal(process.env.DSH_HOME, join(lab, 'harness'));
const packageName = JSON.parse(await readFile(join(activePlugin, 'package.json'), 'utf8')).name;
const timeoutMs = 10000, signal = AbortSignal.timeout(180000);
const routeOf = name => ({ provider: 'isolated-provider', model: name + '-model', reasoningEffort: 'max' });
const checks = [], errors = [], expectedErrors = [], providerCalls = [], bodies = [], visible = [], starts = [], configurationCatalogs = [];
const steps = new Map(), behavior = new Map(), approvalRequests = [];
let approvalOutcome = 'allowed-once', forceConfigApproval = false;
let ROOT = migration?.previous?.ROOT ?? 'session-' + randomUUID(), ctx, rootHandle, profileDir, patchPath, records, workTaskId;
let scenario = 'launch', profileCase = 'multi-role-current';
const check = (name, evidence = {}) => checks.push({ name, passed: true, ...evidence });
const record = () => records?.()[ROOT];
const operationFor = id => record()?.operations.find(op => op.newChildId === id || 'session-' + op.id.slice(8) === id);
const addedFor = id => record()?.membership?.find(entry => entry.kind === 'add' && entry.childId === id);
const taskSnapshot = () => structuredClone(ctx.agentTeams.listTasks(rootHandle.agent));
function member(name, role, tools) {
  const template = roleTemplates.resolveRoleTemplate(role);
  return { name, role, description: template.description, persona_prompt: template.persona_prompt,
    prompt: 'Confirm readiness with your member name and finish this initial turn.', agent_preset: 'multi-role-' + name,
    provider: 'isolated-provider', model: name + '-model', reasoning_effort: 'max', native_tool_allowlist: tools };
}
const multiTemplate = () => ({ template_schema: 'dsh-team-template/1', version: 1, name: 'multi-member-acceptance', max_members: 8,
  members: [
    member('frontend', 'implementer', ['team_task_get', 'team_task_update', 'send_message', 'multi_frontend_write']),
    member('backend', 'implementer', ['team_task_get', 'team_task_update', 'multi_backend_write']),
    member('tester', 'tester', ['team_task_get']), member('reviewer', 'reviewer', ['team_task_get']),
  ], seed_tasks: [{ key: 'backend-work', subject: 'Backend seed responsibility', description: 'Retain this task until reassigned.', owner: 'backend' }] });
function* toolCall(name, args) {
  const block = { type: 'tool-call', id: 'call-' + randomUUID(), name, arguments: JSON.stringify(args) };
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id: block.id, name, argumentsDelta: block.arguments };
  yield { type: 'block-end', index: 0, block };
}
async function* stream(request) {
  const id = request.sessionId, op = operationFor(id), addition = addedFor(id);
  providerCalls.push({ childId: id, model: request.model, phase: op?.phase ?? addition?.phase ?? scenario });
  if (addition?.name === 'designer' && addition.phase === 'spawning') {
    throw Object.assign(new Error('ISOLATED_ADDITION_FAILURE'), { code: 'ISOLATED_ADDITION_FAILURE' });
  }
  let mode = behavior.get(id);
  if (op) mode = ['activating', 'active'].includes(op.phase) ? 'takeover' : 'standby';
  else if (addition?.phase === 'spawning') mode = 'addition-ready';
  const key = id + ':' + (mode ?? 'idle'), step = (steps.get(key) ?? 0) + 1; steps.set(key, step);
  const agent = ctx.agents.get(id);
  const tools = await native.capture(agent.ctx.tools, agent, agent.model.current(), signal);
  try { visible.push({ childId: id, phase: mode, tools: tools.names.sort() }); } finally { tools.dispose(); }
  if (mode === 'addition-ready' && step === 1) yield* toolCall('multi_research_write', { text: 'FORBIDDEN before active' });
  if (mode === 'frontend-work' && step === 1) yield* toolCall('multi_frontend_write', { text: 'frontend work' });
  if (mode === 'backend-work' && step === 1) yield* toolCall('multi_backend_write', { text: 'backend work' });
  if (mode === 'research-work' && step === 1) yield* toolCall('multi_research_write', { text: 'research work' });
  if (mode === 'foreign-tool' && step === 1) yield* toolCall('multi_backend_write', { text: 'FORBIDDEN cross-member tool' });
  if (mode === 'standby') {
    if (step <= op.taskRefs.length) yield* toolCall('team_task_get', { task_id: op.taskRefs[step - 1].taskId });
    if (step === op.taskRefs.length + 1) yield* toolCall('send_message', { agent: 'lead', message: JSON.stringify({
      ready: true, operation: op.id, handoff: op.handoffDigest, config: op.configDigest }) });
  }
  if (mode === 'takeover') {
    if (step === 1) yield* toolCall(op.role === 'researcher' ? 'multi_research_write' : 'multi_frontend_write', { text: 'replacement work' });
    if (step === 2 && op.taskRefs.length) yield* toolCall('team_task_get', { task_id: op.taskRefs[0].taskId });
    if (step === 3 && op.taskRefs.length) {
      const task = ctx.agentTeams.getTask(rootHandle.agent, op.taskRefs[0].taskId);
      yield* toolCall('team_task_update', { task_id: task.id, expected_revision: task.revision, action: 'edit', description: task.description + '\nTakeover confirmed.' });
    }
  }
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}
const startFixture = migrationStep(migration, 'setupError', async function ({ resume = false, legacy = false, initialTemplate } = {}) {
  const selectedPlugin = legacy ? legacyPlugin : plugin;
  const nextProfile = join(lab, 'harness', 'profiles', legacy ? 'multi-role-rc7' : profileCase);
  boot.initProfile(nextProfile, [...PROFILE_TEMPLATES.web.bundles, packageName]);
  await mkdir(join(nextProfile, 'node_modules'), { recursive: true });
  if (resume && profileDir !== nextProfile) await copyFile(patchPath, join(nextProfile, 'cordis.patch.yml'));
  profileDir = nextProfile; patchPath = join(profileDir, 'cordis.patch.yml');
  const link = join(profileDir, 'node_modules', packageName);
  await rm(link, { force: true }); await symlink(selectedPlugin, link, process.platform === 'win32' ? 'junction' : 'dir');
  if (!resume) {
    const config = { mode: 'current-session', timeoutMs, maxStreams: legacy ? { implementer: 1, reviewer: 1 } : { frontend: 1, backend: 1, tester: 1, reviewer: 1 } };
    if (initialTemplate !== undefined) config.template = initialTemplate;
    await writeFile(patchPath, JSON.stringify([{ id: REPLACEMENT_OWNER, config }]));
  }
  const installAnchor = require.resolve('@deepseek-ai/dsh/package.json');
  const profile = boot.loadProfileDirectory('dsh', profileDir, installAnchor);
  assert.deepEqual(profile.skippedBundles, []);
  ({ ctx } = await runProfile({ environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
    profile: 'multi-role-acceptance', resolvedProfile: { profile, installAnchor }, patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '0'] }));
  const row = () => ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === REPLACEMENT_OWNER);
  assert.ok(row(), 'the real current-entry Schema, including maxStreams dict, must load');
  records = () => row().value.replacementRecords;
  ctx.llm.resolveCallConfig = async config => ({ ...config });
  ctx.llm.prepareCall = async config => ({ config, stream(options) {
    const request = { ...config, ...options };
    return ctx.waterfall(ctx.llm, 'llm/stream', request, () => stream(request));
  } });
  for (const name of ['multi_frontend_write', 'multi_backend_write', 'multi_research_write']) ctx.tools.register(defineTool({
    name, description: 'Isolated observable native tool body.', parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      bodies.push({ tool: name, childId: exec.agent.id, phase: addedFor(exec.agent.id)?.phase ?? operationFor(exec.agent.id)?.phase ?? scenario });
      await writeFile(join(workspace, name + '.txt'), args.text); return args.text;
    },
  }));
  ctx.on('agent/error', ({ error }) => (error.code === 'ISOLATED_ADDITION_FAILURE' ? expectedErrors : errors).push(describeNativeError(error)));
  ctx.on('subagent/start', info => { if (info.parentSessionId === ROOT) {
    const child = ctx.agents.get(info.id); starts.push({ childId: info.id, parent: child?.session.header.parentSession,
      preset: child && ctx.agentPresets.composedPreset(child.ctx), model: child?.model.current(), maxTokens: child?.options.maxTokens });
  } });
  const setup = async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard'); };
  rootHandle = resume ? await ctx.agents.resume({ resumeSessionId: ROOT, agentOptions: routeOf('root'), setup })
    : await ctx.agents.create({ sessionId: ROOT, meta: { cwd: workspace }, agentOptions: routeOf('root'), setup });
  const allowedModels = ['root', 'frontend', 'backend', 'tester', 'reviewer', 'researcher', 'designer', 'implementer']
    .map(name => ({ provider: 'isolated-provider', model: name + '-model' }));
  if (native.ToolStep) await setNativeRoutes(ctx, allowedModels);
  else {
    if (!rootHandle.agent.session.snapshotEvents().some(event => event.type === 'subagent/model-selection-policy')) {
      rootHandle.agent.session.append('subagent/model-selection-policy', { allowedModels });
    }
    assert.deepEqual(ctx.sessionProjections.stateOf(rootHandle.agent.session, 'subagentModelSelectionPolicy'), allowedModels);
  }
  const approval = ctx.get('approval');
  assert.equal(typeof approval?.request, 'function', 'the official profile must compose the native approval service');
  const nativeRequest = approval.request;
  approval.request = async function(input) {
    if (input.toolName !== 'dsh_team_configure') return Reflect.apply(nativeRequest, this, [input]);
    approvalRequests.push({ toolName: input.toolName, sessionId: input.agent.id, outcome: approvalOutcome });
    return approvalOutcome;
  };
  const nativePolicy = ctx.sandboxPolicy.resolve;
  ctx.sandboxPolicy.resolve = function(input) {
    const resolved = Reflect.apply(nativePolicy, this, [input]);
    // Local fixture exercises the real approveEscalation path and a scripted
    // human decision. Production modes and approval code are unchanged.
    return forceConfigApproval && input.session === rootHandle.agent.session ? { ...resolved, mode: 'workspace-write' } : resolved;
  };
});
const boundedCleanup = migrationStep(migration, 'cleanupError', async function () {
  let timer;
  try {
    await Promise.race([stopFixture(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('NATIVE_MULTI_ROLE_CLEANUP_TIMEOUT'), { code: 'NATIVE_MULTI_ROLE_CLEANUP_TIMEOUT' })), 15000);
    })]);
  } finally { clearTimeout(timer); }
});
const stopFixture = migrationStep(migration, 'cleanupError', async function () {
  if (rootHandle) { await rootHandle.agent.whenIdle(); await rootHandle.dispose(); rootHandle = undefined; }
  if (ctx) { const previous = ctx; ctx = undefined; await previous.fiber.dispose(); }
});
async function command(text) {
  const result = (await ctx.commands.execute(rootHandle.agent, '/dsh-team ' + text, [], signal)).result;
  let value; try { value = JSON.parse(result.text); } catch { value = { text: result.text }; }
  return { ...value, commandKind: result.kind };
}
async function rootTool(name, args) {
  await rootHandle.agent.whenIdle();
  const toolSet = await native.capture(rootHandle.agent.ctx.tools, rootHandle.agent, routeOf('root'), signal);
  try {
    const batch = await rootHandle.agent.runMaintenance(() => rootHandle.agent.ctx.tools.execute({ agent: rootHandle.agent, signal, ...toolSet.input,
      calls: [{ type: 'tool-call', id: 'root-' + randomUUID(), name, arguments: JSON.stringify(args) }] }));
    return batch.results[0].result;
  } finally { toolSet.dispose(); }
}
async function membership(args) {
  const result = await rootTool('dsh_team_replace', args);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}
async function waitForTurn(id, beforeSeq) {
  await pollReplacement(signal, timeoutMs, async () => {
    if (ctx.agents.get(id) !== undefined) return;
    const events = await ownSessionEvents(ctx, id, signal);
    return events.some(event => event.type === 'turn/end' && event.seq > beforeSeq) ? true : undefined;
  }, 'MEMBER_DELIVERY_NOT_SETTLED');
}
async function send(id, mode) {
  if (mode) behavior.set(id, mode);
  const beforeSeq = (await ownSessionEvents(ctx, id, signal)).at(-1)?.seq ?? -1;
  const sent = await rootTool('send_message', { agent: id, message: 'Isolated acceptance ' + (mode ?? 'delivery') });
  assert.notEqual(sent.isError, true, JSON.stringify(sent));
  await waitForTurn(id, beforeSeq);
}
async function configure(args) {
  const result = await rootTool('dsh_team_configure', args);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}
async function configureFourMembers(template) {
  const beforeRecords = structuredClone(records());
  const beforeTeamEvents = rootHandle.agent.session.snapshotEvents().filter(event => event.type.startsWith('team/'));
  const catalog = await configure({ action: 'roles' });
  assert.deepEqual(catalog.templates.map(row => row.id).sort(), ['architect', 'designer', 'implementer', 'researcher', 'reviewer', 'tester']);
  const before = await configure({ action: 'inspect' });
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.equal(ctx.agentTeams.isEnabled(rootHandle.agent), false, 'fresh-root configuration must leave native Team mode disabled');
  const initialTools = await configure({ action: 'tools' });
  assert.equal(initialTools.ok, true, JSON.stringify(initialTools));
  const configuredNames = initialTools.tools.map(tool => tool.name).sort();
  const requestedNames = [...new Set(template.members.flatMap(member => member.native_tool_allowlist))].sort();
  const declaredNames = native.declarations(rootHandle.agent.ctx.tools, rootHandle.agent).map(tool => tool.name).sort();
  const missingNames = requestedNames.filter(name => !configuredNames.includes(name));
  configurationCatalogs.push({ rootId: ROOT, profileCase, teamEnabled: false,
    configurableTools: configuredNames, requestedTools: requestedNames, missingTools: missingNames, modelTools: declaredNames });
  assert.deepEqual(missingNames, [], 'fresh-root role configuration must describe future Team capabilities while Team mode is disabled');
  if (native.ToolStep) assert.equal(declaredNames.some(name => name.startsWith('team_task_')), false,
    'describing configurable Team capabilities must not activate model-visible task tools');
  const listedTester = catalog.templates.find(row => row.id === 'tester');
  const custom = { id: 'custom-tester', description: listedTester.description,
    persona_prompt: listedTester.persona_prompt, prompt: listedTester.prompt, native_tool_allowlist: ['team_task_get'] };
  const factory = JSON.parse(await readFile(join(plugin, 'examples/team-template.json'), 'utf8'));
  assert.deepEqual(before.template.members.map(member => member.name), factory.members.map(member => member.name));
  assert.deepEqual(before.template.seed_tasks, factory.seed_tasks);
  const edits = template.members.map(({ agent_preset, ...member }) => {
    if (!before.template.members.some(existing => existing.name === member.name)) {
      delete member.description; delete member.persona_prompt;
    }
    return member;
  });
  const baseArgs = { expectedRevision: before.revision, members: edits, removeMembers: ['implementer'], maxMembers: 8, customTemplates: [custom] };
  const unchangedSeeds = await configure({ action: 'preview', ...baseArgs });
  assert.equal(unchangedSeeds.code, 'SEED_TASK_OWNER_REMOVED', 'deleting an owner without explicit responsibility changes must still refuse');
  const seedTasks = factory.seed_tasks.map(task => ({ ...task, ...(task.owner === 'implementer' ? { owner: 'backend' } : {}) }));
  const args = { ...baseArgs, seedTasks };
  const calls = providerCalls.length;
  const preview = await configure({ action: 'preview', ...args });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(ctx.agentTeams.isEnabled(rootHandle.agent), false, 'preview must not enable native Team mode');
  assert.equal(preview.persisted, false); assert.equal(preview.template.members.length, 4);
  assert.equal(providerCalls.length, 0, 'configuration and preview must not call a model');
  assert.deepEqual(records(), beforeRecords, 'configuration must not create a durable team binding');
  assert.deepEqual(rootHandle.agent.session.snapshotEvents().filter(event => event.type.startsWith('team/')), beforeTeamEvents,
    'configuration must not persist Team-mode or task events');
  assert.deepEqual(preview.template.seed_tasks, seedTasks);
  assert.equal(preview.template.members.find(member => member.name === 'frontend').persona_prompt,
    catalog.templates.find(row => row.id === 'implementer').persona_prompt);
  assert.equal(providerCalls.length, calls);
  forceConfigApproval = true; approvalOutcome = 'rejected';
  const denied = await configure({ action: 'apply', ...args, expectedFingerprint: preview.fingerprint });
  assert.equal(denied.code, 'SANDBOX_ESCALATION_REJECTED');
  assert.equal((await configure({ action: 'inspect' })).revision, before.revision);
  approvalOutcome = 'allowed-once';
  const applied = await configure({ action: 'apply', ...args, expectedFingerprint: preview.fingerprint });
  forceConfigApproval = false;
  assert.equal(applied.ok, true, JSON.stringify(applied)); assert.equal(applied.persisted, true);
  assert.equal(applied.existingMembersChanged, false); assert.equal(applied.currentSessionNeedsNewRoot, false);
  assert.ok(approvalRequests.some(request => request.outcome === 'rejected'));
  assert.ok(approvalRequests.some(request => request.outcome === 'allowed-once'));
  const stored = await configure({ action: 'inspect' });
  assert.equal(stored.customs[0].id, 'custom-tester'); assert.equal(stored.template.members.length, 4);
  const customPreview = await configure({ action: 'preview', expectedRevision: stored.revision,
    members: [{ name: 'future-tester', role: 'custom-tester', provider: 'isolated-provider', model: 'tester-model', reasoning_effort: 'max' }] });
  assert.equal(customPreview.ok, true, JSON.stringify(customPreview));
  assert.equal(customPreview.template.members.find(member => member.name === 'future-tester').persona_prompt, custom.persona_prompt);
  const tools = await configure({ action: 'tools' });
  const architect = catalog.templates.find(row => row.id === 'architect');
  const implicitPreview = await configure({ action: 'preview', expectedRevision: stored.revision,
    members: [{ name: 'future-architect', role: 'architect', provider: 'isolated-provider', model: 'frontend-model', reasoning_effort: 'max' }] });
  assert.equal(implicitPreview.ok, true, JSON.stringify(implicitPreview));
  assert.deepEqual(implicitPreview.template.members.find(member => member.name === 'future-architect').native_tool_allowlist,
    architect.native_tool_allowlist.filter(name => tools.tools.some(tool => tool.name === name)).sort());
  check('Agent configuration starts from the installed factory defaults, queries six templates, explicitly reassigns seed responsibility and saves the exact four-member roster/custom copy through native approval');
}
async function verifySoloFactory() {
  ROOT = 'session-' + randomUUID(); profileDir = undefined; profileCase = 'multi-role-solo'; scenario = 'solo-launch';
  await startFixture();
  const before = await configure({ action: 'inspect' });
  const factory = JSON.parse(await readFile(join(plugin, 'examples/team-template.json'), 'utf8'));
  assert.deepEqual(before.template.members.map(member => member.name), factory.members.map(member => member.name));
  const solo = member('solo', 'implementer', ['team_task_get']); delete solo.agent_preset; solo.model = 'frontend-model';
  const args = { expectedRevision: before.revision, members: [solo], removeMembers: factory.members.map(member => member.name),
    seedTasks: factory.seed_tasks.map(task => ({ ...task, owner: 'solo' })), maxMembers: 1 };
  const preview = await configure({ action: 'preview', ...args }); assert.equal(preview.ok, true, JSON.stringify(preview));
  forceConfigApproval = true;
  let applied;
  try { applied = await configure({ action: 'apply', ...args, expectedFingerprint: preview.fingerprint }); }
  finally { forceConfigApproval = false; }
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const launched = await command('launch');
  assert.equal(launched.ok, true, JSON.stringify(launched));
  assert.deepEqual(launched.members.map(member => member.name), ['solo']);
  assert.equal(launched.tasks.length, factory.seed_tasks.length);
  assert.ok(launched.seedAssignments.every(task => task.owner === 'solo'));
  check('a separate fresh factory profile preserves both seed tasks, explicitly reassigns their responsibilities and launches one independent member');
  await stopFixture();
}
async function saveBoundDefaults() {
  const before = await configure({ action: 'inspect' }), retained = structuredClone(record()), tasks = taskSnapshot();
  const childIds = (await ctx.subagents.listDescendants(ROOT, signal)).map(row => row.id).sort();
  const definition = native.declarations(rootHandle.agent.ctx.tools, rootHandle.agent)
    .find(tool => tool.name === 'dsh_team_configure');
  assert.ok(definition, 'the current-team editor must remain in the native registry');
  const custom = { ...roleTemplates.resolveRoleTemplate('researcher'), id: 'bound-research', native_tool_allowlist: ['team_task_get'] };
  const args = { expectedRevision: before.revision, customTemplates: [...before.customs, custom],
    members: [{ name: 'frontend', persona_prompt: before.template.members.find(member => member.name === 'frontend').persona_prompt + '\nFuture roots only.' }] };
  const preview = await configure({ action: 'preview', ...args });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  forceConfigApproval = true;
  let applied;
  try { applied = await configure({ action: 'apply', ...args, expectedFingerprint: preview.fingerprint }); }
  finally { forceConfigApproval = false; }
  assert.equal(applied.ok, true, JSON.stringify(applied)); assert.equal(applied.currentSessionNeedsNewRoot, true);
  assert.equal(applied.existingMembersChanged, false);
  assert.equal(native.declarations(rootHandle.agent.ctx.tools, rootHandle.agent)
    .find(tool => tool.name === 'dsh_team_configure'), definition, 'catalog save must not remount the current-team entry');
  assert.deepEqual(record(), retained); assert.deepEqual(taskSnapshot(), tasks);
  assert.deepEqual((await ctx.subagents.listDescendants(ROOT, signal)).map(row => row.id).sort(), childIds);
  assert.ok((await configure({ action: 'inspect' })).customs.some(row => row.id === 'bound-research'));
  check('saving custom catalog and future persona defaults in a bound team does not remount the entry or change existing Sessions, tasks, tools or baseBinding');
}
async function reassign(id, owner) {
  const task = ctx.agentTeams.getTask(rootHandle.agent, id);
  return ctx.agentTeams.updateTask(rootHandle.agent, { taskId: id, expectedRevision: task.revision, action: 'reassign', owner }, signal);
}
async function runCurrentTeam() {
  const template = multiTemplate();
  await startFixture();
  check('official initProfile/runProfile loads real current-entry Schema.dict and unmodified Web Standard');
  await configureFourMembers(template);
  const launch = await command('launch');
  assert.equal(launch.ok, true, JSON.stringify(launch)); assert.equal(launch.members.length, 4);
  const ids = Object.fromEntries(launch.members.map(row => [row.name, row.id]));
  assert.equal(template.members[0].role, template.members[1].role);
  assert.equal(launch.gate.roles.frontend.admissions, 1); assert.equal(launch.gate.roles.backend.admissions, 1);
  for (const m of template.members) {
    const started = starts.find(row => row.childId === ids[m.name]);
    assert.equal(started.model.model, m.model); assert.equal(started.parent, ROOT);
    assert.deepEqual(visible.find(row => row.childId === ids[m.name]).tools, [...m.native_tool_allowlist].sort());
  }
  check('Lead plus frontend/backend from one implementer template, tester and reviewer launch with independent native Sessions, models and Presets', { ids });
  const seedId = launch.seedAssignments[0].taskId;
  const refused = await membership({ action: 'remove', name: 'backend' });
  assert.equal(refused.code, 'MEMBER_HAS_UNFINISHED_TASKS'); assert.deepEqual(refused.taskIds, [seedId]);
  check('an unclaimed seed owner cannot be silently removed');
  await saveBoundDefaults();
  scenario = 'work';
  await send(ids.frontend, 'frontend-work'); await send(ids.backend, 'backend-work');
  assert.ok(bodies.some(row => row.childId === ids.frontend && row.tool === 'multi_frontend_write'));
  assert.ok(bodies.some(row => row.childId === ids.backend && row.tool === 'multi_backend_write'));
  assert.ok(visible.filter(row => row.childId === ids.frontend).every(row => !row.tools.includes('multi_backend_write')));
  assert.ok(visible.filter(row => row.childId === ids.backend).every(row => !row.tools.includes('multi_frontend_write')));
  const beforeForeign = bodies.length;
  await send(ids.frontend, 'foreign-tool'); assert.equal(bodies.length, beforeForeign);
  check('same-template members execute their own exact tool subset; a forged foreign tool call executes no body');
  const researcher = member('researcher', 'researcher', ['team_task_get', 'multi_research_write']); delete researcher.agent_preset;
  const beforeAddTasks = taskSnapshot(), beforeAddBodies = bodies.length;
  const added = await membership({ action: 'add', member: researcher });
  assert.equal(added.ok, true, JSON.stringify(added)); assert.deepEqual(taskSnapshot(), beforeAddTasks);
  assert.equal(bodies.length, beforeAddBodies, 'new member startup cannot execute business tools before the active record');
  assert.ok(starts.some(row => row.childId === added.childId && row.maxTokens === 1024));
  assert.equal(record().membership.find(entry => entry.name === 'researcher').phase, 'active');
  check('explicit mid-run add persists pending before activation, bounds the readiness turn and enables work only after active', { childId: added.childId });
  await send(added.childId, 'research-work');
  assert.ok(bodies.some(row => row.childId === added.childId && row.tool === 'multi_research_write' && row.phase === 'active'));
  const beforeConflict = providerCalls.filter(call => call.childId !== ROOT).length, beforeRecord = structuredClone(record());
  const duplicate = await membership({ action: 'add', member: researcher });
  assert.equal(duplicate.code, 'MEMBER_NAME_CONFLICT'); assert.equal(providerCalls.filter(call => call.childId !== ROOT).length, beforeConflict); assert.deepEqual(record(), beforeRecord);
  check('duplicate member names are refused without record, task or model side effects');
  const designer = member('designer', 'designer', ['multi_research_write']); delete designer.agent_preset;
  const beforeFailure = taskSnapshot();
  const failed = await membership({ action: 'add', member: designer });
  assert.equal(failed.ok, false); assert.deepEqual(taskSnapshot(), beforeFailure);
  const failedEntry = record().membership.find(entry => entry.name === 'designer');
  assert.equal(failedEntry.phase, 'failed'); assert.equal(failed.memberStateConfirmed, true);
  const beforeFailedResume = providerCalls.filter(call => call.childId === failedEntry.childId).length;
  const failedSeq = (await ownSessionEvents(ctx, failedEntry.childId, signal)).at(-1)?.seq ?? -1;
  await ctx.subagents.sendMessage(rootHandle.agent, failedEntry.childId, [{ type: 'text', text: 'A direct prompt must be refused.' }], { signal });
  await waitForTurn(failedEntry.childId, failedSeq);
  assert.equal(providerCalls.filter(call => call.childId === failedEntry.childId).length, beforeFailedResume);
  check('failed addition retains existing team/tasks and its Session cannot regain execution on a direct native prompt');
  const oldFront = ids.frontend;
  const task = await ctx.agentTeams.createTask(rootHandle.agent, { subject: 'Frontend takeover', description: 'Retain ownership and history.' }, signal);
  workTaskId = task.id; await reassign(task.id, oldFront);
  const replaced = await membership({ action: 'replace', role: 'frontend', expectedOldChildId: oldFront,
    ...routeOf('frontend'), personaPrompt: 'Continue as frontend implementer.', prompt: 'Continue assigned frontend work.',
    tools: template.members[0].native_tool_allowlist, progressFacts: 'Original work and model/tool subsets retained.' });
  assert.equal(replaced.ok, true, JSON.stringify(replaced)); ids.frontend = replaced.newChildId;
  assert.equal(ctx.agentTeams.getTask(rootHandle.agent, task.id).ownerId, ids.frontend);
  check('an arbitrary named member replaces through native Standby ACK, owner transfer and actual candidate task-write proof', { childId: ids.frontend });
  const replacedResearcher = await membership({ action: 'replace', role: 'researcher', expectedOldChildId: added.childId,
    ...routeOf('researcher'), personaPrompt: 'Continue research.', prompt: 'Continue assigned research.',
    tools: researcher.native_tool_allowlist, progressFacts: 'Explicit addition remains a stable logical team member.' });
  assert.equal(replacedResearcher.ok, true, JSON.stringify(replacedResearcher));
  check('an explicitly added member can later use the same native replacement protocol', { childId: replacedResearcher.newChildId });
  const retainedTasks = taskSnapshot(), retainedRecord = structuredClone(record());
  await stopFixture(); await startFixture({ resume: true });
  assert.deepEqual(taskSnapshot(), retainedTasks); assert.deepEqual(record(), retainedRecord);
  assert.ok((await configure({ action: 'inspect' })).customs.some(row => row.id === 'bound-research'));
  const listed = await rootTool('list_agents', {});
  assert.notEqual(listed.isError, true, JSON.stringify(listed));
  assert.ok(nativeAgentRows(listed.value).some(row => row.name === 'frontend')); assert.ok(nativeAgentRows(listed.value).some(row => row.name === 'researcher'));
  const nativeBefore = providerCalls.length;
  const coldSeq = (await ownSessionEvents(ctx, ids.frontend, signal)).at(-1)?.seq ?? -1;
  const delivered = await rootTool('send_message', { agent: 'frontend', message: 'Cold logical frontend continuation.' });
  assert.notEqual(delivered.isError, true, JSON.stringify(delivered));
  await waitForTurn(ids.frontend, coldSeq);
  assert.ok(providerCalls.slice(nativeBefore).some(call => call.childId === ids.frontend));
  assert.equal((await rootTool('send_message', { agent: oldFront, message: 'Forbidden old instance.' })).isError, true);
  check('full Loader/profile/JSONL reload restores every bound Preset, member, task and stable replacement address');
  assert.equal((await membership({ action: 'remove', name: 'frontend' })).code, 'MEMBER_HAS_UNFINISHED_TASKS');
  await reassign(task.id, ROOT);
  const beforeRemoveTasks = taskSnapshot();
  assert.equal((await membership({ action: 'remove', name: 'frontend' })).ok, true);
  assert.deepEqual(taskSnapshot(), beforeRemoveTasks);
  const beforeRemovedResume = providerCalls.filter(call => call.childId === ids.frontend).length;
  const removedSeq = (await ownSessionEvents(ctx, ids.frontend, signal)).at(-1)?.seq ?? -1;
  await ctx.subagents.sendMessage(rootHandle.agent, ids.frontend, [{ type: 'text', text: 'Direct removed Session prompt.' }], { signal });
  await waitForTurn(ids.frontend, removedSeq);
  assert.equal(providerCalls.filter(call => call.childId === ids.frontend).length, beforeRemovedResume);
  assert.equal((await rootTool('send_message', { agent: 'frontend', message: 'Forbidden removed logical name.' })).isError, true);
  check('safe remove requires task reassignment, preserves native tasks and rejects both logical and direct Session continuation');
  const implementationSeed = ctx.agentTeams.getTask(rootHandle.agent, seedId);
  const claimedSeed = await ctx.agentTeams.updateTask(rootHandle.agent, { taskId: seedId, expectedRevision: implementationSeed.revision, action: 'claim' }, signal);
  await ctx.agentTeams.updateTask(rootHandle.agent, { taskId: seedId, expectedRevision: claimedSeed.revision, action: 'complete' }, signal);
  for (const seed of launch.seedAssignments.filter(seed => seed.owner === 'reviewer')) await reassign(seed.taskId, ROOT);
  const beforeOriginalRemove = taskSnapshot();
  const removedOriginal = await membership({ action: 'remove', name: 'reviewer' });
  assert.equal(removedOriginal.ok, true, JSON.stringify(removedOriginal));
  assert.equal(removedOriginal.childId, ids.reviewer);
  assert.deepEqual(taskSnapshot(), beforeOriginalRemove);
  check('safe removal preserves the real native id of an original UUID member, without requiring replacement first', { childId: ids.reviewer });
  const removedRecord = structuredClone(record());
  await stopFixture(); await startFixture({ resume: true });
  assert.deepEqual(record(), removedRecord); assert.deepEqual(taskSnapshot(), beforeOriginalRemove);
  const removedCalls = providerCalls.filter(call => call.childId === ids.reviewer).length;
  const reviewerSeq = (await ownSessionEvents(ctx, ids.reviewer, signal)).at(-1)?.seq ?? -1;
  await ctx.subagents.sendMessage(rootHandle.agent, ids.reviewer, [{ type: 'text', text: 'Removed member after cold reload.' }], { signal });
  await waitForTurn(ids.reviewer, reviewerSeq);
  assert.equal(providerCalls.filter(call => call.childId === ids.reviewer).length, removedCalls);
  const afterRemovedReload = await rootTool('list_agents', {});
  assert.equal(afterRemovedReload.isError, false, JSON.stringify(afterRemovedReload));
  assert.equal(nativeAgentRows(afterRemovedReload.value).some(row => ['frontend', 'reviewer'].includes(row.name)), false);
  check('removed original and replacement members remain fenced and hidden after a fresh Loader/registry/JSONL reload');
  await stopFixture();
  await verifySoloFactory();
  if (legacyPlugin && !native.ToolStep) await runLegacyTeam(researcher);
}

function legacyDefaults() {
  const row = ctx.settings.describe({ redactSecrets: true }).find(entry => entry.ns === REPLACEMENT_OWNER);
  return JSON.parse(JSON.stringify(row.value.template));
}

async function runLegacyTeam(researcher) {
  profileCase = 'multi-role-upgraded-rc7'; scenario = 'legacy-launch';
  const prior = migration?.previous;
  let oldIds, oldTasks, oldBinding;
  if (!prior) {
    ROOT = 'session-' + randomUUID(); profileDir = undefined;
    const legacy = JSON.parse(await readFile(join(legacyPlugin, 'examples/team-template.json'), 'utf8'));
    for (const m of legacy.members) Object.assign(m, { provider: 'isolated-provider', model: m.name + '-model', reasoning_effort: 'max',
      native_tool_allowlist: ['team_task_get', 'team_task_update'], prompt: 'Confirm ready and stop.' });
    await startFixture({ legacy: true, initialTemplate: legacy });
    const oldLaunch = await command('launch'); assert.equal(oldLaunch.ok, true, JSON.stringify(oldLaunch));
    oldIds = oldLaunch.members.map(row => row.id); oldBinding = record().baseBinding;
    if (migration?.seed) {
      check('published rc.7 launched its original two-member team on the old host');
      const seed = await seedTeam(ctx, rootHandle.agent, oldLaunch, signal);
      const defaults = legacyDefaults();
      await boundedCleanup();
      await migration.save({ ...seed, oldBinding, defaults });
      check('the original reviewer owns a native task before host shutdown');
      migration.mark('legacy-launch', 'owned-task');
      return;
    }
    oldTasks = taskSnapshot();
    await stopFixture();
  } else {
    profileDir = join(lab, 'harness', 'profiles', 'multi-role-rc7');
    patchPath = join(profileDir, 'cordis.patch.yml');
    oldIds = Object.values(prior.members); oldTasks = prior.oldTasks; oldBinding = prior.oldBinding;
  }
  await startFixture({ resume: true });
  assert.equal(record().baseBinding, oldBinding);
  const children = async () => (await ctx.subagents.listDescendants(ROOT, signal)).filter(row => row.depth === 1).map(row => row.id);
  if (prior) {
    verifyRestoredTeam(prior, { root: rootHandle.agent.session.id, children: await children(), tasks: taskSnapshot() });
    check('rc.7 sessions resume with exactly the original child ids');
    check('rc.7 tasks keep their native owners and revisions');
    assert.deepEqual(legacyDefaults(), prior.defaults);
    check('the original binding and future defaults survive the host transition');
    migration.mark('identity', 'task-owner', 'defaults');
    const allowed = ctx.get('subagentModelSelection').allowedRoutes();
    const reduced = allowed.filter(route => route.model !== researcher.model);
    assert.equal(reduced.length, allowed.length - 1);
    const before = structuredClone(record()), calls = providerCalls.length;
    await setNativeRoutes(ctx, reduced);
    const denied = await membership({ action: 'add', member: researcher });
    assert.equal(denied.code, 'SESSION_ROUTE_NOT_AUTHORIZED', JSON.stringify(denied));
    assert.equal(providerCalls.length, calls);
    assert.deepEqual(record(), before);
    assert.deepEqual((await children()).sort(), [...oldIds].sort());
    await setNativeRoutes(ctx, allowed);
  } else {
    assert.deepEqual(taskSnapshot(), oldTasks);
    assert.deepEqual((await children()).sort(), [...oldIds].sort());
  }
  const legacyAdded = await membership({ action: 'add', member: researcher });
  assert.equal(legacyAdded.ok, true, JSON.stringify(legacyAdded)); assert.equal(record().baseBinding, oldBinding);
  check('an actual published rc.7 two-member team migrates from its original Settings/JSONL and expands only by explicit add', { oldIds, newChildId: legacyAdded.childId });
  if (prior) {
    assert.deepEqual((await children()).sort(), [...oldIds, legacyAdded.childId].sort());
    assert.deepEqual(JSON.parse(JSON.stringify(taskSnapshot())), oldTasks);
    migration.mark('explicit-add');
    const removed = await membership({ action: 'remove', name: researcher.name });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.childId, legacyAdded.childId);
    const saved = structuredClone(record());
    await boundedCleanup();
    await startFixture({ resume: true });
    assert.deepEqual(record(), saved);
    assert.deepEqual(legacyDefaults(), prior.defaults);
    const calls = providerCalls.length, id = removed.childId;
    const seq = (await ownSessionEvents(ctx, id, signal)).at(-1)?.seq ?? -1;
    await ctx.subagents.sendMessage(rootHandle.agent, id, [{ type: 'text', text: 'Removed member after migration.' }], { signal });
    await waitForTurn(id, seq);
    assert.ok(!providerCalls.slice(calls).some(call => call.childId === id));
    assert.equal((await rootTool('send_message', { agent: researcher.name, message: 'Removed logical name.' })).isError, true);
    check('live model revocation blocks admission and a removed member stays fenced after a cold reload');
    migration.mark('revocation');
    const reviewer = prior.members.reviewer;
    assert.equal(ctx.agents.get(reviewer), undefined);
    const count = providerCalls.length;
    await send(reviewer);
    assert.ok(providerCalls.slice(count).some(call => call.childId === reviewer && call.model === 'reviewer-model'));
    assert.deepEqual(JSON.parse(JSON.stringify(taskSnapshot())), oldTasks);
    assert.equal(ctx.agentTeams.getTask(rootHandle.agent, prior.taskId).ownerId, reviewer);
    check('the original reviewer resumes from cold history and retains the same native responsibility');
    migration.mark('cold-resume');
  }
  await stopFixture();
}

try {
  if (!migration) await runCurrentTeam();
  else if (migration.seed) await runLegacyTeam();
  else {
    const researcher = member('researcher', 'researcher', ['team_task_get', 'multi_research_write']);
    delete researcher.agent_preset;
    await runLegacyTeam(researcher);
  }
  migration?.complete();
  assert.deepEqual(errors, []);
} catch (error) { errors.push(describeNativeError(error)); }
finally {
  try { await boundedCleanup(); } catch (error) { errors.push(describeNativeError(error)); }
  const result = { sourceHead, runtime,
    ...(migration && { ...migration.failures, migration: migration.proof, isolationOwner: 'supervisor' }),
    platform: process.platform, passed: errors.length === 0, checks, errors, expectedErrors,
    migrationCoverage: migration
      ? { status: migration.seed || errors.length ? 'not-verified' : 'passed' }
      : native.ToolStep
      ? { status: 'not-verified', reason: 'No cross-version persisted seed was executed; the unchanged published rc.7 package does not admit this Host.' }
      : { status: legacyPlugin && errors.length === 0 ? 'passed' : 'not-verified' },
    legacyPlugin: legacyPlugin ?? null, approvalRequests, configurationCatalogs, providerCalls, observedToolSets: visible, observableBodies: bodies, nativeStarts: starts, accountEnvironmentInherited: false };
  await writeFile(receipt, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  process.exit(result.passed ? 0 : 1);
}
