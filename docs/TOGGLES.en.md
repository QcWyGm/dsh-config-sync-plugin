# Advanced toggles

Every behaviour switch of dsh-config-sync in one place: 8 groups, 46 toggles.

**The definition source is [`toggles-schema.json`](../toggles-schema.json)** — this document is generated from it (`node tools/gen-toggles-doc.mjs`), and so is the panel section. Change the schema, regenerate, and both stay in step.

Values live in `~/.dsh/config-sync-toggles.json`, and only entries that differ from the default are written there.
Items marked **synced** are exported to `<repo>/settings/config-sync-toggles.json` on push and merged back on pull, so both machines end up with the same policy. Items marked **local only** are this machine's own decisions and never travel.

## Plugin-declared toggles (0.4.31)

Toggle ids are not hard-coded to one plugin any more. [`plugin-toggle-registry.json`](../plugin-toggle-registry.json) declares each plugin's `dataDirToken` and its `partitions`; each partition names a `toggleId` defined here in `toggles-schema.json` plus `match` patterns for the files it owns. The runtime reads the registry, so a new plugin needs only a registry entry plus a schema toggle — the ps1 scripts stay untouched. Toggles sourced this way are marked **plugin-declared** in the panel.

```json
{ "version": 1, "plugins": [{ "id": "new-plugin", "dataDirToken": "{{APP_ROOT}}/new-plugin", "group": "new-plugin",
  "partitions": [{ "toggleId": "mirror.newPluginData", "match": ["data/**", "state/**"] }] }] }
```

If a plugin writes data to `<DshHome>\<plugin>\`, it is collected automatically; use `dataDirToken` only for other locations.

## How to change them

1. Open the panel → click **Toggles** at the top right of the header (fixed there, visible while scrolling) → the dialog opens.
2. Change what you need. Each row shows the label, a one-line description and a ⚠ consequence line.
3. **Save** writes `config-sync-toggles.json`; synced items are also written into the repo immediately, so the other machine picks them up on its next pull.
4. **Cancel** discards the draft. **Reset to defaults** restores the factory values — and the factory values are exactly the ones that keep both machines identical. Either way you still have to click Save.

Changes take effect on the next capture / apply / restore. Nothing needs a restart, and nothing runs synchronously in the panel.

## compare · Change detection

Decides whether a local file counts as changed. Turn the wrong one off and edits never reach the repo — the number one source of missed syncs. Leave these alone.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `compare.deepVerify` | bool | on | — | **synced** |
| `compare.fastPath` | bool | off | — | **synced** |
| `compare.binaryRawHash` | bool | on | — | **synced** |
| `compare.binaryExts` | list | 28 entries | — | **synced** |
| `compare.hybridMode` | bool | on | — | **synced** |
| `compare.fastPathExts` | list | 28 entries | — | **synced** |

### `compare.deepVerify` — Full-content hash compare

- **What it does**：Hash every file instead of guessing from size + mtime.
- **⚠ Risk (what happens if you set it the other way)**：Off means size+mtime fast path: a same-size file whose mtime is not newer than the repo copy is treated as unchanged, so a real edit never reaches the repo.
- **Wired in**：`capture.ps1 Test-TreeFileChanged`

### `compare.fastPath` — Allow size+mtime fast path

- **What it does**：Only effective when full-content hashing is off. Speeds up big trees.
- **⚠ Risk (what happens if you set it the other way)**：On accepts missed syncs: same-size edits with an older mtime never reach the repo.
- **Wired in**：`capture.ps1 Test-TreeFileChanged`

### `compare.binaryRawHash` — Hash binaries as raw bytes

- **What it does**：Files matching the binary extension list are hashed as raw bytes, with no UTF-8 decode or CRLF normalization.
- **⚠ Risk (what happens if you set it the other way)**：Off decodes .zstd session logs as text: two files differing by one invalid UTF-8 byte hash identically after normalization, so the change is silently dropped.
- **Wired in**：`capture.ps1 Get-NormalizedHash`

### `compare.binaryExts` — Binary extension list

- **What it does**：These extensions are compared and copied as raw bytes. One per line.
- **⚠ Risk (what happens if you set it the other way)**：Missing a compressed stream such as .zstd distorts the hash; missing images or fonts lets text normalization corrupt them.
- **Wired in**：`capture.ps1 Get-NormalizedHash / CopyTrackedTokens / NormalizeTree`

### `compare.hybridMode` — Hybrid hash for large files

- **What it does**：Small text files are still fully hashed so no content is lost; large files, binaries and session logs use a fast-path check when size and mtime are unchanged, speeding up push scans.
- **⚠ Risk (what happens if you set it the other way)**：If a fast-path file changes but an external tool preserves its mtime, that change can be missed this round; the next change to that file for any reason is still captured.
- **Wired in**：`runtime/capture.ps1`

### `compare.fastPathExts` — Fast-path file extensions

- **What it does**：Large files with these extensions use the fast path under hybridMode. One per line.
- **⚠ Risk (what happens if you set it the other way)**：Included extensions can be missed if file content changes but mtime does not.
- **Wired in**：`runtime/capture.ps1`

## mirror · Mirror deletion

Delete the repo copy when it no longer exists locally. **The only group that destroys cloud copies**: the original seven are off by default, while four new mnemon subfolder toggles are on by default so no content is missing across machines. Those four come from declarations in `plugin-toggle-registry.json` (marked "plugin-declared" in the panel); future plugins can declare their own sub-toggles the same way, without changing the ps1 code. Keep the original seven off until you have confirmed everything is pushed, then enable one at a time.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `mirror.workspace` | bool | off | — | **synced** |
| `mirror.session` | bool | off | — | **synced** |
| `mirror.skills` | bool | off | — | **synced** |
| `mirror.pluginData` | bool | off | — | **synced** |
| `mirror.extra` | bool | off | — | **synced** |
| `mirror.respectRules` | bool | on | — | **synced** |
| `mirror.deleteCloud` | bool | off | — | **synced** |
| `mirror.mnemonRuntime` | bool | on | — | **synced** |
| `mirror.mnemonDocuments` | bool | on | — | **synced** |
| `mirror.mnemonSkills` | bool | on | — | **synced** |
| `mirror.mnemonMarket` | bool | on | — | **synced** |

### `mirror.workspace` — Mirror-delete workspace files

- **What it does**：Delete files and whole slots under workspace\<slot>\ that no longer exist locally.
- **⚠ Risk (what happens if you set it the other way)**：On, a file that grew past 100MB or hit an ignore rule looks deleted locally, so the repo copy is wiped and the other machine can never get it back.
- **Wired in**：`capture.ps1 工作区块`

### `mirror.session` — Mirror-delete conversations

- **What it does**：Delete conversation files under conversations\ that no longer exist locally.
- **⚠ Risk (what happens if you set it the other way)**：Sessions filtered out by an unchecked scope or a failed mapping get their repo copies deleted; conversations cannot be regenerated.
- **Wired in**：`capture.ps1 会话块 541-548`

### `mirror.skills` — Mirror-delete skills

- **What it does**：Delete skill folders under skills\ that no longer exist locally.
- **⚠ Risk (what happens if you set it the other way)**：Renaming or moving a skill on one machine deletes the cloud copy, and the other machine loses that skill on the next pull.
- **Wired in**：`capture.ps1 Sync-SkillsCapture`

### `mirror.pluginData` — Mirror-delete plugin data

- **What it does**：Delete plugin-data files under plugin-data\<slot>\ that no longer exist locally.
- **⚠ Risk (what happens if you set it the other way)**：Files blocked by the exclude list, the size cap or the credential sniff look absent; the old code deleted the repo copy and with it the only remaining one.
- **Wired in**：`capture.ps1 插件数据块`

### `mirror.extra` — Mirror-delete extra paths

- **What it does**：Delete extra-path files under extra\<item>\ that no longer exist locally.
- **⚠ Risk (what happens if you set it the other way)**：Same as plugin data: rule-blocked files look deleted.
- **Wired in**：`capture.ps1 额外路径块`

### `mirror.respectRules` — Rule-blocked files are not deletions

- **What it does**：Before mirroring a delete, confirm the file is truly gone locally rather than blocked by an ignore rule, the size cap or the credential sniff.
- **⚠ Risk (what happens if you set it the other way)**：Off restores the old behavior: any missing source path deletes the repo copy, with no distinction between a real delete and a rule.
- **Wired in**：`capture.ps1 各镜像删除分支`

### `mirror.deleteCloud` — Delete cloud copy on uncheck

- **What it does**：Whether unchecking a group or item in Sync content also deletes the repo copy.
- **⚠ Risk (what happens if you set it the other way)**：Destructive: unchecking means "skip for now", but with this on it means "delete the cloud copy now". Not reversible.
- **Wired in**：`dsh-sync-common.ps1 Test-SyncDeleteCloud`

### `mirror.mnemonRuntime` — Sync memory runtime data (runtime / data / state)

- **What it does**：Covers mnemon's runtime/, data/ and state/ folders: memory capture, memory bodies and runtime state.
- **⚠ Risk (what happens if you set it the other way)**：Off means these folders are not pushed to the repo; the other machine's pull will not include them (content will be missing).
- **Wired in**：`runtime/capture.ps1,runtime/apply.ps1`

### `mirror.mnemonDocuments` — Sync memory documents (documents/)

- **What it does**：Covers mnemon's documents/ folder: managed project documents.
- **⚠ Risk (what happens if you set it the other way)**：Off means these folders are not pushed to the repo; the other machine's pull will not include them (content will be missing).
- **Wired in**：`runtime/capture.ps1,runtime/apply.ps1`

### `mirror.mnemonSkills` — Sync memory evolution data (trajectories / versions / evals / ledger / preferences / budget)

- **What it does**：Covers mnemon's skills/trajectories, skills/versions, skills/evals.json, ledger.json, preferences.json and auto-adoption-budget.json: trajectories, versions, eval results, ledger, preferences and auto-adoption budget.
- **⚠ Risk (what happens if you set it the other way)**：Off means these folders are not pushed to the repo; the other machine's pull will not include them (content will be missing).
- **Wired in**：`runtime/capture.ps1,runtime/apply.ps1`

### `mirror.mnemonMarket` — Sync memory skill market (skills/market/)

- **What it does**：Covers mnemon's skills/market/ folder: skill-market data. On by default because no content may be missing.
- **⚠ Risk (what happens if you set it the other way)**：Off means these folders are not pushed to the repo; the other machine's pull will not include them (content will be missing).
- **Wired in**：`runtime/capture.ps1,runtime/apply.ps1`

## limits · Scope & limits

Depth, file counts, report sizes. Before 0.4.27 overflow was silent: files never reached the repo and the panel said nothing. Every overflow now writes a skipped notice, but **the files still do not sync** — watch the notices.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `limits.pluginDataMaxFiles` | number | 4000 | 100–200000 | **synced** |
| `limits.pluginDataMaxDepth` | number | 8 | 1–32 | **synced** |
| `limits.truncationNotice` | bool | on | — | **synced** |
| `limits.defaultWorkspaceFiles` | bool | off | — | **synced** |
| `limits.sessionProjcache` | bool | off | — | **synced** |

### `limits.pluginDataMaxFiles` — Plugin-data files per slot

- **What it does**：Maximum files collected per plugin folder.
- **⚠ Risk (what happens if you set it the other way)**：Overflow used to return silently with no warning and no manifest field. It now records a skipped notice, but the files still do not sync.
- **Wired in**：`dsh-sync-common.ps1 Get-PluginDataFiles`

### `limits.pluginDataMaxDepth` — Plugin-data depth limit

- **What it does**：Maximum recursion depth when scanning a plugin folder.
- **⚠ Risk (what happens if you set it the other way)**：Files deeper than this never arrive, silently in the old code. Deep folders are usually excluded anyway.
- **Wired in**：`dsh-sync-common.ps1 Get-PluginDataFiles`

### `limits.truncationNotice` — Notice on truncation

- **What it does**：Write a skipped notice when an enumeration or report hits its cap instead of dropping it silently.
- **⚠ Risk (what happens if you set it the other way)**：Off means nothing is reported: files are missing and the panel stays quiet.
- **Wired in**：`dsh-sync-common.ps1 / capture.ps1`

### `limits.defaultWorkspaceFiles` — Sync default-workspace files

- **What it does**：Whether the default workspace's files are synced too.
- **⚠ Risk (what happens if you set it the other way)**：Its folder name encodes the local WorkspaceHome path, so on the other machine the files land in a folder DSH cannot resolve by its own encoding.
- **Wired in**：`capture.ps1 工作区块 / apply.ps1`

### `limits.sessionProjcache` — Sync session projection cache

- **What it does**：Whether storages\session_projcache\sessions is captured and restored.
- **⚠ Risk (what happens if you set it the other way)**：On carries A's token accounting to B, where compaction may never trigger and long sessions overflow the context.
- **Wired in**：`capture.ps1 会话块 / apply.ps1 会话还原`

## restore · Backup & restore

Whether Restore really writes the pre-sync config back. Measured on 0.4.27: a 680-file snapshot restored 21 files (3.1%) with zero verification. Defaults here are "restore everything" plus per-file verification.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `restore.snapshotTypeGuard` | bool | on | — | local only |
| `restore.skills` | bool | on | — | **synced** |
| `restore.presets` | bool | on | — | **synced** |
| `restore.pluginData` | bool | on | — | **synced** |
| `restore.extra` | bool | on | — | **synced** |
| `restore.mnemon` | bool | on | — | **synced** |
| `restore.rollbackToPoint` | bool | off | — | local only |
| `restore.verifyAfterWrite` | bool | on | — | **synced** |
| `restore.settingsSelfBackup` | bool | on | — | **synced** |
| `restore.pruneBackup` | bool | on | — | **synced** |

### `restore.snapshotTypeGuard` — Validate snapshot type

- **What it does**：Accept only profile snapshots (package.json name dsh-profile-* or a dsh.profile block); plugin snapshots are rejected.
- **⚠ Risk (what happens if you set it the other way)**：Off, restore.ps1 without -BackupDir picks the newest snapshot; 30 of 41 here are plugin snapshots. Measured: it selects plugin-0.4.27-20261128-175903 and rewrites profile package.json from 23 deps to 1, cordis.patch.yml from 30310 B to 862 B, and moves 34 files away.
- **Wired in**：`restore.ps1 来源选择`

### `restore.skills` — Restore skills

- **What it does**：Write skills\ from the snapshot back to <DshHome>\skills.
- **⚠ Risk (what happens if you set it the other way)**：The old version had no such path: all 184 backed-up skill files were unreachable.
- **Wired in**：`restore.ps1 还原段`

### `restore.presets` — Restore agent presets

- **What it does**：Write presets\ from the snapshot back to <DshHome>\.agent-presets.
- **⚠ Risk (what happens if you set it the other way)**：Same as above; unreachable before.
- **Wired in**：`restore.ps1 还原段`

### `restore.pluginData` — Restore plugin data

- **What it does**：Write plugin-data-*\ back to the matching plugin folders.
- **⚠ Risk (what happens if you set it the other way)**：Unreachable before: 467 plugin-data files in one snapshot (308 of them doubao-browser-profile) could not be restored.
- **Wired in**：`restore.ps1 还原段`

### `restore.extra` — Restore extra paths

- **What it does**：Write extra\ content back to the paths registered in config-sync-extra.json.
- **⚠ Risk (what happens if you set it the other way)**：Unreachable before.
- **Wired in**：`restore.ps1 还原段`

### `restore.mnemon` — Restore memory data

- **What it does**：Write mnemon-old\ from the snapshot back to <AppRoot>\mnemon.
- **⚠ Risk (what happens if you set it the other way)**：Neither the panel nor post-exit ever passed -WithMnemon, so this data could never be restored.
- **Wired in**：`restore.ps1 -WithMnemon / post-exit.ps1 / index.js`

### `restore.rollbackToPoint` — Roll back to the snapshot point

- **What it does**：Move files created after the snapshot out of profile and prune extra plugins from node_modules.
- **⚠ Risk (what happens if you set it the other way)**：post-exit used to force it on. Measured against a correct config snapshot it moves 31 files away, and the settings write-back and the rollback run in the wrong order, so a file just written is moved away again.
- **Wired in**：`restore.ps1 -RollbackToPoint / post-exit.ps1`

### `restore.verifyAfterWrite` — Verify each file after write

- **What it does**：After restoring, hash every written file and compare it with the snapshot source.
- **⚠ Risk (what happens if you set it the other way)**：Off leaves restore with no verification at all — the old version had zero hash checks and still exited 0 on a broken write.
- **Wired in**：`restore.ps1 校验段`

### `restore.settingsSelfBackup` — Back up settings before write

- **What it does**：Copy the 15 plugin settings files under settings\ into manual-<stamp> before overwriting.
- **⚠ Risk (what happens if you set it the other way)**：The old safety backup copied only 7 files; the 14-15 settings files were overwritten with no backup.
- **Wired in**：`restore.ps1 自保备份`

### `restore.pruneBackup` — Back up before pruning

- **What it does**：Back up local files before -PruneWorkspace / -PruneSkills delete them.
- **⚠ Risk (what happens if you set it the other way)**：The old -PruneWorkspace called Remove-Item with no backup at all.
- **Wired in**：`apply.ps1 裁剪段`

## landing · Landing verification

After a pull, check that what landed locally really matches the repo. 0.4.27 verified 7 structural rules and not a single byte — losing half the files still reported success.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `landing.contentVerify` | bool | on | — | **synced** |
| `landing.countCompare` | bool | on | — | **synced** |
| `landing.contentVerifyWorkspace` | bool | off | — | **synced** |
| `landing.contentVerifyMaxFiles` | number | 20000 | 0–200000 | **synced** |
| `landing.blockOnFail` | bool | off | — | local only |

### `landing.contentVerify` — Per-file hash compare

- **What it does**：Hash every file that exists in the repo and should exist locally; mismatches become landing notices.
- **⚠ Risk (what happens if you set it the other way)**：Off means content loss can never be detected at landing time — which is exactly the old behavior.
- **Wired in**：`apply.ps1 Test-PullLanding`

### `landing.countCompare` — File count compare

- **What it does**：Compare repo file counts with local file counts per category and record the delta in pull-landing-check.json.
- **⚠ Risk (what happens if you set it the other way)**：Off leaves only directory-count comparison; losing half the files in one folder stays invisible.
- **Wired in**：`apply.ps1 Test-PullLanding`

### `landing.contentVerifyWorkspace` — Per-file hash for workspace slots

- **What it does**: Also SHA256-hash user workspace files under `workspace\<slot>` during the pull landing check. Default **off**: workspaces often contain scripts, build artifacts and files rewritten by DSH at runtime, so cross-machine line endings/local edits create many noisy diffs (measured on one machine: a ~49k-file slot reported 49046 differences), and full hashing stalls pull finalization for ~10 minutes. When off, workspaces are checked for existence and total counts only; the pull restore itself is byte-preserving, so missing files are still reported.
- **⚠ Risk (what happens if you set it the other way)**: On, workspace content mismatches flood the landing notices and slow finalization; off hides workspace content-level differences at landing time. Turn on only for strict byte parity.
- **Wired in**: `apply.ps1 Invoke-PullContentVerify`

### `landing.contentVerifyMaxFiles` — Landing verify per-zone file cap

- **What it does**: When a verify zone/workspace slot has more repo files than this, the run degrades to existence-only (no per-file hash); `0` = no cap. Default 20000, synced.
- **⚠ Risk (what happens if you set it the other way)**: Lower skips hashing sooner (faster pull, less content coverage); higher or 0 stalls on large trees. Suggested 10000–50000.
- **Wired in**: `apply.ps1 Invoke-PullContentVerify`

### `landing.blockOnFail` — Block on verification failure

- **What it does**：Make apply.ps1 exit non-zero when landing verification fails, so sync.ps1 treats the pull as failed.
- **⚠ Risk (what happens if you set it the other way)**：Default is notice-only; blocking lets one mismatch fail the whole pull and can leave DSH half-landed. Turn on when exact parity is required.
- **Wired in**：`apply.ps1 Test-PullLanding`

## notices · Notices & summary

Which problems get recorded and shown. Nothing ever emitted the skipped kind in 0.4.27 and the one-line summary dropped landing — so "something did not sync" never surfaced.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `notices.emitSkipped` | bool | on | — | **synced** |
| `notices.summaryIncludeLanding` | bool | on | — | **synced** |
| `notices.maxPerGroup` | number | 5 | 1–200 | **synced** |
| `notices.crossProcessMerge` | bool | on | — | local only |

### `notices.emitSkipped` — Emit skipped notices

- **What it does**：Write a skipped notice on enumeration overflow, report truncation and rule-blocked files.
- **⚠ Risk (what happens if you set it the other way)**：Off leaves that group permanently empty, which is what the old code did everywhere.
- **Wired in**：`dsh-sync-common.ps1 / capture.ps1 / apply.ps1`

### `notices.summaryIncludeLanding` — Include landing in summary

- **What it does**：Report the landing count in the one-line summary too.
- **⚠ Risk (what happens if you set it the other way)**：Off, the summary covers 6 kinds only and landing failures never surface there.
- **Wired in**：`dsh-sync-common.ps1 Get-SyncNoticesSummary`

### `notices.maxPerGroup` — Entries printed per group

- **What it does**：How many entries each kind shows in the post-exit window; the rest fold into "…and N more".
- **⚠ Risk (what happens if you set it the other way)**：Smaller hides the scale, larger makes the window long. The full list is always in sync-notices.json and the panel.
- **Wired in**：`post-exit.ps1 Show-NoticesSummary`

### `notices.crossProcessMerge` — Merge notice list across processes

- **What it does**：Re-read sync-notices.json from disk and merge before each write instead of overwriting it whole.
- **⚠ Risk (what happens if you set it the other way)**：Off, concurrent push and pull overwrite each other's entries.
- **Wired in**：`dsh-sync-common.ps1 Add-SyncNotice`

## safety · Sync safety

Overrides, conflict backups, big-file fingerprints, pending scans. These decide how much the sync decides on its own, and whether the pending count on the panel is honest.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `safety.forceOverride` | bool | off | — | local only |
| `safety.conflictBackupHash` | bool | on | — | **synced** |
| `safety.fingerprintFull` | bool | on | — | **synced** |
| `safety.localPendingFullScan` | bool | on | — | local only |

### `safety.forceOverride` — Auto-sync overrides the behind check

- **What it does**：Whether post-exit passes -Force to sync.ps1, bypassing the "cloud is ahead" stop.
- **⚠ Risk (what happens if you set it the other way)**：post-exit.ps1:810 hard-coded Force=$true, so the behind check never stopped an automatic push; mirror deletes could wipe cloud-only files that cannot be regenerated.
- **Wired in**：`post-exit.ps1 $syncArgs`

### `safety.conflictBackupHash` — Hash-check conflict backups

- **What it does**：Verify the saved local copy with SHA256 instead of comparing lengths.
- **⚠ Risk (what happens if you set it the other way)**：Off compares length only, so a same-length but different backup counts as saved and "use local" writes back a corrupt copy.
- **Wired in**：`sync.ps1 New-ConflictReport`

### `safety.fingerprintFull` — Full fingerprint for big files

- **What it does**：Hash big files whole when deciding pending changes instead of sampling.
- **⚠ Risk (what happens if you set it the other way)**：Off samples size + first 128KB + middle 16KB + last 128KB, so a middle-segment edit looks unchanged and the panel claims it is synced.
- **Wired in**：`index.js contentFingerprint`

### `safety.localPendingFullScan` — No time budget for the pending scan

- **What it does**：Drop localPending's 1500 ms budget and 20000-file cap and scan to completion.
- **⚠ Risk (what happens if you set it the other way)**：On makes the pending count slower on big workspaces but stops it from under-reporting when the scan is cut short.
- **Wired in**：`index.js localPending`

## selftest · Self-test

What `tools/selftest.mjs` actually verifies. Across 1936 lines and 404 assertions in 0.4.27, the .ps1 files ran zero times — every check greps the source.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `selftest.endToEnd` | bool | on | — | local only |
| `selftest.isolatedHome` | bool | on | — | local only |
| `selftest.repoAutoDetect` | bool | on | — | local only |

### `selftest.endToEnd` — Run the real scripts end to end

- **What it does**：Actually run capture.ps1 → apply.ps1 in a temp sandbox and compare file hashes on both sides.
- **⚠ Risk (what happens if you set it the other way)**：Off returns to pure string assertions: grepping the source for a line, with zero runtime coverage of missed syncs, wrong deletes or restore gaps.
- **Wired in**：`tools/selftest-e2e.mjs`

### `selftest.isolatedHome` — Self-test uses an isolated DSH_HOME

- **What it does**：Run the whole suite in a temp directory and never touch the real settings / scope / conflict files.
- **⚠ Risk (what happens if you set it the other way)**：Off makes the suite write real user config (the old code backed up and restored by hand with no try/finally), so a mid-run throw leaves it modified.
- **Wired in**：`tools/selftest-env.mjs`

### `selftest.repoAutoDetect` — Auto-detect the repo path

- **What it does**：Find the dsh-config repo automatically when no argument is given.
- **⚠ Risk (what happens if you set it the other way)**：Off restores the default D:\dsh-config; here the repo is G:\dsh-config, so the only content-level assertion degrades to SKIP.
- **Wired in**：`tools/selftest.mjs detectRepo()`

## Recipe: "both machines must be identical, nothing may be lost"

These are the settings that actually decide content loss. Everything else is ergonomics.

| Setting | Value | Why |
|---|---|---|
| `compare.deepVerify` | **on** | Hash every file. Off means a same-size file with an older mtime is treated as unchanged and never reaches the repo. |
| `compare.fastPath` | **off** | The size+mtime shortcut. On accepts missed syncs. |
| `compare.binaryRawHash` | **on** | Otherwise `.zstd` session logs get decoded as text and two different files hash identically. |
| `mirror.*` (original 7) | **off** | Every one of them deletes the cloud copy. A file that grew past 100MB or hit an ignore rule looks "deleted locally" and the repo copy is wiped. |
| `mirror.mnemonRuntime` / `mirror.mnemonDocuments` / `mirror.mnemonSkills` / `mirror.mnemonMarket` | **on** | Keep every mnemon subfolder pushed; off means that folder never reaches the repo and the other machine ends up without it. |
| `limits.truncationNotice` | **on** | So an enumeration cap shows up as a skipped notice instead of silence. |
| `landing.contentVerify` | **on** | Per-file hash compare after a pull. Without it, content loss at landing time is invisible. |
| `landing.countCompare` | **on** | Per-category file counts. Without it, losing half a folder looks fine. |
| `landing.contentVerifyWorkspace` | **off** | Workspace slots skip per-file hashing by default to avoid false diffs and pull stalls; enable for byte parity. |
| `landing.contentVerifyMaxFiles` | **20000** | Zones/slots over the cap degrade to existence-only; 0 = unlimited. |
| `landing.blockOnFail` | **on** *(optional)* | Fails the pull instead of only warning. Choose this when parity matters more than a half-landed DSH. |
| `restore.verifyAfterWrite` | **on** | Hashes every restored file against the snapshot. |
| `safety.fingerprintFull` | **on** | Whole-file fingerprints for big files; otherwise a middle-segment edit looks unchanged. |
| `safety.localPendingFullScan` | **on** (the default) | Drops the 1500 ms / 20000-file budget so the pending count cannot under-report. |
| `notices.emitSkipped` + `notices.summaryIncludeLanding` | **on** | Otherwise skipped work and landing failures never appear. |

## How a toggle travels

```
machine A                                   repo                                  machine B
────────────                                ────                                  ─────────
panel Save                                                                         
  → ~/.dsh/config-sync-toggles.json                                                
  → (synced items only)  ────────────────→  settings/config-sync-toggles.json      
                                              │                                    
                                     git push │                        git pull    
                                              ▼                                    
                                                          apply.ps1 → Import-SyncTogglesFromRepo
                                                                     → ~/.dsh/config-sync-toggles.json
                                                                     → local-only items untouched
```

- The repo file holds **all 37 synced values** (not a diff): a diff merged onto another machine's defaults computes the wrong result.
- On import only the 37 synced ids are merged; the 9 local-only ids keep whatever this machine had.
- A repo file that is missing or corrupt is ignored — the machine keeps its own values.

## Regenerating

```
node tools/gen-toggles-doc.mjs
```

It rewrites `docs/TOGGLES.md` and `docs/TOGGLES.en.md` from `toggles-schema.json`. Hand-written prose lives in the generator (`CAT_INTRO` and the recipe table), so edit there, not here.
