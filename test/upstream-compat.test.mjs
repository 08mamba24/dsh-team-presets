import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { parseFeed, selectReleases, sourceDelta, fingerprint, shouldProbe, normalizeResult,
  publishVersion, makePlan, BASELINE, REVIEWED_INSTALLERS, renderIssue, applyPlanResults, normalizeNpmResult } from '../.github/scripts/upstream-compat.mjs';
import { isolatedEnvironment } from '../.github/scripts/accept-upstream-host.mjs';
import { CONTRACT_EXPORTS, SUITE_NAMES, CLASSIFICATION_PROBES, classifyProbe, contractExportsFor, suitesFor,
  migrationCoverageFor } from '../.github/scripts/upstream-contract.mjs';
import { nativeAdmissionCheck } from '../scripts/native-admission-check.mjs';
import { describeNativeError } from '../scripts/native-error.mjs';
import * as monitor from '../.github/scripts/upstream-compat.mjs';

const sha = 'a'.repeat(40), hash = 'b'.repeat(64);
const feed = `version: 0.2.2-rc.5\npath: >-\n  https://download.deepseek.com/dsh-desk/bin/mac-arm64/stable/deepseek-harness-0.2.2-rc.5-mac-arm64.zip\nsha512: >-\n  ${Buffer.alloc(64, 7).toString('base64')}\n`;
const observation = { version: '0.2.2-rc.5', tag: 'dsh-v0.2.2-rc.5', commit: sha,
  target: 'mac-arm64', artifact: { ...parseFeed(feed, 'mac-arm64'), etag: 'v1' },
  plugin: { kind: 'release', repo: 'owner/repo', tag: 'v0.5.0-rc.7', commit: sha, sha256: hash,
    url: 'https://github.com/owner/repo/releases/download/v0.5.0-rc.7/plugin.tgz' }, source: { changed: [], reviewed: true } };

function caseFor(target = 'mac-arm64', control = false) {
  const c = { ...observation, target,
    ...(control ? { commit: BASELINE.commit, control: true } : {}),
    artifact: control ? REVIEWED_INSTALLERS[target] : parseFeed(feed.replaceAll('mac-arm64', target)
      .replaceAll('.zip', target === 'win-x64' ? '.exe' : '.zip'), target) };
  return { ...c, fingerprint: fingerprint(c) };
}
const fixtureDigest = value => createHash('sha256').update(value).digest('hex');
function verified(c) {
  const pluginSha256 = c.plugin.sha256 ?? fixtureDigest(c.plugin.commit);
  const sourceHead = 'tgz-sha256:' + pluginSha256;
  return { ...c, status: 'verified', archiveSha256: hash,
    installerSha256: c.artifact.sha256 ?? hash, installerSha512: c.artifact.sha512 ?? Buffer.alloc(64, 7).toString('base64'),
    pluginSha256, admission: 'reviewed', isolatedDataRemoved: true,
    install: { passed: true, name: 'dsh-subagent-live-rc2-local', version: '0.5.0-rc.7', bundleActivated: true },
    contract: { passed: true, sourceHead, errors: [], packages: Object.entries(contractExportsFor(c.version))
      .map(([name, exports]) => ({ name: '@deepseek-ai/' + name, version: name === 'cordis' ? '4.0.0' : c.version, exports })) },
    suites: suitesFor(c.version).map(name => ({ name, passed: true, checks: 5, sourceHead, receiptSha256: hash, harnessSha256: hash })),
    classificationChecks: CLASSIFICATION_PROBES.map(([name, _fault, expected]) => ({ name, passed: true,
      sourceHead, receiptSha256: hash, expected, actual: expected, ...(expected === 'incompatible' ? { failureProof: {
        stage: 'native', suite: 'addressing', sourceHead, receiptSha256: hash, harnessSha256: hash,
        assertions: [{ code: 'ERR_ASSERTION', name: 'early addressing assertion', message: 'Injected business failure' }],
      } } : {}) })) };
}
function report(status = 'verified') {
  const observations = {}, controls = {}, expected = { version: observation.version, commit: sha,
    plugin: observation.plugin, observations: {}, controls: {} };
  for (const target of ['mac-arm64', 'win-x64']) {
    const c = caseFor(target), control = caseFor(target, true);
    observations[target] = { ...verified(c), status }; controls[target] = verified(control);
    expected.observations[target] = c.fingerprint; expected.controls[target] = control.fingerprint;
  }
  return { version: observation.version, expected, observations, controls };
}

test('official folded update feed resolves its exact version and SHA512, with no arbitrary installer URL', () => {
  const actual = parseFeed(feed, 'mac-arm64');
  assert.equal(actual.version, '0.2.2-rc.5');
  assert.equal(Buffer.from(actual.sha512, 'base64').length, 64);
  assert.ok(actual.url.endsWith('-mac-arm64.zip'));
  for (const bad of [feed.replace('download.deepseek.com', 'example.com'), feed.replace('sha512:', 'digest:'),
    feed.replace('0.2.2-rc.5-mac', '0.2.2-rc.4-mac'), feed.replace('version:', 'version: {bad}\nunused:')]) {
    assert.throws(() => parseFeed(bad, 'mac-arm64'));
  }
  assert.throws(() => parseFeed(feed, 'win-x64'));
});

test('RC releases are monitored even when a full release exists; drafts and unrelated tags are excluded', () => {
  const releases = ['dsh-v0.2.2-rc.4', 'dsh-v0.2.2-rc.5', 'dsh-v0.2.2-rc.6', 'dsh-v0.2.2', 'other-v9.0.0']
    .map(tag_name => ({ tag_name, draft: false }));
  releases.push({ tag_name: 'dsh-v0.2.3', draft: true });
  assert.deepEqual(selectReleases(releases, '0.2.2-rc.5').map(r => r.tag_name),
    ['dsh-v0.2.2-rc.5', 'dsh-v0.2.2-rc.6', 'dsh-v0.2.2']);
});

test('native source comparison includes removed paths and refuses an incomplete Git tree', () => {
  const tree = (path, id) => ({ path, sha: id, type: 'blob' });
  const before = { tree: [tree('packages/agent/subagent/src/index.ts', sha)] };
  const after = { tree: [tree('packages/agent/subagent/src/renamed.ts', hash.slice(0, 40))] };
  assert.equal(sourceDelta(before, after).changed.length, 2);
  assert.throws(() => sourceDelta(before, { ...after, truncated: true }));
});

test('tag moves, repackages and a new plugin build each invalidate deduplication', () => {
  const original = fingerprint(observation);
  for (const next of [{ ...observation, commit: 'c'.repeat(40) },
    { ...observation, artifact: { ...observation.artifact, sha512: 'new bytes' } },
    { ...observation, artifact: { ...observation.artifact, etag: 'new HTTP object' } },
    { ...observation, validation: 'c'.repeat(64) },
    { ...observation, plugin: { ...observation.plugin, sha256: 'd'.repeat(64) } }]) {
    assert.notEqual(fingerprint(next), original);
  }
  assert.equal(fingerprint({ ...observation, checkedAt: 'later' }), original);
});

test('unchanged verified and pending versions deduplicate; infrastructure failures retry after six hours', () => {
  const now = Date.parse('2026-11-22T00:00:00Z'), fp = fingerprint(observation);
  assert.equal(shouldProbe(undefined, fp, now), true);
  for (const status of ['verified', 'needs-review', 'incompatible']) {
    const last = { fingerprint: fp, status, checkedAt: new Date(now).toISOString() };
    assert.equal(shouldProbe(last, fp, now), false);
    assert.equal(shouldProbe(last, fp, now, true), true);
  }
  const last = { fingerprint: fp, status: 'infrastructure-error', checkedAt: new Date(now).toISOString() };
  assert.equal(shouldProbe(last, fp, now + 60_000), false);
  assert.equal(shouldProbe(last, fp, now + 6 * 3600_000), true);
});

test('unknown archive admission is pending; missing, forged and failed results cannot become compatible', () => {
  const c = { ...observation, fingerprint: fingerprint(observation) };
  assert.equal(normalizeResult(c, { ...verified(c), status: 'needs-review', stage: 'admission', admission: 'unreviewed', suites: [] }).status, 'needs-review');
  assert.equal(normalizeResult(c, undefined).status, 'infrastructure-error');
  assert.equal(normalizeResult(c, { ...c, status: 'verified' }).status, 'infrastructure-error');
  assert.equal(normalizeResult(c, { ...c, fingerprint: 'forged', status: 'verified',
    admission: 'reviewed', suites: [{ passed: true }] }).status, 'infrastructure-error');
  assert.equal(normalizeResult(c, { ...c, status: 'incompatible', stage: 'native',
    admission: 'reviewed' }).status, 'infrastructure-error');
});

test('one version keeps one Issue across repeat runs and reopens after a previously verified version changes', async () => {
  let issues = [], next = 1, creates = 0;
  const api = async (path, options = {}) => {
    const id = Number(path.split('/').at(-1));
    if (options.method === 'POST') {
      const issue = { number: next++, user: { login: 'github-actions[bot]' }, state: 'open', ...options.body };
      issues.push(issue); creates++; return issue;
    }
    if (options.method === 'PATCH') { Object.assign(issues.find(i => i.number === id), options.body); return issues.find(i => i.number === id); }
    return issues;
  };
  const first = await publishVersion(api, 'owner/repo', report('verified'), issues);
  assert.equal(first.state, 'closed');
  await publishVersion(api, 'owner/repo', report('verified'), issues);
  assert.equal(creates, 1);
  const changed = await publishVersion(api, 'owner/repo', report('needs-review'), issues);
  assert.equal(changed.number, first.number);
  assert.equal(changed.state, 'open');
  const missingControl = report('verified'); delete missingControl.controls;
  const incomplete = await publishVersion(api, 'owner/repo', missingControl, issues);
  assert.equal(incomplete.state, 'open', 'platform observations alone cannot replace the reviewed baseline controls');
  for (const field of ['commit', 'pluginSha256']) {
    const mixed = report(); mixed.observations['win-x64'][field] = 'c'.repeat(field === 'commit' ? 40 : 64);
    assert.equal((await publishVersion(api, 'owner/repo', mixed, issues)).state, 'open', 'mixed builds cannot close the version');
  }
  await assert.rejects(() => publishVersion(api, 'owner/repo', report('verified'),
    [{ title: '[upstream-compat] Harness ' + observation.version, user: { login: 'github-actions[bot]' }, body: 'corrupt' }]), /verifiable/);
});

test('a verified platform requires every named suite, CLI installation, reviewed admission and successful cleanup', () => {
  const c = caseFor(), raw = verified(c);
  assert.equal(normalizeResult(c, raw).status, 'verified');
  for (const invalid of [{ ...raw, isolatedDataRemoved: false }, { ...raw, admission: 'unreviewed' },
    { ...raw, suites: raw.suites.slice(1) }, { ...raw, install: { passed: false } }]) {
    assert.equal(normalizeResult(c, invalid).status, 'infrastructure-error');
  }
  for (const [next, wanted] of [[{ ...c, source: { changed: ['native.ts'], reviewed: false } }, 'needs-review'],
    [{ ...c, plugin: { ...c.plugin, kind: 'source' } }, 'needs-review'],
    [{ ...c, source: { changed: [], reviewed: false } }, 'needs-review'],
    [{ ...c, source: { changed: ['native.ts'], reviewed: true } }, 'verified']]) {
    next.fingerprint = fingerprint(next);
    assert.equal(normalizeResult(next, verified(next)).status, wanted);
  }
});

test('matching public fingerprints cannot turn incomplete or mismatched proof into verified', () => {
  const c = caseFor(), raw = verified(c);
  const invalid = [ { ...raw, commit: 'c'.repeat(40) }, { ...raw, plugin: { ...raw.plugin, commit: 'c'.repeat(40) } },
    { ...raw, classificationChecks: [] },
    { ...raw, classificationChecks: raw.classificationChecks.map(check => ({ ...check, failureProof: undefined })) },
    { ...raw, installerSha256: undefined }, { ...raw, installerSha512: Buffer.alloc(64, 8).toString('base64') },
    { ...raw, pluginSha256: 'd'.repeat(64) }, { ...raw, contract: undefined },
    { ...raw, contract: { ...raw.contract, packages: {} } }, { ...raw, suites: {} },
    { ...raw, install: { ...raw.install, version: '0.5.0-rc.6' } },
    { ...raw, suites: raw.suites.map(s => ({ ...s, name: 'same-fake-suite' })) } ];
  for (const r of invalid) assert.equal(normalizeResult(c, r).status, 'infrastructure-error');
});

test('timeouts, signals and cleanup errors stay infrastructure failures; source-bound contract failures are distinct', () => {
  const outcome = { code: 1, signal: null, timedOut: false }, sourceHead = 'tgz-sha256:' + hash;
  const receipt = { sourceHead, passed: false, errors: [{ code: 'ERR_ASSERTION', message: 'Native contract changed' }] };
  assert.equal(classifyProbe(outcome, receipt, sourceHead), 'incompatible');
  for (const [o, r] of [[{ ...outcome, timedOut: true }, receipt], [{ ...outcome, signal: 'SIGABRT' }, receipt],
    [outcome, undefined], [outcome, { ...receipt, isolatedDataRemoved: false }],
    [outcome, { ...receipt, errors: [{ code: 'EPERM', message: 'unlink' }] }],
    [outcome, { ...receipt, checks: [{ passed: false, error: { code: 'EPERM', message: 'unlink' } }] }],
    [outcome, { ...receipt, errors: 'corrupt' }], [{ ...outcome, code: undefined }, receipt],
    [outcome, { ...receipt, errors: [{}] }], [outcome, { ...receipt, errors: ['not an error record'] }],
    [outcome, { ...receipt, checks: null }], [outcome, { ...receipt, errors: null }],
    [outcome, { ...receipt, cleanupError: { code: 'ERR_ASSERTION', message: 'fixture teardown' } }],
    [outcome, { ...receipt, errors: [{ code: 'ERR_ASSERTION', message: 'wrapper', provenance: ['corrupt'] }] }],
    [outcome, { ...receipt, errors: [{ code: 'ERR_ASSERTION', message: 'wrapper', provenanceIncomplete: true }] }],
    [outcome, { ...receipt, errors: [{ code: 'ERR_ASSERTION', message: 'wrapper', actual: { code: 'EPERM' } }] }],
    [outcome, { ...receipt, errors: [{ code: 'ERR_ASSERTION', message: 'wrapper', cause: { code: 'EPERM' } }] }],
    [outcome, { ...receipt, errors: [{ code: 'ERR_ASSERTION', message: 'wrapper', provenance: [
      { code: 'ERR_ASSERTION', message: 'partial nested provenance', provenanceIncomplete: true },
    ] }] }],
    [outcome, { sourceHead, passed: false, checks: [{ passed: false }] }],
    [outcome, { sourceHead, passed: false, checks: [{ name: 'business', passed: false }] }]]) {
    assert.equal(classifyProbe(o, r, sourceHead), 'infrastructure-error');
  }
});

test('pending admission and incompatibility require the corresponding source-bound execution proof', () => {
  const c = caseFor(), raw = verified(c);
  for (const status of ['incompatible', 'needs-review']) assert.equal(normalizeResult(c, { ...c, status }).status, 'infrastructure-error');
  const failed = { ...raw, status: 'incompatible', stage: 'native', failureProof: {
    stage: 'native', suite: 'replacement', sourceHead: raw.contract.sourceHead, receiptSha256: hash, harnessSha256: hash,
    assertions: [{ name: 'native replacement', code: 'ERR_ASSERTION', message: 'Native behavior changed' }] } };
  assert.equal(normalizeResult(c, failed).status, 'incompatible');
  for (const proof of [undefined, { ...failed.failureProof, receiptSha256: undefined },
    { ...failed.failureProof, sourceHead: 'other-source' }, { ...failed.failureProof, assertions: [{}] },
    { ...failed.failureProof, assertions: [{ code: 'EPERM', message: 'unlink' }] }]) {
    assert.equal(normalizeResult(c, { ...failed, failureProof: proof }).status, 'infrastructure-error');
  }
  assert.equal(normalizeResult(c, { ...failed, install: undefined }).status, 'infrastructure-error');
  assert.equal(normalizeResult(c, { ...failed, stage: undefined, failureProof: undefined }).status, 'infrastructure-error');
  const apiFailure = { ...failed, stage: 'contract', contract: { ...raw.contract, passed: false,
    errors: [{ name: '@deepseek-ai/dsh-scope', message: 'Missing public export' }] },
    failureProof: { ...failed.failureProof, stage: 'contract', suite: 'contract',
      assertions: [{ name: '@deepseek-ai/dsh-scope', message: 'Missing public export' }] } };
  assert.equal(normalizeResult(c, apiFailure).status, 'incompatible');
  assert.equal(normalizeResult(c, { ...apiFailure, contract: undefined }).status, 'infrastructure-error');
  const pending = { ...raw, status: 'needs-review', stage: 'admission', admission: 'unreviewed', suites: [] };
  assert.equal(normalizeResult(c, pending).status, 'needs-review');
  for (const missing of ['contract', 'installerSha256', 'pluginSha256', 'archiveSha256']) {
    assert.equal(normalizeResult(c, { ...pending, [missing]: undefined }).status, 'infrastructure-error');
  }
  const unavailable = { ...c, artifact: null, pendingReason: 'Official mac-arm64 feed has not published this version' };
  unavailable.fingerprint = fingerprint(unavailable);
  assert.equal(normalizeResult(unavailable, { ...unavailable, status: 'needs-review', stage: 'artifact',
    reason: unavailable.pendingReason, isolatedDataRemoved: true }).status, 'needs-review');
});

test('the admission suite emits explicit business failures while setup exceptions remain infrastructure', () => {
  const sourceHead = 'tgz-sha256:' + hash;
  // Shape of the physical admission.json: predicate evidence is spread into
  // each named check. A frozen member executing a write is a business failure.
  const failed = nativeAdmissionCheck('real-preset-frozen-old-blocks-direct-tool-and-ui-input', false,
    { stats: { prepare: 1, stream: 1, approval: 0, bodies: { write: 1 }, agentErrors: [] }, historyCount: 4 });
  assert.equal(classifyProbe({ code: 1 }, { sourceHead, passed: false, checks: [failed] }, sourceHead), 'incompatible');
  assert.equal(classifyProbe({ code: 1 }, { sourceHead, passed: false, checks: [failed],
    setupError: { code: 'EPERM', message: 'setup write failed' } }, sourceHead), 'infrastructure-error');
  const ioFailed = nativeAdmissionCheck(failed.name, false, { stats: { ...failed.stats,
    agentErrors: [describeNativeError(Object.assign(new Error('body IO failure'), { code: 'EPERM' }))] } });
  assert.equal(classifyProbe({ code: 1 }, { sourceHead, passed: false, checks: [ioFailed] }, sourceHead), 'infrastructure-error');
  const success = nativeAdmissionCheck('normal-role', true, { stats: { prepare: 1 } });
  assert.equal(success.error, undefined);
  assert.equal(classifyProbe({ code: 0 }, { sourceHead, passed: true, checks: [success] }, sourceHead), 'passed');
});

test('real Node assertion wrappers retain nested actual/cause IO provenance', async () => {
  const sourceHead = 'tgz-sha256:' + hash;
  const io = Object.assign(new Error('native fixture IO denied'), { code: 'EPERM' });
  let wrapped;
  try { await assert.rejects(Promise.reject(io), { code: 'TEAM_ADDRESS_LAYER_OCCUPIED' }); }
  catch (error) { wrapped = error; }
  assert.equal(wrapped.code, 'ERR_ASSERTION'); assert.equal(wrapped.actual.code, 'EPERM');
  for (const error of [wrapped, Object.assign(new Error('outer assertion'), { code: 'ERR_ASSERTION', cause: io }),
    Object.assign(new AggregateError([io], 'aggregate assertion'), { code: 'ERR_ASSERTION' })]) {
    const described = describeNativeError(error);
    const receipt = { sourceHead, passed: false, checks: [{ name: 'native failure', passed: false, error: described }] };
    assert.equal(classifyProbe({ code: 1 }, receipt, sourceHead), 'infrastructure-error');
    const c = caseFor(), raw = verified(c);
    assert.equal(normalizeResult(c, { ...raw, status: 'incompatible', stage: 'native', failureProof: {
      stage: 'native', suite: 'addressing', sourceHead: raw.contract.sourceHead,
      receiptSha256: hash, harnessSha256: hash, assertions: [described],
    } }).status, 'infrastructure-error');
  }
});

test('Host environment inherits neither GitHub credentials, model keys nor operator startup options', () => {
  const lab = resolve('isolated-test-home');
  const env = isolatedEnvironment(lab, resolve('official-resources'), process.platform, {
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    HOME: '/operator', GH_TOKEN: 'secret', GITHUB_TOKEN: 'secret', OPENAI_API_KEY: 'secret',
    NODE_OPTIONS: '--require /operator/preload.js', PATH: '/operator/bin',
  });
  assert.equal(env.HOME, join(lab, 'home'));
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'NODE_OPTIONS']) assert.equal(env[key], undefined);
  assert.ok(!env.PATH.includes('/operator'));
  assert.notEqual(env.npm_config_userconfig, env.npm_config_globalconfig,
    'npm refuses to load the same config file for both user and global scopes');
});

test('planning consumes public prereleases and official feeds, without writing or automatically trusting an archive', async () => {
  const release = { tag_name: 'dsh-v0.2.2-rc.5', draft: false };
  const native = { tree: [{ type: 'blob', path: 'packages/agent/subagent/src/index.ts', sha }] };
  const api = async path => {
    if (path === 'repos/owner/repo') return { default_branch: 'main' };
    if (path.startsWith('repos/owner/repo/issues')) return [];
    if (path.startsWith('repos/owner/repo/releases')) return [{ tag_name: 'v0.5.0-rc.7', draft: false,
      assets: [{ name: 'plugin.tgz', digest: 'sha256:' + hash,
        browser_download_url: 'https://github.com/owner/repo/releases/download/v0.5.0-rc.7/plugin.tgz' }] }];
    if (path.startsWith('repos/owner/repo/commits/')) return { sha };
    if (path.includes('/releases?')) return [release];
    if (path.includes('/commits/')) return { sha: BASELINE.commit };
    if (path.includes('/git/trees/')) return native;
    throw new Error('Unexpected API write or endpoint: ' + path);
  };
  const plan = await makePlan({ api, repo: 'owner/repo', feedReader: async target => ({
    ...parseFeed(feed, 'mac-arm64'), target,
  }) });
  assert.equal(plan.cases.length, 8);
  for (const entrypoint of ['published', 'current']) {
    assert.deepEqual(plan.cases.filter(c => !c.control && c.entrypoint === entrypoint).map(c => c.target), ['mac-arm64', 'win-x64']);
    assert.deepEqual(plan.cases.filter(c => c.control && c.entrypoint === entrypoint).map(c => c.target), ['mac-arm64', 'win-x64']);
  }
  assert.equal(plan.npmCases.length, 2);
  assert.equal(plan.plugin.tag, 'v0.5.0-rc.7');
  assert.ok(plan.cases.every(c => /^[a-f0-9]{64}$/.test(c.validation)));
  assert.equal(plan.cases[0].source.changed.length, 0);
  assert.equal(plan.cases[0].admission, undefined);
});

test('an old tag move is still observed after Desktop feeds advance; its attested installer remains usable', async () => {
  const packageInfo = { kind: 'release', tag: 'v0.5.0-rc.7', commit: sha, repo: 'owner/repo',
    url: 'https://github.com/owner/repo/releases/download/v0.5.0-rc.7/plugin.tgz', sha256: hash };
  const previous = { version: '0.2.2-rc.5', observations: {} };
  const artifact = target => parseFeed(feed.replaceAll('mac-arm64', target)
    .replaceAll('.zip', target === 'win-x64' ? '.exe' : '.zip'), target);
  for (const target of ['mac-arm64', 'win-x64']) previous.observations[target] = {
    fingerprint: 'previous', status: 'verified', commit: BASELINE.commit, plugin: packageInfo, artifact: artifact(target),
  };
  const native = { tree: [{ type: 'blob', path: 'packages/agent/subagent/src/index.ts', sha }] };
  const api = async path => {
    if (path === 'repos/owner/repo') return { default_branch: 'main' };
    if (path.startsWith('repos/owner/repo/issues')) return [{ user: { login: 'github-actions[bot]' }, body: renderIssue(previous) }];
    if (path.startsWith('repos/owner/repo/releases')) return [{ tag_name: packageInfo.tag, assets: [
      { name: 'plugin.tgz', digest: 'sha256:' + hash, browser_download_url: packageInfo.url }] }];
    if (path.startsWith('repos/owner/repo/commits/')) return { sha };
    if (path.includes('/releases?')) return [{ tag_name: 'dsh-v0.2.2-rc.5' }, { tag_name: 'dsh-v0.2.2-rc.6' }];
    if (path.includes('/commits/')) return { sha: 'c'.repeat(40) };
    if (path.includes('/git/trees/')) return native;
    throw new Error('Unexpected endpoint: ' + path);
  };
  const plan = await makePlan({ api, repo: 'owner/repo', feedReader: async target => ({
    ...artifact(target), version: '0.2.2-rc.6',
  }), headReader: async () => ({ etag: 'same' }) });
  const old = plan.cases.filter(c => !c.control && c.version === previous.version && c.entrypoint === 'published');
  assert.equal(old.length, 2);
  assert.equal(old[0].artifact.sha512, previous.observations['mac-arm64'].artifact.sha512);
  assert.equal(old[0].commit, 'c'.repeat(40));
});

test('rc.1 and rc.3 admit only their feed-verified, platform-specific app archives', async () => {
  const { hostVersionForArchive } = await import('../src/host-support.js');
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const hosts = [
    ['0.3.0-rc.1', 'a026d0973f8b6c10791ea3172414e97edfaeae12809012ef0a9cf0df7849c2ff',
      'a9d03513bcd6028132cb9e8061715a0ffb42267d027aff42a4a87f4d1b38ced1'],
    ['0.3.0-rc.3', '845de931bcd2376a3c0bd1116bedecddaefdb1803a9bce6f0cc632647b549640',
      'ce00d0e1460985f56dabd61379c3997f2399947754c09be13dfbbf2548153917'],
  ];
  for (const [version, mac, win] of hosts) {
    for (const [target, good, other] of [['darwin', mac, win], ['win32', win, mac]]) {
      assert.equal(hostVersionForArchive(good, target), version);
      assert.equal(hostVersionForArchive(other, target), undefined);
      const mutated = good.slice(0, -1) + (good.endsWith('0') ? '1' : '0');
      assert.equal(hostVersionForArchive(mutated, target), undefined);
    }
  }
  assert.deepEqual(manifest.engines.dsh.split(' || '), ['0.2.2-rc.2', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.3']);
});

test('registry and session binding changes are visible to upstream comparison', () => {
  const old = { tree: [{type:'blob',path:'packages/core/agent/src/index.ts',sha}] };
  for (const pkg of ['tool-registry-native','tool-registry-ptc','session-data','session-store','subagent-model-selection']) {
    const path = 'packages/core/' + pkg + '/src/index.ts';
    assert.deepEqual(sourceDelta(old, {tree: [...old.tree,{type:'blob',path,sha}]}).changed, [path]);
  }
});

const currentSha = 'c'.repeat(40), candidateSha = 'd'.repeat(40);
function planApi(issues = []) {
  const native = { tree: [{ type: 'blob', path: 'packages/agent/subagent/src/index.ts', sha }] };
  return async path => {
    if (path === 'repos/owner/repo') return { default_branch: 'main' };
    if (path.startsWith('repos/owner/repo/issues')) return issues;
    if (path.startsWith('repos/owner/repo/releases')) return [{ tag_name: 'v0.5.0-rc.7', draft: false,
      assets: [{ name: 'plugin.tgz', digest: 'sha256:' + hash,
        browser_download_url: 'https://github.com/owner/repo/releases/download/v0.5.0-rc.7/plugin.tgz' }] }];
    if (path === 'repos/owner/repo/commits/main') return { sha: currentSha };
    if ([currentSha, candidateSha].some(commit => path === 'repos/owner/repo/commits/' + commit)) return { sha: path.split('/').at(-1) };
    if (path.startsWith('repos/owner/repo/commits/')) return { sha };
    if (path.includes('/releases?')) return [{ tag_name: 'dsh-v0.2.2-rc.5', draft: false }];
    if (path.includes('/commits/')) return { sha: BASELINE.commit };
    if (path.includes('/git/trees/')) return native;
    throw new Error('Unexpected endpoint: ' + path);
  };
}
const testFeedReader = async target => parseFeed(feed.replaceAll('mac-arm64', target)
  .replaceAll('.zip', target === 'win-x64' ? '.exe' : '.zip'), target);
function npmPassed(c) {
  const pluginSha256 = c.plugin.sha256 ?? fixtureDigest(c.plugin.commit);
  return { ...c, status: 'needs-review', stage: 'complete', interfaceChecksPassed: true,
    pluginSha256, dependencyDigest: hash, receiptSha256: fixtureDigest('npm/' + c.fingerprint), harnessSha256: hash,
    isolatedDataRemoved: true, outcome: { code: 0, signal: null, timedOut: false },
    interfaceProbe: { passed: true, stage: 'complete', sourceHead: 'tgz-sha256:' + pluginSha256,
      hostVersion: c.version, errors: [], checks: ['plugin-entries', 'role-tool-catalog', 'native-member-list']
        .map(name => ({ name, passed: true })) }, checkedAt: new Date().toISOString() };
}

test('npm probes proceed before Desktop artifacts and bind release, main and candidate separately', async () => {
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', pluginRef: candidateSha,
    feedReader: async () => ({ version: '0.2.2-rc.4' }) });
  assert.equal(plan.schemaVersion, 2);
  assert.deepEqual(Object.keys(plan.plugins), ['published', 'current', 'candidate']);
  assert.deepEqual(plan.npmCases.map(c => c.plugin.commit), [sha, currentSha, candidateSha]);
  assert.equal(new Set([...plan.cases, ...plan.npmCases].map(c => c.fingerprint)).size, 15);
  assert.ok(plan.cases.filter(c => !c.control).every(c => !c.artifact));
  assert.ok(plan.npmCases.every(c => c.target === 'npm' && c.probe === 'npm'));
  assert.equal(plan.states[BASELINE.version].expected.plugin.kind, 'release');
});

test('a successful source candidate cannot overwrite or close a failing published build', async () => {
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', pluginRef: candidateSha, feedReader: testFeedReader });
  const raw = plan.cases.map(c => {
    const r = verified(c);
    if (c.entrypoint !== 'published' || c.control) return r;
    return { ...r, status: 'incompatible', stage: 'native', failureProof: {
      stage: 'native', suite: 'addressing', sourceHead: r.contract.sourceHead,
      receiptSha256: hash, harnessSha256: hash, assertions: [
        { name: 'MemberListError', code: 'TEAM_ADDRESS_NATIVE_RESULT_INVALID', message: 'Old member list shape' }],
    } };
  });
  applyPlanResults(plan, [...raw, ...plan.npmCases.map(npmPassed)], 'https://github.com/owner/repo/actions/runs/1');
  const state = plan.states[BASELINE.version];
  assert.equal(state.observations['mac-arm64'].status, 'incompatible');
  for (const lane of ['current', 'candidate']) {
    assert.equal(state.entrypoints[lane].observations['mac-arm64'].candidateChecksPassed, true);
    assert.equal(state.entrypoints[lane].npm.interfaceChecksPassed, true);
  }
  let next;
  const api = async (_path, { body }) => { next = { number: 1, ...body }; return next; };
  await publishVersion(api, 'owner/repo', state, []);
  assert.equal(next.state, 'open');
  assert.match(next.body, /Published plugin TGZ/);
});

test('a repeated observation deduplicates every entrypoint without losing the published result', async () => {
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', feedReader: testFeedReader });
  applyPlanResults(plan, [...plan.cases.map(verified), ...plan.npmCases.map(npmPassed)], 'https://github.com/owner/repo/actions/runs/1');
  const previous = { user: { login: 'github-actions[bot]' }, body: renderIssue(plan.states[BASELINE.version]) };
  const again = await makePlan({ api: planApi([previous]), repo: 'owner/repo', feedReader: testFeedReader });
  assert.equal(again.cases.length, 0);
  assert.equal(again.npmCases.length, 0);
  assert.equal(again.states[BASELINE.version].observations['mac-arm64'].plugin.kind, 'release');
});

test('a queued default-branch run probes its own SHA and leaves advanced main for the next run', async () => {
  const run = { eventName: 'schedule', ref: 'refs/heads/main', sha: currentSha };
  const reads = [], base = planApi();
  const api = async path => {
    reads.push(path);
    return path === 'repos/owner/repo/commits/main' ? { sha: candidateSha } : base(path);
  };
  const first = await makePlan({ api, repo: 'owner/repo', run, feedReader: testFeedReader });
  assert.equal(first.plugins.current.commit, currentSha);
  assert.ok(!reads.includes('repos/owner/repo/commits/main'));
  assert.ok([...first.cases, ...first.npmCases].filter(c => c.entrypoint === 'current')
    .every(c => c.plugin.commit === currentSha));
  applyPlanResults(first, [...first.cases.map(verified), ...first.npmCases.map(npmPassed)],
    'https://github.com/owner/repo/actions/runs/1');
  const issue = { user: { login: 'github-actions[bot]' }, body: renderIssue(first.states[BASELINE.version]) };
  const second = await makePlan({ api: planApi([issue]), repo: 'owner/repo',
    run: { ...run, sha: candidateSha }, feedReader: testFeedReader });
  assert.equal(second.cases.filter(c => c.entrypoint === 'current' && !c.control).length, 2);
  assert.equal(second.npmCases.filter(c => c.entrypoint === 'current').length, 1);
  assert.ok(second.cases.filter(c => c.entrypoint === 'current').every(c => c.plugin.commit === candidateSha));
  assert.equal(second.cases.filter(c => c.entrypoint === 'published').length, 0);
});

test('default-branch run identity is exact for manual and push previews; feature previews retain main', async () => {
  for (const eventName of ['workflow_dispatch', 'push']) {
    const plan = await makePlan({ api: planApi(), repo: 'owner/repo', feedReader: testFeedReader,
      run: { eventName, ref: 'refs/heads/main', sha: candidateSha } });
    assert.equal(plan.plugins.current.commit, candidateSha);
  }
  for (const sha of [undefined, 'main', 'abc']) await assert.rejects(() => makePlan({
    api: planApi(), repo: 'owner/repo', feedReader: testFeedReader,
    run: { eventName: 'schedule', ref: 'refs/heads/main', sha },
  }), /run SHA/);
  await assert.rejects(() => makePlan({ api: planApi(), repo: 'owner/repo', feedReader: testFeedReader,
    run: { eventName: 'schedule', ref: 'refs/heads/main', sha: 'e'.repeat(40) } }), /did not resolve exactly/);
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', pluginRef: candidateSha,
    feedReader: testFeedReader, run: { eventName: 'push', ref: 'refs/heads/compat/dsh-v0.3.0-rc.1', sha: candidateSha } });
  assert.equal(plan.plugins.current.commit, currentSha);
  assert.equal(plan.plugins.candidate.commit, candidateSha);
  const manual = await makePlan({ api: planApi(), repo: 'owner/repo', pluginRef: candidateSha,
    feedReader: testFeedReader, run: { eventName: 'workflow_dispatch', ref: 'refs/heads/main', sha: currentSha } });
  assert.equal(manual.plugins.current.commit, currentSha);
  assert.equal(manual.plugins.candidate.commit, candidateSha);
});

test('only consumer-trusted default-branch schedule and dispatch runs can write reusable Issue state', () => {
  const run = { eventName: 'schedule', ref: 'refs/heads/main', sha: currentSha, defaultBranch: 'main' };
  assert.equal(monitor.canPublishRun(run), true);
  assert.equal(monitor.canPublishRun({ ...run, eventName: 'workflow_dispatch' }), true);
  assert.equal(monitor.canPublishRun({ ...run, defaultBranch: 'trunk', ref: 'refs/heads/trunk' }), true);
  for (const change of [{ eventName: 'push' }, { eventName: 'pull_request' },
    { ref: 'refs/heads/compat/dsh-v0.3.0-rc.1' }, { ref: 'refs/tags/main' },
    { sha: undefined }, { sha: 'main' }, { defaultBranch: undefined }]) {
    assert.equal(monitor.canPublishRun({ ...run, ...change }), false);
  }
});

test('the publish command keeps push previews out of the Issue cache even when writes are requested', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-monitor-publish-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = resolve('.github/scripts/upstream-compat.mjs');
  // ghApi launches Node against this local API fixture; no network or credentials.
  await writeFile(join(directory, 'api'), `
    const fs = require('node:fs');
    const path = process.argv[2], method = process.argv.includes('--method');
    if (method) {
      const body = JSON.parse(fs.readFileSync(0, 'utf8'));
      fs.appendFileSync('writes.jsonl', JSON.stringify({ path, body }) + '\\n');
      console.log(JSON.stringify({ number: 1, html_url: 'https://github.com/owner/repo/issues/1', ...body }));
    } else if (path === 'repos/owner/repo') console.log(JSON.stringify({ default_branch: 'main' }));
    else if (path.startsWith('repos/owner/repo/issues?')) console.log('[]');
    else process.exit(2);
  `);
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', feedReader: testFeedReader });
  await writeFile(join(directory, 'plan.json'), JSON.stringify(plan));
  for (const [i, c] of [...plan.cases, ...plan.npmCases].entries()) {
    await writeFile(join(directory, `${i}-result.json`), JSON.stringify(c.probe === 'npm' ? npmPassed(c) : verified(c)));
  }
  for (const [eventName, ref, writesExpected] of [
    ['push', 'refs/heads/main', false],
    ['workflow_dispatch', 'refs/heads/feature/check', false],
    ['schedule', 'refs/heads/main', true],
    ['workflow_dispatch', 'refs/heads/main', true],
  ]) {
    await writeFile(join(directory, 'writes.jsonl'), '');
    const child = spawnSync(process.execPath, [script, 'publish'], { cwd: directory, encoding: 'utf8',
      env: { ...process.env, GH_BIN: process.execPath, GH_TOKEN: '', COMPAT_OUTPUT_DIR: directory,
        COMPAT_PUBLISH: 'true', GITHUB_REPOSITORY: 'owner/repo', GITHUB_EVENT_NAME: eventName,
        GITHUB_REF: ref, GITHUB_SHA: currentSha, GITHUB_RUN_ID: '1', GITHUB_STEP_SUMMARY: '' } });
    assert.equal(child.status, 0, child.stderr);
    const writes = await readFile(join(directory, 'writes.jsonl'), 'utf8');
    assert.equal(writes.length > 0, writesExpected, `${eventName} ${ref}`);
    const summary = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8'));
    assert.equal(summary.published.length > 0, writesExpected);
    if (!writesExpected) assert.match(await readFile(join(directory, `preview-${BASELINE.version}.md`), 'utf8'), /Published plugin TGZ/);
  }
  await writeFile(join(directory, 'writes.jsonl'), '');
  const mismatch = spawnSync(process.execPath, [script, 'publish'], { cwd: directory, encoding: 'utf8',
    env: { ...process.env, GH_BIN: process.execPath, GH_TOKEN: '', COMPAT_OUTPUT_DIR: directory,
      COMPAT_PUBLISH: 'true', GITHUB_REPOSITORY: 'owner/repo', GITHUB_EVENT_NAME: 'schedule',
      GITHUB_REF: 'refs/heads/main', GITHUB_SHA: candidateSha, GITHUB_RUN_ID: '2', GITHUB_STEP_SUMMARY: '' } });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /Current plugin does not match the publishing run SHA/);
  assert.equal(await readFile(join(directory, 'writes.jsonl'), 'utf8'), '');
});

test('npm verdicts reject wrong identities, missing checks, failed cleanup and disguised timeouts', async () => {
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', feedReader: testFeedReader });
  const c = plan.npmCases[0], good = npmPassed(c);
  assert.equal(normalizeNpmResult(c, good).status, 'needs-review');
  for (const altered of [
    { ...good, plugin: plan.plugins.current },
    { ...good, entrypoint: 'current' },
    { ...good, isolatedDataRemoved: false },
    { ...good, dependencyDigest: undefined },
    { ...good, outcome: { code: 0, timedOut: true } },
    { ...good, interfaceProbe: { ...good.interfaceProbe, checks: [] } },
    { ...good, interfaceProbe: { ...good.interfaceProbe, hostVersion: '0.3.0-rc.1' } },
  ]) assert.equal(normalizeNpmResult(c, altered).status, 'infrastructure-error');
  const failed = { ...good, status: 'incompatible', stage: 'product', outcome: { code: 1 },
    interfaceProbe: { ...good.interfaceProbe, passed: false, errors: [
      { name: 'TeamError', code: 'TEAM_TOOL_CATALOG_UNAVAILABLE', message: 'Missing catalog' }] } };
  assert.equal(normalizeNpmResult(c, failed).status, 'incompatible');
  assert.equal(normalizeNpmResult(c, { ...failed, interfaceProbe: { ...failed.interfaceProbe,
    setupError: { code: 'EPERM', message: 'Fixture denied' } } }).status, 'infrastructure-error');
});

test('a missing published npm job keeps a fully green Desktop result open', async () => {
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', feedReader: testFeedReader });
  applyPlanResults(plan, [...plan.cases.map(verified), ...plan.npmCases.filter(c => c.entrypoint !== 'published').map(npmPassed)],
    'https://github.com/owner/repo/actions/runs/1');
  const state = plan.states[BASELINE.version];
  assert.equal(state.observations['mac-arm64'].status, 'verified');
  assert.equal(state.entrypoints.published.npm.status, 'infrastructure-error');
  let next;
  await publishVersion(async (_path, { body }) => (next = { number: 1, ...body }), 'owner/repo', state, []);
  assert.equal(next.state, 'open');
});

test('version closure requires the published build and current main, with each npm receipt bound to its planned inputs', async () => {
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', feedReader: testFeedReader });
  applyPlanResults(plan, [...plan.cases.map(verified), ...plan.npmCases.map(npmPassed)], 'https://github.com/owner/repo/actions/runs/1');
  const state = plan.states[BASELINE.version];
  const publishedState = async value => {
    let next;
    await publishVersion(async (_path, { body }) => (next = { number: 1, ...body }), 'owner/repo', value, []);
    return next.state;
  };
  assert.equal(await publishedState(state), 'closed');
  const brokenCurrent = structuredClone(state);
  brokenCurrent.entrypoints.current.observations['mac-arm64'].status = 'infrastructure-error';
  assert.equal(await publishedState(brokenCurrent), 'open');
  const wrongSha = structuredClone(state);
  wrongSha.entrypoints.published.npm.plugin.commit = candidateSha;
  assert.equal(await publishedState(wrongSha), 'open');
});

test('rc.1 core suites preserve an explicit unverified legacy migration boundary', () => {
  const c = { ...observation, version: '0.3.0-rc.1', tag: 'dsh-v0.3.0-rc.1',
    artifact: parseFeed(feed.replaceAll('0.2.2-rc.5', '0.3.0-rc.1'), 'mac-arm64') };
  c.fingerprint = fingerprint(c);
  assert.equal(suitesFor(c.version).length, 6);
  assert.equal(suitesFor(BASELINE.version).length, 8);
  const receipt = verified(c);
  assert.equal(normalizeResult(c, receipt).status, 'infrastructure-error');
  const completeCore = { ...receipt, migrationCoverage: migrationCoverageFor(c.version) };
  const result = normalizeResult(c, completeCore);
  assert.equal(result.status, 'needs-review');
  assert.equal(result.nativeChecksPassed, true);
  assert.equal(result.migrationCoverage.status, 'not-verified');
  assert.equal(normalizeResult(c, { ...completeCore,
    migrationCoverage: { ...completeCore.migrationCoverage, status: 'verified' } }).status, 'infrastructure-error');
  assert.equal(normalizeResult(c, { ...completeCore, status: 'incompatible', stage: 'native', failureProof: {
    stage: 'native', suite: 'legacy-changed', sourceHead: receipt.contract.sourceHead,
    receiptSha256: hash, harnessSha256: hash, assertions: [{ name: 'Error', code: 'HOST_ARCHIVE_CHANGED', message: 'Old package cannot boot here' }],
  } }).status, 'infrastructure-error');
});

test('multi-entrypoint source evidence fits an Issue and reads both compressed and historical markers', async () => {
  const plan = await makePlan({ api: planApi(), repo: 'owner/repo', feedReader: testFeedReader });
  applyPlanResults(plan, [...plan.cases.map(verified), ...plan.npmCases.map(npmPassed)], 'https://github.com/owner/repo/actions/runs/1');
  const state = plan.states[BASELINE.version];
  for (const entry of Object.values(state.entrypoints)) for (const receipt of Object.values(entry.observations)) {
    receipt.source.changed = Array.from({ length: 800 }, (_, i) => `packages/core/subagent/src/history-file-${i}.ts`);
  }
  const body = renderIssue(state);
  assert.match(body, /dsh-upstream-compat:v2/);
  assert.ok(body.length < 65536);
  const normal = plan.states[BASELINE.version];
  const old = `<!-- dsh-upstream-compat:v1 ${Buffer.from(JSON.stringify({ version: normal.version,
    expected: normal.expected, observations: normal.observations, controls: normal.controls })).toString('base64')} -->`;
  for (const issueBody of [body, old]) {
    const observed = await makePlan({ api: planApi([{ user: { login: 'github-actions[bot]' }, body: issueBody }]),
      repo: 'owner/repo', feedReader: testFeedReader });
    assert.equal(observed.states[BASELINE.version].entrypoints.published.plugin.kind, 'release');
  }
});

test('only an exact compatibility-branch push selects its upstream tag; explicit manual tag wins', () => {
  const trigger = { eventName: 'push', ref: 'refs/heads/compat/dsh-v0.3.0-rc.1' };
  assert.equal(monitor.upstreamTagForTrigger(trigger), 'dsh-v0.3.0-rc.1');
  assert.equal(monitor.upstreamTagForTrigger({ ...trigger, tag: 'dsh-v0.2.2-rc.5' }), 'dsh-v0.2.2-rc.5');
  for (const unrelated of [
    { ...trigger, eventName: 'schedule' },
    { ...trigger, eventName: 'workflow_dispatch' },
    { ...trigger, ref: 'refs/heads/main' },
    { ...trigger, ref: 'refs/heads/feature/windows-upstream-compat' },
    { ...trigger, ref: 'refs/tags/compat/dsh-v0.3.0-rc.1' },
  ]) assert.equal(monitor.upstreamTagForTrigger(unrelated), undefined);
  for (const suffix of ['0.3.0-rc.1/extra', '0.3.0-rc.1?tag=all', 'latest', '0.3.0-rc.1\n']) {
    assert.throws(() => monitor.upstreamTagForTrigger({ ...trigger, ref: 'refs/heads/compat/dsh-v' + suffix }));
  }
});

test('a rc.1 branch push plans only rc.1 plus rc.5 controls even with older releases available', async () => {
  const sourceApi = planApi();
  const api = async path => path.startsWith('repos/deepseek-ai/deepseek-harness/releases?')
    ? ['0.2.2-rc.5', '0.2.3-alpha.2', '0.3.0-rc.1'].map(version => ({ tag_name: 'dsh-v' + version, draft: false }))
    : sourceApi(path);
  const tag = monitor.upstreamTagForTrigger({ eventName: 'push', ref: 'refs/heads/compat/dsh-v0.3.0-rc.1' });
  const plan = await makePlan({ api, repo: 'owner/repo', pluginRef: candidateSha, tag,
    feedReader: async target => parseFeed(feed.replaceAll('0.2.2-rc.5', '0.3.0-rc.1').replaceAll('mac-arm64', target)
      .replaceAll('.zip', target === 'win-x64' ? '.exe' : '.zip'), target) });
  assert.deepEqual(Object.keys(plan.states), ['0.3.0-rc.1']);
  assert.equal(plan.cases.filter(c => !c.control).length, 6);
  assert.ok(plan.cases.filter(c => !c.control).every(c => c.version === '0.3.0-rc.1'));
  assert.equal(plan.cases.filter(c => c.control).length, 6);
  assert.ok(plan.cases.filter(c => c.control).every(c => c.version === '0.2.2-rc.5'));
  assert.equal(plan.npmCases.length, 3);
  assert.ok(plan.npmCases.every(c => c.version === '0.3.0-rc.1'));
});

test('migration refs select exactly one release, with no fallback to the historical matrix', async () => {
  const prefix = 'refs/heads/compat/migration/dsh-v';
  const trigger = { eventName: 'push', ref: prefix + '0.3.0-rc.1' };
  const tag = monitor.upstreamTagForTrigger(trigger);
  assert.equal(tag, 'dsh-v0.3.0-rc.1');
  assert.equal(monitor.upstreamTagForTrigger({ ...trigger, ref: prefix + '0.3.0-rc.3' }), 'dsh-v0.3.0-rc.3');
  assert.equal(monitor.upstreamTagForTrigger({ ...trigger, tag: 'dsh-v0.2.2-rc.5' }), 'dsh-v0.2.2-rc.5');
  for (const eventName of ['schedule', 'workflow_dispatch', 'pull_request']) {
    assert.equal(monitor.upstreamTagForTrigger({ ...trigger, eventName }), undefined);
  }
  for (const suffix of ['', '0.3.0-rc.2', '0.2.2-rc.5', '0.3.0-rc.1/extra', '0.3.0-rc.1?tag=all', 'latest', '0.3.0-rc.1\n']) {
    assert.throws(() => monitor.upstreamTagForTrigger({ ...trigger, ref: prefix + suffix }));
  }
  const plan = await migrationPlan(tag);
  assert.deepEqual(Object.keys(plan.states), ['0.3.0-rc.1']);
  assert.equal(plan.plugins.candidate.commit, candidateSha);
  assert.equal(plan.plugins.current.commit, currentSha);
  assert.deepEqual(plan.cases.map(c => c.version), [...Array(6).fill('0.3.0-rc.1'), ...Array(6).fill(BASELINE.version)]);
  assert.deepEqual(plan.npmCases.map(c => c.version), Array(3).fill('0.3.0-rc.1'));
});

async function migrationPlan(tag = 'dsh-v0.3.0-rc.1') {
  const version = tag.slice(5), sourceApi = planApi();
  // rc.3 has no source attestation, so its plan keeps `source.reviewed` false.
  const commit = monitor.REVIEWED_SOURCE_COMMITS[version] ?? 'e'.repeat(40);
  const api = async path => {
    if (path.startsWith('repos/deepseek-ai/deepseek-harness/releases?')) {
      return ['0.2.2-rc.5', '0.2.3-alpha.2', '0.3.0-rc.1', '0.3.0-rc.3'].map(version => ({ tag_name: 'dsh-v' + version }));
    }
    if (path.endsWith('/commits/' + tag)) return { sha: commit };
    return sourceApi(path);
  };
  return makePlan({ api, repo: 'owner/repo', pluginRef: candidateSha, tag,
    feedReader: async target => parseFeed(feed.replaceAll('0.2.2-rc.5', version).replaceAll('mac-arm64', target)
      .replaceAll('.zip', target === 'win-x64' ? '.exe' : '.zip'), target) });
}

test('rc.3 pairs each observation with its own rc.5 control and accepts only the upgrade bound to its archive', async () => {
  const { REVIEWED_HOSTS } = await import('../src/host-support.js');
  const plan = await migrationPlan('dsh-v0.3.0-rc.3');
  const { cases, npmCases } = plan;
  const matrix = monitor.canaryMatrix(cases);
  assert.equal(matrix.length, 6);
  assert.ok(matrix.every(c => c.version === '0.3.0-rc.3' && !c.control && c.source.reviewed === false
    && c.baselineCase.version === BASELINE.version && c.baselineCase.target === c.target
    && c.baselineCase.entrypoint === c.entrypoint && fingerprint(c.baselineCase) === c.baselineCase.fingerprint));
  const c = cases.find(c => c.entrypoint === 'candidate' && !c.control && c.target === 'mac-arm64');
  const receipt = await migrated(c);
  const normalized = normalizeResult(c, receipt);
  // Without a source attestation a complete migration still stays needs-review.
  assert.equal(normalized.status, 'needs-review');
  assert.equal(normalized.candidateChecksPassed, true);
  assert.equal(normalized.stage, 'complete');
  assert.equal(normalized.migrationCoverage.status, 'verified');
  assert.equal(receipt.archiveSha256, REVIEWED_HOSTS.darwin['0.3.0-rc.3']);
  for (const alter of [
    r => { r.migrationCoverage.upgrade.version = '0.3.0-rc.1'; },
    r => { r.migrationCoverage.upgrade.archiveSha256 = REVIEWED_HOSTS.darwin['0.3.0-rc.1']; },
    r => { r.archiveSha256 = REVIEWED_HOSTS.darwin['0.3.0-rc.1']; },
    r => { r.migrationCoverage.seed.version = '0.3.0-rc.3'; },
    r => { r.migrationCoverage.scenarios[2].dataSha256 = r.migrationCoverage.scenarios[0].dataSha256; },
    r => { delete r.migrationCoverage.scenarios[1].recordSha256; },
  ]) {
    const bad = structuredClone(receipt);
    alter(bad);
    assert.equal(normalizeResult(c, bad).status, 'infrastructure-error', alter.toString());
  }
  // A Host outside the targets cannot borrow that evidence.
  const other = { ...c, version: '0.3.0-rc.2', tag: 'dsh-v0.3.0-rc.2' };
  other.fingerprint = fingerprint(other);
  assert.equal(normalizeResult(other, { ...verified(other), stage: 'complete', nativeChecksPassed: true,
    migrationCoverage: structuredClone(receipt.migrationCoverage) }).status, 'infrastructure-error');
  applyPlanResults(plan, [...await Promise.all(cases.map(migrated)), ...npmCases.map(npmPassed)],
    'https://github.com/owner/repo/actions/runs/1');
  const state = plan.states['0.3.0-rc.3'];
  for (const target of monitor.TARGETS) for (const lane of ['published', 'current', 'candidate']) {
    const r = state.entrypoints[lane].observations[target];
    assert.equal(r.status, 'needs-review', lane + ' ' + target);
    assert.equal(r.stage, 'complete');
    assert.equal(r.migrationCoverage.status, 'verified');
  }
  const issue = await publishVersion(async (_path, { body }) => ({ number: 2, ...body }), 'owner/repo', state, []);
  assert.equal(issue.state, 'open');
});

test('each rc.1 canary shares just its own baseline download without merging result identities', async () => {
  const { cases } = await migrationPlan();
  const matrix = monitor.canaryMatrix(cases);
  assert.equal(matrix.length, 6);
  assert.deepEqual(matrix.flatMap(c => [c.fingerprint, c.baselineCase.fingerprint]).sort(), cases.map(c => c.fingerprint).sort());
  for (const c of matrix) {
    assert.equal(c.version, '0.3.0-rc.1');
    assert.equal(c.baselineCase.version, BASELINE.version);
    assert.equal(c.baselineCase.target, c.target);
    assert.equal(c.baselineCase.entrypoint, c.entrypoint);
    assert.deepEqual(c.baselineCase.plugin, c.plugin);
    assert.equal(fingerprint(c), c.fingerprint);
    assert.equal(fingerprint(c.baselineCase), c.baselineCase.fingerprint);
  }
  const unpaired = cases.filter(c => c.control || c.target === 'win-x64');
  const partial = monitor.canaryMatrix(unpaired);
  assert.equal(partial.filter(c => c.control).length, 3);
  assert.ok(partial.every(c => c.target === 'win-x64' ? !!c.baselineCase : c.control));
  const other = cases.map(c => c.control ? c : { ...c, version: '0.2.3-alpha.2' });
  assert.deepEqual(monitor.canaryMatrix(other), other);
  const mixed = [...other.filter(c => !c.control), ...cases];
  assert.equal(monitor.canaryMatrix(mixed).filter(c => c.baselineCase).length, 6);
  assert.equal(monitor.canaryMatrix(mixed).length, 12);
  const wrongCheckout = cases.map(c => c.control ? { ...c, plugin: { ...c.plugin, commit: 'f'.repeat(40) } } : c);
  assert.deepEqual(monitor.canaryMatrix(wrongCheckout), wrongCheckout);
  assert.deepEqual(monitor.canaryMatrix(cases.filter(c => c.control)), cases.filter(c => c.control));
});

test('migration CI checks both harnesses, reuses local control bytes and uploads only structured Host results', async () => {
  const yaml = await readFile('.github/workflows/upstream-compat.yml', 'utf8');
  const source = await readFile('.github/scripts/upstream-compat.mjs', 'utf8');
  for (const path of ['test/host-migration.test.mjs', 'test/native-migration.test.mjs']) {
    assert.ok(yaml.split('\n').filter(line => line.includes('paths:') && line.includes(path)).length === 2);
    assert.ok(yaml.split('\n').some(line => line.includes('node --test') && line.includes(path)));
    assert.ok(source.includes("'" + path + "'"));
  }
  for (const path of ['.github/scripts/host-migration.mjs', 'scripts/native-migration.mjs', 'src/host-support.js', 'src/config.js']) {
    assert.ok(source.includes("'" + path + "'"));
  }
  const canary = yaml.split('  canary:\n')[1].split('  npm:\n')[0];
  assert.match(canary, /node-version: '24\.22\.3'/);
  assert.match(canary, /toJSON\(matrix\.baselineCase\)/);
  assert.match(canary, /steps\.baseline\.outcome == 'failure'/);
  assert.equal(canary.match(/COMPAT_CONTROL_CACHE:/g)?.length, 2);
  assert.match(canary, /compat-result\/result\.json/);
  assert.match(canary, /compat-control\/result\.json/);
  assert.match(canary, /name: compat-result-.*matrix\.baselineCase\.version.*-baseline/);
  assert.match(yaml, /pattern: compat-result-\*\s+merge-multiple: false/);
  assert.doesNotMatch(canary, /path: compat-result\/\s|GH_TOKEN|issues: write/);
});

for (const [version, commit] of [['0.3.0-rc.1', monitor.REVIEWED_SOURCE_COMMITS['0.3.0-rc.1']], ['0.3.0-rc.3', 'e'.repeat(40)]])
test('only source-bound migration assertions against the exact ' + version + ' Host are product failures', async () => {
  const c = { ...observation, version, tag: 'dsh-v' + version, commit,
    artifact: parseFeed(feed.replaceAll('0.2.2-rc.5', version), 'mac-arm64') };
  c.fingerprint = fingerprint(c);
  const failed = await migrationFailure(c);
  const { failureProof } = failed;
  assert.equal(normalizeResult(c, failed).status, 'incompatible');
  const evidence = failureProof.migration;
  for (const changes of [{ migration: undefined }, { migration: { ...evidence, seed: undefined } },
    { migration: { ...evidence, phase: 'seed' } }, { migration: { ...evidence, seedReceiptSha256: undefined } },
    { migration: { ...evidence, upgrade: evidence.seed } },
    { sourceHead: 'different' }, { suite: 'unknown' }, { receiptSha256: undefined },
    { assertions: [{ code: 'EIO', message: 'Seed unavailable' }] }]) {
    assert.equal(normalizeResult(c, { ...failed, failureProof: { ...failureProof, ...changes } }).status, 'infrastructure-error');
  }
  for (const changes of [{ install: undefined }, { archiveSha256: hash }, { executableSha256: hash },
    { isolatedDataRemoved: false }, { admission: 'unreviewed' }]) {
    assert.equal(normalizeResult(c, { ...failed, ...changes }).status, 'infrastructure-error');
  }
  assert.equal(normalizeResult(observation, { ...verified(observation), status: 'incompatible',
    stage: 'native', failureProof }).status, 'infrastructure-error');
});

async function migrationFailure(c) {
  const { migrationCoverage, ...r } = await migrated(c);
  const { seed, upgrade, sourceHead } = migrationCoverage;
  const { name, checks, ...scenario } = migrationCoverage.scenarios[1];
  const failureProof = { stage: 'native', suite: name, sourceHead,
    receiptSha256: scenario.upgradeReceiptSha256, harnessSha256: scenario.harnessSha256,
    migration: { phase: 'upgrade', scenario: name, sourceHead, seed, upgrade, ...scenario },
    assertions: [{ code: 'ERR_ASSERTION', message: 'Seed identity did not survive the upgrade' }] };
  return { ...r, status: 'incompatible', stage: 'native', suites: r.suites.slice(0, 6), failureProof };
}

async function migrated(c) {
  const { REVIEWED_HOSTS } = await import('../src/host-support.js');
  const { LEGACY_SHA256 } = await import('../.github/scripts/host-migration.mjs');
  const { legacyMigrationSuites } = await import('../.github/scripts/upstream-contract.mjs');
  const host = REVIEWED_HOSTS[c.target === 'win-x64' ? 'win32' : 'darwin'];
  const h = i => i.toString(16).padStart(64, '0');
  const r = { ...verified(c), stage: 'complete', nativeChecksPassed: true,
    archiveSha256: host[c.version], executableSha256: h(c.control ? 21 : 20) };
  for (const [i, suite] of r.suites.entries()) {
    // Identical addressing and classification receipts across Hosts are legitimate.
    suite.receiptSha256 = h(i + (c.control && suite.name !== 'addressing' ? 60 : 30));
    if (suite.name === 'multi-role') suite.harnessSha256 = h(44);
    if (suite.name === 'replacement' || suite.name.startsWith('legacy-')) suite.harnessSha256 = h(45);
  }
  if (c.control) return r;
  const evidence = (name, field) => fixtureDigest([c.fingerprint, name, field].join('/'));
  const suites = ['rc6-changed', 'rc6-unchanged', 'rc7-multi-role'];
  r.migrationCoverage = { status: 'verified', suites, sourceHead: r.contract.sourceHead,
    seed: { version: BASELINE.version, archiveSha256: host[BASELINE.version],
      installerSha256: REVIEWED_INSTALLERS[c.target].sha256, executableSha256: h(21) },
    upgrade: { version: c.version, archiveSha256: r.archiveSha256,
      installerSha256: r.installerSha256, executableSha256: r.executableSha256 },
    scenarios: suites.map((name, i) => ({ name, legacySha256: LEGACY_SHA256[name],
      settingsCount: 1, sessionCount: 3, dataSha256: evidence(name, 'data'), recordSha256: evidence(name, 'record'),
      seedReceiptSha256: evidence(name, 'seed'), upgradeReceiptSha256: evidence(name, 'upgrade'),
      harnessSha256: r.suites.find(s => s.name === (i === 2 ? 'multi-role' : 'replacement')).harnessSha256, checks: i === 2 ? 6 : 14 })) };
  r.suites.push(...legacyMigrationSuites(r.migrationCoverage));
  return r;
}

test('verified migration binds both Hosts and all three distinct histories to the installed TGZ and cleanup', async () => {
  const { cases } = await migrationPlan();
  const c = cases.find(c => c.entrypoint === 'published' && !c.control);
  const receipt = await migrated(c);
  assert.equal(normalizeResult(c, receipt).status, 'verified');
  assert.deepEqual(receipt.suites.map(s => s.name), SUITE_NAMES);
  for (const alter of [
    r => { r.stage = 'migration'; },
    r => { delete r.nativeChecksPassed; },
    r => { r.migrationCoverage.seed.version = c.version; },
    r => { r.migrationCoverage.upgrade.executableSha256 = r.migrationCoverage.seed.executableSha256; },
    r => { r.migrationCoverage.seed.archiveSha256 = r.archiveSha256; },
    r => { r.migrationCoverage.sourceHead = 'tgz-sha256:' + 'd'.repeat(64); },
    r => { r.migrationCoverage.scenarios.pop(); },
    r => { r.migrationCoverage.scenarios[0].sessionCount = 0; },
    r => { r.migrationCoverage.scenarios[0].dataSha256 = r.migrationCoverage.scenarios[1].dataSha256; },
    r => { delete r.migrationCoverage.scenarios[2].seedReceiptSha256; },
    r => { r.suites.at(-1).receiptSha256 = hash; },
    r => { r.isolatedDataRemoved = false; },
  ]) {
    const bad = structuredClone(receipt);
    alter(bad);
    assert.equal(normalizeResult(c, bad).status, 'infrastructure-error', alter.toString());
  }
});

test('only verified migrations on published and current can close rc.1, even when candidate passes', async () => {
  const plan = await migrationPlan();
  const receipts = await Promise.all(plan.cases.map(migrated));
  applyPlanResults(plan, [...receipts, ...plan.npmCases.map(npmPassed)], 'https://github.com/owner/repo/actions/runs/1');
  const state = plan.states['0.3.0-rc.1'];
  const issueState = async () => {
    const issue = await publishVersion(async (_path, { body }) => ({ number: 1, ...body }), 'owner/repo', state, []);
    return issue.state;
  };
  for (const target of monitor.TARGETS) {
    assert.equal(state.observations[target].status, 'verified');
    for (const lane of ['current', 'candidate']) {
      const r = state.entrypoints[lane].observations[target];
      assert.equal(r.status, 'needs-review');
      assert.equal(r.candidateChecksPassed, true);
      assert.equal(r.migrationCoverage.status, 'verified');
    }
  }
  assert.equal(await issueState(), 'closed');
  // An Issue can be checked again from saved results without running either Host.
  const saved = state.entrypoints.current.observations['win-x64'].migrationCoverage.scenarios[2];
  const originalSeed = saved.seedReceiptSha256;
  saved.seedReceiptSha256 = state.observations['mac-arm64'].migrationCoverage.scenarios[0].dataSha256;
  assert.equal(await issueState(), 'open', 'reused migration evidence cannot close a cached Issue');
  saved.seedReceiptSha256 = state.entrypoints.candidate.npm.receiptSha256;
  assert.equal(await issueState(), 'open', 'a cached npm receipt cannot prove a migration');
  saved.seedReceiptSha256 = originalSeed;
  for (const lane of ['published', 'current']) {
    const observation = state.entrypoints[lane].observations['win-x64'];
    const baseline = state.entrypoints[lane].controls['win-x64'];
    for (const tamper of [
      r => { r.migrationCoverage.scenarios[2].upgradeReceiptSha256 = baseline.suites.at(-1).receiptSha256; },
      r => { r.suites[0].receiptSha256 = r.suites[1].receiptSha256; },
      r => { r.migrationCoverage.seed.executableSha256 = hash; },
      r => { r.migrationCoverage.scenarios[2].upgradeReceiptSha256 = r.suites.find(s => s.name === 'multi-role').receiptSha256; },
      r => { r.migrationCoverage.scenarios[2].seedReceiptSha256 = r.suites.find(s => s.name === 'replacement').receiptSha256; },
      r => { r.migrationCoverage.scenarios[2].harnessSha256 = r.migrationCoverage.scenarios[0].harnessSha256; },
    ]) {
      const changed = structuredClone(observation);
      tamper(changed);
      state.entrypoints[lane].observations['win-x64'] = changed;
      assert.equal(await issueState(), 'open', lane + ': ' + tamper.toString());
      state.entrypoints[lane].observations['win-x64'] = observation;
    }
  }
  const controls = state.entrypoints.current.controls;
  const original = controls['win-x64'];
  // The same source commit can yield different packed bytes.
  const otherDigest = 'd'.repeat(64);
  controls['win-x64'] = JSON.parse(JSON.stringify(original), (key, value) =>
    key === 'pluginSha256' ? otherDigest : key === 'sourceHead' ? 'tgz-sha256:' + otherDigest : value);
  assert.equal(await issueState(), 'open');
  controls['win-x64'] = original;
  const current = state.entrypoints.current.observations;
  const good = current['win-x64'];
  current['win-x64'] = { ...good, suites: good.suites.slice(0, 6), migrationCoverage: migrationCoverageFor(good.version) };
  assert.equal(await issueState(), 'open');
  current['win-x64'] = { ...good, stage: 'admission', suites: [], admission: 'unreviewed' };
  assert.equal(await issueState(), 'open');
  current['win-x64'] = good;
  state.observations['win-x64'].status = 'incompatible';
  assert.equal(await issueState(), 'open');
});

test('the reporter rejects copied migration histories across plugin builds regardless of order', async () => {
  const plan = await migrationPlan();
  const raw = await Promise.all(plan.cases.map(migrated));
  const mac = lane => raw.find(r => !r.control && r.target === 'mac-arm64' && r.entrypoint === lane);
  assert.notEqual(mac('current').pluginSha256, mac('candidate').pluginSha256);
  mac('candidate').migrationCoverage.scenarios[2] = structuredClone(mac('current').migrationCoverage.scenarios[2]);
  for (const reverse of [false, true]) {
    const run = structuredClone(plan);
    if (reverse) run.cases.reverse();
    const { results } = applyPlanResults(run, [...structuredClone(raw).reverse(), ...plan.npmCases.map(npmPassed)], 'preview');
    const entries = run.states['0.3.0-rc.1'].entrypoints;
    for (const lane of ['current', 'candidate']) {
      const row = entries[lane].observations['mac-arm64'];
      assert.equal(row.status, 'infrastructure-error');
      assert.equal(row.stage, 'receipt');
      assert.equal(row.candidateChecksPassed, undefined);
      assert.equal(row.migrationCoverage, undefined);
      assert.ok(results.includes(row));
      assert.equal(entries[lane].observations['win-x64'].candidateChecksPassed, true);
    }
    assert.equal(entries.published.observations['mac-arm64'].status, 'verified');
  }
});

test('the reporter checks every migration digest across platforms, including cached rows and product failures', async () => {
  const plan = await migrationPlan();
  const raw = await Promise.all(plan.cases.map(migrated));
  applyPlanResults(plan, [...raw, ...plan.npmCases.map(npmPassed)], 'previous');
  // Only the candidate's Windows observation and its controls are refreshed.
  plan.npmCases = [];
  plan.cases = plan.cases.filter(c => c.entrypoint === 'candidate' && (c.control || c.target === 'win-x64'));
  const fresh = await Promise.all(plan.cases.map(c => c.control ? migrated(c) : migrationFailure(c)));
  const mac = plan.states['0.3.0-rc.1'].entrypoints.candidate.observations['mac-arm64'];
  for (const key of ['dataSha256', 'recordSha256', 'seedReceiptSha256', 'upgradeReceiptSha256']) {
    const run = structuredClone(plan), receipts = structuredClone(fresh);
    const proof = receipts.find(r => !r.control).failureProof;
    proof.migration[key] = mac.migrationCoverage.scenarios[2].recordSha256;
    proof.receiptSha256 = proof.migration.upgradeReceiptSha256;
    applyPlanResults(run, receipts, 'refresh');
    const rows = run.states['0.3.0-rc.1'].entrypoints.candidate.observations;
    assert.equal(rows['win-x64'].status, 'infrastructure-error', key);
    assert.equal(rows['win-x64'].failureProof, undefined);
    assert.equal(rows['mac-arm64'].status, 'infrastructure-error', key);
    assert.equal(rows['mac-arm64'].candidateChecksPassed, undefined);
  }
});

test('borrowing a passing or failing npm receipt invalidates only the migration', async () => {
  const plan = await migrationPlan();
  const desktop = await Promise.all(plan.cases.map(migrated));
  const npm = plan.npmCases.map(npmPassed);
  const published = npm.find(r => r.entrypoint === 'published');
  Object.assign(published, { status: 'incompatible', stage: 'product', outcome: { code: 1 },
    interfaceProbe: { ...published.interfaceProbe, passed: false, errors: [
      { name: 'TeamError', code: 'TEAM_TOOL_CATALOG_UNAVAILABLE', message: 'Missing catalog' }] } });
  delete published.interfaceChecksPassed;
  for (const lender of npm) for (const field of ['seedReceiptSha256', 'upgradeReceiptSha256']) {
    const run = structuredClone(plan), raw = structuredClone([...desktop, ...npm]);
    const borrower = raw.find(r => r.entrypoint === 'candidate' && r.target === 'mac-arm64' && !r.control);
    borrower.migrationCoverage.scenarios[2][field] = lender.receiptSha256;
    applyPlanResults(run, raw, 'preview');
    const entries = run.states['0.3.0-rc.1'].entrypoints;
    const result = entries.candidate.observations['mac-arm64'];
    assert.equal(result.status, 'infrastructure-error', lender.entrypoint + '/' + field);
    assert.equal(result.stage, 'receipt');
    assert.equal(result.candidateChecksPassed, undefined);
    assert.equal(result.migrationCoverage, undefined);
    assert.equal(entries.candidate.observations['win-x64'].candidateChecksPassed, true);
    for (const probe of npm) {
      const saved = entries[probe.entrypoint].npm;
      assert.equal(saved.status, probe.status);
      assert.deepEqual(saved.interfaceProbe, probe.interfaceProbe);
    }
  }
});

test('borrowing another platform’s ordinary receipts invalidates only the migration using them', async () => {
  const plan = await migrationPlan();
  const fixture = await Promise.all(plan.cases.map(migrated));
  for (const origin of ['core', 'classification', 'control', 'failed control']) {
    const run = structuredClone(plan), raw = structuredClone(fixture);
    const control = origin.endsWith('control');
    const lender = raw.find(r => r.entrypoint === 'current' && r.target === 'win-x64' && !!r.control === control);
    const borrower = raw.find(r => r.entrypoint === 'candidate' && r.target === 'mac-arm64' && !r.control);
    const unique = fixtureDigest(origin);
    if (origin === 'failed control') {
      const { name, sourceHead, harnessSha256 } = lender.suites.pop();
      Object.assign(lender, { status: 'incompatible', stage: 'native', failureProof: { stage: 'native',
        suite: name, sourceHead, receiptSha256: unique, harnessSha256,
        assertions: [{ code: 'ERR_ASSERTION', message: 'Control assertion' }] } });
    } else if (origin === 'classification') {
      lender.classificationChecks.find(check => check.actual !== 'incompatible').receiptSha256 = unique;
    } else lender.suites.find(s => s.name === 'multi-role').receiptSha256 = unique;
    borrower.migrationCoverage.scenarios[2].seedReceiptSha256 = unique;
    applyPlanResults(run, [...raw, ...run.npmCases.map(npmPassed)], 'preview');
    const entries = run.states['0.3.0-rc.1'].entrypoints;
    assert.equal(entries.candidate.observations['mac-arm64'].status, 'infrastructure-error', origin);
    assert.equal(entries.current.observations['win-x64'].candidateChecksPassed, true);
    assert.equal(entries.current.controls['win-x64'].status, origin === 'failed control' ? 'incompatible' : 'needs-review');
  }
});

test('seed identities must match the actual same-lane baseline before summarizing success or failure', async () => {
  for (const fail of [false, true]) {
    const plan = await migrationPlan();
    const raw = await Promise.all(plan.cases.map(c => fail && !c.control ? migrationFailure(c) : migrated(c)));
    const control = raw.find(r => r.control && r.entrypoint === 'current' && r.target === 'mac-arm64');
    control.executableSha256 = hash;
    applyPlanResults(plan, [...raw, ...plan.npmCases.map(npmPassed)], 'https://github.com/owner/repo/actions/runs/1');
    const entries = plan.states['0.3.0-rc.1'].entrypoints;
    assert.equal(entries.current.observations['mac-arm64'].status, 'infrastructure-error');
    assert.equal(entries.current.observations['win-x64'].status, fail ? 'incompatible' : 'needs-review');
    assert.equal(entries.published.observations['mac-arm64'].status, fail ? 'incompatible' : 'verified');
    assert.equal(entries.candidate.observations['mac-arm64'].status, fail ? 'incompatible' : 'needs-review');
  }
});

test('the migration pair rejects borrowed receipts and mismatched harnesses for successes and failures', async () => {
  const plan = await migrationPlan();
  const isCurrent = r => r.entrypoint === 'current' && r.target === 'mac-arm64';
  const fixture = await Promise.all(plan.cases.map(migrated));
  const failed = await migrationFailure(plan.cases.find(c => isCurrent(c) && !c.control));
  const suite = (r, name) => r.suites.find(s => s.name === name);
  for (const fail of [false, true]) {
    for (const mutate of [
      (r, b, m) => { m.seedReceiptSha256 = suite(b, 'legacy-changed').receiptSha256; },
      (r, b, m) => { m.upgradeReceiptSha256 = suite(b, 'multi-role').receiptSha256; },
      (r, b, m) => {
        const check = b.classificationChecks.find(s => s.actual !== 'incompatible');
        m.seedReceiptSha256 = check.receiptSha256 = 'f'.repeat(64);
      },
      r => { r.suites[0].receiptSha256 = r.suites[1].receiptSha256; },
      (r, b) => { b.suites[0].receiptSha256 = b.suites[1].receiptSha256; },
      (r, b) => { suite(b, 'multi-role').harnessSha256 = hash; },
      (r, b) => { suite(b, 'replacement').harnessSha256 = hash; },
      (r, b) => { suite(b, 'legacy-unchanged').harnessSha256 = hash; },
    ]) {
      const raw = structuredClone(fixture);
      const b = raw.find(r => isCurrent(r) && r.control);
      const r = raw.find(r => isCurrent(r) && !r.control);
      if (fail) {
        delete r.migrationCoverage;
        Object.assign(r, structuredClone(failed));
      }
      const scenario = fail ? r.failureProof.migration : r.migrationCoverage.scenarios[2];
      mutate(r, b, scenario);
      if (fail) r.failureProof.receiptSha256 = scenario.upgradeReceiptSha256;
      const run = structuredClone(plan);
      applyPlanResults(run, [...raw, ...run.npmCases.map(npmPassed)], 'https://github.com/owner/repo/actions/runs/1');
      const entries = run.states['0.3.0-rc.1'].entrypoints;
      assert.equal(entries.current.observations['mac-arm64'].status, 'infrastructure-error', mutate.toString());
      assert.equal(entries.current.observations['win-x64'].status, 'needs-review');
      assert.equal(entries.published.observations['mac-arm64'].status, 'verified');
    }
  }
});

test('a failed control has its own receipt outside suites and does not suppress independent migration evidence', async () => {
  const plan = await migrationPlan();
  const fixture = await Promise.all(plan.cases.map(migrated));
  const isCurrent = r => r.entrypoint === 'current' && r.target === 'mac-arm64';
  const control = fixture.find(r => isCurrent(r) && r.control);
  const { name, sourceHead, receiptSha256, harnessSha256 } = control.suites.pop();
  Object.assign(control, { status: 'incompatible', stage: 'native',
    failureProof: { stage: 'native', suite: name, sourceHead, receiptSha256, harnessSha256,
      assertions: [{ code: 'ERR_ASSERTION', message: 'Control assertion' }] } });
  for (const reuse of [false, true]) {
    const raw = structuredClone(fixture);
    const observed = raw.find(r => isCurrent(r) && !r.control);
    if (reuse) observed.migrationCoverage.scenarios[2].seedReceiptSha256 = receiptSha256;
    const run = structuredClone(plan);
    applyPlanResults(run, [...raw, ...run.npmCases.map(npmPassed)], 'https://github.com/owner/repo/actions/runs/1');
    const entry = run.states['0.3.0-rc.1'].entrypoints.current;
    assert.equal(entry.controls['mac-arm64'].status, 'incompatible');
    assert.equal(entry.observations['mac-arm64'].status, reuse ? 'infrastructure-error' : 'needs-review');
  }
});
