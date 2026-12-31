# dsh-config-sync-plugin

**Current stable: 0.5.6** · **Beta line: 0.5.6-test.8**

### 0.5.6-test.8 (Beta) - Cloud repo layout refresh

Only the Cloud repo card was re-laid-out; fields and behavior are unchanged.

1. **Three groups.** Connection (remote URL / SSH key / active remote / key source / URL source), Repo rotation (auto-create, auto-clean, keep latest N, preview and run cleanup) and Advanced (settings file, plus create token / repo prefix / Gitee API base in edit mode), separated by hairlines and mono kickers.
2. **Status first.** The header carries "#sequence" and "quota ok / quota full" pills, and the quota-full warning moved to the first row of Repo rotation.
3. **Toggle rows.** Checkboxes now show an On/Off pill on the right, and buttons share a row with their explanation.
4. **Shorter card.** The three trailing note paragraphs collapsed into one grey block under a hairline.
### 0.5.6-test.7 (Beta) - panel UI refresh

UI only this round; the sync logic is untouched.

1. **Landing summary strip (new).** Under the Local paths title there is now one line saying how many landing slots the last pull wrote, whether any fell outside local roots, how many placeholders stayed unresolved, and whether some roots are derived-only. Three tones: green "All good", amber "Needs confirm", red "Landing blocked". Data comes from the `sync-landing-report.json` written by `apply` and is carried by the new `landing` field on `GET /config-sync/roots`; without a report the strip is not rendered at all.
2. **Top section nav is a segmented control** (light track, white raised active pill) instead of thin underlined labels.
3. **Cards and depth.** The content area has a tinted background, cards use a 16px radius with a soft shadow, primary buttons carry a light shadow, and button/input radii are unified so long panels stop reading as one flat block.
4. **No new toggles** (still 92), so `docs/TOGGLES*.md` is unchanged; Chinese/English copy stays in sync.
### 0.5.6-test.6 (Beta) — cross-machine landing and registry-overwrite fixes

The previous round ran a three-machine fixture on real data (75,544 files / 1.9 GB). Content matched, but three "lands in the wrong place" defects and two "aborts / false alarms" defects surfaced; all are fixed here.

1. **Landing manifest.** Capture now writes `sync-manifest.json` where every slot target is a placeholder (`{{WORKSPACE_HOME}}/...`, `{{DSH_HOME}}/...`, `{{ROOT:userHome}}`); apply expands only those against local roots. Previously `cordis.patch.yml` stored a bare `dataDir: G:/DSH-Workspaces/mnemon`, so apply copied 392 memory files back into the source machine tree (nothing landed locally, and another drive could get polluted).
2. **The workspace registry is no longer overwritten by plugin data** (root cause of issue #11). The `storages` slot carried DSH's own `workspace.json`; it travelled through the repo and apply restored it as a plain file, overwriting the ID-merged registry — machine B ended up byte-identical to A, with A's `G:\DSH-Workspaces` paths and A's 1595 archived ids. `workspace.json` / `workspace-archives*.json` / `session_projcache` in `storages` are now excluded from the repo, and the locally merged registry is protected during restore (new toggle `pluginData.storagesRegistryExclude`, on by default).
3. **Out-of-root memory landing is corrected or refused.** If the resolved mnemon target falls outside local roots, the manifest landing wins and `cordis.patch.yml` is rewritten; if it still falls outside, the slot is skipped with an `out-of-root` notice (`landing.refuseOutOfRoot`, on by default).
4. **Landing preflight** (`landing.requireConfirmedRoots`, on by default): unconfigured or derived-only local roots stop the pull with the consequences spelled out (exit 2, nothing written); pass `-AcceptDefaults` or enable `landing.acceptDefaults` once you have verified the path. New `-WhatIfLanding` prints the landing table without writing; results go to `sync-landing-report.json`.
5. **Consistency gate relaxed:** short sessions whose first frame carries body lines but still starts with a valid header (167 of 1921) are warnings instead of hard failures — they used to block the push with "not committed / not pushed".
6. **Capture robustness:** a workspace file deleted or quarantined after enumeration is skipped with a notice instead of aborting the whole run.
7. **Long-path residue:** when a normal delete of `.bundle-expand-*` fails, it retries through the `\\?\` prefix and clears the ledger entry on success.

Isolated verification (`G:\_lab-t6`): with a derived-only root, apply exits 2 and the registry hash is unchanged with no mnemon written; after confirming, 20 memory files land in `B\ws\mnemon` (not the source `G:\DSH-Workspaces\mnemon`) while the registry keeps the local merge result; `-WhatIfLanding` prints without writing; a manifest referencing unconfigured `{{ROOT:unknown}}` exits 2; capture skips the storages registry and emits a 10-slot landing manifest; the gate downgrades "first frame carries body" sessions from error to warning (test.5 still fails the same file). **Not listed in the plugin market**; stable stays 0.5.6.

### 0.5.6-test.5 (Beta) — root cause of sessions hidden by sync

Symptom: every workspace was listed in the sidebar, but not a single session appeared under any of them. Forensics: nothing was lost — the registry's `storages\workspace.json` carried **1595** entries in `global.archivedSessionIds` while only 1195 sessions are registered locally, and **1168 of them (97.8%)** were in that set. DSH files all of those under "Archived", which empties the sidebar. Session data was intact (1910 session directories under `sessions`, sampled first frames carry the exact workspace cwd) and the workspace-level archive channel was empty.

Root cause: `archivedSessionIds` is a **per-machine UI preference** ("I hid/archived this session here"), but since 0.4.41 it was merged repo-authoritative like ordinary data — so one machine's archive list floods every other machine on the next pull and keeps growing. This version fixes it:

1. **Hidden state no longer syncs by default** (new toggle `workspace.syncHiddenState`, off by default). While off, pull ignores the repo's hidden set completely and keeps local hidden state as-is (mnemon/subagent background sessions are still auto-hidden), and push only writes the deterministic background-session hide set — personal hide preferences stay on the machine.
2. **Guarded even when enabled.** Turning the toggle on restores the old semantics, now with `workspace.hiddenFloodPercent` (default 60%): if the repo's hidden set would push the hidden share of this machine's registered sessions above the threshold and at least 10 points above the local baseline, it is treated as a flooded historical set, skipped wholesale for that pull, and recorded as a `hidden-flood` notice.
3. **Orphan hidden ids dropped** (`workspace.pruneOrphanHidden`, on by default): hidden ids that no workspace registers are removed on landing, so the archive counter stops inflating.

Isolated fixture (12 sessions, the repo marks all 12 hidden): with defaults all 12 stay **visible** and 0 hidden; with sync on plus a full flood set the guard fires and 0 stay hidden; with sync on plus a single hidden id that one id syncs normally; with sync off `capture` writes 0 hidden ids into the repo. All three new toggles are **per-machine** (they do not travel with sync). **Not listed in the plugin market**; stable stays 0.5.6.

### 0.5.6-test.4 (Beta) — full push/pull test pass

This release was driven by a full-sync test (fake machine A → empty repo → brand-new empty machine B, 11 data groups compared item by item). The main data path passed; this version fixes two defects that either write to the wrong place or mislead the user:

1. **Extra paths no longer copy the source machine's absolute path.** `apply.ps1` used to take `src` straight out of the repo's `extra\manifest.json` (an absolute `D:\...` path from the source machine) as the destination. After switching machines that means: a missing drive fails outright, an existing drive writes into an unrelated directory, and a locally configured path with the same id gets overwritten by the repo value. The pull side now resolves by **id against the local `config-sync-extra.json`**; when the local machine has no such id, it only proceeds if that path really exists here, otherwise it **skips and records an unsynced entry** (`outside-roots`) telling the user to add a local directory with the same id and pull again. Log lines now state where the path came from (`本机配置` / `仓库路径（本机已存在）`).
2. **A clean repo no longer produces 25 phantom plugin-missing notices.** The hardcoded legacy directory list in `apply.ps1` (`dsh-config-sync-plugin-0.3.56` … `0.3.81`) expanded unconditionally whenever `localPluginMap` was empty; on a fresh machine with an empty repo this produced 27 `plugin-missing` notices when only 3 plugins were genuinely missing. The fallback now only runs when there is real evidence: the name appeared under the repo's `local-plugins\`, or the directory actually exists under this machine's `AppRoot`. The hit count is reported in the log.
3. **Regression run:** with the same full fixture (profile / prompt / skills / presets / storages-record / settings / mcp-connectors / plugin-data / extra / workspace / conversations), `plugin-missing` dropped from 27 to 3 and all three point at real plugins; an extra path without a local id no longer lands anywhere and the notice is visible; once the id is configured it restores into the local path. **Not listed in the plugin market**; stable stays 0.5.6.

### 0.5.6-test.3 (Beta) — sync-completeness pass

A strict isolated review (fake machine A → fake repo → fake machine B, real runs both ways) proved the main data path is intact, then found three gaps that look like "content went missing after switching machines". All three are closed:

1. **Default-workspace files finally sync.** `capture.ps1` used to derive the slot from the workspace **title** (the Chinese UI says 默认工作区, the English UI says `default-workspace`) while `apply.ps1` only recognised `slot=default-workspace`, so the two never matched and default-workspace files never reached the cloud — this machine had **53 files / 3.6MB** that never synced, leaving the default workspace empty on another machine. Both sides now use the **cross-machine stable slot** `default-workspace` (the same rule as the `--default-workspace--` session folder) and the pull side restores into the local machine's **own** default workspace; `limits.defaultWorkspaceFiles` now defaults to **on** (turn it off to sync sessions only).
2. **Empty directories sync too.** Moving files only made every file-less directory vanish (tool output targets, placeholders, structural parents). `capture.ps1` now records them in `workspace\workspace-dirs.json` (the same ignore rules applied per **directory segment**, so `.git` / `node_modules` / `logs` never land there) and `apply.ps1` recreates them; new toggle `limits.emptyDirs`, on by default.
3. **Self-tests follow the new behaviour.** The e2e P3 case changed from "default workspace must be skipped" to "must land and report nothing missing", plus three new assertions (stable slot, empty-dir record/rebuild, both new defaults); the route-count assertion that had been red since 0.5.6-test.2 is fixed as well (`session-align` makes 22 routes, the assertion still expected 21).

Isolated results: three default-workspace files byte-identical both ways, two empty directories recreated on the target, `capture` and `apply` each re-run with **zero changes** (idempotent), target-local files and sessions preserved, and the 105MB over-cap file still listed in the unsynced notices. **Not listed in the plugin market**; stable stays 0.5.6.

### 0.5.6-test.2 (Beta) — sessions heal themselves

Once the data root or a workspace moves (an over-the-top upgrade wipes and recreates the data root, workspaces are migrated to `G:\DSH-Workspaces`, or you switch drives/machines), the folders under `sessions\` still carry the **old** path encoding and the session headers still carry the old `cwd`. The UI then shows "the workspace is there but empty" and "my history is gone", and sync treats those folders as orphans (`sessions.syncOrphanDirs` is off by default). Previously this needed a human to rename folders and hand-build a spec file; this release makes it an automatic part of the plugin:

1. **Folder realignment** — 20s after boot the plugin derives the canonical folder name for every workspace from the registry and renames any folder whose *contents* belong to a workspace but whose *name* does not. If the target already exists the sessions are merged one by one; when the same session exists on both sides the target copy wins and the source copy is moved to `sessions\_conflicts\<old-folder>\` for the record (**no session data is ever deleted**).
2. **Header cwd repair** — reuses `runtime\tools\fix-session-cwd.mjs` to rewrite the `cwd` in the first frame of each session log plus `identity.cwd` in the projection cache. Only the first frame is rewritten; body frames are never touched (multi-frame zstd is not recompressed, so files neither bloat nor lose frames).
3. **Safety rails** — only folders that can be attributed through the registry `sessionIds` are touched; anything unrecognised (the two `dsh-im` folders, for instance) is left alone and reported; when running inside a live DSH `minAgeMs=120s` keeps it away from sessions being appended to; the whole pass is idempotent and never throws.
4. **Optional and inspectable** — set `sessionSelfHeal: false` in `<DshHome>\config-sync.json` to turn it off; `GET/POST /config-sync/session-align` (`plan` dry-run, `run` execute, `toggle`) reports go to `<DshHome>\session-align-report.json` and `logs\session-align.log`.

Measured on a real machine: **1741** session headers and **189** projection caches repaired in one pass, 0 failures; synthetic self-test 11/11 (rename, merge-conflict quarantine, body frames intact, idempotent re-run).

### 0.5.6 — fix for issue #11

The 0.5.1 package declared version `0.5.01` (leading zero, not valid SemVer). npm normalizes that to `0.5.1`, so once installed DSH compares `name@version`, finds a mismatch, rejects the install as `unexpected-package` and rolls back — users could never upgrade. 0.5.6 is **byte-identical to 0.5.1** (per-file SHA256; only the `version` field in `package.json` differs) and declares a valid SemVer. 0.5.1 is deprecated on npm; upgrade straight to 0.5.6, no uninstall needed. `tools\pack-plugin.ps1` now aborts packaging when any version segment carries a leading zero. This release carries no data-root, session-folder or workspace-migration changes — those stay on the 0.5.6-test.x line.

### 0.5.6-test.1 (Beta)

Beta line: only the version string changed (from the invalid `0.5.03-test.4` to `0.5.6-test.1`); the code is identical to 0.5.03-test.4. Published as a GitHub prerelease and on npm dist-tag `test` (`npm i dsh-config-sync-plugin@test`); not listed in the plugin market. It fixes the 0.5.02 sync defects under DSH 4.x (registry v3): session folders are renamed after the target machine path, same-path dedupe and the landing self-check really read v3 paths, the data root is no longer hijacked by a single workspace's parent folder, fresh machines build a v3 registry from the client version, and migration renames the old folder aside before creating the link.

### 0.5.03-test.4 additions (previous round)

**Packaging whitelist tightened: historical backups and test leftovers no longer ship.** Earlier tgz/npm packages carried `runtime\_bak-0462*.ps1`, `runtime\Docs\...\mine.txt`, empty `runtime\{appD,dsh-home,ws}` trees and `tools\_verify_ps1.cjs` - files left over from test runs with no use on a user machine. `tools\pack-plugin.ps1` now excludes by both file name and relative path, prunes directories left empty, and self-checks the archive after packing (any hit aborts the release). Entries drop from 92 to 60 and the package from 916661 to 841782 bytes, **with no functional code changed**.

### 0.5.03-test.3 additions

1. **Pull data root can no longer be hijacked by a parameter default**: `apply.ps1` used to default `-WorkspaceHome` to `%USERPROFILE%\Documents\deepseek-harness`. That default was fed into data-root resolution as if the caller had chosen it (ranked above "parent folder of local workspaces"), while the panel never passes the flag — so any machine whose workspaces live elsewhere had every pulled workspace recreated under Documents, and the guessed path was written back to `roots.json`. Now only an explicitly passed value counts, and the DSH default location is used (without persisting it) only when every candidate fails.
2. **Orphan session dirs are no longer synced by default** (toggle `sessions.syncOrphanDirs`, default off): dirs that match no registered workspace (their names are the source machine's path encoding) are neither captured nor restored, so the repo and every machine's `sessions` no longer fill up with dirs nothing can resolve. Turn the toggle on to restore the old behavior.
3. **Toggle docs regenerated**: `docs/TOGGLES.md` / `docs/TOGGLES.en.md` (12 groups, 83 entries).

### 0.5.03-test.2 Beta (registry v3 fixes: session folder naming, same-path dedupe, data-root order, fresh-machine schema, migration junction)

**The failure it fixes**: an in-place DSH upgrade replaces the whole install folder, wiping any workspace stored inside it together with its sessions. 0.5.01 and earlier could not even see those paths on a v3 registry, and did not flag "data lives inside the install folder" at all.

- **Registry v3 support**: DSH 4.x moved the path from `workspaces[id].path` to `tables.environments[envId].resources[{kind:'dir',path}]`. `capture` no longer reads an empty string (which used to collapse every workspace into one), `apply` writes each schema natively (never both), and `index.js` gained `workspacePathOfEntry` / `workspaceEntriesOfRegistry` so pending counts, bundle candidates and session ownership all read paths the same way.
- **Configurable data root `<DATA_ROOT>`**: defaults to `parent of the install folder\DSH-Workspaces`, editable in the panel. Rejected: inside the install folder, inside `.dsh`, or a drive root. Resolution order: panel value → most common parent of local workspaces (keeps existing layouts) → derived default → `%LOCALAPPDATA%` fallback.
- **Memory folder follows config**: mnemon `dataDir` is no longer hard-coded to `<APP_ROOT>\mnemon` (`MNEMON_DATA_DIR` → local `cordis.patch.yml` → default), and after a pull the config is realigned to the real local folder so mixed versions never read an empty memory.
- **New "Workspace storage" card**: per-workspace path, risk tag (inside install dir / in data root / outside / missing), file count and size; tick and "Move to data root" copies, verifies file count and bytes, re-points the registry and leaves a junction behind — **sources are never deleted**, and a second confirmation is required. The default workspace has its own choice (keep local / unify into the data root), plus a "Compatibility" fold-out with six switches (v3 adapter, panel data root, memory realign, link healing, prefer local path, atomic writes), all on by default.
- **Path decision table before landing**: existing local folder wins (warning if it differs from the repo; the default workspace always takes this branch, fixing OneDrive-redirected ghost folders); otherwise the repo path; empty or trailing-slash-only repo paths become `<data root>\<slot>` with a warning (no more collapsing into one folder); two workspaces landing on the same folder move the second one to `<data root>\<slot>`.
- **Robustness**: registry writes are atomic; a single failing file records a notice and continues instead of aborting the pull; a corrupt registry is renamed `.broken-<ts>` and rebuilt from the repo; saving local paths no longer drops unknown keys (it used to wipe the data root and compat switches).

### 0.5.01 Stable release (promotes 0.4.107–0.4.111 test fixes)

- Consolidates all fixes from five isolated test/audit rounds: binary fidelity (5171/5171 runtime files byte-identical), runtime capture completion, landing verification and Defender post-delete recheck, AppRoot guard, restore crash fixes, capture Defender degradation, .bundle-expand-* residual governance, remoteUrl redaction, .sh LF normalization, and timing-drift reporting.
- Published as a stable release (`prerelease: false`); see the 0.4.111 / 0.4.110 / 0.4.109 / 0.4.108 / 0.4.107 sections below for details.

### 0.4.111 Isolated functional audit fixes (AppRoot guard / restore / capture / residuals)

- **P0-1 AppRoot guard**: invalid explicit `-AppRoot` / `$env:DSH_APP_ROOT` stops by default; `-AllowAppRootFallback` is required to accept auto-location. `Test-AppRootDir` returns `$false` for missing drives.
- **P1-1/P1-2 restore**: `-FromCommit` exports a byte-faithful commit snapshot and reuses the backup-point path with guaranteed `finally` cleanup; write-verify uses `ArrayList` + token normalization and exits 3 when only verification differs.
- **P1-3 capture Defender degradation**: reuses `Test-BundleDefenderBlock`, degrades only Defender blocks into `sync-notices.json`, and summarizes skipped files at push end.
- **P2-1/P2-3 residuals and exclusion guidance**: `.bundle-expand-*` cleanup failures write `bundle-expand-residuals.json` and a notice; startup cleans historical residuals and workspace traversal excludes them; pull end prints a minimal Defender exclusion directory set and a suggested `Add-MpPreference -ExclusionPath` command (never executes it).
- **P3-3/P3-4/P3-5**: `remoteUrl` userinfo redacted before repo write; `.sh` repo copies normalized to LF; externally modified files during verification reported as `externalModified`. Installed `version.json` aligns with `package.json` at 0.4.111.

### 0.4.110 Retest fixes for 0.4.109 (landing recheck / runtime subtree whitelist / deferred recheck)

- **P0 landing recheck loop variable**: `apply.ps1` section 6.5 replaces `$_` with `$sk` (empty `$_.Rel` previously dropped every Defender path); adds `Resolve-BundleApplySkipFile` to normalize `TargetFile` / `Target + Rel` and asserts non-empty paths before counting.
- **P1 separate Defender missing count**: `pull-landing-check.json` adds top-level `defenderIssues` and `verify.defenderMissing`; `checked` / `skipped` are corrected from the same recheck, so real content/structure `issues` and `verify.missing` are no longer polluted by Defender blocks.
- **P2 runtime whitelist `**` subtree pruning**: `Test-SyncRuntimeWhitelistHit` allows prefix subtrees for `prefixOnly` and directory segments, fixing `python Lib` / `pnpm dist` / `include` being pruned at ancestor directories; 16 patterns with `$SyncRuntimeWhitelistDeny` still blocking `*.pyc`/`.env`/`*.pem`/credentials/`__pycache__`. The 38 minimal fixtures now capture 38/38 (was 33).
- **P3 deferred recheck and command**: 8s deferred `BundleApplyLanded` recheck after content verification catches async Defender deletes, tagging `post-verify-recheck` / `defender-post-delete` / `Stage='post-delete'`; new `defender-recheck.json` records `lastConfirmedAt`, `deferredDetected`, and a ready-to-run `recheckCommand`.

### 0.4.109 Isolated-test findings, complete fix (binary fidelity / runtime capture / landing scope)

- **P0 binary capture corruption**: 12 strict `UTF8Encoding($false,$true)` probes; two `CopyTrackedTokens` `if ($bin)` branches moved after NUL and strict UTF-8 probes (dead-store fix); whitelist extended with `.lib/.emf/.ppm` and extensionless files; `BundleCodecVersion = '0.4.109-binary-faithful'` invalidates stale caches. Four real samples match SHA256 byte-for-byte with zero `EF BF BD`.
- **P1 Defender post-delete recheck**: `BundleApplyLanded` tracks landed files; existence recheck distinguishes `PresentAtCheck` / `StillMissing` / `defender-post-delete`; only `StillMissing` counts as an issue.
- **P2 runtime capture completion**: 12 exact `dsh-runtimes` whitelist patterns with ancestor-pruning allowance for `node_modules` / `.bin` / `*.libs` / `DLLs`; high-confidence secret regex removes false positives; `bundle.hardMB` default 94; primary-runtime bootstrap check. The 38 minimal files (133.83 MiB raw / 48.77 MiB gzip) pass capture -> pack -> apply -> hash verification.
- **P3 landing scope and authoritative guard**: `default-workspace` content gate, `issuesOmitted` overflow, single-source artifact export; `Get-SessionLogGuardPath` and `apply.ps1` prefer the in-package 20699B authoritative guard over legacy `runtime/tools` residue (`frame0HasBody` auth).

### 0.4.108 Pull-retest defect fixes (session duplication / binary cache / Defender / landing check)

- **Session event duplication**: single-header-line frame0 invariant (`frame0HasBody`) plus duplicate seq detection; guard fast path never trusts polluted frame0; `sync-consistency-gate.mjs` rejects polluted logs; new `tools/repair-session-frame0.mjs` (dry-run by default, `--apply` atomically rebuilds with out-of-repo backups) turns a real 250-row / 644756B polluted sample into 125 rows / 434116B and is idempotent.
- **Bundle codec invalidation + byte-faithful hash**: `codecVersion = '0.4.108-binary-faithful'` invalidates all old slots; binaries are hashed by raw bytes rather than permissive UTF8 / CRLF normalization; size+mtime cache is keyed by codecVersion, fixing reuse of 12/18 corrupted cached tgz.
- **Defender degradation moved down**: `Copy-FileSafe` / `CopyMerge` degrade and record single-file blocks; three `apply.ps1` call sites converge and export `defender-skipped.json`; backup roles do not add gate entries; non-Defender errors still throw.
- **Stricter landing verification**: sampled byte comparison for `plugin-data` / `extra` (`byteSampled` / `byteDiff`) and semantic/sampled conversation checks; binary whitelist extended with `.pyd/.msg/.enc/.tcl/.pyi/.h/.py`.
- **Runtime exclusion policy**: `dsh-runtimes` exe/dll/pyc/node_modules (~146.1MB) stays intentionally excluded (Gitee 100MB single-file / 1GB repo quota); on a fresh machine run the runtime self-check / reinstall (Settings -> Config Sync -> Runtime Diagnostics, or `runtime\restore.ps1`) to restore `node.exe`, Python `*.pyd`, and dependency caches; confirm `plugin-data:dsh-runtimes` codecVersion is `0.4.108-binary-faithful`.


[中文](README.md) | English

**Current version: 0.5.01 (Stable)** · Package name `dsh-config-sync-plugin` (the npm package `dsh-config-sync` is a different, unrelated project)

> ✅ 0.5.01 is a **stable release**; promoted from the 0.4.107–0.4.111 test rounds.

![panel](docs/panel-1.png)

## In one sentence

It syncs your local **conversations, skills, plugin settings, and workspace visibility** across machines through a **local Git repo → cloud Git repo**. What you do in the panel is a *health check and a queue*; the actual disk writes, pushes, and restores run after the client exits, driven by `runtime\post-exit.ps1`.

There are two entry points: a full panel behind one line in the left sidebar, and a one-line summary under **Settings → General**. Panel copy follows the client language (`zh-*` shows Chinese, everything else shows English); there is no in-panel language switch.

## What problem it solves

- **Scattered settings**: skills, `AGENTS.md`, plugin config, memory, workspace registry, and conversations live across `~\.dsh` and various drives. Switching machines used to mean copying each one by hand.
- **Absolute paths don't travel**: one machine has `D:\DeepSeekHarness`, another has no D drive. The plugin stores roots as placeholders (`{{APP_ROOT}}` / `{{DSH_HOME}}` / `{{WORKSPACE_HOME}}` / `{{ROOT:<key>}}`) and expands them to the local path on landing.
- **Blind overwrites lose work**: copying files directly clobbers the other machine's new sessions and plugins. This plugin uses a Git repo as a middle ground, with state checks, a conflict list, and snapshot rollback.
- **Files are locked while DSH runs**: `cordis.patch.yml` is held by the running app. `capture` sees a half-written file, and `apply` gets overwritten again when DSH exits. So every sync action runs **after the client has fully exited**.

## Quick start

### Install

| Method | Command / entry | Notes |
|---|---|---|
| npm | `npm i dsh-config-sync-plugin` | Or add `"dsh-config-sync-plugin": "^0.4.42"` to your profile's `package.json` and run `pnpm i` |
| Plugin market | Client → Plugins → Discover, search "配置同步" | Uses the git commit registered in the repo-root `market-index.json` |
| Offline tgz | `releases\dsh-config-sync-plugin-<ver>.tgz` | GitHub Release asset, for air-gapped machines; the panel's "download update" pulls the same artifact |

After install the plugin lives at `<client root>\dsh-config-sync-plugin-<ver>`. Leave `appRoot` empty and the client root is inferred from the plugin's own location — no need to type it in.

### Prepare a cloud repo

Create an **empty** repo on Gitee, GitHub, GitLab, or a self-hosted Gitea/Forgejo. The plugin doesn't care which platform: it only validates the address format and hands `fetch` / `push` / `pull` / `ls-remote` to git. Supported forms:

- `git@host:owner/repo.git`
- `ssh://git@host:port/owner/repo.git`
- `https://host/owner/repo.git`

Enter the **path** of your SSH private key in the panel (leave it blank to let `.ssh\config` handle it). HTTPS uses Git Credential Manager; the plugin never stores your password. The remote URL is read from `git remote get-url origin` first, falling back to the settings file.

### First machine (source, A): initial push

1. Install the plugin and open the **Config Sync** panel.
2. Under **Sync target**, fill in the **local repo** (an empty dir or existing repo) and the **cloud repo** address.
3. Click **Initialize push** (that's what the button is called when both sides are empty).

It then runs: `git init` → add/fix `origin` → copy the plugin runtime's **6 executables** (`apply.ps1` / `capture.ps1` / `sync.ps1` / `restore.ps1` / `post-exit.ps1` / `dsh-sync-common.ps1`) and `tools\fix-session-cwd.mjs` into the repo root → write `profile\host-contract.json` (this machine's client version) → `capture` the settings → commit → `push -u origin main`.

Actual output of a first push in an isolated run (15 files, commit `3fa3780`):

```
apply.ps1  capture.ps1  dsh-sync-common.ps1  post-exit.ps1  restore.ps1  sync.ps1  tools/fix-session-cwd.mjs
profile/package.json  profile/cordis.patch.yml  profile/host-contract.json
settings/dsh-workspaces.json
workspace/workspace-registry.json  workspace/default-workspace/notes.md
conversations/session-index.json   conversations/session_projcache/s1.json
```

Command-line equivalent (the exact command used in that isolated run):

```powershell
pwsh -File runtime\sync.ps1 push `
  -RepoRoot <repo dir> -DshHome <~\.dsh> -AppRoot <client root> `
  -WorkspaceHome <workspace root> -ProfileName desktop -SkipInstall -Force
```

`-SkipInstall` skips `pnpm install` (required in isolated/offline runs); `-Force` bypasses the "DSH is running" guard. **On a real machine, exit the client completely first — don't use `-Force`.**

### Second machine (target, B): first pull

1. Install the **same version** of the DSH client, start it once (just to generate `profiles\desktop`, then close it).
2. Install the same plugin version, fill in the **local repo** (an empty dir is fine) and the same cloud address.
3. Click **Pull**. The panel first lists "N commits ahead / N uncommitted changes" locally and asks for confirmation, because it will overwrite local config with the repo version.
4. Once it's up, check three things: workspace list is present, opening an old conversation lands in the original workspace, plugin dependencies are complete.

Command-line equivalent:

```powershell
pwsh -File runtime\sync.ps1 pull `
  -RepoRoot <repo dir> -DshHome <~\.dsh> -AppRoot <client root> `
  -WorkspaceHome <workspace root> -ProfileName desktop -SkipInstall -Force
```

A successful first pull looks like:

```
[OK] Host version matches (app = 0.2.2)
[OK] Restored workspace "default-workspace" -> <B>\app\workspace\SquadLink (1 file, byte-identical)
[OK] Workspace registry merged by ID -> <B>\home\storages\workspace.json (1 workspace)
[OK] Session projcache cwd realigned to local paths: fixed 1
[OK] Session data fully restored: wrote/updated 1 file, backed up 1
[OK] All 0 plugin dependencies are in place
```

### Prerequisites

| Item | Requirement | What happens if it's missing |
|---|---|---|
| Client version | From 0.4.10 the versions **don't have to match**: a mismatch is a warning, not a pull blocker (experimental bundles are still stripped) | Panel/log shows "version mismatch"; config still syncs |
| Target machine's `.dsh` | Client must have started at least once so `profiles\<profile>` exists | `[X] Target profile does not exist (DSH never installed here?)` → pull aborts |
| Node / Electron runtime | Bundled with the client (`<AppRoot>\node.exe` or `DeepSeek Harness.exe`) | `No usable built-in runtime on this machine`; conversation cwd can't be rewritten, so **the conversation list will be empty** |
| Repo skeleton | Written automatically by the source machine's first push | Only `settings\` but no `apply.ps1` → target can't run; re-initialize with a fresh push |
| git | Installed on both ends (`git.exe` on PATH or a common location) | `git.exe not found` |

### Five traps when starting from scratch

| Symptom | Cause | Fix |
|---|---|---|
| `The -AppRoot in the arguments doesn't match; auto-switched to: D:\DeepSeekHarness` | `Resolve-DshAppRoot` only accepts a dir containing `resources\app.asar` or `resources\app\package.json` | Pass `-AppRoot` explicitly and make sure that dir has one of those two |
| `[X] Stopped (no fetch, no commit)` | `DeepSeek Harness.exe` was detected running; a half-written `cordis.patch.yml` would be captured | Exit fully (including the tray) and rerun, or add `-Force` |
| `Target profile does not exist` | The new machine's `.dsh` hasn't been initialized by the client yet | Install the client and start it once |
| `No usable built-in runtime on this machine` | No node.exe / client binary under `<AppRoot>` | Install the full client; otherwise cwd isn't rewritten and conversations stay empty |
| Workspace data arrived, but custom keys in `~\.dsh\settings.json` didn't sync | Plugin config is **allow-listed** (13 individual files), not a wholesale copy of `settings.json` | Confirm the setting you need is on the allowlist (see "Plugin config comes along") |

## Core concept: local / repo / cloud

Keep three "places" straight:

| Place | What it is | Who writes it |
|---|---|---|
| **Local** | `~\.dsh`, `profile\node_modules`, workspace dirs, conversation dirs | DSH itself; `capture.ps1` only reads and writes a normalized copy into the repo |
| **Repo** | The local Git working dir you pick, holding the 6 executables and the synced content | `sync.ps1 push` / `pull`; don't edit the executables by hand |
| **Cloud** | Your Gitee / GitHub / self-hosted remote | Written by `git push`; `pull` probes it first |

One sync is a full chain: **panel health check → queue → DSH exits normally → `post-exit.ps1` starts a visible progress window → `sync.ps1` runs capture/apply/push/pull → client restarts**. Push, pull, and restore all use this path.

### Repo state (what "Sync target" shows)

A repo is recognized when the dir has both `apply.ps1` and `profile\package.json` (`sync.ps1` too, before it can push/pull).

| `repo.phase` | Meaning | What's allowed |
|---|---|---|
| `ok` | A real repo | Push and pull |
| `empty` | Empty dir, awaiting first pull | **Pull only**; push is greyed out, and host `auto(push-now)` always returns 400 |
| `missing` | Dir doesn't exist | Create it or change the path |
| `unusable` | Has files but doesn't look like a repo | Pick another empty dir and initialize |

`status` also exposes `repo.remoteHeads` / `repo.remoteEmpty` / `repo.mode` (`ok|await-pull|await-init`). Whether the cloud has content is decided by `git ls-remote --heads` plus one temporary bare `fetch --depth 1 --filter=blob:none` + `ls-tree -r` to **count files** (15-second timeout): if the probe fails (offline/auth failure), fall back to pull-only; `remoteFiles===0` counts as "both sides empty" and is overwritten with `--force-with-lease` (the tree is empty, so nothing is lost).

Settings live in `~\.dsh\dsh-config-sync.json`, **local only, never synced**. Addresses must be `git@host:path` / `ssh://` / `https://`; a private-key path must exist; a git failure rolls back the settings file.

### When things actually run (post-exit)

The plugin **doesn't touch config while DSH is running** — it only queues actions. Files like `cordis.patch.yml` are held by the app; writing while it's live corrupts them.

- Push/pull is handled by `runtime\post-exit.ps1`: the plugin first starts `-Phase wait` (**hidden**) to watch for exit, then uses a visible window `-Phase run` titled "DSH Config Sync · Pull/Push". **Nothing pops up while the action is queued.**
- "Auto pull on start" does a read-only `git fetch` compare 8 seconds after launch; if behind, a system dialog asks you to confirm. Yes → the whole client family exits → a visible window runs the pull → the client restarts when done.
- "Auto push on exit" queues when any of these is true: local commits ahead, uncommitted changes, or local data newer than the last sync (new sessions, etc.). It rechecks every 2 minutes and also when you click × to close.
- Clicking × is detected by a **backend window watcher** (samples visible windows every 250ms, four consecutive zero samples after having seen one), not browser beacons; frontend beacons and the 2-minute precheck remain as backups.
- Only one sync runs at a time: `~\.dsh\auto-sync.lock` records the pid. Exit uses `taskkill /IM "DeepSeek Harness.exe"`, then `/F` after 3.5 seconds if needed. Before restart it clears inherited `ELECTRON_RUN_AS_NODE` / `ELECTRON_NO_ATTACH_CONSOLE` / `NODE_OPTIONS` / `NODE_PATH`, otherwise the client "starts then quits".
- A failed pull rolls back: `git reset --hard` to the original commit, then `restore.ps1` against the `backups\config-<timestamp>` made just before apply.
- The progress window **stays open** when done, showing "sync completed / log path"; it closes only on a key press or ×. By then the client has already been relaunched through `explorer.exe`, with no parent/child link to the window.
- Exit codes: `0` done, `2` wait timed out, `3` missing `sync.ps1`, `4` restart failed, `5` sync failed (pull attempted rollback).
- `sync.ps1` / `restore.ps1` accept `-Yes` to skip confirmation (used by the automatic post-exit path).

The last automatic sync result is written to `~\.dsh\auto-sync-result.json`; if it's within 15 minutes, starting the client shows a 5-second toast (success/failure + reason + log path). A given result is announced once (`announceLastResult`).

### Placeholders and path confirmation

Config with absolute paths can't be moved verbatim:

| Placeholder | Meaning |
|---|---|
| `{{APP_ROOT}}` | Client install dir (the level containing `DeepSeekHarness`) |
| `{{DSH_HOME}}` | The `.dsh` dir (usually `%USERPROFILE%\.dsh`) |
| `{{WORKSPACE_HOME}}` | Workspace root |
| `{{ROOT:<key>}}` | A user-defined root (ComfyUI models, proxy paths, etc.), key defined in the panel |

`capture.ps1` normalizes **before** writing to the repo (it recognizes all four spellings of the same path — native backslashes, JSON double-backslashes, forward slashes, JSON-escaped slashes — longest root first; the repo always uses forward slashes), and `apply.ps1` expands **before** landing. Text gets placeholder replacement; `.db` / `.node` / `.exe` / images and other binaries are kept byte-for-byte.

The first sync drops probed values into `~\.dsh\config-sync-roots.json` (private, not synced). If a machine lacks a root, `apply.ps1` **skips that file**, records it in `config-sync-pending-paths.json`, and the **Local paths** card lists it for confirmation. Fill it in, save, pull once more. **Better to skip a file than write a literal `{{ROOT:xxx}}` into config.**

There's also a pre-pull check: laying down config is a whole-file `WriteAllText` overwrite, so changing a path without pushing and then pulling would silently revert it. The plugin normalizes local files (roots → placeholders, CRLF → LF, three timestamps in `our-free-model.json` set to 0) and compares them with the repo version; differences go to `~\.dsh\config-sync-overwrite.json`, and the panel shows what was overwritten and where the backup is. To keep local changes: **push first, then pull**.

## Panel, section by section

Top to bottom:

### Overview

The title line reads "Local [Consistent / Pending push / Pending pull / Issue]   Cloud [Consistent / Diverged / Pending pull]". The local badge checks config completeness, missing dependencies, and uncommitted/unpushed changes; the cloud badge is fully automatic (one check when you open the panel, then every 2 minutes) with no manual button. The top-right corner holds an all-in-one toolbar: four icon buttons (Local paths / Recheck / Advanced toggles / Plugin update), plus the Auto pull / Auto push sliders and the Pull / Push / Cancel buttons.

The metadata line is `app version / Electron version · branch @ short HEAD`. The metrics strip shows local/contract, bundle, dependencies, backup snapshots, and last sync (with `(+N)` meaning N more files written since). A **To-do** list appears only when there's something to do, grouped by the same sync scopes, expandable to specific conversation or file names.

**"Pending push" isn't just git**: even with a clean `git status`, new sessions may still sit in `~\.dsh` un-captured. `status` compares mtimes across `sessions`, `skills`, `.agent-presets`, `mnemon`, profile files, and workspace dirs against the last sync (cap: 20,000 files / 1.5 seconds). "Pending pull" simply means the local repo is still an empty dir — not an error, just an orange badge saying "pull will bring the cloud into here".

### Sync conflicts

When a pull is blocked by a local file (same path, different content on both sides), git would normally abort the whole batch. The plugin does **not** reset:

1. `sync.ps1 pull` fetches, checks fast-forwardability, computes the intersection; on a hit it backs up both sides of each file, writes `~\.dsh\sync-conflicts.json`, then `exit 6` — repo, config, and HEAD untouched.
2. Backups go to `~\.dsh\backups\conflict-<time>-拉取冲突-Pull-conflict\`, split into `Local\<path>` and `Cloud\<path>` (byte-exact, binaries untouched), with a note and a manifest.
3. After restart the **Sync conflicts** card shows one row per file; click a row to expand both sides, choose **Use local** or **Use cloud** per file, **All local / All cloud** at the bottom, plus a per-item restore from backup.
4. After choosing, click **Pull now**: both copies are moved aside to let git fast-forward, then "use local" files are written back from backup as a fresh local change that the next push carries.

Granularity is per-item side selection and per-item restore only — no preview editing or manual merge. Endpoints: `GET/POST /config-sync/conflict`.

### Local paths

This whole block is **hidden by default**; the only way in is the **Local paths** folder icon in the all-in-one toolbar at the top right of the header (turns orange when paths await confirmation or the last pull overwrote local config). Read-only until you click **Edit**; while editing you can **Use probed values**, delete a custom dir, or add one (key names allow letters, digits, `_ . -`). Saved values take top priority — a typo doesn't "fail to apply", it really expands to a dead path.

### Sync target

Set the local repo path and cloud address (including SSH key path). Read-only first, click **Edit** to unlock, then **Save**. An empty dir isn't treated as "broken repo": it's just waiting for its first pull. Before anything is configured the card stays in edit mode with no **Cancel** button, and push/pull are disabled.

### Automation & plugin update (in the header toolbar)

These are **no longer a page section** — both live in the all-in-one toolbar at the top right of the header:

- **Auto sync**: the "Auto pull" / "Auto push" slider toggles in the toolbar, **both off by default** (see "Core concept" for behavior). The adjacent **Pull** / **Push** buttons share the queue with auto sync; clicking queues the action, which runs after DSH exits. Buttons grey out with a hint when gated (empty dir → push first / empty cloud → pull first); a **Cancel** button appears while queued.
- **Plugin update / version rollback**: the download icon at the far right of the toolbar (with an orange dot when an update is available). Clicking it opens the **Plugin update** dialog, which holds both features below:
- **Plugin update**: shows local version, cloud version, and a status line (green "Up to date"; orange "Update available" / "Downloaded, pending install" / "Installed, pending restart"; red "Check failed"). The manifest `version.json` and packages `releases/dsh-config-sync-plugin-<version>.tgz` live in a public repo; the manifest tries `gh-proxy.com` → `ghfast.top` → GitHub raw in order, and the package tries the source that served the manifest first, then the others, with a 30-second timeout each. Packages download to `~\.dsh\update-staging\` and are verified with sha256; the panel never navigates away. Clicking **Restart & install** exits → backs up the old dir → installs → relaunches, **restarting only once**. If GitHub releases are unreachable it falls back to npm dual sources `registry.npmmirror.com` + `registry.npmjs.org`, still verified against the authoritative sha256. For a private repo, enter a token; it's stored locally only, never synced. Leaving the token blank and saving means "keep the stored token"; there's a separate **Clear stored token**.
- **Version rollback**: go back to a historical npm version. The version list comes from the npm packument (each version carries `dist.tarball` and `dist.integrity` — the only source pairing a version with a verifiable hash), trying mirror then official. Only versions strictly older than the current one and carrying integrity info are listed. `rollback-prepare` only downloads and verifies; `rollback` queues the install for exit, backing up the whole current plugin to `<DshHome>\backups\plugin-<current version>-<timestamp>` and rewriting profile dependencies. See the first FAQ entry.

### Restore backup

Lists snapshots under the backup dir (default `~\.dsh\backups`): name, time (with "3 minutes ago"), plugin count, restorability. The list deliberately **doesn't show size** — each snapshot is a whole profile, and the old code stat'ed every file (92 snapshots / 48k files took 7.7s). Now only the needed fields are read, remote probing is cached for 5 minutes and capped at 2.5s per round, and the frontend status call has a 15-second timeout with 3 retries.

**Restore now** fetches a **difference preview** first (plugins removed, new files moved away, files overwritten, deps to reinstall); only after confirmation does it queue → client exits normally → a visible window runs `restore.ps1 -RollbackToPoint` → result goes to `auto-sync-result.json` → client restarts. A point-in-time restore isn't just copying the snapshot back: files created after the snapshot move to `backups\manual-<timestamp>\rollback\files`; plugins installed later are either just unlinked (junction, without deleting the target) or moved to `rollback\plugins`; every action is recorded in `rollback\rollback-manifest.json` and itself restorable. Current config is saved as `manual-<timestamp>` first.

Backups are categorized by content, each with its own action: config snapshots (`config-*` / `manual-*`) → **Restore now**; plugin backups (`plugin-<ver>-*`) → **Roll back plugin** (backs up the current plugin, then merges the snapshot back layer by layer); session backups (`session-corrupt-*`) → **Restore session** (existing dirs are preserved first); unrecognized types get a **Manual restore** hint. Empty dirs are marked "empty backup" with no button, and only real snapshots under the backup root are accepted (out-of-root, relative paths, quotes, and newlines are rejected).

### Sync content

The bottom **Sync content** card lists the scopes, **all checked by default**; click a row to expand its items, and both scopes and individual items can be unchecked (read-only until you click **Edit**). The MCP connectors row appears only when `storages\mcp_connector.json` exists:

| Scope | Cloud dir | Contents |
|---|---|---|
| Local profile | `profile/` | package.json / lock / cordis etc. (**required, locked on**) |
| MCP connectors | `storages/mcp_connector.json` | MCP connector configuration (real capture and restore) |
| Prompts | `prompt/` | `AGENTS.md`, `prompt-inject.md` |
| Skills | `skills/` | each skill dir |
| Presets | `presets/` | each preset |
| Skill market records | `storages-record/` | two ledger json files |
| Plugin settings | `settings/` | 13 files, individually excludable |
| Memory | `mnemon/` | whole dir |
| Local plugins | `local-plugins/` | each linked plugin |
| Plugin data | `plugin-data/` | one dir per plugin (auto-enumerated, below) |
| Extra paths | `extra/` | absolute paths you added (below) |
| Workspaces | `workspace/` | each registered workspace (**required group, cannot be disabled; single items excludable**) |
| Conversations | `conversations/` | conversations for each workspace (**required group, cannot be disabled; single items excludable**) |

Selections live in `~\.dsh\config-sync-scope.json` (private, not synced; only non-default choices are stored, delete it to restore all-checked). Skipping applies on **both sides**: `capture.ps1` doesn't grab it and `apply.ps1` won't restore it; `-PruneSkills` won't delete an unchecked local skill as redundant either. There's an extra toggle "delete the cloud copy too when unchecked", **off by default**; turning it on makes unchecking really delete the corresponding repo dir, which can't be undone.

**Three scopes are required** — local profile, workspaces, and conversations — locked on: `apply.ps1` treats them as hard prerequisites. If `profile\package.json` or `profile\cordis.patch.yml` is missing from the repo, pull exits with `[X] Repo content is incomplete`; `profile\host-contract.json` only feeds the "local/contract" info strip and a version mismatch no longer blocks pull.

**Since 0.4.61 the meaning of "required" narrowed** (issue #6): required means **the group cannot be disabled**, not "every item inside is also unexcludable".

- `profile` stays a fully locked group and item set (missing either `package.json` or `cordis.patch.yml` makes apply exit).
- `workspace` / `conversations` allow excluding a single workspace. An excluded workspace is **still written into** `workspace\workspace-registry.json` and still takes part in session-ownership merging — only its directory content is not captured or laid down. So when a parent dir like `D:\Code` is registered as a workspace, you can exclude just its payload instead of pushing an entire project tree into the config repo.

### Plugin data & extra paths

Third-party plugins usually write their config and data under `<DshHome>\<plugin>\`.

- **Plugin data (`plugin-data/`)**: auto-enumerates first-level dirs under `<DshHome>`, one slot each, stored as `plugin-data\<slot>\...` plus `plugin-data\manifest.json` (`slots[{id,src,files,bytes}]`). It skips `backups` and `sessions` by default: `sessions` syncs through the dedicated `conversations/` scope, so no raw byte-copy is kept under plugin-data. Other first-level dirs are enumerated by default; adjust them under Advanced switches -> Exclusions -> Plugin-data top-level skip dirs. Each slot scans at most 8 levels / 4,000 files.
- **Extra paths (`extra/`)**: absolute paths you add in the panel, dir or single file, stored as `extra\<id>\...` plus `extra\manifest.json`.
- Text is placeholder-normalized (CRLF → LF too); binaries stay byte-exact; writeback merges per file, backing up overwritten files to `backups\config-<timestamp>\...` first.

The rules file `~\.dsh\config-sync-extra.json` (private) is edited directly by the panel:

| Field | Meaning |
|---|---|
| `pluginData.enabled` | Master switch for plugin data (linked to the "Sync content" row) |
| `pluginData.maxFileBytes` | Per-file cap, **hard ceiling 104857600 (100MB, GitHub's single-file limit)** |
| `pluginData.exclude` | Exclusion list, globs, one per line, **replaced wholesale** |
| `pluginData.skipDirs` | First-level dir names skipped during enumeration, also replaced wholesale |
| `extra.enabled` / `extra.paths[]` | Extra-path switch and list (`{id,src,label}`, src must be absolute) |

Default exclusions: `*.db` / `*.sqlite*` / `*.node` / `*.exe` / `*.asar`, archives, media, `*.log`, `*.bak`, `api-key` / `*.pem|key|p12|pfx|crt`, `*cache*` / `*token*` / `*secret*` / `*credential*` / `*password*` / `*vault*`, `snapshots` / `rewind-snapshots` / `*-snapshots` / `checkpoints` / `versions` / `backups`, `node_modules` / `.git`, etc. The reasoning is simple: caches and tokens change on every run (so every push would show a diff), `.db` files are often locked mid-write (making cross-machine restores fragile), and per-plugin history snapshot dirs are large, almost never change and are one-shot archives — carrying them on every push is pure waste. Extra paths are most reliable under `~\.dsh\`, the client dir, or the workspace root, where they're normalized to placeholders; elsewhere they're laid down at the same absolute path and skipped with a notice if the other machine lacks it.

### Workspace visibility

DSH's two native hiding mechanisms live in one card. Sync content also has a separate **MCP connectors** scope (`storages\mcp_connector.json`), captured and restored for real. Each workspace has three states:

| Action | Effect | Where it lands |
|---|---|---|
| Show | Workspace visible, all conversations shown | Clears archive record; removes sessions from `archivedSessionIds` |
| Hide conversations | Workspace stays in the list, its sessions move to "Archived" | `<DshHome>\storages\workspace.json` → `global.archivedSessionIds` |
| Archive workspace | Workspace disappears from the list, sessions are kept | `<DshHome>\dsh-session-manager\workspace-archives.v1.json` → `archived:true` |

Expand a workspace to hide/show individual sessions; the two mechanisms don't interfere. Changes go through the host `workspaceRegistry` and push a conversation-list update, so they take effect **immediately** — no session-manager Web API involved. Hide/archive state is part of the `settings` scope, so it syncs via push/pull too. The card folds agent sub-sessions, empty sessions, and idle Mnemon review containers by default, with checkboxes in the title row to bring them back; a single **Edit** button unlocks the whole card.

Session names follow provider display title > fallback > title-less > first user message, matching DSH's own panel. Folding by default keeps your own sessions from drowning in dozens of agent sub-sessions.

### Feedback

The bottom **Feedback** card uses **GitHub Issues as the only source of truth** — no more json files in the config repo:

1. Fill in title + details → `POST /repos/QcWyGm/dsh-config-sync-plugin/issues`, label `feedback`, with an environment block appended automatically (plugin version, machine name, time, platform, install dir, config repo path).
2. The list reads Issues directly, paged by `state` (50 per page, up to 3 pages / 150 items); clicking a title opens GitHub. Each row is marked "submitted in panel" or "GitHub web". PRs are skipped.
3. **Resolve** → `PATCH issue {state:'closed'}`; only a repo owner's token can close (server checks `GET /user` first).
4. Connection status has three states: `signed in as xxx` / `token isn't the owner's (read + submit only)` / `anonymous read (submit via browser)`.

**Reading needs no token**: the repo is public, anonymous requests work (60/hour per IP); with a token, 5,000/hour. **Submitting without a token works too**: title, body, and environment block are pre-filled into GitHub's new-issue page; if you're logged in there, just hit Submit. **No need to paste a token manually**: it's first pulled from local git credentials via `git credential fill` once and saved to `<dshHome>\config-sync-gh.json` (private, not synced); only if that fails do you paste one, which is immediately verified with `/repos/{repo}`. **Offline doesn't lose it**: a failed create goes to `config-sync-feedback-outbox.json`; once online, click **Resend** to create them one by one, dequeuing on success. The header's Open / Resolved / All filter and search box are purely local, costing no anonymous quota.

### Advanced toggles

The **Advanced toggles** button at the top-right of the header (the header sits outside the scroll area, so it stays visible while scrolling) opens a dialog with **11 categories, 77 toggles**. The single source of truth is the package-root `toggles-schema.json`: each entry has bilingual labels, a description, its consequence, default value, range, `sync` flag, and where it takes effect. The panel and docs (`docs/TOGGLES.md` / `docs/TOGGLES.en.md`) are generated from it, so a schema change updates both.

The dialog groups by category, with bool checkboxes / number inputs (min–max shown) / lists expanded into textareas; each row has a "synced" or "local only" badge, a "changed" marker, a ⚠ consequence line, and a per-item **Default** button. Esc / backdrop click / **Close** all dismiss it. Category chips stay pinned at the top of the dialog so you can switch categories from anywhere in the list.

- **Defaults are the recommended values**: the dialog footer has a single **Restore defaults** button (it only changes the form; you still click **Save**). Since 0.4.28 there's no separate "recommended value" field.
- **65 synced / 12 local-only**: synced toggles are saved in full to `<repo>/settings/config-sync-toggles.json` (a diff would layer incorrectly onto another machine's defaults); a pull on the other machine merges only those 65 ids. Local-only toggles (snapshot type checking, point-in-time rollback, landing blockers, Force override, full pending scan, three self-checks, etc.) always keep the machine's own setting.
- **Master switch + per-scenario restart after sync** (0.4.87): the "Restart after sync" category gains a master switch `restart.master`, replacing the old `autoRestart` hidden in `settings.json` (no panel UI, no cross-machine sync; on historical machines `autoRestart=false` silently overrode every scenario switch, causing "synced but no restart"). The master is now panel-controllable, synced to the other machine, and on by default; 6 switches below decide whether DSH comes back after automatic pull / automatic push / manual pull / manual push / empty-repo initialize pull / restore. Only **restart after automatic push is off by default** (auto-push usually runs while DSH is exiting, so restarting would resurrect a client the user just closed); all others are on. All 7 sync to the other machine.
- Wiring covers change detection, mirror deletion, enumeration caps, restore strategy, landing validation, notice consolidation, conflict backup hashing, restart-after-sync, and other hard-coded points. `selftest.endToEnd` really runs `capture.ps1` → `apply.ps1` in a temp sandbox and compares SHA256 file by file; `selftest.isolatedHome` points `DSH_HOME` at a temp dir **before** `import index.js`; `selftest.repoAutoDetect` locates the config repo automatically. There's also an assertion that all 77 ids in `toggles-schema.json` are referenced in `index.js` / `client.js` / `runtime/*.ps1` / `tools/*.mjs` — a single miss is `[X]`.

### Shortcuts

- Top shortcut tabs follow the actual section order and scroll smoothly; the current section highlights as you scroll. The header is fixed and the content scrolls independently, so the title bar never covers content.
- Settings → General → Config Sync: a four-state chip plus an expander (repo, remote, key path). Expanding fetches first, then refreshes remote info every 30 seconds. **Pull now / Push now (closes DSH)** share the main panel's queue.

## Common operations

| To do this | Do that |
|---|---|
| Push | Click **Push now**, or let auto push trigger on exit. Push is gated off when the local repo is empty but the cloud has content |
| Pull | Click **Pull now**; an empty dir allows pull only. Pull checks to-dos, overwrite diffs, and conflicts first, and rolls back on failure |
| Restore | **Restore backup** → pick a snapshot → review the diff → confirm → `restore.ps1 -RollbackToPoint` runs on exit → client restarts |
| Conflicts | After a pull reports conflicts, restart the client; in **Sync conflicts** choose **Use local / Use cloud** per item → **Pull now** |
| Update the plugin | **Plugin update** → check status → **Download update** → **Restart & install** (download only stages; your current page isn't interrupted) |
| Roll back the plugin | **Plugin update → Version rollback** → pick a strictly older version → `rollback-prepare` → `rollback` (install on exit, with a pre-install backup and profile dependency rewrite) |
| Changed a path and don't want pull to clobber it | **Push first, then pull**; otherwise local changes are backed up to `backups\config-<timestamp>` and the panel tells you |
| Check the last sync result | A 5-second toast appears if the client starts within 15 minutes; full detail is in `~\.dsh\auto-sync-result.json` |
| Stop new sessions from switching to the last-used workspace | Set `defaultWorkspace` in `~\.dsh\dsh-config-sync.json` to `off` (or `none`) |

### Files that didn't sync

Whenever files are left out, three places tell you at once:

| Where | How |
|---|---|
| Post-exit progress window | **Before** the "sync completed" banner: `Unsynced files: N`, grouped by kind, up to 5 per group, with the full manifest path when truncated |
| Panel | A persistent yellow box at the bottom of the "Last auto sync" card: per-kind counts plus up to 30 items |
| Machine-readable | `~\.dsh\sync-notices.json` (`at/mode/total/byKind/items`) and `notices` in `auto-sync-result.json` |

Four `kind`s: `too-large` (over the per-file cap: >100MB skipped at capture, ≥95MB removed before commit, 50–95MB warning only), `history` (an over-limit file is already in local history; the remote will reject the whole push), `skipped` (excluded by rule or locked), `failed` (write/fix failed or rejected by the remote).

Two pre-push checks: after `git add -A`, stat every file, unstage anything ≥95MB and add it to `.git\info\exclude` (one big file shouldn't stall the whole sync); then scan `git ls-tree -r -l HEAD` for historical over-limit files and report early that "the remote will reject this push", offering "initialize a fresh empty repo" or `git filter-repo` to clean history — it **reports only, never rewrites history automatically**. Raw `git push` output is attributed by signature (file too large / repo quota / remote rejection / network auth) instead of always saying "network failure".

## Advanced settings & troubleshooting

### Self-check commands

From the repo directory:

```powershell
node tools\selftest.mjs <repo path>    # boots a half-host with a stub ctx, asserts routes / JSON / landing files; repo path is required
node tools\clientcheck.mjs             # runs the client half with a fake __ModuleLoader__ and react stub
pwsh -File tools\pack-plugin.ps1       # packs and writes sha256 back into version.json; must be PowerShell 7
```

`pack-plugin.ps1` must be PowerShell 7: the script is BOM-less UTF-8, so 5.1 reads it as GBK and mis-parses Chinese text. Environment-related X items in selftest (e.g. no remote configured, config repo not found causing a SKIP) are normal and aren't caused by README edits.


### HTTP endpoints

| Endpoint | Purpose |
|---|---|
| `GET /config-sync/status` | Health-check JSON: `repo.*` (source/configured/phase/empty/remoteHeads/remoteFiles/pushAllowed/pullAllowed), `remote.*`, `backup.*`, `local.{lastSyncAt,pending}`, `auto.lastResult`, `conflicts`, `localPaths` |
| `POST /config-sync/settings` | Validate → write settings → touch git only if the address changed; failures roll back and return 400 |
| `POST /config-sync/auto` | `{action:'check'\|'pull-now'\|'push-now'\|'restore-preview'\|'restore-now'\|'cancel'}`; never uses `/F` to close clients (normal exit so config can be saved) |
| `GET/POST /config-sync/update` | `{action:'check'\|'prepare'\|'install-restart'\|'install-live'\|'restart'\|'apply'}` |
| `GET/POST /config-sync/scope` | Read/write sync scopes (including MCP connectors) |
| `GET/POST /config-sync/extra-config` | Read/write plugin-data and extra-path rules (GET also returns `defaults` for "Restore defaults") |
| `GET/POST /config-sync/conflict` | Conflict list and choices |

Cross-site requests get 403. The client only `fetch`es these routes, imports no `@deepseek-ai/dsh-client-*`, and uses only `--dsw-alias-*` tokens for styling. Every request carries `accept-language`, which the host converts via `AsyncLocalStorage` into Chinese or English copy (one request, one language).

### Local private files

The repo is located by priority: `config.appRoot` first, then inferred from the plugin location; `.dsh` is `config.dshHome` → `%DSH_HOME%` → `~\.dsh`.

| File | Purpose |
|---|---|
| `~\.dsh\dsh-config-sync.json` | Plugin settings (repo path, remote, key path, auto toggles, `backupRoot`, `defaultWorkspace`), **never synced** |
| `config-sync-roots.json` | Confirmed path roots |
| `config-sync-pending-paths.json` | Files skipped because a root was missing |
| `config-sync-overwrite.json` | Which local config the last pull overwrote (with backup paths) |
| `config-sync-scope.json` | Sync scope selections |
| `config-sync-extra.json` | Plugin-data and extra-path rules |
| `config-sync-state.json` | Sync state, written by `sync.ps1`, read-only to the plugin |
| `sync-notices.json` / `auto-sync-result.json` | Unsynced-file manifest / last sync result |
| `sync-conflicts.json` | Conflict list |
| `config-sync-gh.json` / `config-sync-feedback-outbox.json` | GitHub token / offline feedback queue |

### Packaging a release (maintainers)

Edit code → `pwsh -File tools\pack-plugin.ps1` (writes sha256 into `version.json`) → update `version.json`'s `version` / `notes` → replace the `version` and `commit` in `market-index.json` with the new commit → push. The index references only a commit, so older versions remain installable. After packing, run `node tools\selftest.mjs <repo path>` + `node tools\clientcheck.mjs`.

## Package contents

| Path | Purpose |
|---|---|
| `index.js` | Host half: `/config-sync/status`, `settings`, `auto`, `update`, `scope`, `conflict` routes |
| `client.js` | Browser half: sidebar row, panel, settings-summary row |
| `cordis.patch.yml` | Bundle patch layer (`id: config-sync`) |
| `runtime/` | Post-exit PowerShell scripts + `fix-session-cwd.mjs`, shipped with the package |
| `tools/` | `selftest.mjs`, `clientcheck.mjs`, `pack-plugin.ps1` |
| `toggles-schema.json` / `plugin-toggle-registry.json` | Advanced-toggle definitions / plugin-level data declarations |
| `version.json` / `releases/` | Self-update manifest and packages |
| `docs/TOGGLES.md` / `docs/TOGGLES.en.md` | Schema-generated advanced-toggle docs |

Entry registration: sidebar `sidebar.panellist` (`id: config-sync`), panel `main` (`key: config-sync`), settings summary `settings.general.item`. Both registrations must happen in **nested injects** — registering into `sidebar.panellist` from inside a `main`-only inject has no effect.

---


## FAQ

**Q: After a pull my plugin version dropped from 0.4.26 to 0.4.17, and the profile dependency is pinned. What happened?**
That's an old bug, **fixed in 0.4.27**: `capture.ps1` used to normalize only `link:` dependencies into npm versions, leaving bare versions (`"0.4.17"`) in `profile\package.json` as-is. Plugin self-update also replaced only the plugin dir, not the profile dependency — so "self-update to new → next capture still pushes old → the other machine pulls the old one back" formed a loop. Now capture always normalizes to the real version in local `node_modules\dsh-config-sync-plugin\package.json` (both `link:` and bare versions), and `post-exit.ps1`'s update mode rewrites each profile's dependency immediately after install. The lockfile isn't hard-edited; apply's existing `--no-frozen-lockfile` rewrites it. After upgrading, just click **Pull now** again.

**Q: "Unsynced files: N" shows no details, only "manifest: …\sync-notices.json"?**
Also an old bug, **fixed in 0.4.27**: the post-exit window summary listed only six notice kinds and missed the `landing` kind produced by apply's landing self-check; when landing was the only kind, the title printed a number with an empty detail list. It now adds a `landing` group (after `context-state`), and the panel caption notes "N landing checks failed".

**Q: The panel keeps showing "Landing check: storages / session_projcache / sessions" and it won't clear?**
**Fixed in 0.4.27**: the old rule matched `\{\{(APP_ROOT|WORKSPACE_HOME|DSH_HOME)\}\}` against the **entire text** of projcache json files, but those files store conversation content — a user-pasted log, an `apply.ps1` comment, or `selftest` output containing `{{APP_ROOT}}` all triggered false positives. Now only placeholders in `record.identity.cwd` count, so a real leftover is required to report.

**Q: Can two machines with different DSH versions still sync?**
Yes, since 0.4.10 a version mismatch is a warning, not a pull blocker (experimental bundles are still stripped). Keeping plugin versions aligned is still recommended so state badges mean the same thing on both sides.

**Q: Workspaces list fine, but opening an old conversation points at the other machine's directory?**
Cross-machine use relies on three path rewrites: the `workspace\workspace-registry.json` landing is expanded to `{{APP_ROOT}}/xxx`; the first-frame `cwd` in conversation logs is rewritten to "where is this workspace locally" (via Node to decode zstd; without a runtime it **skips rather than lays down a bad file**); and `record.identity.cwd` in `conversations\session_projcache\<sessionId>.json` is rewritten by reverse-looking-up `sessionIds` in the registry. Anything it can't infer is left alone and surfaced in the panel. The default workspace's files stay machine-local — only conversations sync, under the stable name `--default-workspace--`.

**Q: New sessions land in the last-used workspace; how do I pin them back to the default?**
`<DshHome>\storages\workspace.json` → `global.defaultWorkspaceId` decides where new sessions go. DSH writes it only on first init, so after a few syncs it can stay on "last used workspace". `post-exit.ps1` corrects it after the client has fully exited but before relaunch (writing earlier gets overwritten on exit): it looks for a workspace titled `default-workspace` or whose path ends in `\deepseek-harness\default-workspace`. To pick a different one, set `defaultWorkspace` in `~\.dsh\dsh-config-sync.json` to an ID or absolute path; `off` / `none` disables the feature. It backs up `workspace.json.bak-<timestamp>` before writing and re-reads to verify; if nothing matches, it does nothing. Side effect: a manually chosen "default workspace" gets overwritten back on the next sync.

**Q: How do I fill in a token for a private repo?**
In the Plugin update card enter a Gitee personal token; manifest and package then use the Gitee API raw endpoint (`?ref=main&access_token=…`, branch passed via `ref`, never written into the path). The token is stored locally, never synced; saving with it blank keeps the stored token. Anonymous raw reads fail for private GitHub/GitLab repos — a known limitation; prefer an SSH address.

**Q: Why can't I find this plugin in dshmarket?**
Expected. dshmarket's list comes only from its own curated catalog (`awesome-dsh-plugin.com/plugins.json`), and its source has no custom-index path. To appear there, open a PR against [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin). The `market-index.json` at this repo's root is for DSH's **official discover page** (`format: 1`, `source.type: git` + a 40-char commit) and requires the official `@deepseek-ai/dsh-experimental-plugin-market-bundle` enabled in the profile. Index URL:

```
https://raw.githubusercontent.com/QcWyGm/dsh-config-sync-plugin/main/market-index.json
```

## Update notes

### 0.4.99 Fix plugin activation failure (packaging dedupe removed a dependency)

1. **Problem**: 0.4.88~0.4.98 showed "activation failed" after install — installation succeeded but the runtime never started. The packaging dedupe logic deleted `runtime/tools/session-log-lib.mjs` as a duplicate of the one under `tools/`, while the bundled `session-cache-guard.mjs` imports it by relative path `./session-log-lib.mjs`, so `index.js` threw `Cannot find module` on load and the panel backend never came up. Exit-script sync was unaffected, so it stayed hidden; the old checks only did text assertions and never actually loaded a module, so all 41 checks passed and it still shipped.
2. **Fix**: drop `session-log-lib.mjs` from the dedupe list and keep it under `runtime/tools/` (identical to the `tools/` copy; package grows by only ~11KB).
3. **Regression guard**: the packaging script now adds a "real `import` of `index.js`" smoke assertion during unpack verification — any missing module / resolution failure aborts packaging and produces no tgz, so this class of bug cannot ship again.
4. **Immediate local recovery**: users on 0.4.88~0.4.98 can copy `tools\session-log-lib.mjs` to the same name under `runtime\tools\` and restart DSH without waiting for a new release; upgrading to 0.4.99 fixes it automatically.
5. **Verification**: node --check x4, selftest, clientcheck all green; every ps1 passes BOM/ParseFile; post-unpack real-import smoke assertion passes.

### 0.4.98 Corrupt/oversized session copies handled automatically (no manual cleanup)

1. **Problem**: raw session byte copies under `plugin-data/sessions` could be double-written with the dedicated `conversations/` scope, get corrupted, or inflate into oversized files — causing repo quota overruns, failed pushes, and unreadable sessions. Recovering used to require manually deleting corrupt copies, re-capturing, and force-pushing after history cleanup.
2. **Automatic handling**: sessions go through the dedicated `conversations/` pipeline (normalize + dedupe + seq guard + cross-machine mapping); `exclude.pluginDataSkipDirs` now defaults to `backups` and `sessions` only, skipping raw byte copies under plugin-data so duplicate/corrupt/oversized copies never enter the repo; backup slots such as `sessions.bak-*`, `attachments.bak-*`, `*.bak` remain always skipped. Edit the list yourself under Advanced switches -> Exclusions -> Plugin-data top-level skip dirs if needed.
3. **Single source for exclusions**: repo-level and plugin-data exclusion rules are consolidated into 5 advanced switches under Advanced switches -> Exclusions (synced across machines), written to a local `.git/info/exclude` auto-block before each push — no more manual `.gitignore` edits; the old `config-sync-extra.json` keeps only `pluginData.enabled` and `extra.*`.
4. **Session header fix**: `fix-session-cwd.mjs` now validates the first frame via FHD reserved bits and checks first-frame boundary sanity, dropping the "rewrite shrank the file" guard so a corrupt copy is no longer misjudged as a healthy session.
5. **Visible diagnostics**: `index.js`'s `runGit` merges stdout/stderr, so force-push / pull-then-push failures show the real remote error (quota, auth, conflict) in the panel.
6. **Verification**: node --check x4, selftest (incl. EXCLUDE/CAPTURE/session-header FHD assertions), clientcheck all green; every ps1 passes BOM/ParseFile checks.

### 0.4.97 Fix a single locked file aborting the whole capture

1. `capture.ps1`'s `CopyTrackedTokens` now wraps per-file reads/writes for plugin-data and extra paths in `try/catch`: locked or unreadable files are skipped with a `skipped` notice, and capture continues instead of aborting the whole sync.
2. Browser-profile files such as `CrashpadMetrics-active.pma` held by a running process no longer fail `capture.ps1` globally.
3. `tools/selftest.mjs` adds an assertion for the per-file exception skip path while keeping the existing EXCLUDE assertions.

### 0.4.96 Plugin-data top-level skip default narrowed to backups

1. `exclude.pluginDataSkipDirs` now defaults to `backups` only, no longer skipping `profiles`, `skills`, `.agent-presets`, `sessions`, `attachments`, `logs`, `cache`, etc. by default.
2. Add those directories yourself under Advanced switches -> Exclusions -> Plugin-data top-level skip dirs if you still want them skipped; backup slots such as `sessions.bak-*`, `attachments.bak-*`, `*.bak` remain always skipped by plugin-data enumeration.
3. Defaults stay in sync across `toggles-schema.json`, `runtime/dsh-sync-common.ps1`, and `index.js`; docs regenerated and selftest assertions updated.

### 0.4.95 Exclusion defaults narrowed to backup-related entries

1. `exclude.repoPaths` (extra repo exclusion paths) now defaults to three backup-related entries only: `conversations/_session-log-guard-backup/`, `plugin-data/sessions.bak-forcecloud-*/`, `plugin-data/attachments.bak-forcecloud-*/`.
2. Default exclusions no longer include `local-plugins/`, browser profiles, `_release-*`/`_dev-*`, `SquadLink` reversing outputs, etc.; add them yourself under Advanced switches -> Exclusions -> Extra repo exclusion paths if needed.
3. Defaults stay in sync between `toggles-schema.json` and `runtime/dsh-sync-common.ps1`; docs regenerated; selftest gained a default consistency assertion.

### 0.4.94 Exclusion rules consolidated into advanced toggles + bundle packages back in the repo

1. **Single home for exclusions**: the rules previously scattered across the data repo's `.gitignore` and `config-sync-extra.json` are now 5 synced advanced toggles under "Advanced switches → Exclusions": `exclude.conversationsFiles` (exclude per-file conversation copies), `exclude.repoPaths` (extra repo exclusion paths), `exclude.pluginDataPatterns` (plugin-data exclusion patterns), `exclude.pluginDataSkipDirs` (plugin-data top-level skip dirs), and `exclude.pluginDataMaxFileBytes` (plugin-data max file size).
2. **Repo-level and cross-machine**: `exclude.repoPaths` and `exclude.conversationsFiles` are written to a local `.git/info/exclude` auto-section before each push (not synced, so two machines never fight over `.gitignore`); the plugin-data toggles are read directly by capture as the single source of truth, and the old `config-sync-extra.json` keeps only `pluginData.enabled` and `extra.*`.
3. **Bundle packages back in the repo**: the data repo `.gitignore` now allows `!workspace/bundles/bundle-*.tgz` (keeping `bundle-manifest.json`), so conversation data travels into the repo via bundles only.
4. **Panel**: the Plugin data & extra paths card drops the max-file-size and exclusion-list editor and points to "Advanced switches → Exclusions".
5. **Verified**: selftest green (including 8 new EXCLUDE assertions), clientcheck, node --check x4, all ps1 BOM/ParseFile OK.

### 0.4.93 Fix invisible git failure causes

1. **Problem**: When the panel ran force-push, pull-then-push or other git operations and they failed, it only showed a bare "non-zero exit" with no real cause. The root cause was `runGit` capturing only git's stdout and dropping stderr - while git errors (Gitee quota exceeded, auth failures, merge conflicts, non-fast-forward, etc.) are almost all written to stderr, and stdout is usually empty.
2. **Fix**: `runGit` now merges stdout and stderr and passes both through, so push / fetch / merge failures show the real remote error in the panel at a glance - quota, credentials, or commit conflicts.
3. **Verified**: node --check x4, selftest, clientcheck all green.


### 0.4.92 Choose how to handle cloud-ahead (pull-then-push / force-push / stop)

1. **Problem**: When the cloud was ahead of the local repo (remote has new commits, local is behind), the old logic aborted at the pre-push check and only showed "stopped", with no clickable entry, forcing manual git work.
2. **Fix**: The sync-conflict card now recognizes the "cloud-ahead" case and offers three buttons - **pull-then-push** (fast-forward cloud changes then pull), **force-push** (back up then overwrite cloud with local HEAD), **stop** (skip this push). The pre-push check writes a structured conflict into `sync-conflicts.json`, the backend `POST /config-sync/auto` adds a `resolve-behind` action, and local git state is backed up to `backups/divergence-*` before acting.
3. **Also fixed**: issue #8 sshKey propagation (spawnWatcher injects GIT_SSH_COMMAND), full advanced-toggle wiring audit all passing.
4. **Verified**: 194 selftest assertions green, clientcheck, node --check x4, PS1 BOM+ParseFile zero errors.


### 0.4.91 Backups no longer enter the repo + root-fix for the oversize cleanup gate + clearer rejected-push hint

1. **Backup data is no longer synced into the repository**: temporary backup directories such as `sessions.bak`, `attachments.bak`, and `*.bak-*` are excluded at the capture source, so they are never packed into the Gitee repo; the backup-slot list in the repo is updated accordingly. The repo size will no longer keep growing with every backup.
2. **Root-fix for the "oversize repo" cleanup toggle never being reached**: previously the `bundle.repoCapMB` gate aborted before commit/push, while history-cleanup-on-push-failure was only wired into the push-failure branch - meaning the gate aborted first and cleanup was never reached, so the toggle did nothing and an oversized repo could never be cleaned. Now when the gate detects an oversize it first auto-cleans history and force-pushes per the toggle, finishing on success and only falling back to the abort message on failure.
3. **Accurate guidance on rejected pushes**: when a force-push after cleanup is still rejected, it now explicitly says the remote may still hold old objects occupying quota (Gitee pre-receive deadlock) and that a web-side "Repository GC" or "Clear repository" plus re-push is needed, instead of a vague failure line.
4. **Verified**: 365 selftest assertions all green (including backup exclusion, gate-side pre-cleanup, cleanup-toggle wiring), clientcheck, node --check x4, and all 8 ps1 BOM + ParseFile syntaxErrs=0.


### 0.4.90 Fix a batch of advanced toggles that looked enabled but were never wired

1. **Problem**: A read-only audit of the advanced toggles found 18 cases where a toggle can be flipped in the panel and is declared effective in the schema, yet the worker scripts either never read it or read something different from the description. Typical symptoms: mirror-delete switches had reversed polarity (the default-off ones were treated as "allow delete"); comparison-performance switches were not wired into the comparator; `skipped` notices could not be turned off; 10 `sync=true` toggles were missing from the cross-machine sync list (8 of them also had no default-table entry, so export/import dropped them and changes never crossed machines); three bundle switches (autoDetect / releaseHistory / repoCapMB) had no real execution hook; two limits switches only gated collection, not landing; numeric switches had no min/max so any value could be entered; the bundle badge was hard-coded as "Enabled".
2. **Fix**: Each item is now wired to its real read point and docs corrected to actual behavior - all 5 mirror-delete groups use the `-not` check; `binaryRawHash` / `hybridMode` are wired into compare; `emitSkipped` suppresses skipped notices when off; the 10 toggles are added to the sync list and 8 to the defaults table; `bundle.autoDetect` / `releaseHistory` / `repoCapMB` are wired to real execution points; both limits switches gate on the restore/landing side; min/max and 8 descriptions plus wired pointers are corrected; the badge now renders from the real `bundle.enabled` value.
3. **Verified**: 18 new AUDIT assertions in selftest all green, clientcheck, node --check x4, and all 8 ps1 BOM + ParseFile syntaxErrs=0.


### 0.4.89 Two-stage first paint: cards render immediately, slow data fills in later

1. **Problem**: The slowest query on the config-sync panel is "local pending files" - it scans the entire sync tree to compute fingerprints. But it shared one endpoint with the fast data (repo status, version, dependencies, last sync time), so the UI showed nothing until the slow scan finished. Result: every card stayed blank, then popped in all at once.
2. **Fix**: The endpoint now runs in two passes. On open the panel requests `fast=1`, skipping the full scan and returning only fast data, so card outlines and the real repo status render immediately while the local section shows "Scanning local files...". The full request runs right after in the background and fills in the pending count when it lands. Fast results carry `partial`, are one-shot, and never touch the status cache, so a partial result cannot poison the later full state.
3. **Verified**: measured fast endpoint median 168ms vs full 313ms (~1.9x faster); selftest 344 assertions, clientcheck, node --check x4 all green.


### 0.4.88 Fix "probe passes but push fails" (issue #8: sshKey not inherited by the worker)

1. **Problem**: The panel status probe reads sshKey and builds `GIT_SSH_COMMAND`, so "push/pull now" looks available; but the sync.ps1 process chain that actually does the work (launcher -> wait state -> run state -> sync.ps1 -> Start-Job) did not inherit that environment. On machines without `~/.ssh/config`, git cannot find the private key and `ls-remote` exits 128 - "probe passes, push fails".
2. **Fix**: spawnWatcher builds `syncEnv` via `gitProbeEnv(readSettings(dshHome))` and injects it as the child env; the whole chain inherits automatically, and the parsing rule stays in `gitProbeEnv` only, so panel and worker never drift.
3. **Verified**: node --check x4, selftest (two new issue#8 assertions), clientcheck all green.


### 0.4.85 Fix two cross-machine sync false alarms (pnpm-lock scope packages + unmanaged sessions)

1. **Problem**: The capture pnpm-lock consistency regex could not recognize pnpm v9 single quotes around scope packages (e.g. `'@liustack/modlens@3.28.1':`), reporting 3 false inconsistencies every capture and wasting a `pnpm install --lockfile-only` run; billion-context compression state reported never-adopted derived sessions (mnemon-run/review/task, session-*) one-by-one as missing, flooding the report.
2. **Fix**: The regex is now line-anchored with optional quotes and precise colon/paren; verified false alarms drop 3->0 over 22 deps while real stale versions (0.4.8 prefix, old versions) are still detected. Export emits aggregated unmanaged groups (by prefix, 3 samples each, unmanagedTotal); the report prints a single summary line and stops sending context-state notices for unmanaged sessions, while real missing entries are still warned one-by-one.
3. **Verified**: node --check x4, selftest (new C1/C2/C3 assertions), clientcheck all green; 8 runtime ps1 BOM+ParseFile syntaxErrs=0; the 25 sessions that reported "first-frame boundary anomaly" on the other machine all validate with the current algorithm on repo copies (end 173-250, 0 anomalies) - a legacy 0.4.80 data issue that self-heals after upgrading and re-pulling.


### 0.4.83 Fix: no resolution options shown when push is rejected

1. **Problem**: When push is rejected (non-fast-forward) under a two-machine race, `sync.ps1` only dies with text and never writes `sync-conflicts.json`; the panel conflict card renders only when the list exists, and the divergence action buttons (view git log / keep local commits via rebase+push / discard via reset+pull) appear only when the list carries `divergence` — which only the pull path (0.4.09) wrote.
2. **Fix**: The push-rejected branch now writes the same-shaped divergence list (`Get-DivergenceInfo` + `items=[]` + `divergence`), so the conflict card and its three actions appear automatically; completing an action auto-queues Pull now.
3. **Verified**: JSON shape round-trip verified against `index.js readConflicts/handleConflict`; ParseFile syntax OK, BOM preserved; pack script gains 0.4.83-specific assertions.
### 0.4.82 Root-fix for unlimited stale bundle fingerprint packages overflowing the Gitee repo

1. **Problem**: `Remove-StaleBundles` was dead code (defined, never called); every fingerprint change added packages and never removed old ones. One `conversations_main` slot accumulated 21 packages (3 fingerprints × 7 parts) = 1157MB, 22 stale packages repo-wide = 901MB, blowing past the Gitee 1GB quota so push was rejected by pre-receive.
2. **Fix**: wire `Remove-StaleBundles` into both successful `Sync-BundleSlot` paths — after a new package lands, remove stale fingerprint packages per slot (keep the newest one per slot as fallback); the cache-hit path also cleans legacy stale packages so upgrading self-heals. Removal counts go to a skipped notice. Active packages (manifest-referenced) are never deleted, non-bundle files are untouched, idempotent. The stale regex is unified to `[0-9a-fA-F]` to match the 0.4.81 whitelist regex.
3. **Verification**: node --check (all four), selftest, clientcheck all pass; isolated functional test verifies active-kept/stale-cleaned/idempotent/non-bundle-untouched; all ps1 BOM+ParseFile syntaxErrs=0. All other sync behavior matches 0.4.81.

### 0.4.81 Fix new bundle slots missing the .gitignore whitelist, causing verification failures on the target machine

1. **Problem**: the repo `.gitignore` ignores all bundle packages via `workspace/bundles/*.tgz`, relying on manual per-slot `!workspace/bundles/bundle-<slot>-*.tgz` allow rules. 0.4.80 added the `conversations:main` slot without the allow rule → 7 packages were never `git add`/`push`ed → after pull the target machine failed 7/7 verifications and fell back to per-file copies; those long-accumulated per-file copies exposed legacy bad session frames (healed by 0.4.79's `fix-session-cwd.mjs`).
2. **Fix**: `dsh-bundle.ps1` adds `Ensure-BundlePackageTracked`, which extracts the slot from each actually generated package name and writes the `!workspace/bundles/bundle-<slot>-*.tgz` allow rule automatically. Both the new-package and cache-hit paths call it, so slots missed before the upgrade self-heal on the next run. Allowing by slot (not by package name) is idempotent and does not grow with fingerprint changes; the fingerprint regex accepts uppercase hex.
3. **Verification**: isolated AST test of `Ensure-BundlePackageTracked` (2 slots added, 0 on rerun, git check-ignore confirms allow), `node --check`, selftest (incl. end-to-end capture→apply), clientcheck all pass; 49 bad session headers on this machine healed via `_heal-spec.json`, rescan damaged=0. All other sync behavior matches 0.4.80.

### 0.4.80 Conversations sync as a whole-directory bundle

1. **Change**: `capture` now packs the whole normalized `conversations/` directory as `conversations:main` after the existing per-file normalization + cwd placeholdering + billion-context export. `apply` expands that bundle first, before directory remapping / cwd rewrite / seq guard / billion-context import.
2. **Dual-write fallback**: per-file copies are kept (no bundle.autoRelease) as a fallback for bad/missing packages; unchanged fingerprints reuse the existing package.
3. **Two regressions guarded**: bad packages are no longer silently skipped (an explicit warning suggests re-pushing); blacklisting conversations in `bundle.excludeSlots` now explicitly skips packing on the capture side, so the advanced blacklist takes effect.
4. **Verification**: node --check, selftest (incl. end-to-end capture→apply), clientcheck all pass; isolated smoke verifies five excludeSlots forms. All other sync behavior matches 0.4.79.

### 0.4.79 Fixes cross-machine session header rewrite wrongly skipped by the "got smaller" guard

1. **Problem**: On another machine, four session logs reported "session header fix failed: got smaller (…), body may be lost, skipped". Session logs are multi-frame zstd append-only files; the helper rewrites only the first frame's `cwd` and re-appends the rest byte-for-byte, so no body frame is touched. But real Node and the client's Electron (`ELECTRON_RUN_AS_NODE`) zstd compressors emit different first-frame byte counts for the same text, plus the target machine's `cwd` path length differs, so the new first frame is legitimately 111-787 bytes smaller. The old size guard `rebuilt.length + 64 < buf.length` treated this normal delta as body loss and skipped the rewrite, leaving `cwd` pointing at the source machine — DSH then saw a header/directory-name mismatch, marked the log corrupt, and did not register the session ("unsynced files").
2. **Fix**: `fix-session-cwd.mjs` frame-header detection now validates the zstd Frame_Header_Descriptor reserved bits `((b[i + 4] >> 3) & 0x3) === 0` (bit3 reserved / bit4 unused must both be zero), ruling out coincidental `28 B5 2F FD` magic inside compressed data and no longer relying on "can this offset decompress standalone" behavior that differs across runtimes. The misjudging size guard is removed and replaced by a first-frame-boundary sanity guard `end > 65536`. Real protection against body loss comes from a correct boundary plus follow-up frame-header self-checks, not from total byte count.
3. **Verification**: On 803 local sessions all first-frame boundaries locate correctly, delta is 0-11 throughout, and FHD byte-level detection agrees with zstd decompression on 0 disagreements; five real-session rewrites measured `fixed=5 failed=[]` with frame counts identical before/after (73→73, 199→199, 340→340, 53→53, 71→71) and `cwd` fully applied; node --check, selftest and clientcheck all pass. All other sync behavior matches 0.4.78.

### 0.4.78 Fixes plugin self-update sha256 verification crash

1. **Problem**: `post-exit.ps1`'s `update` flow verified the package sha256 with `Get-FileHash`, but the script deliberately does not dot-source `dsh-sync-common.ps1` (so it can run even when the repo directory is missing) and therefore missed the "define a fallback if the cmdlet is absent" guard that both common and dsh-bundle carry. When Windows PowerShell 5.1's PSModulePath is polluted by another version directory, `Get-FileHash` disappears — observed while updating to 0.4.77: "The term 'Get-FileHash' is not recognized as a cmdlet", breaking the whole update chain and leaving the plugin on the old version.
2. **Fix**: `post-exit.ps1` now ships an equivalent fallback (`[Security.Cryptography.HashAlgorithm]::Create` computing SHA256/SHA1/MD5 directly), identical to common/dsh-bundle — zero impact when the cmdlet exists, automatic cover when it does not.
3. **Regression guard**: `selftest.mjs` gains an assertion that post-exit carries the Get-FileHash fallback; Parser syntax check, isolated fallback verification, node --check (all four), selftest and clientcheck all pass. All other sync behavior matches 0.4.77.

### 0.4.77 Fixes bundle workspace landing with zero files after pull

1. **Problem**: `apply.ps1` skipped per-file restore whenever `bundle-manifest.json` registered a bundle package for a workspace. If those packages were never committed to git or failed the sha256 check, the target machine got **zero files** for that workspace — observed on "DSH破甲" with 49111 complete per-file copies, all skipped.
2. **Fix**: check every package with `Test-BundlePackage` (exists + sha256 matches). If any package is missing or fails validation, fall back to per-file restore for the whole workspace, avoiding partial-extract pollution before overwrite.
3. **Also fixed**: `fix-session-cwd.mjs` rewriting the first frame's cwd in multi-frame zstd logs. The old binary search behaved inconsistently across Node/Electron runtimes on truncated multi-frame prefixes, miscomputing the first-frame boundary and tripping the "rebuilt smaller" guard to skip the whole frame. It now scans for the second zstd frame magic first, with binary search only as a single-frame fallback (60/60 samples agree with the correct boundary).
4. **Verification**: minimal-sandbox A/B — old `apply.ps1` lands 0 files, new `apply.ps1` passes 6/6; `selftest` 294/294, `clientcheck` all pass. All other sync behavior matches 0.4.76.

### 0.4.76 No sync-watermark refresh after plugin update restart

1. **Problem**: through 0.4.75, a plugin update (e.g. 0.4.74 → 0.4.75) refreshed the "last sync watermark" after restarting. Freshly written, not-yet-captured local session logs were wrongly marked as already synced, so the panel showed "in sync" and hid genuinely pending local changes until the next capture.
2. **Fix**: `post-exit.ps1` now restarts with `-SkipWatermark` on both the `update` (post-plugin-update restart) and `relaunch` (restart-only) paths; only pull/push paths that actually ran capture/apply refresh the watermark on success. The failed-sync path still skips it (protection since 0.4.53).
3. **Effect**: the startup recheck after an update or restart now correctly reports pending local changes by real mtime instead of falsely showing "in sync". All other sync behavior matches 0.4.75.

### 0.4.75 Suppresses auto-sync while DSH is updating

1. **Skip on update**: the front end subscribes to host `updates` and writes a `config-sync-dsh-updating.json` flag on the `installing` phase; the periodic recheck, on-close trigger and exit beacon all skip while the flag is valid, so sync no longer races DSH's automatic shutdown for write access.
2. **Flag guards**: the flag expires after a 20-minute TTL, carries clock-skew protection and fails safe on write errors; a bad timestamp can never permanently disable sync.
3. **Otherwise unchanged**: pull-priority queue, bundle retention and other sync behavior match 0.4.74.

### 0.4.74 Fixes experimental bundles being wrongly dropped

1. **No more dropping**: `apply.ps1` removed the host-version-bound gate that removed `@deepseek-ai/dsh-experimental-*` bundles; they are now kept in `profile\package.json` even on version drift or when temporarily unresolved locally.
2. **Restored from backup**: the 4 experimental bundles lost in this sync (`cot-translation` / `session-titles` / `voice-input` / `forge`) were restored from the config backup into both the repo and local `package.json`, bundle list 25 → 29 entries.
3. **Landing-layer fix only**: pull-priority queue and sync behavior match 0.4.73.

### 0.4.73 Adds a "cloud updates available" floating reminder

1. **Pull-available overlay**: when both auto-push and auto-pull are enabled and the local repo has commits to push while the cloud has commits to pull, a persistent bottom-right card says "Cloud has N commits to pull", with "Dismiss for now" and "Pull now" buttons.
2. **Quick display + true correction**: a new `check-fast` shows the card within 1.5s from the local ahead/behind fingerprint, then a real `check` corrects it, with a 2-minute recheck; dismissing is memory-only and never persisted, so a new fingerprint still reminds.
3. **Informational only**: the overlay does not change pull-priority queue logic; sync behavior matches 0.4.72.

### 0.4.72 Background status cache is now an advanced toggle, disabled by default

1. **New advanced toggle `notices.backgroundStatusCache`** (bool/off by default/synced): when on, an expired status snapshot is refreshed into localStorage on a timer even while the panel is closed, so a cold start no longer flashes a skeleton frame.
2. **Zero requests by default**: the toggle value is mirrored to localStorage and plugin load only reads the mirror to decide whether to install the timer — by default no timer, no requests, and the server 3s status cache is untouched (fixes the review-found defect where "disabled by default" still polled every 60s and cleared the cache).
3. **Dynamic install/uninstall**: the timer is installed/uninstalled immediately when the advanced toggle is loaded/saved, no restart needed; all failures are silent.

Sync behavior matches 0.4.71.

### 0.4.71 Config-sync panel display aligned with the main UI

1. **Workspace session names follow the main UI**: the backend now reads the title the DSH main UI shows from `session_projcache`, with last-event-wins (user renames finally take priority over stale provider titles) instead of a fixed provider/fallback priority.
2. **Hover to read full rollback release notes**: overlong notes now render in a standalone fixed layer with full text and scrolling, fixing the native `title` tooltip being clipped inside the modal and disappearing on hover.
3. **Workspace session order matches the main UI**: sorted by the main-UI recency rule (`createdAt`/`lastPromptAt` descending + pinned first).

Display-only changes; sync functionality matches 0.4.70.

### 0.4.69 Faster first paint

1. **Drop the second status request on mount**: when the panel opens, `useSync()` already fetches status once (with a 5-second short cache and a localStorage snapshot); the auto-check right after it used to fire another status request. Now the first check only patches the newer `drift` field into the existing snapshot instead of replacing `data.auto` wholesale, preserving `lastResult`/`checking` so the status line does not misread; the refresh button and the 2-minute timer still force a refresh, covering external git changes.
2. **Process-level status cache with in-flight de-duplication**: status results for the same repo config (four fields: repoPath/profileName/dshHome/appRoot) are reused within a 3-second TTL, and concurrent requests share one in-flight Promise; a forced refresh from the front end uses `?force=1` to bypass it. Every write request (POST) invalidates the cache when its response ends, so writes never read a stale snapshot.
3. **Fully background remote probe**: probing whether the cloud has content while the local repo is not yet set up used to block the panel for up to 2.5 seconds. Now a cache miss resolves `unknown` immediately and the probe runs in the background, pushing one refresh once it completes to clear the status cache so the next read is fresh (no SSE channel available, so the 2-minute timer is the latest fallback).
4. **Incremental fingerprint cache for pending scan**: the local pending scan reuses the last content fingerprint by `mtime + size` for unchanged files, skipping expensive repeated file reads; when the scan is cut short by its budget or a cap, a fail-safe reports at least one pending item and marks `maybe/timeout`, so the panel leans toward "pending" — over-report rather than miss.

Performance and display changes only; functionality matches 0.4.68.

### 0.4.68 Rollback release notes now come live from GitHub Releases

0.4.68 Rollback release notes now come live from GitHub Releases: the rollback list used to show a "Historical version" placeholder for every entry, with notes hard-coded in a client.js dictionary that had to be updated by hand on every release and was never visible to older clients. The list now reads GitHub Releases bodies and returns an auto-summarised zh/en note per version (6-hour cache + gh-proxy fallback + 15s timeout + per-entry fallback to the local dictionary); placeholder English notes fall back to the local dictionary as well. Also merges the 0.4.67 path-placeholder regex fix in capture.ps1 / dsh-sync-common.ps1 that the local tree was one version behind on. All other behaviour matches 0.4.67.

### 0.4.67 Fix path-placeholder normalisation regex swallowing a JSON escape backslash

Fixed a defect in the `{{DSH_HOME}}` / `{{APP_ROOT}}` path-placeholder normalisation regex in `capture.ps1` / `dsh-sync-common.ps1`: the old regex character class did not exclude backslash, so on legal JSON where a path ends with an escaped quote (as in mnemon trajectories, e.g. `...pnpm.cjs\"`) it consumed the escape backslash together with the closing quote, then replaced backslashes with forward slashes, leaving a bare quote and breaking `JSON.parse`. The file was then rejected by the `Test-JsonFileParseable` landing self-check and showed up as "N files missing locally / content mismatch" that could never be pulled. The new regex uses a negative lookahead to protect the escape backslash before a quote, keeping the JSON structurally valid after normalisation. All other behaviour matches 0.4.66.

### 0.4.66 One-click divergence resolution in the Sync Conflict card

The Sync Conflict card used to show only a block of manual git commands when local and cloud branches had diverged (fast-forward impossible). It now offers three buttons that act directly:

1. **View the divergence git log** (read-only): runs `git log --oneline --graph --decorate --all -20` to show the recent commit graph, so you can see both sides before deciding.
2. **Keep local commits (rebase → push)**: `fetch origin --prune` → `rebase origin/<branch>` → `push origin <branch>`. If the rebase conflicts, it runs `git rebase --abort` automatically, leaves the state untouched and keeps the conflict list; no reset, so you can choose another route.
3. **Discard local commits (reset → pull)**: `fetch origin --prune` → `git reset --hard origin/<branch>`; destructive, with a confirmation that makes the irreversibility explicit.

Before either rewrite strategy runs, HEAD and key `.git` refs (HEAD / config / packed-refs / refs/heads/<branch>) are backed up to `<DshHome>\backups\divergence-<timestamp>` with a `head-before.txt` for manual rollback. On success, `sync-conflicts.json` is cleared and the front end automatically queues one "pull now" — no extra click needed. Both rewrite strategies run on `POST /config-sync/auto` with same-origin checks; `body.repo` can target a repo and defaults to the one detected by the health check. Note: the working tree must be clean; uncommitted changes may make git refuse, in which case the backup above is your rollback point.

### 0.4.65 Snapshot hint as viewport toast

1. **Snapshot hint becomes a viewport toast**: the 0.4.64 "Fetching live status… (data below is the last cached snapshot)" hint used to be an inline row that occupied layout space and pushed content down. It is now a `position: fixed` viewport toast (top-centre), out of the document flow, taking no layout space and staying put while the page scrolls.
2. **Shows the cache time**: the wording is now "Fetching live status… (cached at HH:MM:SS)", with the time taken from when the snapshot was written to localStorage (local 24-hour clock). The toast disappears automatically when live data arrives; when no snapshot time is available it falls back to the original wording instead of showing a blank.

### 0.4.64 Faster panel load

1. **Instant first paint from a localStorage snapshot**: the last status result (within 10 minutes) is written to localStorage, so opening the config-sync panel shows the most recent full data immediately instead of waiting on a skeleton page for the backend; live data overwrites it as soon as it arrives. The snapshot is timestamped and discarded automatically after 10 minutes to avoid stale data; private mode or a full storage quota is skipped silently without affecting the panel.
2. **Time-sensitive fields stay live**: the badge, to-dos, and auto-sync queue always come from the live result, and those actions use the separate `/config-sync/auto` endpoint, unaffected by the snapshot. With no snapshot, load behaviour is identical to the previous version (blank → live).
3. **Concurrent backend git reads**: the five independent read-only git commands in `inspect()` (remote / status / log / branch / ahead-behind) changed from serial `await` to `Promise.all`, cutting first-paint status from a cumulative 0.8-1.5s down to the slowest single command. The git-failure fallback semantics are unchanged (returns null).

### 0.4.63 False badge, cleanup-history on push failure, sync sizes, faster panel

1. **Fixes the false 'unpushed conversation changes' badge after a push**: the pending scan used to skip the "fingerprint equals baseline" exemption for mirror files (twin), while DSH rewrites the timestamps of session projcache / session-index **and mirror files**; with unchanged bytes they were counted as pending because the fingerprint check was skipped, needing a second push to look consistent. Now the exemption applies whether or not a file is a mirror, as long as its current fingerprint matches the last-sync baseline — one push shows a consistent state.
2. **Git-history cleanup: advanced toggle on by default, only after a failed push**: new advanced toggle `safety.cleanupGitHistoryOnPushFailure` (on by default, synced). Normal pushes run first for speed; only when a push fails due to quota/size limits, pre-receive rejection, or oversized history does it automatically `checkout --orphan` a snapshot → clean history → `gc --aggressive` → force-push a retry. Network failures and non-fast-forward never trigger it.
3. **Sync Content card shows per-item sizes and a top total**: every group/item and the card top show volume; native robocopy `/BYTES` gives complete sizes (no more `199MB+` truncation), with sync exclude rules applied so only the volume that would actually sync is shown; also fixes conversations and workspace materials reporting overlapping sizes.
4. **Faster panel load**: workspace scope scan and issue feedback (GitHub API) now load on browser idle, and status gets a 5-second short cache to dedupe requests, so first paint is no longer blocked by synchronous scans.
5. **Slimmer release tarball (plan A)**: drops the four duplicated mjs files under `runtime\tools\` and `.bak` junk; smaller tgz, zero runtime impact.

### 0.4.62 Closes the real root cause behind #4: a hardlink does not read data, so the readability probe must come first

The per-file degradation 0.4.61 added for #4 could never fire: `New-Item -ItemType HardLink` only creates a directory entry and **never opens the file data**, so a file held with `FileShare.None` (a log being written, a `.part` download, SQLite `-wal` / `-shm`) still links successfully. The `catch` branch was unreachable and `tar` only failed later with `Couldn't open ...: Permission denied`, aborting the whole package with `exit=1` and dropping the slot back to per-file sync — exactly the behaviour seen before 0.4.61.

1. **Readability probe moved ahead of linking** (`runtime\dsh-bundle.ps1`): the new `Test-BundleFileReadable` opens a real read-only handle via `[IO.File]::Open(..., Read, ReadWrite)`; `New-BundlePackages` probes **before** creating the hardlink, increments `skipped` and records a `skipped` notice for unreadable files, then keeps packing the rest.
2. **No empty package when a whole group is locked**: with `$staged -eq 0` it records a `skipped` notice and `continue`s back to per-file sync. An empty package gets recorded as synced by the manifest, so the next pull extracts an empty directory and data is lost.
3. **`Files` counts only files that actually entered the package**: the record used to carry the candidate count (skipped files included), which made the pull side misjudge integrity; it is now `Files = [int]$staged`, plus a new `Skipped` field.
4. **`selftest` pins the order**: a new assertion requires `Test-BundleFileReadable $it.Full` to appear before `New-Item -ItemType HardLink`, and covers `if ($staged -eq 0)` and `Files = [int]$staged`.
5. **The fingerprint path hits the same lock**: inside `Get-BundleNormalizedHash`, `Get-FileHash` and `ReadAllBytes` write "the file is in use by another process" to the error stream under `FileShare.None`, which is a terminating error with `EAP=Stop`. It now probes readability first and returns the fixed sentinel `unreadable`, which stays silent and still guarantees the fingerprint changes when a file goes from locked to unlocked.

Tested: `node --check` on index/client/selftest OK; BOM, comment opener and `Parser::ParseFile` clean on every runtime ps1; `selftest` green including the two new assertions; `clientcheck` green; isolated repros pass 7 + 10 assertions — a locked file is now skipped instead of killing the package, a fully locked group produces no empty package, and `Sync-BundleSlot` returns `$null` for a fully locked slot so it falls back to per-file sync.

### 0.4.61 Fixes four GitHub issues

1. **#4 a bundle tar killed the whole push** (`runtime\dsh-bundle.ps1`): Windows `tar.exe` always writes one line to stderr as soon as it touches a path with a drive letter — `tar.exe: Removing leading drive letter from member names`. The script starts with `$ErrorActionPreference='Stop'`, so the old `& $tar -czf $pkg . 2>&1 | Out-Null` promoted that line to a `RemoteException` terminating error: the push aborted at a point where tar had actually succeeded, and a truncated `.tgz` was left behind (later reused as a valid package and extracted as corrupt content). The tar call now temporarily restores `Continue`, collects stderr itself and judges success solely by `$LASTEXITCODE`; on failure it deletes the partial package before throwing. `Expand-BundlePackage` (`tar -tf` / `tar -xzf`) and the two tar calls in `apply.ps1` get the same treatment. A hardlink or copy blocked by an exclusive lock now degrades to a per-file skip with a `skipped` notice instead of killing the whole package.
2. **#5 plugin-data defaults missed cache and history snapshot dirs**: `cache` is a plugin slot name, and the slot root never participates in relative-path matching, so only `skipDirs` can block it — now added to the defaults. `snapshots` / `rewind-snapshots` / `*-snapshots` / `checkpoints` / `versions` / `backups` are added to the default `exclude`. `dsh-sync-common.ps1` and `index.js` keep both defaults in sync.
3. **#6 required groups no longer forbid excluding single items**: required now means "the group cannot be disabled". `profile` stays fully locked (group plus every item); `workspace` / `conversations` allow excluding a single workspace, and an excluded workspace is **still written into** `workspace-registry.json` and still merges session ownership — only its directory content is skipped. This covers three layers: `Test-SyncItemEnabled` in `dsh-sync-common.ps1`, `scopeItemLocked` plus the `handleScope` write path in `index.js`, and the per-item checkbox in `client.js` keyed on `item.excludable`.
4. **#7 the cloud badge showed "check failed" for "update available"**: `drift` (cloud ahead/behind) used to reuse `kind:'error'`, turning the badge red with "check failed". `drift` now has its own warn color and "Update available" label; `error` is reported only when `lastCheckError` is non-empty, so a stale error from the previous round no longer reads as a current failure.

Tested: `node --check` on index/client/selftest all OK; BOM and parse checks on every runtime ps1 re-verified; `selftest` gained 7 assertions (covering issues #4/#5/#6/#7) and is green; `clientcheck` green; an isolated repro confirms the old form throws `RemoteException :: tar.exe: Removing leading drive letter from member names` while the new form exits 0 with stderr only collected into an array.

### 0.4.60 Fix false 'unpushed conversation changes' badge after a successful push

After a push completes, conversation log files get their mtime changed (the host rewrites timestamps or appends tool/call/step/start host events). The old check used file mtime to decide whether unpushed changes existed, so the Config Sync badge kept reporting "unpushed changes" even right after a successful push. This release fixes it in two places:

1. **Semantic fingerprint for conversation files**: adds `sessionSubstantiveFingerprint`, which counts only real message events (`user` / `message`) and ignores host events (`tool` / `call` / `step` / `start`). Host timestamp rewrites and appended tool/step events no longer change the fingerprint, so deciding "is there a substantive conversation change" no longer depends on mtime.
2. **Sync state records the snapshot time**: the sync state records `capturedAt`, aligned with the `capture` snapshot time, so the "any new changes after the snapshot?" decision window matches the capture itself and avoids window-mismatch false positives.

Tested: `node --check` on index/client/selftest/clientcheck all OK; `selftest` (with new assertions) and `clientcheck` green; BOM and comment openers of every runtime ps1 re-verified.

### 0.4.59 "Load-failure repair / Session duplicates & workspace health" moved into a wrench modal in the top-right toolbar (this update)

The two low-frequency but heavy repair cards — Post-sync load-failure repair (`RepairDepsCard`) and Session duplicates & workspace health (`SessionHealthCard`) — used to tile the Overview section and lengthen the first screen. This release merges them into a **wrench icon** in the top-right header toolbar (between the Advanced toggles gear and the Plugin update download icon).

1. **Wrench entry + modal host**: clicking the wrench opens a "Repair & health" modal reusing the existing `cs-tb-modal` style (same as Local paths, Advanced toggles and Plugin update); the two cards stack vertically. All in-card buttons (diagnose, probe, detect, fix/isolate), backend routes (`/config-sync/repair-deps`, `/config-sync/session-health`), output areas and confirmation dialogs are unchanged.
2. **Mounted on demand, off the first screen**: the modal mounts the cards only when opened, so no diagnostic/detection requests fire while closed; close via backdrop click or the × button. The Overview no longer tiles the two cards — the first screen keeps only metrics, the bundle card and to-do.
3. **Frontend-only reorganization, zero behavior change**: only `client.js` changed (new `tbSvg.wrench`, `showRepair` state, `repairModal` and toolbar button); no new toggles and no `runtime`/script changes, so `docs/TOGGLES.md` is unchanged. Both card components and their `h(...)` mounts are kept, and clientcheck adds wrench-entry and modal-mount contracts.

Tested: `node --check client.js` OK; `npm run verify` (full selftest + clientcheck) green. The modal reuses existing styles; real-machine visuals are subject to the panel render. If a dropdown menu (two items opening separate modals) or in-modal tabs is preferred, it can be adjusted quickly on top of this.

### 0.4.58 Auto-downgrade the "original skill file missing" warning in Skill Evolution after cross-machine sync (this update)

After the 0.4.57 pull on fault machine PC-202506211140, selecting the `dsh-config-sync-plugin-release` card in Skills → Evolution showed a yellow banner "The original skill file was deleted, moved, or cannot be read. Restore the file, or open the skill at a new location and regenerate the draft." The root cause is **not** that the skill body failed to sync (the project-scoped skill body was captured into the `mnemon` folder and restored), but that the **project-scoped update suggestions in the mnemon evolution ledger `mnemon\skills\ledger.json` (`skillKey=project-dsh:*`) hard-code source-machine absolute paths** (e.g. `G:\DeepSeekHarness\...\SKILL.md`, `origin.workspace=G:\DeepSeekHarness\...`). The target machine's AppRoot is `D:\DeepSeekHarness`; the dsh-mnemon backend `original()` loads the skill catalog from `origin.workspace` and requires an exact `resolve(c.path)===resolve(origin.path)` match, so a different drive/workspace yields `missing` and the frontend renders the skillGone banner. User-scoped suggestions (`user-dsh:*`, identical `C:\Users\<user>\.dsh\skills` on both machines) and create suggestions (no original file needed) are unaffected.

After apply restores the mnemon ledger, this release adds a deterministic adaptation (toggle `mnemon.crossMachineEvolution`, default on, synced):

1. **Auto-downgrade orphaned project suggestions**: pending `update` suggestions with `skillKey=project-*` whose `origin.path` does not exist on this machine are set to `dismissed` (full record and evidence kept, reversible), and their linked `ready` drafts are set to `discarded` (matching the mnemon plugin's own "dismiss suggestion" linkage), so they leave the Pending list and no longer show the missing-file banner. The original ledger is backed up before writing to `<DshHome>\backups\mnemon-cross-machine-<timestamp>\skills\ledger.json`.
2. **Only deterministic orphans are touched**: suggestions whose `origin.path` exists locally (same drive/workspace, skill in place) stay pending; `user-dsh:*` are left untouched by default (paths match across machines and are usually portable; add `--include-user` if needed); `create`, adopted and already-dismissed suggestions are untouched; the script is idempotent and repeated apply neither re-downgrades nor re-backs-up.
3. **Offline manual tool** `tools/adapt-mnemon-evolution.mjs`: dry-run by default (reports only the suggestions to downgrade and drafts to discard; no write, no backup); `--apply` performs the downgrade and backs up; `--ledger=<path>` or `--mnemon-dir=<mnemon dir>` selects the ledger, `--dsh-home=<DshHome>` sets the backup root, `--include-user` also handles user-scoped suggestions, `--no-drafts` skips draft linkage, `--out=<result.json>` writes the result to a file (the apply path uses this channel to avoid Electron stdout capture). Exit code 0 on success (incl. dry-run / no candidates), 2 on argument or JSON/IO errors.

**How to restore / re-adopt**: downgrading only changes ledger status and never deletes skills or evidence. If you later restore the skill at `origin.path` on this machine (or re-adopt on the source machine and re-sync the ledger), set the suggestion's `status` back from `dismissed` to `pending`; you can also restore the whole ledger from `backups\mnemon-cross-machine-<timestamp>\skills\ledger.json`. To disable auto-downgrade, turn off `mnemon.crossMachineEvolution` in the panel's Advanced toggles (synced, both machines); off restores the old behavior (orphaned suggestions stay and show the banner).

**Also fixes a 0.4.57 toggle default/sync whitelist drift**: `mnemon.validateJson`, `sessions.autoHideCapture` and `sessions.smArchiveAlign` were already declared with defaults and `sync=true` in `toggles-schema.json`, but `$SyncToggleDefaults` and `$SyncToggleSyncIds` in `runtime/dsh-sync-common.ps1` missed them, so unattended apply fell back to `$false` via `Test-SyncToggle` and they were not exported with settings. This release adds all three (validateJson/autoHideCapture default on, smArchiveAlign default off, all synced) and adds a schema↔defaults consistency regression assertion to selftest.

Tested: all three runtime ps1 parse via AST, `node --check` on tools/index/client OK, `npm run verify` (full selftest + clientcheck) green, including 38 new 0.4.58 fixtures (9 source-contract + 29 runtime dry-run/apply/backup/draft-linkage/no-false-positive/idempotency/bad-JSON/missing-arg/include-user/--out).

### 0.4.57 Mnemon ledger JSON anti-spread + background-session hide capture + session-manager archive alignment (this update)

After the 2026-12-05 10:13 pull on the fault machine PC-202506211140, two symptoms appeared: (1) the Skills page showed a red `Skills Source file is unreadable: ...\mnemon\skills\ledger.json: Expected ',' or '}' ...` banner (the ledger JSON was corrupted by an unescaped quote/backslash inside a skill body's PowerShell string, then spread cross-machine via capture → repo → apply, leaving the Skills page stuck loading); (2) the enhanced workspace tree on the left (rendered by dsh-session-manager 0.7.10) still showed historical sessions that should have been hidden. This release fixes all three layers — capture/restore validation, hide-state capture, and third-party archive-channel alignment:

1. **Mnemon ledger JSON validation on capture/restore (`mnemon.validateJson`, default on, synced)**: before capturing `mnemon\**\*.json`, capture parses each file; a corrupt file only raises a warning and an `invalid-json` sync notice and is **not committed** (the last valid repo version is kept, preventing cross-machine spread). Before restore, apply validates the repo JSON; a corrupt repo file does **not overwrite a valid local ledger** (if the local file is also missing/corrupt, it is backed up to `backups\mnemon-bad-repo-<timestamp>\` and skipped). Neither side mirrors a broken JSON as a normal file. New offline repair tool `tools/repair-mnemon-ledger.mjs` (dry-run by default; `--apply` backs up and quarantines/repairs; `--restore-last-valid` recursively finds the last parseable version from git history and `~/.dsh/backups`; cross-volume rename falls back to copy+unlink; exit codes 0/1/2).
2. **Capture background-session hide state (`sessions.autoHideCapture`, default on, synced)**: the capture workspace manifest previously carried only workspace registration, not `global.archivedSessionIds`, so background sessions hidden in DSH's native channel on machine A (`mnemon-*`, bare uuids — non-`session-` prefix) were lost on machine B. Capture now unions the non-`session-` session ids in each workspace's `sessionIds` with the local `global.archivedSessionIds`, dedupes/sorts them into the repo manifest; apply keeps the existing "repo wins" merge, so hiding is consistent across machines. It only writes the repo manifest and never mutates the source machine's live state.
3. **session-manager workspace-archive channel alignment**: `settings\workspace-archives.json` (mapping to `dsh-session-manager\workspace-archives.v1.json`) is validated before capture/restore; a corrupt file is not committed/overwritten and is backed up, preventing session-manager from throwing `workspace-archives-corrupt` at startup. New `sessions.smArchiveAlign` (default **off**, synced): when enabled, apply aggregates each workspace's background sessions into the session-manager archive file (`archived:true` + `sessionIds`) so the enhanced sidebar hides them via its archive channel. **Granularity caveat**: session-manager workspace archiving means "the whole workspace disappears from the enhanced sidebar" (restorable in its panel), coarser than DSH's per-session hide, so it defaults off; ordinary per-session hiding still goes through `global.archivedSessionIds`.

**Third-party plugin boundary (honest note)**: dsh-session-manager 0.7.10's enhanced sidebar does not filter by DSH native `global.archivedSessionIds` when `filter=all`. 0.4.57 keeps consistency via the archives file channel (sync/validation + optional alignment), but cannot change the third-party plugin's default filter; to see only active sessions in the enhanced sidebar, switch its panel filter to "Active", or validate after upgrading to 0.7.13 separately (this release does not bind to that upgrade).

Sync semantics: mnemon ledgers and archives only gain "do not spread corrupt files" guards on capture/restore; normal file sync is unchanged. autoHide only captures the hide list and never deletes sessions; smArchiveAlign defaults off and, when on, only writes restorable archive records. Tested: all three runtime ps1 parse OK, `node --check` on tools/index/client OK, selftest all green (incl. end-to-end capture→apply and the 19-item 0.4.56 duplicate-session fixtures).

### 0.4.56 Session-id cross-segment duplicate detection / backup isolation + capture dedup (this update)

On peer machine PC-202506211140 the bottom-left Workspace/Sessions panel was empty, the plugin market stayed on "Loading plugin catalog", and dsh-session-manager failed to enable. Root cause: the **same session id existed in multiple workspace segments** — after a workspace path migration (legacy `D:\Backup\Documents\...` alongside the new `C:\Users\...`), old and new copies coexisted; DSH's dsh-workspace scan hit duplicate sessions, failed the whole registry and left workspaceRegistry missing, so dsh-session-manager and other dependents stayed pending and `/session-manager/api/workspaces` returned a 404 empty body (the frontend "Unexpected end of JSON input"). 0.4.55 covered duplicate workspace paths and session cwd/seq guards, but lacked physical same-sid cross-segment detection/prevention. This release closes the gap:

1. **Read-only detection + one-click backup isolation in the panel (existing copies; no automatic move by default)**: new `tools/repair-session-duplicates.mjs` (dry-run / `--plan` / `--apply`) scores an authoritative copy per duplicate sid from workspace-registry ownership + first-frame cwd match + segment encoding; unresolvable orphan groups are flagged ambiguous and skipped. `--apply` only **moves** non-authoritative copies to `~\.dsh\backups\session-dup-<timestamp>\` (same-volume rename, copy+delete fallback on error, RESTORE-README written, reversible, never deleted) and is idempotent. The overview gains a "Session duplicates & workspace health" card (`/config-sync/session-health`, GET read-only / POST `{fix:true}` isolate) listing groups, authority and copies to isolate, with a confirmation and a full-quit/restart hint.
2. **Pull landing read-only warning (apply side)**: `sessions.duplicateDetect` (default **on**, synced) runs a dry-run after pull/restore, writes `session-dup-check.json` and a landing notice when duplicates are found (warn only, never move); `sessions.autoRepairDuplicates` (default **off**, synced) makes apply/post-exit auto-isolate while DSH is stopped only when explicitly enabled (conservative default to avoid locks and accidental moves).
3. **Capture-time per-sid dedup (write-side prevention)**: `sessions.captureDedup` (default **on**, synced) fetches a `--plan` authority table before capture and, while mirroring session files, collects each sid only from its authoritative segment, so multiple on-disk copies are not pushed and later restored as duplicates on another machine; if the plan is unavailable it falls back to full capture (old behavior) and never blocks push.
4. **Conservative restore hook (optional)**: `sessions.applyCanonicalOnly` (default **off**, synced) skips orphan segments that cannot map to a local registered workspace during pull restore (only unmatched `--ws-<id>--` and legacy drive-letter path-style folders; special passthrough names such as `--im-forward-confirm--` are allowed through); off by default to preserve old behavior and avoid dropping intentional passthrough folders.

Sync semantics: conversations still sync across machines; dedup/warning applies at capture and landing. Existing duplicates are isolated manually after review (backup-only, no deletion, no restart block). Verified: node --check, selftest (19 new repair-fixture checks: detection/authority scoring/ambiguous/plan/apply backup/idempotency, plus end-to-end capture->apply), clientcheck (new session-health card assertions) all green.

### 0.4.55 Pull landing-check speedup + third-party plugin API runtime probe (this update)

On peer machine PC-202506211140 a pull stalled for ~10 minutes after the self-check. Root cause: `Invoke-PullContentVerify` hashed all 63115 files on both sides with full SHA256 (the workspace/DSH破甲 slot alone had ~49k files and 49046 noisy diffs), with no progress output. This release adds two performance changes and one self-service diagnostic:

1. **Large-tree degradation + progress + size pre-check (pull speedup)**: new `landing.contentVerifyMaxFiles` (default 20000, 0=unlimited, synced) — when a verify zone/workspace slot has more repo files than the cap, the run only checks existence and skips per-file hashing; new `landing.contentVerifyWorkspace` (default **off**, synced) — workspace slots (scripts, build artifacts and files rewritten by DSH at runtime; cross-machine line endings/local edits create many false diffs) default to existence + count checks only, and per-file hashing can be re-enabled in advanced toggles for strict byte parity. In full-hash zones, file lengths are compared first so size-different files skip both hashes; the loop prints progress every 500 files with elapsed time so it no longer looks frozen. Degraded zones and elapsed time are written to `pull-landing-check.json` under `verify.degraded`.
2. **In-panel read-only plugin API probe (self-service for empty responses)**: the "Post-sync load-failure repair" card gains a "Probe session-manager API" button that fetches `/session-manager/api/annotations` and `/workspaces` from inside the DSH panel browser context (the CLI has no credentials and cannot reach them, but the panel can). It classifies the result as **OK / unauthorized(401/403) / route missing(404, host not loaded) / empty body(200 empty — same root as Unexpected end of JSON input) / server error(5xx) / unreachable-or-not-proxied**, with concrete next steps (fully quit DSH incl. tray and restart; disable then re-enable dsh-session-manager in Plugins; upgrade the third-party plugin if needed). Read-only; it never modifies a plugin.
3. **Cross-machine consistency review**: both machines run app 0.2.2-rc.5, dsh-session-manager 0.7.10, config-sync 0.4.54, with identical 23 deps / 28 bundles — version drift is ruled out. This release makes post-pull plugin runtime health visible in the panel, completing the "deps → route → runtime" diagnosis together with the 0.4.54 dependency repair card.

Sync semantics unchanged (contentVerify/countCompare stay on by default; only the workspace-hash default strategy and the large-tree cap change, both reversible in advanced toggles). Verified: node --check, selftest (incl. end-to-end capture→apply), clientcheck all green.

### 0.4.54 Post-sync "session markers / workspace load failed: Unexpected end of JSON input" fix (this update)

On peer machine PC-202506211140 after sync, the UI showed "session markers load failed / workspace load failed: Unexpected end of JSON input". Investigation proved all on-disk JSON valid and the local service healthy after restart; the root cause was an empty-body API response from the plugin host during the sync/reinstall window (`response.json()` on an empty body). Three plugin-side hardening changes:

1. **capture auto-aligns the lockfile (source fix)**: before copying `pnpm-lock.yaml`, capture.ps1 compares `profile/package.json` against the bare-version deps in the lock (focus: dsh-config-sync-plugin); on mismatch it runs the bundled pnpm `install --lockfile-only` to refresh and re-checks, with a clear warning on failure. Previously, after a market/self-update bumped the plugin, package.json changed while the lock stayed old (measured on the main machine: package.json=0.4.53, lock=0.4.50); a peer machine's `--frozen-lockfile` then failed with ERR_PNPM_OUTDATED_LOCKFILE and only `--no-frozen-lockfile` soft fallback saved it—if that also failed, the plugin host never loaded and APIs returned empty bodies.
2. **One-click diagnose/repair in the panel (fallback)**: new `/config-sync/repair-deps` route (GET read-only diagnosis / POST `{fix:true}` repair) wrapping `tools/repair-profile-deps.mjs` (missing link targets, missing node_modules, version drift, unresolvable bundles; `--fix` rewrites fixable links and runs pnpm install). A new "Post-sync load-failure repair" card in the sync panel shows diagnosis and repair output, and reminds the user to fully quit DSH (incl. tray) and restart afterwards.
3. **Pre-sync DSH-exit guard reviewed**: sync.ps1 pull and restore.ps1 both Die when DSH is running without `-Force` (present since 0.4.53), preventing half-updated profile/node_modules overwrites; both paths verified.

Sync semantics unchanged. Verified: node --check (index.js/client.js), capture.ps1 parse + UTF-8 BOM, selftest, clientcheck all green.

### 0.4.53 Restore verify limit + skeleton self-check + dsh-bundle refresh (this update)

0.4.53 three anti-silent-failure enhancements:
1. **Restore verify limit**: post-restore per-file SHA256 gains `restore.verifyMaxFiles` (default 5000, 0=unlimited). Skills/presets trees can be large; exceeding the limit samples the first N files in manifest order and marks the rest skipped—problem-detection ability preserved, runtime bounded.
2. **Skeleton self-check**: apply.ps1 / capture.ps1 now `Select-String` for `Expand-BundlePartition` before sourcing dsh-bundle.ps1; missing triggers a `Copy-Item` from the plugin runtime copy into the repo skeleton; if the runtime also lacks it, a clear error with a fix path is shown (root cause: 0.4.40 added dsh-bundle.ps1 but the skeleton manifest didn't catch up; a peer machine reset to origin/main then apply called Expand-BundlePartition and crashed—real incident 2026-12-04 PC-202506211140).
3. **Pre-push skeleton refresh**: sync.ps1 after capture, before git add, aligns the 7 executables (incl. dsh-bundle.ps1) by SHA256 to the plugin version, prints `Ok 已把仓库骨架对齐到插件版本：{N} 个执行体`.

Sync semantics unchanged. Verified: all four node --check, selftest (incl. end-to-end capture->apply), clientcheck green.

### 0.4.52 Quota overflow fix (this update)

0.4.52 quota overflow fix: session-log guard backup location moved from inside the config-sync repo to the local DshHome (backups\session-log-guard), aligned with apply.ps1. Previously capture.ps1 wrote zstd session-log backups into conversations\_session-log-guard-backup inside the repo; they only grew and measured 573MB, exhausting the Gitee 1GB quota and rejecting all later pushes. Backups no longer enter the sync repo; .gitignore prevents recurrence. Bug fix only, sync semantics unchanged.

### 0.4.51 Connector account credentials sync (this update)

Adds a "Connector accounts" sync group: whitelists `~/.dsh/.trae-auth*.json` and `workbuddy-vault/<region>/<accountId>.json` so Trae / WorkBuddy accounts and models can be reused on the target machine alongside `profile/cordis.patch.yml`. Credential files contain plaintext tokens and are written only to the user's private config-sync repository; device salt, heartbeat, desktop app auth folders, Trae storage.json and caches are excluded. Restart/reload DSH after restore. Verified: all four node --check, selftest (incl. end-to-end capture->apply), clientcheck green.

### 0.4.50 Bundling card declutter (this update)

The bundling card is decluttered: the "Bundled candidates" block is not rendered at all when empty (no more "no candidates" placeholder) — title and list appear only with content. The "Decided" block likewise hides when empty, and collapses by default when non-empty: only title + count + expand arrow show; click the header to expand, click again to collapse. Front-end display-only enhancement; bundling/sync semantics unchanged.

### 0.4.49 Bundling card polish + probe toggle (this update)

Bundling card styling reworked: section eyebrows (Bundled candidates / Local probe / Decided) + dots + rounded rows + badges for a clearer hierarchy. The "bundled candidates" list also gets Bundle/Skip buttons for direct decisions with auto-refresh; decided slots (include/exclude hits) no longer appear there. A new advanced toggle bundle.probeEnabled (**off by default**, to avoid accidental local disk scans) controls the Probe button — enable it in advanced toggles when needed. UI/style-only enhancement, sync semantics unchanged.
### 0.4.48 Link bundling decisions to advanced toggles (this update)

Each probed candidate now has "Bundle / Skip" buttons: clicking writes the slot into the advanced toggles `bundle.includeSlots` / `bundle.excludeSlots` (visible in the advanced-toggles panel and synced to the other machine). Decided slots no longer appear in auto-probe results; they move to a dedicated "Decided" section with one-click undo. UI-only enhancement, bundling/sync semantics unchanged.
### 0.4.47 Add a probe button to the bundling card (this update)

The static big-dir bundling card now has a "Probe now" button: it scans local source dirs across all three partitions (workspace / plugin-data / extra) and lists every slot eligible for bundling but not yet bundled (with partition badge, file count, decision reason and local path). The decision matches the real bundling logic (structure marker / file-count threshold / force-include whitelist / exclude blacklist). Previously the card only showed repo-side already-bundled candidates (cached), so local eligible-but-unbundled dirs were invisible. Feature addition only, sync semantics unchanged.
### 0.4.46 Static big-directory bundling generalized to all sync partitions (this update)

Previously bundles only worked for directories already under repo `workspace\<slot>\`; large trees in `plugin-data` and `extra` were ignored even when force-included. Now every synced big directory can use bundling: manifest keys are partition-prefixed (workspace keeps the plain name for backward compatibility, plugin-data/extra use `partition:slot`, so same-named slots never collide); `includeSlots`/`excludeSlots` accept both bare slot names and `partition:slot`, with exclude taking priority; capture wires the bundle fast path into plugin-data/extra (fingerprint from the local source dir, packing from the repo-side normalized dir, so autoRelease no longer causes write-back/delete churn); apply restores plugin-data/extra from bundles first; the panel candidate scanner now covers all three partitions instead of workspace only. Sync semantics unchanged. Verified: selftest all green (incl. end-to-end capture->apply), clientcheck all green, three end-to-end runtime probes pass.
### 0.4.45 bundle repack string-format crash fix (this update)

Fix push failing with `tar.exe: Can't convert a path to a wchar_t string`: when a workspace contains Chinese filenames, the old bundle packer used `tar -T <listfile>`, and Windows tar.exe decoded the UTF-8 list with the system locale and failed. It now hardlinks the current slice into a stage dir and runs `tar -czf <pkg> .` on the whole dir, bypassing list encoding entirely; the unpack side skips the `./` first entry accordingly. Chinese-named workspaces such as DSH破甲 no longer abort a push. Bug fix only, sync semantics unchanged.
### 0.4.36 Update-notes formatting (this update)

Update notes in "Check for updates" now render as a dedicated block with `##` headings, `1)` list items and paragraphs on separate lines, instead of one squashed line. UI only, no sync changes.
### 0.4.37 Dialog conversion (this update)

Local paths now opens in a dialog via the header folder icon, no longer a page section or jump tab; card borders/backgrounds/shadows removed inside the Local paths and Plugin update dialogs. UI only, no sync changes.
### 0.4.38 Cross-version update notes (this update)

Update notes now list every version in between the current and target version with its release note (previously only the target showed). Display-only change, no sync changes.
### 0.4.39 Header toolbar three-row layout (this update)

The header toolbar is now three stacked blocks: icon buttons, auto-sync switches, then Pull/Push buttons; overall height compressed to 92px so it no longer exceeds the title row. UI-only layout change, no sync changes.
### 0.4.40 Static big-directory bundles (this update)

Large rarely-changing small-file trees now use a local cache index + content-addressed bundles: one fingerprint per push, zero deep hashes on cache hits; a 50k-file push drops from minutes to seconds. New bundle toggle category (force-include / exclude slots), dual-write default. Speed only, sync semantics unchanged.
### 0.4.41 Cross-machine session hidden-state consistency (this update)

Fix hidden-state divergence after pull: hiding and unhiding now both propagate. Hidden state is repo-authoritative, keeping only local-only sessions hidden; session content untouched.
### 0.4.42 Faster panel status loading (this update)

Opening the config-sync panel no longer waits seconds: candidate scanning now reads the cache index plus a 5-minute result cache; cold 2058ms->113ms (18x), warm 0ms. Performance only, sync semantics untouched.
Detailed test data is in each version's Release Notes.
