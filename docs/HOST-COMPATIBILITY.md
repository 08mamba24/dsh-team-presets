# Harness RC compatibility

The official release feed is [deepseek-ai/deepseek-harness releases](https://github.com/deepseek-ai/deepseek-harness/releases). Harness tags use the `dsh-v` prefix, for example [dsh-v0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5). A similarly named tag without that prefix can return 404.

## Reviewed Host matrix

| Harness / OS | Archive SHA256 | Evidence boundary |
| --- | --- | --- |
| 0.2.2-rc.2 / macOS | `1535941c163698d68a0cf45dd06e1ce1a18a308108d9b84076074f35a6e9c39d` | Historical bounded launcher acceptance; the current-session entry has separate evidence. |
| 0.2.2-rc.5 / macOS | `6f019878f523428f452957dbaad601c6468051df4093eda8af751ec65226f88e` | Source/loader checks plus independently accepted current-session install, first launch, small-task handoff, and duplicate protection; see [acceptance](ACCEPTANCE.md). |
| 0.2.2-rc.5 / Windows x64 | `5ec8acd9e72b93b6680c953c1be44a729fd3a5170e472e8025690a1713d20f69` | Official NSIS payload statically inspected; 85 relevant source files match the official tag. Windows Actions verifies installation, Host plan, persistence and removal; see [Windows scope](WINDOWS.md). |
| 0.3.0-rc.1 / macOS arm64 | `a026d0973f8b6c10791ea3172414e97edfaeae12809012ef0a9cf0df7849c2ff` | Team 0.6.0-rc.2 targets this official archive. See [acceptance scope](ACCEPTANCE.md) for package verification. |
| 0.3.0-rc.1 / Windows x64 | `a9d03513bcd6028132cb9e8061715a0ffb42267d027aff42a4a87f4d1b38ced1` | Team 0.6.0-rc.2 targets this official archive. See [acceptance scope](ACCEPTANCE.md) for package verification. |
| 0.3.0-rc.3 / macOS arm64 | `845de931bcd2376a3c0bd1116bedecddaefdb1803a9bce6f0cc632647b549640` | Team 0.6.0-rc.3 candidate. [Official archive observation](https://github.com/08mamba24/dsh-team-presets/actions/runs/49996948443/job/154114225178). |
| 0.3.0-rc.3 / Windows x64 | `ce00d0e1460985f56dabd61379c3997f2399947754c09be13dfbbf2548153917` | Team 0.6.0-rc.3 candidate. [Official archive observation](https://github.com/08mamba24/dsh-team-presets/actions/runs/49996948443/job/154120141358). |
| 0.3.0-rc.4 / macOS arm64 | `bc349f7148dc57bac364650196fb4d1a117bffa0eba4f0df2288e17bf28560e4` | Team 0.6.0-rc.4 installation candidate; isolated installation and migration pending. [Official archive observation](https://github.com/08mamba24/dsh-team-presets/actions/runs/50154277508). |
| 0.3.0-rc.4 / Windows x64 | `715c9f5238f0a22f374506f3c529efb6f5085119703e8a7acc47e1982f58f80e` | Team 0.6.0-rc.4 installation candidate; isolated installation and migration pending. [Official archive observation](https://github.com/08mamba24/dsh-team-presets/actions/runs/50154277508). |

## Harness 0.3.0-rc.4 installation candidate

The candidate extends the already reviewed RC4 native API adapter with the exact two official
archives above and an exact `engines.dsh` entry. The official RC4 tag resolves to
`22a53e17f6b4c38096bfa655da76c46f2f9887b3`. Compared with the reviewed RC3 tag
`181d6850adc0aee018af2e4d66def7f42f23e3be`, all 153 relevant TypeScript source files are unchanged;
the other 22 relevant files are package manifests containing only the RC3-to-RC4 version replacement.
Complete Git trees and both versions of every changed manifest were checked.

The official updater's installer SHA512 values and extracted app.asar SHA256 values were recorded by
the two platform observations linked above. The candidate does not admit another archive, an RC2
Desktop installation or the next unknown version. Its isolation checks must bind installation,
activation, native execution, removal and cross-version migration to the same packed candidate.
Source and npm checks alone are not Desktop acceptance. This candidate has not been published.

## Harness 0.3.0-rc.3 interface checks

The published Team `v0.6.0-rc.2` fails `role-tool-catalog` with `UNSUPPORTED_HOST_API_VERSION` on
Harness `0.3.0-rc.3`. See the [npm probe](https://github.com/08mamba24/dsh-team-presets/actions/runs/49760646256).
The source adapter recognizes this exact API version and reads tools from the selected native root.
An empty `allow` list offers no native tools. A populated list limits the tools visible in its scope.
A PTC root exposes only `run_code` to the model. See the
[Host's native name filter](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/core/tool-registry-native/src/index.ts).

The npm probe mounts the official root in sibling scopes with `[]`, `["read"]`, and `["write"]`.
It captures a `write` capability, unloads that root, and replaces it with a read-only root in the same
scope. The captured write loses authority and the sibling read stays available. These checks run
inside `role-tool-catalog` alongside `plugin-entries` and `native-member-list`.

The 0.6.0-rc.3 installation candidate admits the two exact RC3 archives in the table.
Track Desktop lifecycle and migration evidence for the candidate in
[issue #21](https://github.com/08mamba24/dsh-team-presets/issues/21).

## Harness 0.3.0-rc.2 interface checks

Team `v0.6.0-rc.2` targets Harness `0.3.0-rc.1`. Its role tool catalog rejects Harness
`0.3.0-rc.2` with `UNSUPPORTED_HOST_API_VERSION` in the [npm probe](https://github.com/08mamba24/dsh-team-presets/actions/runs/49249624758).
The source adapter now selects the registry pipeline and live model policy for this exact API version.
Desktop installation remains restricted to the reviewed matrix above. Track the two platform checks in
[issue #19](https://github.com/08mamba24/dsh-team-presets/issues/19).

## Harness 0.3.0-rc.1 adaptation

The official tag resolves to `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87`. The earlier `v0.6.0-rc.1` TGZ and the previous `main` (`6f655981b8f218591a4d939d1a9bfa3d05e87306`) fail the new tool-catalog and member-list interface probes. Team 0.6.0-rc.2 replaces the removed executor assembly, uses the native registry and tool-step execution contracts, reads `Context.root`, accepts the new `{running, limit, agents}` list shape, and rechecks live model authorization after asynchronous boundaries. Children inherit the effective native working directory.

The adapter is selected only after verifying the physical archive and its exact native module versions. It retains the legacy 0.2.2 contract explicitly. Missing 0.3.0 services are errors; stale Session projections are not an authorization fallback. Native and PTC roots retain their selected public execution pipeline, policy, approval and final-guard checks.

Upstream checks record `published`, `current` and optional `candidate` separately. The npm probe covers framework interfaces. Desktop receipts cover installation and persistence for the tested archive and plugin digest. Publishing a new TGZ leaves installed profiles unchanged. See [acceptance scope](ACCEPTANCE.md) and the [report contract](UPSTREAM-COMPATIBILITY.md).

Version 0.5.0-rc.1 declared only rc.2 and its runtime also pinned the rc.2 archive and native module versions. The rc.5 installer therefore rejected it before activation. Version 0.5.0-rc.2 declares the two inspected versions explicitly. The loader matches one archive to its own native subagent and control versions; a supported version from the other archive does not satisfy that check.

On 2026-11-19 the inspected rc.5 App's 85 TypeScript source files across the 11 relevant native packages matched the official rc.5 Git blobs. Those same paths were unchanged from the official rc.2 tag. The inspected packages were subagent, its delegation and control tools, working-directory, agent-team and its tools, agent, agent-preset and its registry, plugin-manager, and cordis-host-runner. This supports reusing the existing API contracts; it does not establish real plugin activation or model execution. The [official tag comparison](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.2.2-rc.2...dsh-v0.2.2-rc.5) supplies context. Complete Git trees were used for the source comparison because GitHub's compare response caps its file list at 300 entries.

## Check before installation or after an update

1. On macOS run `npm run check:compat -- --upstream`. On Windows supply the installed executable: `npm run check:compat -- --app-executable "C:\Users\me\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe" --upstream`. Check the physical archive, the package's `engines.dsh`, and the official latest release. `upstream.status=unavailable` means the release lookup was not verified. Without `--upstream`, the check performs no network query.
2. For a new archive or RC, inspect the bundled native source and official tag differences, then verify the affected loader and native API contracts. Update the explicit host matrix and package declaration together. Keep unknown archives and mixed native versions rejected.
3. Repack from the final source, verify its actual manifest and payload, obtain independent review of the delta, and re-read the current profile before choosing the complete package or a migration. Supply only that reviewed artifact's frozen path and SHA. Perform the accepted live test separately.

This command is an on-demand read-only check. Existing sessions and role Presets must be preserved when preparing a migration. A package reviewed for a previous App cannot be handed out as the current installation target without a fresh check.

The separate [upstream maintenance workflow](UPSTREAM-COMPATIBILITY.md) observes official releases and update feeds every 30 minutes, runs isolated platform canaries when inputs change, and maintains one compatibility Issue per upstream version. Unknown archives remain pending review; automated observation never broadens product admission.
