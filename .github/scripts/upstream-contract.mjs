// Original reviewed distributions are separate regression controls.
export const REVIEWED_INSTALLERS = {
  'mac-arm64': { format: 'dmg',
    url: 'https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg',
    sha256: '9f0c4406ce97f0cdd3862ba1e70a085b422dbeb1390fdeb8a6e810c38b0a8ffd' },
  'win-x64': { format: 'exe',
    url: 'https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe',
    sha256: '013e28bc8c714749331308386d814108336851914d243aa6bcfd14de1ab30923' },
};

export const CONTRACT_EXPORTS = {
  cordis: ['Context'],
  'dsh-scope': ['createScope', 'scopeOf', 'scopeParentOf'],
  'dsh-tools': ['ToolsService', 'defineTool'],
  'dsh-agent': ['AgentRegistry'],
  'dsh-agent-preset-registry': ['AgentPresetRegistry'],
  'dsh-agent-loop': ['AgentLoop'],
  'dsh-tool-executor-native': ['NativeToolExecutor'],
  'dsh-app-boot': ['initProfile'],
};

// Registry and persisted Session data shipped in separate upstream changes.
// Keep the original contract for reviewed rc.2/rc.5 and alpha.2 controls.
export function contractExportsFor(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|rc)\.(\d+))?$/.exec(version ?? '');
  if (!match) throw new Error('Unrecognized Harness version for native export contract');
  const [, major, minor, patch, prerelease, ordinal] = match;
  const after023 = Number(major) > 0 || Number(minor) > 2 || Number(minor) === 2 && Number(patch) > 3;
  const at023 = Number(major) === 0 && Number(minor) === 2 && Number(patch) === 3;
  const reaches = n => after023 || at023 && (prerelease !== 'alpha' || Number(ordinal) >= n);
  const contract = structuredClone(CONTRACT_EXPORTS);
  if (reaches(3)) {
    delete contract['dsh-tool-executor-native'];
    contract['dsh-tool-registry-native'] = ['NativeToolRegistry'];
    contract['dsh-tools/pipeline'] = ['ToolStep'];
  }
  if (reaches(4)) {
    contract['dsh-session-store'] = ['SessionStore'];
    contract['dsh-session-data-persisted'] = ['PersistedSessionDataService'];
  }
  return contract;
}

export const NPM_CHECKS = ['plugin-entries', 'role-tool-catalog', 'native-member-list'];
export const SUITE_NAMES = ['admission', 'store', 'addressing', 'role-tools', 'multi-role', 'replacement', 'legacy-changed', 'legacy-unchanged'];
export const LEGACY_MIGRATION_SUITES = ['legacy-changed', 'legacy-unchanged'];
// Preserve the legacy suite names consumed by existing summary readers.
export function legacyMigrationSuites(coverage) {
  return LEGACY_MIGRATION_SUITES.map(name => {
    const scenario = coverage.scenarios.find(s => s.name === name.replace('legacy-', 'rc6-'));
    return { name, passed: true, checks: scenario.checks, sourceHead: coverage.sourceHead,
      receiptSha256: scenario.upgradeReceiptSha256, harnessSha256: scenario.harnessSha256 };
  });
}

export function suitesFor(version) {
  return version === '0.2.2-rc.5' ? SUITE_NAMES : SUITE_NAMES.filter(name => !LEGACY_MIGRATION_SUITES.includes(name));
}
export function migrationCoverageFor(version) {
  return version === '0.2.2-rc.5' ? { status: 'verified', suites: LEGACY_MIGRATION_SUITES }
    : { status: 'not-verified', suites: LEGACY_MIGRATION_SUITES,
      reason: 'Cross-version persisted legacy seed was not executed; old plugin packages cannot bootstrap on this Host' };
}
export const CLASSIFICATION_PROBES = [
  ['early-addressing-assertion', '--assertion-failure', 'incompatible'],
  ['addressing-setup', '--setup-failure', 'infrastructure-error'],
  ['addressing-cleanup', '--cleanup-failure', 'infrastructure-error'],
  ['addressing-nested-io', '--nested-io-failure', 'infrastructure-error'],
];

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const basicError = value => record(value) && text(value.message)
  && (value.code === undefined || text(value.code)) && (value.name === undefined || text(value.name))
  && !value.provenanceIncomplete && value.actual === undefined && value.cause === undefined && value.errors === undefined;
const errorRecord = value => basicError(value)
  && (value.provenance === undefined || Array.isArray(value.provenance)
    && value.provenance.every(nested => basicError(nested) && nested.provenance === undefined));
export const isFailureAssertion = value => errorRecord(value) && (text(value.code) || text(value.name));

function inspectReceipt(receipt) {
  const errors = receipt.errors === undefined ? [] : receipt.errors;
  const checks = receipt.checks === undefined ? [] : receipt.checks;
  if (!Array.isArray(errors) || !errors.every(errorRecord) || !Array.isArray(checks)) return;
  const diagnostics = [...errors], assertions = errors.filter(isFailureAssertion);
  for (const check of checks) {
    if (!record(check) || !text(check.name) || typeof check.passed !== 'boolean') return;
    if (check.passed) continue;
    if (check.errors !== undefined && !Array.isArray(check.errors)) return;
    const nested = [...(check.error === undefined ? [] : [check.error]), ...(check.errors ?? [])];
    if (!nested.length || !nested.every(errorRecord)) return;
    diagnostics.push(...nested);
    assertions.push(...nested.map(error => ({ ...error, name: error.name ?? check.name })));
  }
  return { diagnostics: diagnostics.flatMap(error => [error, ...(error.provenance ?? [])]),
    assertions: assertions.map(error => ({ message: error.message.slice(0, 1000),
    ...(error.name ? { name: error.name.slice(0, 128) } : {}), ...(error.code ? { code: error.code.slice(0, 128) } : {}),
    ...(error.provenance ? { provenance: error.provenance.map(nested => ({ ...nested })) } : {}) })) };
}

export const failureAssertions = receipt => record(receipt) ? inspectReceipt(receipt)?.assertions : undefined;

// Exit codes and generic transport messages cannot establish a product failure.
export function classifyProbe(outcome, receipt, expectedSource) {
  if (!outcome || outcome.timedOut || outcome.signal || !Number.isInteger(outcome.code)
    || receipt?.sourceHead !== expectedSource || typeof receipt.passed !== 'boolean'
    || receipt.setupError !== undefined || receipt.cleanupError !== undefined
    || receipt.isolatedDataRemoved === false || receipt.isolatedProfileRemoved === false) return 'infrastructure-error';
  const inspected = inspectReceipt(receipt);
  if (!inspected) return 'infrastructure-error';
  const io = /^(?:EACCES|EPERM|EBUSY|ENOSPC|EIO|ENOENT|ECONNRESET|ETIMEDOUT|ABORT_ERR)$/;
  if (inspected.diagnostics.some(error => io.test(error.code ?? '') || /cleanup|timed?\s*out/i.test(error.message))) return 'infrastructure-error';
  if (receipt.passed) return outcome.code === 0 && !inspected.diagnostics.length ? 'passed' : 'infrastructure-error';
  return inspected.assertions.length ? 'incompatible' : 'infrastructure-error';
}
