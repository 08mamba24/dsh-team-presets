# Upstream Harness maintenance

The [upstream compatibility workflow](../.github/workflows/upstream-compat.yml)
checks the official release list and Desktop update feeds every 30 minutes at
minutes 17 and 47 UTC. GitHub schedules can be delayed, and public repositories
with 60 days of inactivity can have schedules disabled. Check Actions when an
expected run is missing. A manual dispatch provides the same entry point.

## What is observed

The workflow includes RCs and full releases since the reviewed Harness
`0.2.2-rc.5` baseline. It resolves each tag to its actual commit, compares complete
native source trees against frozen commit
`9c2670d3bce5275e0d1610272958121af87787bb`, and reads these official feeds:

- `https://download.deepseek.com/dsh-desk/feeds/mac-arm64/stable-mac.yml`
- `https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml`

GitHub releases currently have no installer assets. The feeds identify the exact
Desktop version, installer URL and SHA512. Downloaded bytes must match that
SHA512; receipts also retain installer and app.asar SHA256. Feed hashes and HTTP
object validators detect repackaging. This does not establish that an object
whose feed and HTTP validators both remain unchanged has retained its bytes.

Every observation has independent `published` and `current` entrypoints.
`published` is the highest SemVer release with a TGZ and GitHub SHA256 digest,
including prereleases; its tag resolves to an exact commit and its downloaded
digest is verified. `current` resolves the repository default branch to an exact
commit and packages that checkout with lifecycle scripts disabled. A manual
`plugin_ref` adds a third `candidate` entrypoint; it never replaces either one. New tags, tag moves, installer
changes, main commits and plugin releases invalidate deduplication per entrypoint. Unchanged terminal results
do not rerun; infrastructure failures retry after six hours. Manual `force`
repeats immediately. Once a feed has attested an installer, the version Issue
retains its URL and SHA512. After the feed advances, the original bytes can still
be revalidated for tag moves and new plugin builds; HTTP object changes trigger
another probe. A historical installer that was never observed remains unavailable;
URLs are never guessed.

## Early npm interface checks

An independent Ubuntu job installs the exact `@deepseek-ai/dsh` version using
Node 24.22.3, with lifecycle scripts disabled and an isolated HOME/configuration.
It records the resolved package-lock digest and preserves the lock as evidence.
This job does not wait for the Desktop feed. It probes the published TGZ and main
separately, plus the exact candidate when requested.

The monitor checks public Host exports according to their actual migration:
old executor through `0.2.3-alpha.2`, native registry and ToolStep from alpha.3,
and persisted Session data/store from alpha.4. Host installation/import failures
are `infrastructure-error` at `dependency-install` or `setup`. Once the Host is
ready, the probe imports the unbound plugin entries, calls its role catalog with
real Cordis/ToolsService/native registry, and feeds the unmodified official
`list_agents` body result into the plugin's member projection. Only source-bound
product errors establish `incompatible`.

The current-session entry resolves a physical Desktop host at module load; it is
explicitly deferred to platform acceptance. The npm fixture uses in-memory
agents and list services, makes no model calls, and does not launch a full Team.
A passed npm probe is `needs-review` with `interfaceChecksPassed: true`, never a
full compatibility verdict. Its result cannot satisfy Desktop admission or
replace a platform receipt.

## Platform verification

Disposable Windows x64 and macOS arm64 runners download and extract the official
Host. The Mac job refuses an existing `/Applications/DeepSeek Harness.app` and
owns removal of the App it creates. All Host subprocesses receive a temporary
HOME/profile/Session store, no account credentials and no GitHub token. No GUI or
paid provider is started.

Every available archive is inspected for the public native API exports used by
the plugin. An unknown archive is `needs-review`: the monitor does not change
`REVIEWED_HOSTS`, broaden `engines.dsh`, or run business work around admission.
With an already reviewed archive, the native CLI installs the exact TGZ, and
version-appropriate native suites from the monitor checkout exercise the
CLI-installed TGZ. The rc.5 control runs all eight suites. Each migration target
(`0.3.0-rc.1`, `0.3.0-rc.3`) runs six core
suites and the cross-Host migration scenarios described below. Both
the harness and receipt digests are recorded. This lets a harness defect be
corrected without changing an immutable release artifact. The suites cover
role admission, settings persistence, logical addressing, native/PTC role-tool
authority, multi-member Web lifecycle, official Web profile replacement, and actual rc.6 teams with changed and
unchanged defaults. The CLI then removes the plugin. Cleanup failure prevents a
verified receipt. Known-runtime Windows lifecycle regression remains in the
existing Windows acceptance workflow.

The validation generation includes the monitor and harness source digests.
Changing the judge invalidates deduplication and rechecks both platforms, even
when the upstream installer and published plugin bytes have not changed.
Reviewed controls also run four deliberate fault probes through the real
addressing harness: an early business assertion must produce a source-bound
incompatibility proof, while fixture setup and cleanup assertions must remain
infrastructure failures. These diagnostic outcomes are separate from the Host's
compatibility result.
The fourth probe produces a real Node assertion wrapping an `EPERM` rejection.
All native error writers preserve `actual`, `cause` and aggregate-error codes;
nested IO stays infrastructure, and incomplete bounded provenance cannot become
an incompatibility claim.

Each changed observation also runs both original reviewed rc.5 distributions as
regression controls. These installers have frozen SHA256 values and still must
pass the plugin's existing app.asar admission before business tests run. The Mac
DMG was read-only mounted to confirm its archive matches the original reviewed
`6f0198…` bytes; the Windows installer is the existing `013e28…` acceptance input.
Controls have separate receipts and cannot replace the current feed observation.
Both controls must verify the same plugin build before a version Issue can close.
Every successful receipt binds the planned upstream commit, plugin commit and
TGZ digest, installer digests, native API contract, installed name/version and
all required uniquely named suite receipts. The publisher checks these identities
again against one expected build for both platforms. Missing or inconsistent
proof cannot close an Issue. Timeouts, crashes, CLI/runner errors and failed
cleanup remain infrastructure failures; only source-bound API or business
assertions establish an incompatibility.
Failed checks retain the suite/stage, source digest, receipt digest and explicit
assertions. The publisher revalidates those assertions, including infrastructure
error codes. Admission-pending results still need the complete API contract,
artifact identities and cleanup; an unpublished official artifact has a separate
pending result without implying execution.

## Cross-Host migration

Each `0.3.0-rc.1` or `0.3.0-rc.3` Desktop observation with an available installer shares a disposable
runner with its matching rc.5 control. The pair uses the same plugin identity,
platform and entrypoint. Only the rc.5 installer bytes are reused through a
job-local path under `RUNNER_TEMP`. Each use checks the frozen SHA256. The
control and observation execute as separate steps with independent results.
The upgrade step still runs when the control fails. Other versions and unpaired
controls keep their own jobs.

The monitor runs three independent upgrade scenarios on each supported platform.

| Scenario | rc.5 seed plugin | rc.1 / rc.3 upgrade |
| --- | --- | --- |
| `rc6-changed` | 0.5.0-rc.6 | Replacement with changed defaults |
| `rc6-unchanged` | 0.5.0-rc.6 | Replacement with unchanged defaults |
| `rc7-multi-role` | 0.5.0-rc.7 | Multi-role Team and explicit member addition |

For each scenario, the reviewed rc.5 executable starts the old package and
creates settings and nonempty root and member histories in an isolated profile.
After clean exit, the supervisor verifies the saved records before launching the
official rc.1 or rc.3 executable against the same data with the installed plugin for this
entrypoint. The checks cover identity, task ownership, default policy, permission
revocation and cold continuation. Fixture failures, missing receipts, invalid
host identities and failed cleanup are infrastructure errors. A source-bound
business assertion from the upgrade can establish a migration failure only with
the corresponding seed proof, both Host identities, a bound upgrade receipt
and the native failure proof. A missing seed or wrong executable keeps the
result at `infrastructure-error`.

The reporter validates `migrationCoverage` against both installer, executable
and app.asar identities and the installed TGZ. Each scenario records the old
package digest, data and handoff digests, counts, harness and both phase receipt
digests. Each Host must supply separate core suite receipts. Neither migration
phase may reuse a suite or classification receipt from either Host in the pair,
including the rc.5 legacy probes. Identical addressing or classification
results on different Hosts are valid. The rc.6 scenarios use the replacement
harness and rc.7 uses the multi-role harness. Their digests must also match
the corresponding scripts recorded by the control. These rules apply to both
successful upgrades and assertion failures.

The reporter checks the entire version matrix, including cached observations,
before writing results and again before closing an Issue. Data, handoff, seed
and upgrade digests must be unique across scenarios, platforms and plugin
builds. A collision invalidates both migration results. Ordinary suite,
classification and npm interface receipts can repeat across jobs. Borrowing
one invalidates only the migration that used it, preserving the original
check's verdict. These conflicts are receipt infrastructure errors.

The seed installer, executable and archive must match the
separate rc.5 control for the same entrypoint and platform. The control and the
upgrade must also use identical TGZ bytes. The reporter checks those identities
when collecting results and again before closing an Issue.

The two rc.6 upgrades also supply the `legacy-changed` and
`legacy-unchanged` suite receipts for existing summary readers. Both summaries
must agree. Older six-suite rc.1 records with explicit `not-verified` migration
coverage remain pending. Missing or inconsistent evidence cannot close the
version Issue. A successful source checkout retains `needs-review` even after
full migration coverage.

## Results and ownership

The metadata-only reporting job has `issues: write`; the Host jobs have only
repository read permission and do not inherit a repository credential. The
workflow serializes reporters. It maintains one bot-owned Issue per Harness
version, including closed Issues. The body contains the latest platform facts
and a machine marker; comments remain available for human discussion. Changes
reopen the same Issue. Only complete published-byte platform receipts and rc.5 controls, with no
unreviewed upstream source commit, plus passing npm interfaces and current-main
checks, close it. Candidates retain their own pending result until non-author review and
published-byte verification; candidate success cannot close a published failure. Missing artifacts, corrupt receipts,
missing jobs, failed downloads and unavailable source observations cannot be
reported as compatible. Observation failures use a separate monitor-health Issue.
The report distinguishes `verified`, `needs-review`, `incompatible`, and
`infrastructure-error`. A rejected unknown archive is not an API failure.

Actions artifacts preserve structured Desktop results for 90 days. Raw Desktop
logs, profiles, migration handoffs and session histories stay off the artifact
upload list. The
version Issue retains the version, source commit, plugin identity, installer and
archive digests and run links without expiry. Artifact expiry does not erase
those compatibility facts. For a release, archive the detailed evidence beside
the installable TGZ and checksum as in the rc.7 release process.

## Candidate and release loop

1. Inspect the version Issue's native-source changes and API/installer evidence.
   Fix bindings in an isolated candidate branch; keep existing supported Hosts
   covered. Do not treat an automated source comparison as semantic approval.
2. Dispatch **Upstream Harness compatibility** on `main`, set `tag` to the exact
   upstream tag, `plugin_ref` to the candidate's full 40-character commit in this
   repository, and `force` to true. Published TGZ and current main remain separate
   observations in that run; empty `plugin_ref` omits only the candidate.
   The candidate is packaged with lifecycle scripts disabled. It is never merged
   or released by the monitor.
3. Obtain non-author review of API changes, the proposed support-matrix and
   manifest update, and the exact upstream commit added to
   `REVIEWED_SOURCE_COMMITS` in `.github/scripts/upstream-compat.mjs`.
   This source attestation records the reviewed tag identity; it does not grant
   runtime admission. Merge only after appropriate candidate checks. The monitor
   does not auto-approve an archive or widen a version range.
4. Validate merged main, publish a new plugin TGZ, SHA256 and sanitized acceptance
   summary, then download and verify the release. Update the existing
   `data/plugins/08mamba24__dsh-team-presets.yml` tarball in
   `awesome-dsh-plugin/awesome-dsh-plugin` through a contributor PR. Upstream
   maintainers own that PR's merge. Verify the public catalog after it merges;
   source directory, CDN catalog and the native Discover index can sync at
   different times.
5. Dispatch again with empty `plugin_ref` to test the new published bytes and main. Record the
   review/release/catalog links in the version Issue. Its platform report updates
   without creating another Issue for the same Harness version.

Only default-branch scheduled or manually dispatched runs publish Issues. Pull requests run the monitor
unit tests; compatibility/feature pushes automatically append their exact pushed
SHA as the candidate, exercise planning/platform/npm jobs, and upload report
previews. Do not dispatch the same candidate again after such a push. The schedule becomes active after the workflow is merged into main.

A push whose ref exactly matches `refs/heads/compat/dsh-v<version>` or
`refs/heads/compat/migration/dsh-v<version>` for a migration target (`0.3.0-rc.1`,
`0.3.0-rc.3`) selects only that upstream release
and its rc.5 regression controls.
Malformed versions and unsupported migration targets fail planning. An explicit
manual `tag` takes precedence. Schedules still discover all applicable releases.
Such a push tests the pushed head's own package. To migrate a candidate prepared
on another branch, dispatch the workflow from a ref that carries the migration
orchestration with `tag` set and that exact candidate commit as `plugin_ref`.


## Report contract for a local maintenance reader

The existing artifact name `compat-summary` and file `summary.json` are retained.
Schema 2 adds independent entrypoints while keeping the old observations as
**published-only aliases**:

```text
schemaVersion: 2
repo, runUrl, monitorSha
states[upstreamVersion]:
  version, schemaVersion: 2
  entrypoints:
    published: { plugin, expected, observations, controls, npm }
    current:   { plugin, expected, observations, controls, npm }
    candidate: { plugin, expected, observations, controls, npm }  # when requested
  expected, observations, controls  # aliases of published only
```

`plugin` binds kind, repository and exact commit. A published package also binds
release tag, URL and SHA256. Each `expected` object names the upstream version,
upstream commit, plugin, validation digest, two observation fingerprints, two
control fingerprints and the npm fingerprint. Each receipt carries `entrypoint`,
`probe` (`desktop` or `npm`), `target`, `status`, `stage`, the same identities,
`checkedAt` and `runUrl`. npm receipts additionally bind the dependency lock,
packed plugin, probe script and structured receipt digests. Their
`interfaceProbe.checks` and `interfaceChecksPassed` describe the limited coverage.

A reader must first verify the GitHub run's repository, workflow path, default
branch and exact `head_sha` against `monitorSha`; an arbitrary local file, branch
artifact or Issue body is not a trusted execution source. Then match each receipt
to its planned expected fingerprint, upstream commit, plugin identity and
validation digest. A retained candidate or cached receipt may refer to an older
upstream commit, plugin or validation generation; it is not evidence for changed
inputs. Missing/mismatched reports remain pending or infrastructure failures.
Do not infer compatibility from an Actions green badge, Issue closure, another
entrypoint's result or npm success alone.

Default-branch runs pin `current.plugin.commit` to their triggering `GITHUB_SHA`,
including when main advances while the run is queued. Non-default-branch previews
resolve main separately from the optional candidate. Only default-branch
`schedule` and `workflow_dispatch` runs may write reusable Issue state; every
push, including main, produces a preview. The publisher enforces this boundary
in addition to the workflow condition and refuses a current SHA different from
the publishing run. A later trusted run therefore cannot skip its first probe
because an untrusted preview populated the cache.

The reporter updates only the lane named by the planned case. It rejects duplicate
receipts for one fingerprint. Published failures remain visible when main or a
candidate passes, and a missing published npm job keeps the version Issue open.
Repeated identical input sets reuse their own recorded results; changing the
monitor/fixture/workflow digest invalidates all affected cached observations.

The bot Issue marker now uses bounded deflate/base64 (`dsh-upstream-compat:v2`)
to keep dual-entrypoint source evidence within GitHub's body limit. The monitor
continues to read historical uncompressed v1 markers. The downloadable JSON
summary remains uncompressed; it is saved before Issue publication, so an Issue
API or size failure cannot discard the compatibility receipts.
