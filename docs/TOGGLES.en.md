# Advanced toggles

Every behaviour switch of dsh-config-sync in one place: 11 groups, 77 toggles.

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

- **What it does**：On: hash files matching the binary extension list as raw bytes. Off: hash them with text normalization.
- **⚠ Risk (what happens if you set it the other way)**：Off decodes .zstd session logs as text: two files differing by one invalid UTF-8 byte hash identically after normalization, so the change is silently dropped.
- **Wired in**：`capture.ps1 Get-NormalizedHash`

### `compare.binaryExts` — Binary extension list

- **What it does**：These extensions are compared and copied as raw bytes. One per line.
- **⚠ Risk (what happens if you set it the other way)**：Missing a compressed stream such as .zstd distorts the hash; missing images or fonts lets text normalization corrupt them.
- **Wired in**：`capture.ps1 Get-NormalizedHash / CopyTrackedTokens / NormalizeTree`

### `compare.hybridMode` — Hybrid hash for large files

- **What it does**：On: verify in hybrid mode, replacing the strict deepVerify path.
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
| `mnemon.validateJson` | bool | on | — | **synced** |
| `mnemon.crossMachineEvolution` | bool | on | — | **synced** |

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
- **Wired in**：`runtime/dsh-sync-common.ps1 Skip-SyncGroup / Skip-SyncItem`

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

### `mnemon.validateJson` — Validate mnemon JSON before capture/restore

- **What it does**：Parse-validate mnemon JSON (ledger/evals/preferences/budget/market) before capture: corrupt files are not stored and the last valid repo copy is kept with a warning; before restore, corrupt repo JSON never overwrites a healthy local ledger and is backed up, preventing mnemon self-written broken JSON from spreading across machines and breaking the Skills page.
- **⚠ Risk (what happens if you set it the other way)**：Off restores old behavior where corrupt JSON is captured/restored as-is and can break the Skills page; keep on.
- **Wired in**：`runtime/capture.ps1,runtime/apply.ps1`

### `mnemon.crossMachineEvolution` — Auto-downgrade cross-machine evolution suggestions (orphan project skills)

- **What it does**：After restoring the mnemon ledger on apply, pending project-scoped skill update suggestions (skillKey=project-*) are checked: if origin.path (a source-machine absolute path such as G:\DeepSeekHarness\...) is missing on this machine after cross-machine sync, the suggestion is set to dismissed (full record and evidence kept; linked ready drafts discarded), preventing the Evolution page from showing the 'original skill file deleted/moved/unreadable' warning. The ledger is backed up to backups\mnemon-cross-machine-<timestamp> before writing; re-adopt on the source machine or restore the skill at origin.path and set status back to pending. Only project-scoped suggestions are handled; user-scoped (user-*) paths are identical across machines and are left untouched by default.
- **⚠ Risk (what happens if you set it the other way)**：Off restores the old behavior: orphaned cross-machine project suggestions keep showing the missing-file warning on the Evolution page; keep on.
- **Wired in**：`runtime/apply.ps1,tools/adapt-mnemon-evolution.mjs`

## limits · Scope & limits

Depth, file counts, report sizes. Before 0.4.27 overflow was silent: files never reached the repo and the panel said nothing. Every overflow now writes a skipped notice, but **the files still do not sync** — watch the notices.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `limits.pluginDataMaxFiles` | number | 4000 | 100–200000 | **synced** |
| `limits.pluginDataMaxDepth` | number | 8 | 1–32 | **synced** |
| `limits.truncationNotice` | bool | on | — | **synced** |
| `limits.defaultWorkspaceFiles` | bool | on | — | **synced** |
| `limits.emptyDirs` | bool | on | — | **synced** |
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

- **What it does**：Whether the default workspace's files are synced too. The repo uses the cross-machine stable slot default-workspace and the pull side restores into the local machine's own default workspace.
- **⚠ Risk (what happens if you set it the other way)**：When on, both machines' default-workspace files merge (nothing local is deleted, only missing files are filled in). Turn it off to keep the default workspace a local-only sandbox while still syncing its sessions.
- **Wired in**：`capture.ps1 工作区块 / apply.ps1`

### `limits.emptyDirs` — Sync empty directories

- **What it does**：Record directories that hold no files into workspace/workspace-dirs.json so the pull side can recreate them, keeping the directory structure intact.
- **⚠ Risk (what happens if you set it the other way)**：Off means files only: empty directories never appear on the target machine, and tools that rely on them hit missing paths.
- **Wired in**：`capture.ps1 工作区块 / apply.ps1`

### `limits.sessionProjcache` — Sync session projection cache

- **What it does**：Whether storages\session_projcache\sessions is captured and restored.
- **⚠ Risk (what happens if you set it the other way)**：On carries A's token accounting to B, where compaction may never trigger and long sessions overflow the context.
- **Wired in**：`capture.ps1 会话块 / apply.ps1 会话还原`

## bundle · Static big-directory bundling

Pack large, rarely-changing small-file trees (dependencies, libraries) into content-addressed bundles; daily pushes compare one directory fingerprint instead of hashing every file.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `bundle.enabled` | bool | off | — | **synced** |
| `bundle.probeEnabled` | bool | off | — | local only |
| `bundle.minFiles` | number | 2000 | 100–100000 | **synced** |
| `bundle.targetMB` | number | 80 | 10–90 | **synced** |
| `bundle.hardMB` | number | 94 | 20–94 | **synced** |
| `bundle.autoDetect` | bool | on | — | **synced** |
| `bundle.releaseHistory` | bool | off | — | local only |
| `bundle.repoCapMB` | number | 950 | 100–1024 | local only |
| `bundle.autoRelease` | bool | off | — | **synced** |
| `bundle.includeSlots` | list | 0 entries | — | **synced** |
| `bundle.excludeSlots` | list | 0 entries | — | **synced** |

### `bundle.enabled` — Enable static big-directory bundling

- **What it does**：Candidate directories use cache index + bundles; everything else stays per-file.
- **⚠ Risk (what happens if you set it the other way)**：Off restores per-file deep hashing; big trees push slowly.
- **Wired in**：`runtime/capture.ps1 Sync-WorkspaceCapture / runtime/apply.ps1 Sync-WorkspaceApply`

### `bundle.probeEnabled` — Show probe button

- **What it does**：Controls whether the "Probe now" button on the bundling card is available. Off by default — probing scans local disks, so enable it in advanced toggles only when needed. Panel-only; does not affect actual bundling.
- **⚠ Risk (what happens if you set it the other way)**：On shows the probe button on the bundling card; probing scans local dirs and may take time on large disks the first time.
- **Wired in**：`index.js inspect.bundleProbeEnabled / client.js BundleCard`

### `bundle.minFiles` — Minimum files to consider

- **What it does**：A directory is a bundle candidate once it has at least this many files.
- **⚠ Risk (what happens if you set it the other way)**：Too low can misclassify normal config trees as static bundles.
- **Wired in**：`runtime/dsh-bundle.ps1 Get-BundleCandidates`

### `bundle.targetMB` — Bundle target size (MB)

- **What it does**：Slice a bundle once it reaches this size, leaving headroom under Gitee 100MB.
- **⚠ Risk (what happens if you set it the other way)**：Too large can hit Gitee single-file cap and get the push rejected.
- **Wired in**：`runtime/dsh-bundle.ps1 New-BundlePackages`

### `bundle.hardMB` — Bundle hard cap (MB)

- **What it does**：Oversized single files are packed separately and marked Oversize; packing is not rejected.
- **⚠ Risk (what happens if you set it the other way)**：Exceeding the push line gets rejected by the remote.
- **Wired in**：`runtime/dsh-bundle.ps1 New-BundlePackages`

### `bundle.autoDetect` — Auto-detect static directories

- **What it does**：On: auto-detect static directory candidates. Off: use only explicitly specified slots.
- **⚠ Risk (what happens if you set it the other way)**：Misclassifying a frequently-changing tree as static causes frequent full repacks.
- **Wired in**：`runtime/dsh-bundle.ps1 Get-BundleCandidates`

### `bundle.releaseHistory` — Auto-clean Git history on push failure

- **What it does**：On: on a push failure (quota or oversized file) or when the repo exceeds the size cap, automatically clean git history and retry with force push; the other machine must re-clone.
- **⚠ Risk (what happens if you set it the other way)**：Rewrites history and force-pushes; the other machine must delete and re-clone or the next push conflicts.
- **Wired in**：`runtime/sync.ps1 push 失败分支 + 总量闸门前置 Invoke-GitHistoryCleanup`

### `bundle.repoCapMB` — Repo size cap (MB)

- **What it does**：Cap the repository size; pushes are blocked when the cap is exceeded, unless a cleanup toggle is on and a history-cleanup retry succeeds first.
- **⚠ Risk (what happens if you set it the other way)**：Above 1GB Gitee rejects the push outright.
- **Wired in**：`runtime/dsh-bundle.ps1 Get-BundleRepoBytes / runtime/sync.ps1`

### `bundle.autoRelease` — Auto-remove per-file copies

- **What it does**：After a bundle is built, remove the slot's per-file copies from the repo (recorded as a git deletion and recoverable from the previous commit) to actually shrink Git objects and repo size. Default off = keep both.
- **⚠ Risk (what happens if you set it the other way)**：On, machines not upgraded to bundle support will not receive the directory; all machines must upgrade and verify bundles first.
- **Wired in**：`runtime/capture.ps1 Sync-WorkspaceCapture / runtime/dsh-bundle.ps1 Sync-BundleSlot`

### `bundle.includeSlots` — Force-include slots

- **What it does**：Slot names, one per line. These directories are bundled regardless of auto-detection. Supports workspace slots (plain name) plus plugin-data/extra partitions (plugin-data:name / extra:name, or bare name).
- **⚠ Risk (what happens if you set it the other way)**：A wrong name has no effect; workspace slots use the plain name, plugin-data/extra use "partition:slot" or a bare slot name.
- **Wired in**：`runtime/dsh-bundle.ps1 Test-BundleCandidatePath / Get-BundleManifestKey`

### `bundle.excludeSlots` — Exclude slots

- **What it does**：Slot names, one per line. These are never bundled and always sync per-file. Supports workspace slots (plain name) plus plugin-data/extra partitions (plugin-data:name / extra:name, or bare name).
- **⚠ Risk (what happens if you set it the other way)**：Excluding a big directory restores per-file deep hashing and may be slow.
- **Wired in**：`runtime/dsh-bundle.ps1 Test-BundleCandidatePath / Get-BundleManifestKey`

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
| `restore.verifyMaxFiles` | number | 5000 | 0–200000 | **synced** |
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

- **What it does**：Verifies after write and reports; does not block.
- **⚠ Risk (what happens if you set it the other way)**：Off leaves restore with no verification at all — the old version had zero hash checks and still exited 0 on a broken write.
- **Wired in**：`restore.ps1 校验段`

### `restore.verifyMaxFiles` — Verify after write file limit

- **What it does**：Max files to hash-verify after restore write-back (0=unlimited). Skills/presets trees can be large; exceeding the limit samples the first N files in manifest order and marks the rest skipped.
- **⚠ Risk (what happens if you set it the other way)**：Too low (e.g. 100) makes verification sampling-only with higher miss risk; 0 or very large stalls on large snapshots. Suggested 1000-10000, 0=unlimited.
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
| `landing.manifestDriven` | bool | on | — | local only |
| `landing.refuseOutOfRoot` | bool | on | — | local only |
| `landing.requireConfirmedRoots` | bool | on | — | local only |
| `landing.acceptDefaults` | bool | off | — | local only |
| `pluginData.storagesRegistryExclude` | bool | on | — | local only |

### `landing.contentVerify` — Per-file hash compare

- **What it does**：Hash every file that exists in the repo and should exist locally; mismatches become landing notices.
- **⚠ Risk (what happens if you set it the other way)**：Off means content loss can never be detected at landing time — which is exactly the old behavior.
- **Wired in**：`apply.ps1 Test-PullLanding`

### `landing.countCompare` — File count compare

- **What it does**：Only compares count differences and reports them; does not block.
- **⚠ Risk (what happens if you set it the other way)**：Off leaves only directory-count comparison; losing half the files in one folder stays invisible.
- **Wired in**：`apply.ps1 Test-PullLanding`

### `landing.contentVerifyWorkspace` — Per-file hash for workspace slots

- **What it does**：Master switch for per-file hashing across all workspace slots.
- **⚠ Risk (what happens if you set it the other way)**：Off means workspace content mismatches are not detected at landing (pull restore itself is byte-preserving; missing/count are still reported). Turn on for strict byte parity.
- **Wired in**：`apply.ps1 Invoke-PullContentVerify`

### `landing.contentVerifyMaxFiles` — Landing verify per-zone file cap

- **What it does**：When a verify zone/workspace slot has more repo files than this, the run degrades to existence-only (no per-file hash); 0 = no cap.
- **⚠ Risk (what happens if you set it the other way)**：Lower skips hashing sooner (faster, less content coverage); higher or 0 stalls on big trees. Suggested 10000-50000.
- **Wired in**：`apply.ps1 Invoke-PullContentVerify`

### `landing.blockOnFail` — Block on verification failure

- **What it does**：Make apply.ps1 exit non-zero when landing verification fails, so sync.ps1 treats the pull as failed.
- **⚠ Risk (what happens if you set it the other way)**：Default is notice-only; blocking lets one mismatch fail the whole pull and can leave DSH half-landed. Turn on when exact parity is required.
- **Wired in**：`apply.ps1 Test-PullLanding`

### `landing.manifestDriven` — Land using the manifest (sync-manifest.json)

- **What it does**：Capture records every slot target as a placeholder; apply expands only those against local roots instead of copying source-machine absolute paths. Turning it off falls back to the old rules, which lands in the wrong place more easily after a machine switch.

### `landing.refuseOutOfRoot` — Refuse landing outside local roots

- **What it does**：If an expanded target falls outside every known local root, that item is skipped and an out-of-root notice is recorded instead of writing to another drive or someone else's folder.

### `landing.requireConfirmedRoots` — Ask before landing on unconfigured roots

- **What it does**：When a root a target depends on is not explicitly configured (derived only), the pull stops and asks you to configure it, spelling out the consequences instead of silently falling back.

### `landing.acceptDefaults` — Accept derived roots as confirmed

- **What it does**：Stops the pull from halting on derived-only roots (same as -AcceptDefaults). Only enable it when you have verified the derived path is correct.

### `pluginData.storagesRegistryExclude` — Never carry the workspace registry as plugin data

- **What it does**：workspace.json / workspace-archives*.json / session_projcache inside the storages slot are excluded from the repo, and restoring plugin data never overwrites the registry merged locally by ID.

## sessions · Session duplicate protection

The same session id across multiple workspace segments fails DSH's workspace service and leaves the panel empty with "Unexpected end of JSON input". These switches control pull landing detection, push capture dedup and restore write strategy; isolating existing duplicates defaults to a manual, reversible panel action (move to backups), never automatic deletion.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `sessions.duplicateDetect` | bool | on | — | **synced** |
| `sessions.captureDedup` | bool | on | — | **synced** |
| `sessions.syncOrphanDirs` | bool | off | — | **synced** |
| `sessions.applyCanonicalOnly` | bool | off | — | **synced** |
| `sessions.autoRepairDuplicates` | bool | off | — | **synced** |
| `sessions.autoHideCapture` | bool | on | — | **synced** |
| `sessions.smArchiveAlign` | bool | off | — | **synced** |

### `sessions.duplicateDetect` — Detect session duplicates after pull

- **What it does**：After pull/restore, read-only scan <home>\sessions for the same session id across multiple segments; record into pull-landing-check.json and sync notices. Warn only, never move automatically.
- **⚠ Risk (what happens if you set it the other way)**：Off suppresses landing warnings; existing duplicates can still fail DSH startup — use the Session duplicates card in the panel to detect and fix manually.
- **Wired in**：`apply.ps1 Sync-ConversationApply`

### `sessions.captureDedup` — Dedup sessions on capture

- **What it does**：During capture, store each session id from only its authoritative segment (registry ownership or first-frame cwd match), so multiple on-disk copies are not all pushed and later restored as duplicates on another machine.
- **⚠ Risk (what happens if you set it the other way)**：Off captures every segment copy of a sid; cross-machine restore may reintroduce duplicates.
- **Wired in**：`capture.ps1 Sync-ConversationCapture`

### `sessions.syncOrphanDirs` — Sync orphan session dirs

- **What it does**：Session dirs that match no registered workspace (their names are the source machine's path encoding, e.g. --G-_work-proj--) are neither captured nor restored by default: no other machine can resolve them, so syncing them only bloats the repo and every machine's sessions folder. Turn on to restore the old behavior (capture as-is and lay them out on pull).
- **⚠ Risk (what happens if you set it the other way)**：On, the repo keeps accumulating dirs no machine can relocate, and pull targets get session dirs DSH cannot resolve.
- **Wired in**：`capture.ps1 Sync-ConversationCapture / apply.ps1 Sync-ConversationApply`

### `sessions.applyCanonicalOnly` — Restore only to local canonical segments

- **What it does**：During pull restore, skip passthrough/orphan segments that cannot map to a local registered workspace (off by default to preserve old behavior and avoid dropping intentional passthrough dirs such as im-forward). Turning on reduces orphan segments after cross-machine/path migration.
- **⚠ Risk (what happens if you set it the other way)**：On, non-relocatable legacy session folders are not restored locally (still in the repo; pull again after turning off); special passthrough dirs such as im are unaffected.
- **Wired in**：`apply.ps1 Sync-ConversationApply`

### `sessions.autoRepairDuplicates` — Auto-isolate duplicate copies after pull

- **What it does**：Off by default: duplicates only warn and the panel Session duplicates card isolates them manually (moved to backups, reversible). On, apply/post-exit auto-moves non-authoritative copies to backups while DSH is stopped.
- **⚠ Risk (what happens if you set it the other way)**：Auto-move is backup-only (never delete), but it changes the local session layout and may hit file locks while DSH runs; keep off by default and repair manually after review.
- **Wired in**：`apply.ps1 / post-exit.ps1`

### `sessions.autoHideCapture` — Capture auto-hide state for background sessions

- **What it does**：During workspace registry capture, write the deterministic hidden state of Mnemon/subagent background sessions (mnemon-* and bare uuids without the session- prefix) into the repo workspace-registry.json, matching apply-side autoHide so behavior is consistent across machines. Writes only the repo snapshot, never the source live registry.
- **⚠ Risk (what happens if you set it the other way)**：Off restores old behavior where background-session hiding is generated only on the apply side; first cross-machine pull still falls back to apply autoHide and no session data is lost.
- **Wired in**：`capture.ps1 Sync-WorkspaceCapture`

### `sessions.smArchiveAlign` — Auto-align session-manager workspace archives after pull

- **What it does**：Off by default. When on, apply writes background-session/workspace archive state into dsh-session-manager's workspace-archives.v1.json channel (the enhanced sidebar hides from it). Note session-manager workspace archiving hides the whole workspace from the enhanced sidebar (reversible) and is coarse-grained; prefer the panel Hidden-align card to review manually before enabling permanently.
- **⚠ Risk (what happens if you set it the other way)**：Auto workspace archiving hides whole workspaces in the session-manager enhanced sidebar (one-click restore); to hide only individual sessions use the panel session-level archive instead of keeping this on.
- **Wired in**：`runtime/apply.ps1 Sync-WorkspaceApply`

## workspace · Workspaces & hidden state

Whether per-session hidden/archived UI state travels with sync. Off by default: hide preferences stay local so one machine's archive list can't blank out another machine's session list.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `workspace.syncHiddenState` | bool | off | — | local only |
| `workspace.hiddenFloodPercent` | int | 60 | — | local only |
| `workspace.pruneOrphanHidden` | bool | on | — | local only |

### `workspace.syncHiddenState` — Sync hidden/archived session state across machines

- **What it does**：Off by default. When off, pull ignores the repo's global.archivedSessionIds entirely (local hidden state is kept as-is; mnemon/subagent background sessions are still auto-hidden), and push only writes the deterministic background-session hide set. Turn on to restore repo-authoritative behavior, still guarded by the flood threshold below.
- **⚠ Risk (what happens if you set it the other way)**：When on, archiving many sessions on one machine hides them on every other machine after the next pull — the sidebar shows no sessions under a workspace (files are still in the sessions directory; un-hide to restore).
- **Wired in**：`runtime/apply.ps1 隐藏状态跨机策略 / runtime/capture.ps1 repoGlobalArchived`

### `workspace.hiddenFloodPercent` — Hidden-state flood guard threshold (%)

- **What it does**：Only used when cross-machine hidden-state sync is on. If the repo's hidden set would push the hidden share of this machine's registered sessions above this percentage and at least 10 points above the local baseline, it is treated as a flooded historical set: the whole repo hidden set is skipped for this pull and a hidden-flood notice is recorded.
- **⚠ Risk (what happens if you set it the other way)**：Too low misfires on deliberate bulk archiving (that pull just keeps local values); too high lets floods through.
- **Wired in**：`runtime/apply.ps1 隐藏集合收口`

### `workspace.pruneOrphanHidden` — Drop hidden ids of unregistered sessions

- **What it does**：On by default. Hidden ids that no workspace registers only inflate the archive count and can never appear in the list; they are dropped on landing.
- **⚠ Risk (what happens if you set it the other way)**：Leaving it off keeps the archive counter meaningless and adds noise when debugging missing sessions; visible sessions are unaffected.
- **Wired in**：`runtime/apply.ps1 隐藏集合收口`

## notices · Notices & summary

Which problems get recorded and shown. Nothing ever emitted the skipped kind in 0.4.27 and the one-line summary dropped landing — so "something did not sync" never surfaced.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `notices.emitSkipped` | bool | on | — | **synced** |
| `notices.summaryIncludeLanding` | bool | on | — | **synced** |
| `notices.maxPerGroup` | number | 5 | 1–200 | **synced** |
| `notices.crossProcessMerge` | bool | on | — | local only |
| `notices.backgroundStatusCache` | bool | off | — | **synced** |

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

### `notices.backgroundStatusCache` — Background status check & cache

- **What it does**：Even with the config-sync panel closed, let the plugin check status in the background once the snapshot expires and write it back, so the next open is instant.
- **⚠ Risk (what happens if you set it the other way)**：On, the plugin periodically calls /config-sync/status in the background (checks every ~60s, requests only when the snapshot is stale), adding small background traffic. Off by default; no behavior change.
- **Wired in**：`client.js installBackgroundStatusCache`

## safety · Sync safety

Overrides, conflict backups, big-file fingerprints, pending scans. These decide how much the sync decides on its own, and whether the pending count on the panel is honest.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `safety.forceOverride` | bool | off | — | local only |
| `safety.conflictBackupHash` | bool | on | — | **synced** |
| `safety.fingerprintFull` | bool | on | — | **synced** |
| `safety.localPendingFullScan` | bool | on | — | local only |
| `safety.cleanupGitHistoryOnPushFailure` | bool | on | — | **synced** |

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

### `safety.cleanupGitHistoryOnPushFailure` — Clean git history and retry on push failure

- **What it does**：Normal push runs first for speed. Only when push is rejected by the remote (quota / oversized file / pre-receive) does sync rebuild an orphan single-commit snapshot, force-push it and garbage-collect. Network errors and non-fast-forward do not trigger it.
- **⚠ Risk (what happens if you set it the other way)**：Cleanup rewrites remote history and keeps only the current snapshot; old commits are unrecoverable. In rare Gitee cases pre-receive still rejects and needs a web-side GC or repo reset.
- **Wired in**：`sync.ps1 Invoke-GitHistoryCleanup`

## restart · Restart after sync

Whether DSH should be relaunched after a sync action finishes writing / pushing / landing. Since 0.4.87 a master switch `restart.master` decides globally, then each scenario switch below fine-tunes it; all synced. **The master switch and every scenario are on by default except "restart after automatic push"** — auto-push usually runs while the user is exiting DSH, so restarting would resurrect a window they just closed. The old `autoRestart` hidden in `settings.json` had no panel UI and no sync, so an old `autoRestart=false` silently overrode every scenario switch, causing "synced but no restart"; 0.4.87 replaces it with `restart.master`, on by default and identical on both machines.


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `restart.master` | bool | on | — | **synced** |
| `restart.autoPull` | bool | on | — | **synced** |
| `restart.autoPush` | bool | off | — | **synced** |
| `restart.manualPull` | bool | on | — | **synced** |
| `restart.manualPush` | bool | on | — | **synced** |
| `restart.emptyPull` | bool | on | — | **synced** |
| `restart.restore` | bool | on | — | **synced** |

### `restart.master` — Master switch: restart after sync

- **What it does**：Master switch for restarting DSH after any sync scenario. Turn it off and no scenario below brings DSH back, regardless of its own switch. On by default.
- **⚠ Risk (what happens if you set it the other way)**：This fixes the 0.4.86 'synced but no restart' bug: the old autoRestart hid in settings.json with no panel UI and no sync, so an old autoRestart=false silently overrode every scenario switch. 0.4.87 uses this switch instead, on by default and identical on all machines.
- **Wired in**：`index.js autoRestartEnabled master gate`

### `restart.autoPull` — Restart after automatic pull

- **What it does**：Relaunch DSH after a periodic check pulls the cloud-ahead changes automatically.
- **⚠ Risk (what happens if you set it the other way)**：Off leaves DSH closed after an automatic pull; you must open it yourself.
- **Wired in**：`index.js checkAndQueueAutoSync.autoPull`

### `restart.autoPush` — Restart after automatic push

- **What it does**：Relaunch DSH after a periodic/on-exit check pushes the local-ahead changes.
- **⚠ Risk (what happens if you set it the other way)**：Off by default: automatic pushes usually happen while DSH is closing, so restarting would reopen the client you just closed. Enable only for unattended always-on setups.
- **Wired in**：`index.js checkAndQueueAutoSync.autoPush / triggerAutoSyncOnClose`

### `restart.manualPull` — Restart after manual Pull now

- **What it does**：Relaunch DSH after the panel's Pull now completes.
- **⚠ Risk (what happens if you set it the other way)**：Off means Pull now closes DSH without bringing it back.
- **Wired in**：`index.js handleSyncAction pull-now`

### `restart.manualPush` — Restart after manual Push now

- **What it does**：Relaunch DSH after the panel's Push now completes.
- **⚠ Risk (what happens if you set it the other way)**：Off means Push now closes DSH without bringing it back.
- **Wired in**：`index.js handleSyncAction push-now`

### `restart.emptyPull` — Restart after empty-repo initialize pull

- **What it does**：Relaunch DSH after the first-time pull initializes an empty local repo.
- **⚠ Risk (what happens if you set it the other way)**：Off leaves DSH closed after the initial pull finishes.
- **Wired in**：`index.js triggerAutoSyncOnClose empty-repo`

### `restart.restore` — Restart after restore

- **What it does**：Relaunch DSH after the panel's Restore now completes.
- **⚠ Risk (what happens if you set it the other way)**：Off leaves DSH closed after a restore finishes.
- **Wired in**：`index.js handleSyncAction restore-now`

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

## exclude · Exclusions

Which paths/files stay out of the sync repo. Since 0.4.94 the exclusions once scattered across `.gitignore` and `config-sync-extra.json` are consolidated into these advanced switches: extra repo paths are written to the local `.git/info/exclude` before each push (not synced, so two machines never fight over .gitignore), while plugin-data patterns and top-level skip dirs affect capture directly; turning off `exclude.conversationsFiles` double-writes per-file conversation copies plus bundles and doubles Gitee 1 GB quota pressure. Bundle packages are tracked in the repo again (`.gitignore` allows `!workspace/bundles/bundle-*.tgz`).


| Toggle | Type | Default | Range | Travels |
|---|---|---|---|---|
| `exclude.conversationsFiles` | bool | on | — | **synced** |
| `exclude.repoPaths` | list | 3 entries | — | **synced** |
| `exclude.pluginDataPatterns` | list | 56 entries | — | **synced** |
| `exclude.pluginDataSkipDirs` | list | 2 entries | — | **synced** |
| `exclude.pluginDataMaxFileBytes` | number | 104857600 | 1048576–104857600 | **synced** |

### `exclude.conversationsFiles` — Exclude per-file conversation copies

- **What it does**：On keeps per-file conversation copies out of the repo, syncing them via bundles to save quota. Off keeps both the per-file copies and the bundles (double-write fallback).
- **⚠ Risk (what happens if you set it the other way)**：Off doubles the conversation data in the repo, doubling quota pressure under the Gitee 1GB cap.
- **Wired in**：`capture.ps1 Write-SyncGitExclude / .git/info/exclude`

### `exclude.repoPaths` — Extra repo exclusion paths

- **What it does**：Repo-root-relative paths, one per line, gitignore wildcards supported. Written to .git/info/exclude before capture so git stops tracking them.
- **⚠ Risk (what happens if you set it the other way)**：A wrong entry can silently miss or over-exclude; the list is replaced wholesale, so removing an entry stops excluding it.
- **Wired in**：`capture.ps1 Write-SyncGitExclude / .git/info/exclude`

### `exclude.pluginDataPatterns` — Plugin-data file exclusion patterns

- **What it does**：During plugin-data capture, a file is excluded when its name or any path segment matches these wildcards (formerly config-sync-extra.json's exclude).
- **⚠ Risk (what happens if you set it the other way)**：Wholesale-replace semantics: deleting an entry stops excluding it and can pull secrets or caches into the repo.
- **Wired in**：`dsh-sync-common.ps1 Get-SyncExtraConfig / Test-SyncExtraSkip`

### `exclude.pluginDataSkipDirs` — Plugin-data top-level skip dirs (sessions via dedicated conv pipeline)

- **What it does**：These top-level <DshHome> directories are skipped during plugin-data enumeration (formerly config-sync-extra.json's skipDirs). sessions is synced by the dedicated conversations pipeline (normalization + dedupe + seq guard + cross-machine mapping); its raw byte copies are skipped here to keep duplicate/corrupt copies out of the repo. Still editable in the panel.
- **⚠ Risk (what happens if you set it the other way)**：Removing a system dir pulls it into plugin-data, producing duplicate or oversized copies; in particular keep sessions, or raw byte copies will double-write with the conversations bundle and may corrupt.
- **Wired in**：`dsh-sync-common.ps1 Get-SyncExtraConfig / Get-PluginDataSlots`

### `exclude.pluginDataMaxFileBytes` — Plugin-data max file bytes

- **What it does**：Plugin-data files larger than this stay out of the repo. Hard cap 100MB (Gitee/GitHub single-file limit).
- **⚠ Risk (what happens if you set it the other way)**：Lowering it excludes large config files; values above the cap are clamped to 100MB.
- **Wired in**：`dsh-sync-common.ps1 Get-SyncExtraConfig / Test-SyncExtraSkip`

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

- The repo file holds **all 65 synced values** (not a diff): a diff merged onto another machine's defaults computes the wrong result.
- On import only the 65 synced ids are merged; the 12 local-only ids keep whatever this machine had.
- A repo file that is missing or corrupt is ignored — the machine keeps its own values.

## Regenerating

```
node tools/gen-toggles-doc.mjs
```

It rewrites `docs/TOGGLES.md` and `docs/TOGGLES.en.md` from `toggles-schema.json`. Hand-written prose lives in the generator (`CAT_INTRO` and the recipe table), so edit there, not here.
