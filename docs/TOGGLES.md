# 高级开关

dsh-config-sync 的全部行为开关：11 类，77 项。

**唯一定义源是 [`toggles-schema.json`](../toggles-schema.json)** —— 本文档由它生成（`node tools/gen-toggles-doc.mjs`），面板那一节也由它生成。改 schema、重新生成，两边就不会漂。

生效值存在 `~/.dsh/config-sync-toggles.json`，只写与默认不同的项。
标 **随同步** 的项在推送时导出到 `<仓库>/settings/config-sync-toggles.json`，拉取时合并回本机，两台机器最后拿到同一套策略。标 **仅本机** 的项是本机自己的决定，不跨机。

## 通用插件开关机制（0.4.31）

开关 id 不再只为某一个插件写死。[`plugin-toggle-registry.json`](../plugin-toggle-registry.json) 声明每个插件的 `dataDirToken` 与 `partitions`；每个 partition 给出一个 `toggleId`（在本文档的 `toggles-schema.json` 里定义）和它覆盖文件的 `match` 模式。runtime 读这份声明，所以新插件只要加一条 registry 声明 + 一个 schema toggle，无需改 ps1；这类开关在面板上标「来自插件声明」。

```json
{ "version": 1, "plugins": [{ "id": "new-plugin", "dataDirToken": "{{APP_ROOT}}/new-plugin", "group": "new-plugin",
  "partitions": [{ "toggleId": "mirror.newPluginData", "match": ["data/**", "state/**"] }] }] }
```

插件数据写在 `<DshHome>\<插件名>\` 会自动纳入；只有写在别处时才需要 `dataDirToken`。

## 怎么改

1. 打开面板 → 点页头右上角 **高级开关**（固定在那里，滚动时始终可见）→ 弹出弹窗。
2. 改需要改的。每行有标签、一行说明和 ⚠ 后果行。
3. **保存** 写 `config-sync-toggles.json`；随同步的项同时立刻写进仓库，另一台机器下次拉取就拿到。
4. **取消** 丢弃草稿。**恢复默认** 填回出厂值 —— 出厂默认值本身就是「两台机器完全一致」该取的取值。两者都还要点保存才生效。

改动在下次 capture / apply / restore 时生效。不用重启，面板里也不会有同步阻塞动作。

## compare · 变更检测

决定「本机文件到底算不算变了」。这里关错，改动就永远进不了仓库 —— 这是漏同步的第一大来源，**不要动**。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `compare.deepVerify` | bool | 开 | — | **随同步** |
| `compare.fastPath` | bool | 关 | — | **随同步** |
| `compare.binaryRawHash` | bool | 开 | — | **随同步** |
| `compare.binaryExts` | list | 28 项 | — | **随同步** |
| `compare.hybridMode` | bool | 开 | — | **随同步** |
| `compare.fastPathExts` | list | 28 项 | — | **随同步** |

### `compare.deepVerify` — 全量内容哈希比对

- **作用**：每个文件都算归一化哈希再比，不再靠「大小 + 修改时间」猜。
- **⚠ 风险（反着设会怎样）**：关掉后回到 size+mtime 快筛：源文件与仓库同大小、且源 mtime 不比仓库新时，内容不同的改动会被判成「未变更」，永远不写仓库（git checkout、robocopy /COPY:DAT、rsync -t、还原备份都会造成这种 mtime）。
- **生效位置**：`capture.ps1 Test-TreeFileChanged`

### `compare.fastPath` — 允许 size+mtime 快筛

- **作用**：只在「全量内容哈希比对」关掉时才生效。大仓库靠它提速。
- **⚠ 风险（反着设会怎样）**：打开即接受漏同步风险：同大小 + 旧 mtime 的改动不会进仓库。两机要求完全一致时不要开。
- **生效位置**：`capture.ps1 Test-TreeFileChanged`

### `compare.binaryRawHash` — 二进制按原始字节哈希

- **作用**：开启时对二进制扩展名用原始字节哈希，关闭时用文本归一化哈希。
- **⚠ 风险（反着设会怎样）**：关掉后 .zstd 会话日志会被当文本解码：实测两个只差 1 个非法 UTF-8 字节的文件，归一化后哈希完全相同 → 判为未变更、静默丢事件。本机会话目录 405 个文件全是 .zstd。
- **生效位置**：`capture.ps1 Get-NormalizedHash`

### `compare.binaryExts` — 二进制扩展名清单

- **作用**：命中这些扩展名的文件走原始字节比较与字节保真拷贝。一行一个。
- **⚠ 风险（反着设会怎样）**：漏掉 .zstd 这类压缩流会让哈希失真；漏掉图片/字体等会让文本归一化破坏文件。
- **生效位置**：`capture.ps1 Get-NormalizedHash / CopyTrackedTokens / NormalizeTree`

### `compare.hybridMode` — 大文件快筛（混合比对）

- **作用**：开启时以混合模式校验（替代 deepVerify 的严格路径）。
- **⚠ 风险（反着设会怎样）**：快筛文件若内容变了但 mtime 被外部工具保留，本轮可能漏检；下次该文件因其它原因变化时仍会捕获。
- **生效位置**：`runtime/capture.ps1`

### `compare.fastPathExts` — 快筛文件扩展名

- **作用**：这些扩展名的大文件在 hybridMode 下走快筛；一行一个。
- **⚠ 风险（反着设会怎样）**：列入的扩展名若文件内容变了但 mtime 未变，可能漏检。
- **生效位置**：`runtime/capture.ps1`

## mirror · 镜像删除

「本机没有的，仓库里也删掉」。**这是唯一会销毁云端副本的一组**，其中原有 7 项默认全关；新增的 4 项 mnemon 子目录开关默认全开，保证跨机不缺内容。这 4 项来自 `plugin-toggle-registry.json` 的声明（面板上标「来自插件声明」），以后新插件可按同样方式声明自己的子开关，无需改 ps1。要两台机器完全一致时，原有 7 项先保持关闭：先确认内容都推上去了，再考虑逐个打开。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `mirror.workspace` | bool | 关 | — | **随同步** |
| `mirror.session` | bool | 关 | — | **随同步** |
| `mirror.skills` | bool | 关 | — | **随同步** |
| `mirror.pluginData` | bool | 关 | — | **随同步** |
| `mirror.extra` | bool | 关 | — | **随同步** |
| `mirror.respectRules` | bool | 开 | — | **随同步** |
| `mirror.deleteCloud` | bool | 关 | — | **随同步** |
| `mirror.mnemonRuntime` | bool | 开 | — | **随同步** |
| `mirror.mnemonDocuments` | bool | 开 | — | **随同步** |
| `mirror.mnemonSkills` | bool | 开 | — | **随同步** |
| `mirror.mnemonMarket` | bool | 开 | — | **随同步** |
| `mnemon.validateJson` | bool | 开 | — | **随同步** |
| `mnemon.crossMachineEvolution` | bool | 开 | — | **随同步** |

### `mirror.workspace` — 工作区资料镜像删除

- **作用**：仓库 workspace\<槽>\ 下本机不存在的文件 / 整槽删掉。
- **⚠ 风险（反着设会怎样）**：打开后，本机某个文件变大超过 100MB、或命中忽略规则时，它会被当成「本机已删除」，仓库里的旧副本被清掉；另一台机器随后拉取就永久失去这份内容。
- **生效位置**：`capture.ps1 工作区块`

### `mirror.session` — 会话记录镜像删除

- **作用**：仓库 conversations\ 下本机不存在的会话文件删掉。
- **⚠ 风险（反着设会怎样）**：会话目录本来就被「未勾选同步」「映射失败」过滤过，打开后这些被过滤掉的会话在仓库里的副本会被删；会话不可再生。
- **生效位置**：`capture.ps1 会话块 541-548`

### `mirror.skills` — Skills 镜像删除

- **作用**：仓库 skills\ 下本机不存在的 Skill 目录删掉。
- **⚠ 风险（反着设会怎样）**：一台机器上临时改名/移动 Skill，就会把云端那份删掉，另一台机器拉取后这个 Skill 消失。
- **生效位置**：`capture.ps1 Sync-SkillsCapture`

### `mirror.pluginData` — 插件数据镜像删除

- **作用**：仓库 plugin-data\<槽>\ 下本机不存在的文件删掉。
- **⚠ 风险（反着设会怎样）**：命中排除名单、超过体积上限、被凭据嗅探挡下的文件都会「看起来不存在」，旧实现只判源路径存在就删，会连带删掉云端唯一副本。
- **生效位置**：`capture.ps1 插件数据块`

### `mirror.extra` — 额外路径镜像删除

- **作用**：仓库 extra\<项>\ 下本机不存在的文件删掉。
- **⚠ 风险（反着设会怎样）**：与插件数据同理：被规则挡掉的文件会被当成已删除。
- **生效位置**：`capture.ps1 额外路径块`

### `mirror.respectRules` — 被规则挡掉的不算删除

- **作用**：镜像删除前先确认这个文件是「真不在本机」，而不是被忽略清单、体积上限或凭据嗅探挡下。
- **⚠ 风险（反着设会怎样）**：关掉就回到旧行为：只要源路径不存在就删仓库副本，无法区分「用户删了」和「规则挡住了」。
- **生效位置**：`capture.ps1 各镜像删除分支`

### `mirror.deleteCloud` — 取消勾选时删云端副本

- **作用**：「同步内容」里取消勾选某一组/某一项时，是否顺手删掉仓库里那份。
- **⚠ 风险（反着设会怎样）**：这是破坏性选项：取消勾选本意是「暂时不同步」，打开后会变成「立刻删掉云端」。删了不可逆。
- **生效位置**：`runtime/dsh-sync-common.ps1 Skip-SyncGroup / Skip-SyncItem`

### `mirror.mnemonRuntime` — 同步记忆运行数据（runtime / data / state）

- **作用**：覆盖 mnemon 的 runtime/、data/、state/ 三个子目录：记忆捕获、记忆体与运行状态。
- **⚠ 风险（反着设会怎样）**：关闭后该子目录不推送到仓库，另一台机器拉取后不会有这部分内容（会出现内容缺失）。
- **生效位置**：`runtime/capture.ps1,runtime/apply.ps1`

### `mirror.mnemonDocuments` — 同步记忆文档（documents/）

- **作用**：覆盖 mnemon 的 documents/ 子目录：托管的项目文档。
- **⚠ 风险（反着设会怎样）**：关闭后该子目录不推送到仓库，另一台机器拉取后不会有这部分内容（会出现内容缺失）。
- **生效位置**：`runtime/capture.ps1,runtime/apply.ps1`

### `mirror.mnemonSkills` — 同步记忆进化数据（trajectories / versions / evals / ledger / preferences / budget）

- **作用**：覆盖 mnemon 的 skills/trajectories、skills/versions、skills/evals.json、ledger.json、preferences.json、auto-adoption-budget.json：进化轨迹、版本、评测结果、台账、偏好与自动采纳预算。
- **⚠ 风险（反着设会怎样）**：关闭后该子目录不推送到仓库，另一台机器拉取后不会有这部分内容（会出现内容缺失）。
- **生效位置**：`runtime/capture.ps1,runtime/apply.ps1`

### `mirror.mnemonMarket` — 同步记忆技能市场（skills/market/）

- **作用**：覆盖 mnemon 的 skills/market/ 子目录：技能市场数据。用户要求「不缺内容」，因此默认开启。
- **⚠ 风险（反着设会怎样）**：关闭后该子目录不推送到仓库，另一台机器拉取后不会有这部分内容（会出现内容缺失）。
- **生效位置**：`runtime/capture.ps1,runtime/apply.ps1`

### `mnemon.validateJson` — 记忆台账 JSON 采集/还原前校验

- **作用**：capture 采集 mnemon 的 ledger/evals/preferences/budget/market 等 JSON 前先解析校验：损坏文件不入库、仓库保留上一合法版并告警；apply 还原前同样校验，仓库坏文件不覆盖本机合法台账并备份留证，防止 mnemon 自写的坏 JSON 跨机扩散导致技能管理页报 unreadable。
- **⚠ 风险（反着设会怎样）**：关闭后回到旧行为：损坏 JSON 会照常采集/覆盖，可能再次让技能管理页报错；建议保持开启。
- **生效位置**：`runtime/capture.ps1,runtime/apply.ps1`

### `mnemon.crossMachineEvolution` — 跨机进化建议自动降级（项目级技能悬空）

- **作用**：apply 还原 mnemon 台账后，对 pending 的项目级技能更新建议（skillKey=project-*）检查 origin.path 在本机是否存在；跨机同步后源机盘符/工作区路径（如 G:\DeepSeekHarness\...）在本机缺失时，自动把该建议置为 dismissed（完整记录与证据保留、关联 ready 草案置 discarded），避免技能管理→进化页显示「原技能文件已删除、移动或无法读取」黄条。改动前备份 ledger 到 backups\mnemon-cross-machine-<时间戳>，可在源机重新采纳，或在本机恢复技能到 origin.path 后把 status 改回 pending。仅处理项目级建议；用户级（user-*）路径两机一致，默认不动。
- **⚠ 风险（反着设会怎样）**：关闭后回到旧行为：跨机悬空的项目级进化建议会在进化页显示原文件缺失黄条；建议保持开启。
- **生效位置**：`runtime/apply.ps1,tools/adapt-mnemon-evolution.mjs`

## limits · 范围与上限

枚举深度、文件条数、报告条数。0.4.27 之前超限是静默的：文件没进仓库，面板也不说。现在每一条超限都会写一条「被规则跳过」提示，但**文件仍然进不来** —— 所以条数够不够要自己看提示。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `limits.pluginDataMaxFiles` | number | 4000 | 100–200000 | **随同步** |
| `limits.pluginDataMaxDepth` | number | 8 | 1–32 | **随同步** |
| `limits.truncationNotice` | bool | 开 | — | **随同步** |
| `limits.defaultWorkspaceFiles` | bool | 开 | — | **随同步** |
| `limits.emptyDirs` | bool | 开 | — | **随同步** |
| `limits.sessionProjcache` | bool | 关 | — | **随同步** |

### `limits.pluginDataMaxFiles` — 插件数据单槽文件上限

- **作用**：每个插件目录最多收多少个文件。
- **⚠ 风险（反着设会怎样）**：到顶后旧实现直接 return，不 Warn、不记 notice、manifest 里也没有字段 —— 超出的文件无声丢失。现在到顶会记一条 skipped 提示，但文件仍然进不来。
- **生效位置**：`dsh-sync-common.ps1 Get-PluginDataFiles`

### `limits.pluginDataMaxDepth` — 插件数据目录深度上限

- **作用**：递归枚举插件目录的最大层数。
- **⚠ 风险（反着设会怎样）**：超过深度的文件不进来，且旧实现同样静默。深层目录（缓存/会话/blob）本身也常在排除名单里。
- **生效位置**：`dsh-sync-common.ps1 Get-PluginDataFiles`

### `limits.truncationNotice` — 截断时记一条提示

- **作用**：枚举到上限、报告条数到上限时写一条 skipped 提示，而不是静默丢弃。
- **⚠ 风险（反着设会怎样）**：关掉就回到「什么都没发生」的状态：文件没同步，面板也不说，只能靠对账发现。
- **生效位置**：`dsh-sync-common.ps1 / capture.ps1`

### `limits.defaultWorkspaceFiles` — 默认工作区资料也同步

- **作用**：默认工作区（default-workspace）的资料文件是否也进仓库。仓库里用跨机稳定槽 default-workspace，拉取端铺回本机自己的默认工作区目录，不按标题或路径取名。
- **⚠ 风险（反着设会怎样）**：打开后两台机器的默认工作区资料会互相同步（不删本机文件，只补缺的）。若把默认工作区当纯临时沙盒用，可关掉它，只同步会话。
- **生效位置**：`capture.ps1 工作区块 / apply.ps1`

### `limits.emptyDirs` — 同步空目录

- **作用**：把「一个文件都没有」的目录登记到 workspace/workspace-dirs.json，拉取端按清单补建，避免目标机目录结构缺一截。
- **⚠ 风险（反着设会怎样）**：关掉就回到「只搬文件」：目标机不会有空目录，依赖空目录占位的工具会报路径不存在。
- **生效位置**：`capture.ps1 工作区块 / apply.ps1`

### `limits.sessionProjcache` — 同步会话投影缓存

- **作用**：storages\session_projcache\sessions 是否随配置同步并还原。
- **⚠ 风险（反着设会怎样）**：打开会把 A 机的 token 计量状态带到 B 机，B 机的 compaction 可能不触发，长会话直接 context overflow。所以默认不同步。
- **生效位置**：`capture.ps1 会话块 / apply.ps1 会话还原`

## bundle · 静态大目录分包

把长期不变的超多小文件目录（如依赖/漏洞库）打成内容寻址包，日常推送只比对目录指纹，强烈提速。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `bundle.enabled` | bool | 关 | — | **随同步** |
| `bundle.probeEnabled` | bool | 关 | — | 仅本机 |
| `bundle.minFiles` | number | 2000 | 100–100000 | **随同步** |
| `bundle.targetMB` | number | 80 | 10–90 | **随同步** |
| `bundle.hardMB` | number | 94 | 20–94 | **随同步** |
| `bundle.autoDetect` | bool | 开 | — | **随同步** |
| `bundle.releaseHistory` | bool | 关 | — | 仅本机 |
| `bundle.repoCapMB` | number | 950 | 100–1024 | 仅本机 |
| `bundle.autoRelease` | bool | 关 | — | **随同步** |
| `bundle.includeSlots` | list | 0 项 | — | **随同步** |
| `bundle.excludeSlots` | list | 0 项 | — | **随同步** |

### `bundle.enabled` — 启用静态大目录分包

- **作用**：默认关闭（0.4.84 起需显式打开）：候选目录走缓存索引 + 分包同步，其余目录仍逐文件。
- **⚠ 风险（反着设会怎样）**：关掉后回到逐文件深哈希，超大目录推送会慢。
- **生效位置**：`runtime/capture.ps1 Sync-WorkspaceCapture / runtime/apply.ps1 Sync-WorkspaceApply`

### `bundle.probeEnabled` — 显示主动探测按钮

- **作用**：控制「静态大目录分包」卡片上的「主动探测」按钮是否可用。默认关闭——主动扫描会遍历本机磁盘，按需在高级开关里打开。仅影响面板显示，不影响实际分包。
- **⚠ 风险（反着设会怎样）**：打开后按钮会出现在分包卡片上；探测会遍历本机目录，大磁盘首次扫描可能耗时。
- **生效位置**：`index.js inspect.bundleProbeEnabled / client.js BundleCard`

### `bundle.minFiles` — 候选最小文件数

- **作用**：目录文件数达到该值才被识别为分包候选。
- **⚠ 风险（反着设会怎样）**：调太低会把正常配置目录误判为静态大目录。
- **生效位置**：`runtime/dsh-bundle.ps1 Get-BundleCandidates`

### `bundle.targetMB` — 单包目标大小(MB)

- **作用**：分包时每片累加到该大小就封包，留余量给 Gitee 100MB 上限。
- **⚠ 风险（反着设会怎样）**：设太大可能触及 Gitee 单文件上限导致 push 被拒。
- **生效位置**：`runtime/dsh-bundle.ps1 New-BundlePackages`

### `bundle.hardMB` — 单包硬上限(MB)

- **作用**：超大单文件单独成包并标 Oversize，不拒绝打包。
- **⚠ 风险（反着设会怎样）**：超过推送硬线会被远端拒收。
- **生效位置**：`runtime/dsh-bundle.ps1 New-BundlePackages`

### `bundle.autoDetect` — 自动识别静态目录

- **作用**：开启时自动识别静态目录候选，关闭时仅用显式指定的槽。
- **⚠ 风险（反着设会怎样）**：误判常变目录为静态会导致频繁整包重传。
- **生效位置**：`runtime/dsh-bundle.ps1 Get-BundleCandidates`

### `bundle.releaseHistory` — 推送失败时自动清理 Git 历史

- **作用**：打开后在推送失败（配额/文件超限）或仓库总量超闸门时自动清史并 force push 重试，需另一机重克隆。
- **⚠ 风险（反着设会怎样）**：会改写历史并 force push，另一机须删库重克隆，否则下次推送冲突。
- **生效位置**：`runtime/sync.ps1 push 失败分支 + 总量闸门前置 Invoke-GitHistoryCleanup`

### `bundle.repoCapMB` — 仓库总量闸门(MB)

- **作用**：限制仓库体积上限，超限阻断推送；打开清史开关时可先自动清史重试再判。
- **⚠ 风险（反着设会怎样）**：设超过 1GB 会被 Gitee 直接拒收。
- **生效位置**：`runtime/dsh-bundle.ps1 Get-BundleRepoBytes / runtime/sync.ps1`

### `bundle.autoRelease` — 自动清理逐文件副本

- **作用**：包打好后从工作区删除该槽的逐文件版本（Git 记录删除、可从上一 commit 回退）从而真正减少 Git 对象与仓库体积。默认关=双写并存。
- **⚠ 风险（反着设会怎样）**：打开后，未升级到支持 bundle 的机器拉取会拿不到该目录内容；所有机器必须先升级并验证包。
- **生效位置**：`runtime/capture.ps1 Sync-WorkspaceCapture / runtime/dsh-bundle.ps1 Sync-BundleSlot`

### `bundle.includeSlots` — 强制分包目录

- **作用**：填入目录槽名（一行一个），这些目录无论是否满足自动识别条件都会被分包。支持 workspace 槽（纯名）与 plugin-data、extra 分区（写 plugin-data:槽名 / extra:槽名，或不带前缀只写槽名）。
- **⚠ 风险（反着设会怎样）**：填错名字不会生效；workspace 槽写纯名，plugin-data / extra 写 "分区:槽名" 或纯槽名。
- **生效位置**：`runtime/dsh-bundle.ps1 Test-BundleCandidatePath / Get-BundleManifestKey`

### `bundle.excludeSlots` — 排除分包目录

- **作用**：填入目录槽名（一行一个），这些目录永不分包，始终逐文件同步。支持 workspace 槽（纯名）与 plugin-data、extra 分区（写 plugin-data:槽名 / extra:槽名，或不带前缀只写槽名）。
- **⚠ 风险（反着设会怎样）**：排除大目录后推送会回到逐文件深哈希，可能变慢。
- **生效位置**：`runtime/dsh-bundle.ps1 Test-BundleCandidatePath / Get-BundleManifestKey`

## restore · 备份还原

「还原备份」能不能真把同步前的配置写回去。0.4.27 实测：一份 680 个文件的快照只还原了 21 个（3.1%），且零内容校验。这里的默认值全部是「尽量还原 + 写完逐个校验」。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `restore.snapshotTypeGuard` | bool | 开 | — | 仅本机 |
| `restore.skills` | bool | 开 | — | **随同步** |
| `restore.presets` | bool | 开 | — | **随同步** |
| `restore.pluginData` | bool | 开 | — | **随同步** |
| `restore.extra` | bool | 开 | — | **随同步** |
| `restore.mnemon` | bool | 开 | — | **随同步** |
| `restore.rollbackToPoint` | bool | 关 | — | 仅本机 |
| `restore.verifyAfterWrite` | bool | 开 | — | **随同步** |
| `restore.verifyMaxFiles` | number | 5000 | 0–200000 | **随同步** |
| `restore.settingsSelfBackup` | bool | 开 | — | **随同步** |
| `restore.pruneBackup` | bool | 开 | — | **随同步** |

### `restore.snapshotTypeGuard` — 校验快照类型

- **作用**：只接受 profile 类快照（package.json 里 name 是 dsh-profile-* 或带 dsh.profile），插件快照直接拒绝。
- **⚠ 风险（反着设会怎样）**：关掉后 restore.ps1 不指定 -BackupDir 时会取最新一份：本机 41 份备份里 30 份是插件快照，实测会选中 plugin-0.4.27-20261128-175903，把 profile\package.json 的 23 个依赖写成 1 个空依赖、cordis.patch.yml 从 30310 B 写成 862 B，并搬走 34 个文件。
- **生效位置**：`restore.ps1 来源选择`

### `restore.skills` — 还原 Skills

- **作用**：把备份里的 skills\ 写回 <DshHome>\skills。
- **⚠ 风险（反着设会怎样）**：旧版完全没有这条路径：备份里 184 个 skills 文件一个都还原不了。
- **生效位置**：`restore.ps1 还原段`

### `restore.presets` — 还原 Agent 预设

- **作用**：把备份里的 presets\ 写回 <DshHome>\.agent-presets。
- **⚠ 风险（反着设会怎样）**：同上，旧版无入口。
- **生效位置**：`restore.ps1 还原段`

### `restore.pluginData` — 还原插件数据

- **作用**：把备份里的 plugin-data-*\ 写回对应插件目录。
- **⚠ 风险（反着设会怎样）**：旧版无入口：本机一份快照里 467 个插件数据文件（含 308 个 doubao-browser-profile）全都还原不了。
- **生效位置**：`restore.ps1 还原段`

### `restore.extra` — 还原额外路径

- **作用**：把备份里 extra\ 的内容写回 config-sync-extra.json 登记的路径。
- **⚠ 风险（反着设会怎样）**：旧版无入口。
- **生效位置**：`restore.ps1 还原段`

### `restore.mnemon` — 还原记忆数据

- **作用**：把备份里的 mnemon-old\ 写回 <AppRoot>\mnemon。
- **⚠ 风险（反着设会怎样）**：面板与 post-exit 从来不传 -WithMnemon，所以旧版这份数据永远还原不了。
- **生效位置**：`restore.ps1 -WithMnemon / post-exit.ps1 / index.js`

### `restore.rollbackToPoint` — 还原后做时点回退

- **作用**：把「快照之后新增」的文件从 profile 移走，并收敛 node_modules 里多余的插件。
- **⚠ 风险（反着设会怎样）**：post-exit 以前硬编码打开它。实测对一份正确的 config 快照会移走 31 个文件（.dsh-market 状态 5 个 + .plugin-manager 日志 24 个 + 2 个 cordis.patch.yml.bak）；且 settings 写回与回退顺序颠倒，写回的 state.json 会被自己搬走。
- **生效位置**：`restore.ps1 -RollbackToPoint / post-exit.ps1`

### `restore.verifyAfterWrite` — 写完逐文件校验

- **作用**：仅写后校验并提示，不阻断。
- **⚠ 风险（反着设会怎样）**：关掉后 restore.ps1 全程零校验：旧版里 Get-FileHash / Get-NormalizedHash / SHA256 一个都没有，写坏了也 exit 0。
- **生效位置**：`restore.ps1 校验段`

### `restore.verifyMaxFiles` — 写后校验文件数上限

- **作用**：还原写后逐文件 SHA256 的最大核验文件数（0=不限）。skills/presets 目录文件多时防止收尾卡住；超上限按清单顺序采样核验前 N 个，其余跳过并在统计标明 verified/skipped。
- **⚠ 风险（反着设会怎样）**：设太小（如 100）会让校验变成采样，漏报风险上升；设 0 或极大值会在大快照上卡很久。建议 1000-10000，0=不限。
- **生效位置**：`restore.ps1 校验段`

### `restore.settingsSelfBackup` — 设置文件写回前也备份

- **作用**：settings\ 下 15 个插件设置文件在覆盖前先拷进 manual-<stamp>。
- **⚠ 风险（反着设会怎样）**：旧版自保备份只拷 7 个文件（profile 5 + home 2），settings 下 14-15 个文件写回前完全没有备份。
- **生效位置**：`restore.ps1 自保备份`

### `restore.pruneBackup` — 裁剪删除前先备份

- **作用**：-PruneWorkspace / -PruneSkills 删本机文件前先备份。
- **⚠ 风险（反着设会怎样）**：旧版 -PruneWorkspace 直接 Remove-Item，删除前无任何备份，删掉就找不回来。
- **生效位置**：`apply.ps1 裁剪段`

## landing · 落地校验

拉取写完之后，核对「仓库里的」和「本机落地的」是不是真的一样。0.4.27 只验 7 条结构，一个字节都不验 —— 文件少了一半也照样报成功。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `landing.contentVerify` | bool | 开 | — | **随同步** |
| `landing.countCompare` | bool | 开 | — | **随同步** |
| `landing.contentVerifyWorkspace` | bool | 关 | — | **随同步** |
| `landing.contentVerifyMaxFiles` | number | 20000 | 0–200000 | **随同步** |
| `landing.blockOnFail` | bool | 关 | — | 仅本机 |
| `landing.manifestDriven` | bool | 开 | — | 仅本机 |
| `landing.refuseOutOfRoot` | bool | 开 | — | 仅本机 |
| `landing.requireConfirmedRoots` | bool | 开 | — | 仅本机 |
| `landing.acceptDefaults` | bool | 关 | — | 仅本机 |
| `pluginData.storagesRegistryExclude` | bool | 开 | — | 仅本机 |

### `landing.contentVerify` — 逐文件哈希比对

- **作用**：对仓库里有、本机也应有 的每一类文件算 SHA256 比对，不一致记 landing 提示。
- **⚠ 风险（反着设会怎样）**：关掉后内容丢失这类问题落地自检永远发现不了（旧版就是这样）。
- **生效位置**：`apply.ps1 Test-PullLanding`

### `landing.countCompare` — 文件总量比对

- **作用**：仅比对数量差额并提示，不阻断。
- **⚠ 风险（反着设会怎样）**：关掉后只剩目录数比对，一个目录里少一半文件也看不出来。
- **生效位置**：`apply.ps1 Test-PullLanding`

### `landing.contentVerifyWorkspace` — 工作区槽位逐文件哈希

- **作用**：对所有工作区槽逐文件哈希的总开关。
- **⚠ 风险（反着设会怎样）**：关闭后工作区文件「内容不同」无法在落地自检中发现（pull 还原本身是字节保真拷贝，缺失与计数仍会报）；需要严格字节对账时打开。
- **生效位置**：`apply.ps1 Invoke-PullContentVerify`

### `landing.contentVerifyMaxFiles` — 落地核对单区文件数阈值

- **作用**：单个核对区/工作区槽位的仓库文件数超过该值时，本轮降级为只核缺失、不逐文件哈希（0=不限制）。
- **⚠ 风险（反着设会怎样）**：调小会更早跳过哈希、更快但漏报内容差异；调大或设 0 会在大目录上耗时很久。建议 10000-50000。
- **生效位置**：`apply.ps1 Invoke-PullContentVerify`

### `landing.blockOnFail` — 校验失败时阻断

- **作用**：落地校验不过时让 apply.ps1 以非零码退出，让 sync.ps1 判为失败。
- **⚠ 风险（反着设会怎样）**：默认只提示不阻断：阻断会让「一处不一致」挡住整次拉取，DSH 可能停在半落地状态。要求两机完全一致时可以打开。
- **生效位置**：`apply.ps1 Test-PullLanding`

### `landing.manifestDriven` — 按落点清单落地（sync-manifest.json）

- **作用**：推送端把每个槽的落点写成占位符，拉取端只按清单展开成本机路径，不再照抄数据里存的源机绝对路径。关掉会退回老规则，换机时更容易落错盘。

### `landing.refuseOutOfRoot` — 越界落点拒写

- **作用**：展开后的落点不在本机任何已知根内，就跳过该项并记 out-of-root 通知，避免写到别的盘或别人的目录。

### `landing.requireConfirmedRoots` — 本机路径未配置时先提示

- **作用**：落点依赖的根没有明确配置（只有推导值）时，拉取会停下并要求先配置，同时说明不配置的后果，不再静默兜底。

### `landing.acceptDefaults` — 允许把推导出来的根当已确认

- **作用**：打开后不再因为「根只有推导值」停下（等价命令行 -AcceptDefaults）。只在你确认推导结果确实正确时打开。

### `pluginData.storagesRegistryExclude` — 插件数据不搬工作区登记表

- **作用**：storages 槽里的 workspace.json / workspace-archives*.json / session_projcache 不入库；拉取还原插件数据时也不覆盖本机按 ID 合并过的登记表。

## sessions · 会话重复防护

同一 session id 跨多个工作区目录（segment）重复，会让 DSH 工作区服务启动失败、会话管理插件不加载，面板表现为 Unexpected end of JSON input、左下角工作区/会话为空。这一组控制拉取落地检测、推送采集去重与还原写入策略；存量重复的备份隔离默认在面板手动执行（移动到 backups、可回滚），不自动删除数据。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `sessions.duplicateDetect` | bool | 开 | — | **随同步** |
| `sessions.captureDedup` | bool | 开 | — | **随同步** |
| `sessions.syncOrphanDirs` | bool | 关 | — | **随同步** |
| `sessions.applyCanonicalOnly` | bool | 关 | — | **随同步** |
| `sessions.autoRepairDuplicates` | bool | 关 | — | **随同步** |
| `sessions.autoHideCapture` | bool | 开 | — | **随同步** |
| `sessions.smArchiveAlign` | bool | 关 | — | **随同步** |

### `sessions.duplicateDetect` — 拉取后检测会话重复

- **作用**：pull/还原会话后只读扫描 <home>\sessions 下同一 session id 是否跨多个 segment 重复，结果写进 pull-landing-check.json 与同步提示；只告警、不自动移动。
- **⚠ 风险（反着设会怎样）**：关闭后拉取落地不再提示重复；已存在的重复仍可能导致 DSH 启动失败，需在面板「会话重复与工作区健康」卡手动检测修复。
- **生效位置**：`apply.ps1 Sync-ConversationApply`

### `sessions.captureDedup` — 推送采集按会话去重

- **作用**：capture 采集 conversations 时，同一 session id 只从权威 segment（注册表归属或首帧 cwd 匹配的工作区目录）入库，避免把跨目录的多份副本都同步到仓库、再在另一台机还原出重复。
- **⚠ 风险（反着设会怎样）**：关闭后同一 sid 的多个目录副本都会被采集，跨机还原可能重新产生重复。
- **生效位置**：`capture.ps1 Sync-ConversationCapture`

### `sessions.syncOrphanDirs` — 同步孤儿会话目录

- **作用**：对不上任何已登记工作区的会话目录（目录名是源机路径编码，如 --G-_work-proj--）默认既不入库也不铺回。这类目录在任何别的机器上都认不出，收进仓库只会把仓库和每台机器的 sessions 撑脏。打开后恢复旧行为：按原名收进仓库、并在拉取时原样铺出。
- **⚠ 风险（反着设会怎样）**：打开后仓库会持续累积无法重定位的死目录，拉取方的 sessions 下也会多出 DSH 认不出的目录。
- **生效位置**：`capture.ps1 Sync-ConversationCapture / apply.ps1 Sync-ConversationApply`

### `sessions.applyCanonicalOnly` — 还原只写本机权威目录

- **作用**：pull 还原会话时，对无法映射到本机注册工作区的透传/孤儿目录跳过铺入（默认关：保留旧行为，避免误伤 im 转发等有意透传目录）。开启可减少跨机/路径迁移产生的孤儿 segment。
- **⚠ 风险（反着设会怎样）**：开启后无法重定位的历史会话目录不会还原到本机（内容仍在仓库，关闭后重新拉取即可）；im 等特殊透传目录不受影响。
- **生效位置**：`apply.ps1 Sync-ConversationApply`

### `sessions.autoRepairDuplicates` — 拉取后自动备份隔离重复副本

- **作用**：默认关：检测到重复只告警，由面板「会话重复与工作区健康」卡手动一键备份隔离（移动到 backups、可回滚）。开启后 apply/post-exit 在 DSH 退出状态下自动把非权威副本移动到 backups。
- **⚠ 风险（反着设会怎样）**：自动移动虽只备份不删除，但会改变本机会话目录布局；DSH 运行时移动可能遇到文件占用，建议保持默认关、人工确认后修复。
- **生效位置**：`apply.ps1 / post-exit.ps1`

### `sessions.autoHideCapture` — 推送时回传后台会话隐藏状态

- **作用**：capture 采集工作区登记表时，把 Mnemon/子代理后台会话（mnemon-* 与纯 uuid，无 session- 前缀）的确定性隐藏状态一并写入仓库 workspace-registry.json，与拉取端 apply 的 autoHide 同语义，避免只在拉取机本地兜底造成跨机不一致；只写仓库快照，不改源机 live 登记表。
- **⚠ 风险（反着设会怎样）**：关闭后回到旧行为：后台会话隐藏只在拉取端本地生成，源机快照不含该状态；跨机首次拉取仍由 apply 兜底，不影响会话数据本身。
- **生效位置**：`capture.ps1 Sync-WorkspaceCapture`

### `sessions.smArchiveAlign` — 拉取后自动对齐 session-manager 工作区归档

- **作用**：默认关。开启后 apply 落地时把后台会话/工作区归档状态写入 dsh-session-manager 的 workspace-archives.v1.json 通道（增强侧边栏据此隐藏）。注意 session-manager 的工作区归档是「整个工作区从增强侧边栏消失」（可恢复），粒度较粗；建议先用面板「同步后隐藏对齐」卡手动确认，再决定是否常开。
- **⚠ 风险（反着设会怎样）**：自动写工作区归档会让对应工作区在 session-manager 增强侧边栏整体隐藏（可一键恢复）；若只想隐藏个别会话，请用面板卡的会话级归档，不要常开此开关。
- **生效位置**：`runtime/apply.ps1 Sync-WorkspaceApply`

## workspace · 工作区与隐藏状态

工作区登记表里「会话被隐藏/归档」这类 UI 状态要不要跟着同步走。默认不跟：隐藏偏好留在本机，避免一台机器的归档列表把另一台机器的会话整片藏掉。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `workspace.syncHiddenState` | bool | 关 | — | 仅本机 |
| `workspace.hiddenFloodPercent` | int | 60 | — | 仅本机 |
| `workspace.pruneOrphanHidden` | bool | 开 | — | 仅本机 |

### `workspace.syncHiddenState` — 跨机同步会话隐藏/归档状态

- **作用**：默认关。关着时：拉取完全不接收仓库里的 global.archivedSessionIds（本机隐藏状态原样保留，mnemon/子代理那类后台会话仍自动隐藏），推送也只把「后台会话确定性隐藏」写进仓库。开启后按旧语义以仓库为准，并受下面的污染阈值保护。
- **⚠ 风险（反着设会怎样）**：开启后，任何一台机器把大量会话归档/隐藏，都会在下次拉取时把这些会话在其它机器上一起藏起来，表现为「工作区下面会话不显示」（会话文件其实还在 sessions 目录里，取消隐藏即可恢复）。
- **生效位置**：`runtime/apply.ps1 隐藏状态跨机策略 / runtime/capture.ps1 repoGlobalArchived`

### `workspace.hiddenFloodPercent` — 隐藏状态污染保护阈值（%）

- **作用**：仅当「跨机同步会话隐藏/归档状态」开启时生效。若仓库隐藏集合会把本机已登记会话的隐藏比例推到这个百分比以上、且比本机原来的比例高 10 个百分点以上，就判定为对端灌进来的历史集合，本轮整批不接收仓库隐藏集合，并在通知里记一条 hidden-flood。
- **⚠ 风险（反着设会怎样）**：阈值调得太低会在用户真的批量归档时误判为污染（本轮不同步，本地仍按本机值）；调得太高则拦不住污染。
- **生效位置**：`runtime/apply.ps1 隐藏集合收口`

### `workspace.pruneOrphanHidden` — 清理未登记会话的隐藏条目

- **作用**：默认开。隐藏集合里那些「没有任何工作区登记」的孤儿会话 id 只在抬高归档计数、永远不会出现在列表里，落地时直接丢弃。
- **⚠ 风险（反着设会怎样）**：关掉后归档计数会继续无意义膨胀，排查「会话为什么不显示」时噪音更大；对可见会话没有影响。
- **生效位置**：`runtime/apply.ps1 隐藏集合收口`

## notices · 提示与摘要

哪些问题会被记下来、会不会显示出来。0.4.27 的 skipped 一类从来没有人发射，一行摘要还漏了 landing —— 所以「有东西没同步」这件事根本不会出现在窗口里。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `notices.emitSkipped` | bool | 开 | — | **随同步** |
| `notices.summaryIncludeLanding` | bool | 开 | — | **随同步** |
| `notices.maxPerGroup` | number | 5 | 1–200 | **随同步** |
| `notices.crossProcessMerge` | bool | 开 | — | 仅本机 |
| `notices.backgroundStatusCache` | bool | 关 | — | **随同步** |

### `notices.emitSkipped` — 发射「被规则跳过」提示

- **作用**：枚举截断、报告截断、被规则挡下时写一条 skipped。
- **⚠ 风险（反着设会怎样）**：关掉后 post-exit 的「按规则跳过」分组恒空 —— 旧版全 runtime 一处都没发射过，这一组永远是空的。
- **生效位置**：`dsh-sync-common.ps1 / capture.ps1 / apply.ps1`

### `notices.summaryIncludeLanding` — 摘要包含落地检查

- **作用**：一行摘要（Get-SyncNoticesSummary）里也报 landing 数量。
- **⚠ 风险（反着设会怎样）**：关掉后一行摘要只报 6 类，落地检查失败完全不出现，只剩面板里的详细分组。
- **生效位置**：`dsh-sync-common.ps1 Get-SyncNoticesSummary`

### `notices.maxPerGroup` — 每组最多打印几条

- **作用**：post-exit 窗口里每类提示最多列几条，其余折叠成「…还有 N 个」。
- **⚠ 风险（反着设会怎样）**：调小会掩盖问题规模；调大窗口会很长。完整清单始终在 sync-notices.json 与面板里。
- **生效位置**：`post-exit.ps1 Show-NoticesSummary`

### `notices.crossProcessMerge` — 跨进程合并清单

- **作用**：每次写 sync-notices.json 前重读磁盘上的最新内容再合并，而不是整份覆盖。
- **⚠ 风险（反着设会怎样）**：关掉后 push 与 pull 并发时，后写的进程会把先写的整份清单抹掉。
- **生效位置**：`dsh-sync-common.ps1 Add-SyncNotice`

### `notices.backgroundStatusCache` — 后台定时查验并缓存状态

- **作用**：即使没打开配置同步页面，也让插件在后台按缓存到期时间自动查验一次状态并写入本地快照，下次打开页面可秒显。
- **⚠ 风险（反着设会怎样）**：开启后即使不打开面板也会定期请求 /config-sync/status（约每 60 秒检查一次、仅快照过期时才请求），会有少量后台往返；默认关闭，不改动现有行为。
- **生效位置**：`client.js installBackgroundStatusCache`

## safety · 同步安全

越权检查、冲突备份、大文件指纹、待推送扫描。这几项决定「同步会不会自作主张」，以及面板上的「待推送」数字准不准。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `safety.forceOverride` | bool | 关 | — | 仅本机 |
| `safety.conflictBackupHash` | bool | 开 | — | **随同步** |
| `safety.fingerprintFull` | bool | 开 | — | **随同步** |
| `safety.localPendingFullScan` | bool | 开 | — | 仅本机 |
| `safety.cleanupGitHistoryOnPushFailure` | bool | 开 | — | **随同步** |

### `safety.forceOverride` — 退出后自动同步越过云端领先检查

- **作用**：post-exit 调 sync.ps1 时是否传 -Force（越过「云端比本机领先」的拦截）。
- **⚠ 风险（反着设会怎样）**：旧版 post-exit.ps1:810 把 Force=$true 硬编码，所以「云端领先」永远拦不住退出后的自动推送：镜像删除会清掉云端独有文件，会话/附件不可再生。
- **生效位置**：`post-exit.ps1 $syncArgs`

### `safety.conflictBackupHash` — 冲突备份校验哈希

- **作用**：保存本机副本时用 SHA256 校验，而不是只比长度。
- **⚠ 风险（反着设会怎样）**：关掉后只比长度：长度相同、内容不同的备份会被判成保存成功，用户选「用本机」时写回的是坏副本。
- **生效位置**：`sync.ps1 New-ConflictReport`

### `safety.fingerprintFull` — 大文件全量指纹

- **作用**：面板「待推送」判定大文件改动时算全文件哈希，不采样。
- **⚠ 风险（反着设会怎样）**：关掉后按 size + 头 128KB + 中 16KB + 尾 128KB 采样，中间段改动会被判成「没变」，面板显示已同步但实际没推。
- **生效位置**：`index.js contentFingerprint`

### `safety.localPendingFullScan` — 待推送扫描不做时间预算

- **作用**：去掉 localPending 的 1500ms 预算与 20000 文件上限，扫完为止。
- **⚠ 风险（反着设会怎样）**：打开会让「点×」的待推送判定变慢（大工作区可能几十秒），但不会再因为扫不完而报出偏少的待推送数。
- **生效位置**：`index.js localPending`

### `safety.cleanupGitHistoryOnPushFailure` — 推送失败后清理 git 历史重试

- **作用**：正常推送优先保证速度；只有当 push 被远端拒收（仓库总量超限 / 文件超限 / pre-receive 拒绝）时，才自动重建 orphan 单根快照、强制推送并瘦身。网络失败与远端领先不会触发。
- **⚠ 风险（反着设会怎样）**：清史会改写远端历史，只保留当前快照，旧提交不可恢复；Gitee 极端情况下 pre-receive 仍可能拒收，需到仓库设置页触发 GC 或清空重推。
- **生效位置**：`sync.ps1 Invoke-GitHistoryCleanup`

## restart · 同步后重启

同步动作写盘、推送、落地之后，要不要把 DSH 客户端重新启动起来。0.4.87 起先由「同步后重启总开关」`restart.master` 统一决定，再由下面每个场景开关独立微调，全部随同步。**总开关和其余场景默认都开，只有「自动推送后重启」是关的** —— 自动推送常发生在用户退出 DSH 的过程中，重启会把刚关掉的窗口又拉起来。旧版藏在 `settings.json` 里的 `autoRestart` 没有面板 UI、也不跨机同步，历史机器上 `autoRestart=false` 会静默否决所有场景开关，造成「拉取完成却不重启」；0.4.87 改用 `restart.master` 取代它，默认开且两机一致。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `restart.master` | bool | 开 | — | **随同步** |
| `restart.autoPull` | bool | 开 | — | **随同步** |
| `restart.autoPush` | bool | 关 | — | **随同步** |
| `restart.manualPull` | bool | 开 | — | **随同步** |
| `restart.manualPush` | bool | 开 | — | **随同步** |
| `restart.emptyPull` | bool | 开 | — | **随同步** |
| `restart.restore` | bool | 开 | — | **随同步** |

### `restart.master` — 同步后重启总开关

- **作用**：所有同步场景重启的总开关。关掉它，下面每个场景开关无论开不开，同步完成后都不会重启 DSH。默认开。
- **⚠ 风险（反着设会怎样）**：这是 0.4.86「拉取完成却不重启」的根因修复：旧版 autoRestart 藏在 settings.json 里、没有面板 UI、也不跨机同步，历史机器里 autoRestart=false 会静默否决所有场景开关。0.4.87 起改用本开关，默认开，所有机器一致。
- **生效位置**：`index.js autoRestartEnabled master gate`

### `restart.autoPull` — 自动拉取后重启客户端

- **作用**：定时复查发现云端领先、自动拉取完成后重新打开 DSH。
- **⚠ 风险（反着设会怎样）**：关掉后自动拉取完成，客户端不会回来，要手动打开。
- **生效位置**：`index.js checkAndQueueAutoSync.autoPull`

### `restart.autoPush` — 自动推送后重启客户端

- **作用**：定时复查/退出前发现本机领先、自动推送完成后是否重新打开 DSH。
- **⚠ 风险（反着设会怎样）**：默认关：自动推送通常发生在退出 DSH 的过程中，重启会把刚关掉的客户端又拉起来。只有确实需要无人值守常驻时才打开。
- **生效位置**：`index.js checkAndQueueAutoSync.autoPush / triggerAutoSyncOnClose`

### `restart.manualPull` — 手动立即拉取后重启客户端

- **作用**：面板点「立即拉取」排队、拉取完成后重新打开 DSH。
- **⚠ 风险（反着设会怎样）**：关掉后点「立即拉取」，DSH 关掉后不会自己回来。
- **生效位置**：`index.js handleSyncAction pull-now`

### `restart.manualPush` — 手动立即推送后重启客户端

- **作用**：面板点「立即推送」排队、推送完成后重新打开 DSH。
- **⚠ 风险（反着设会怎样）**：关掉后点「立即推送」，DSH 关掉后不会自己回来。
- **生效位置**：`index.js handleSyncAction push-now`

### `restart.emptyPull` — 空仓库初始化拉取后重启客户端

- **作用**：本机仓库为空、首次拉取初始化完成后重新打开 DSH。
- **⚠ 风险（反着设会怎样）**：关掉后首次拉取初始化完成，客户端不会回来。
- **生效位置**：`index.js triggerAutoSyncOnClose empty-repo`

### `restart.restore` — 还原完成后重启客户端

- **作用**：面板「立即还原」排队、还原完成后重新打开 DSH。
- **⚠ 风险（反着设会怎样）**：关掉后还原完成，客户端不会回来。
- **生效位置**：`index.js handleSyncAction restore-now`

## selftest · 自检

`tools/selftest.mjs` 到底验什么。0.4.27 的 1936 行 / 404 条断言里，执行 `.ps1` 的次数是 0 —— 全是 grep 源码。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `selftest.endToEnd` | bool | 开 | — | 仅本机 |
| `selftest.isolatedHome` | bool | 开 | — | 仅本机 |
| `selftest.repoAutoDetect` | bool | 开 | — | 仅本机 |

### `selftest.endToEnd` — 端到端跑真实脚本

- **作用**：在临时沙箱里真跑 capture.ps1 → apply.ps1，比对两侧文件哈希。
- **⚠ 风险（反着设会怎样）**：关掉就回到纯字符串断言：只 grep 源码里有没有某一行，运行时行为零覆盖，快筛漏同步、镜像误删、还原缺口一个都测不出来。
- **生效位置**：`tools/selftest-e2e.mjs`

### `selftest.isolatedHome` — 自检用隔离 DSH_HOME

- **作用**：自检全程在临时目录里跑，不碰真实的 settings / scope / conflict 文件。
- **⚠ 风险（反着设会怎样）**：关掉后自检会真写用户配置（旧版就是手工备份再还原，没有 try/finally 兜底），中途抛错会把配置留在被改状态。
- **生效位置**：`tools/selftest-env.mjs`

### `selftest.repoAutoDetect` — 自动探测仓库路径

- **作用**：不传参时自动找 dsh-config 仓库，找不到再报错。
- **⚠ 风险（反着设会怎样）**：关掉后回到默认值 D:\dsh-config；本机仓库在 G:\dsh-config，默认值不存在会让「执行体副本一致性」整段退化成 SKIP —— 那是唯一真正比对内容的一段。
- **生效位置**：`tools/selftest.mjs detectRepo()`

## exclude · 排除名单

哪些路径/文件不进同步仓库。0.4.94 起原先散落在 `.gitignore` 与 `config-sync-extra.json` 里的排除规则统一收编成这里的高级开关：仓库额外排除路径会在每次推送前写进本机 `.git/info/exclude`（不随仓库同步，避免两机改 .gitignore 冲突），插件数据排除通配与一级目录跳过直接影响抓取；`exclude.conversationsFiles` 关闭会让会话逐文件副本与 bundle 包双写，Gitee 1GB 配额压力翻倍。bundle 包本身已恢复入库（`.gitignore` 用 `!workspace/bundles/bundle-*.tgz` 放行）。


| 开关 | 类型 | 默认 | 范围 | 是否随同步 |
|---|---|---|---|---|
| `exclude.conversationsFiles` | bool | 开 | — | **随同步** |
| `exclude.repoPaths` | list | 3 项 | — | **随同步** |
| `exclude.pluginDataPatterns` | list | 56 项 | — | **随同步** |
| `exclude.pluginDataSkipDirs` | list | 2 项 | — | **随同步** |
| `exclude.pluginDataMaxFileBytes` | number | 104857600 | 1048576–104857600 | **随同步** |

### `exclude.conversationsFiles` — 排除会话逐文件副本

- **作用**：开启时 conversations/ 逐文件副本不进仓库，会话数据走 bundle 包同步（省配额）；关闭时逐文件副本与 bundle 包都进仓库（双写兜底）。
- **⚠ 风险（反着设会怎样）**：关闭后仓库会出现会话数据双份，Gitee 1GB 配额压力翻倍。
- **生效位置**：`capture.ps1 Write-SyncGitExclude / .git/info/exclude`

### `exclude.repoPaths` — 仓库额外排除路径

- **作用**：填写相对仓库根目录的路径（一行一个，支持 gitignore 通配）。这些路径在抓取前写进 .git/info/exclude，git 不再跟踪。
- **⚠ 风险（反着设会怎样）**：填错会漏同步或误排除；路径是整份替换，删掉一条就不再排除。
- **生效位置**：`capture.ps1 Write-SyncGitExclude / .git/info/exclude`

### `exclude.pluginDataPatterns` — 插件数据文件排除通配

- **作用**：插件数据采集时，文件名或任一路径段命中这些通配就排除（原 config-sync-extra.json 的 exclude）。
- **⚠ 风险（反着设会怎样）**：整份替换语义：面板里删掉一条就不再排除，可能把密钥/缓存收进仓库。
- **生效位置**：`dsh-sync-common.ps1 Get-SyncExtraConfig / Test-SyncExtraSkip`

### `exclude.pluginDataSkipDirs` — 插件数据一级目录跳过（sessions 走会话专用链路）

- **作用**：插件数据自动枚举 <DshHome> 一级目录时，跳过这些目录（原 config-sync-extra.json 的 skipDirs）。sessions 由 conversations 专用链路同步（归一化+去重+seq 护栏+跨机映射），此处跳过其原始字节副本，避免重复/损坏副本进仓库；仍可在面板增删。
- **⚠ 风险（反着设会怎样）**：删掉系统目录会把它收进插件数据，产生重复/超大副本；尤其不要删 sessions，否则原始字节副本会与 conversations 包双写并可能损坏。
- **生效位置**：`dsh-sync-common.ps1 Get-SyncExtraConfig / Get-PluginDataSlots`

### `exclude.pluginDataMaxFileBytes` — 插件数据单文件上限(字节)

- **作用**：超过该大小的插件数据文件不进仓库。硬顶 100MB（Gitee/GitHub 单文件上限）。
- **⚠ 风险（反着设会怎样）**：调低会把大配置文件也排除；超过硬顶的值会被钳到 100MB。
- **生效位置**：`dsh-sync-common.ps1 Get-SyncExtraConfig / Test-SyncExtraSkip`

## 配方：「两台机器必须完全一致，不允许丢内容」

下面这些是真正决定「会不会丢内容」的项，其余是体验项。

| 开关 | 取值 | 为什么 |
|---|---|---|
| `compare.deepVerify` | **开** | 每个文件都算哈希。关掉后同大小 + 旧 mtime 的文件被判「未变」，永远进不了仓库。 |
| `compare.fastPath` | **关** | size+mtime 快筛。打开即接受漏同步。 |
| `compare.binaryRawHash` | **开** | 否则 `.zstd` 会话日志被当文本解码，两个不同文件哈希相同。 |
| `mirror.*`（原有 7 项） | **关** | 每一项都会删云端副本。文件涨过 100MB 或命中忽略规则时「看起来本机删了」，仓库那份就被清掉。 |
| `mirror.mnemonRuntime` / `mirror.mnemonDocuments` / `mirror.mnemonSkills` / `mirror.mnemonMarket` | **开** | 让四个 mnemon 子目录都推送；关闭后对应目录不进仓库，另一台机器拉取后缺这部分内容。 |
| `limits.truncationNotice` | **开** | 枚举到上限时至少留一条 skipped 提示，而不是静默。 |
| `landing.contentVerify` | **开** | 拉取后逐文件比哈希。没有它，落地阶段丢内容完全不可见。 |
| `landing.countCompare` | **开** | 按区比文件数。没有它，一个目录少一半文件看不出来。 |
| `landing.blockOnFail` | **开**（可选） | 校验不过直接让拉取失败，而不只是警告。宁可拉取失败也不要半落地时选它。 |
| `restore.verifyAfterWrite` | **开** | 每个还原的文件都与快照比 SHA256。 |
| `safety.fingerprintFull` | **开** | 大文件整份算指纹；否则中间段改动被判「没变」。 |
| `safety.localPendingFullScan` | **开**（这就是默认值） | 去掉 1500ms / 20000 文件预算，待推送数不再少报。 |
| `notices.emitSkipped` + `notices.summaryIncludeLanding` | **开** | 否则被跳过的活和落地失败永远不显示。 |

## 开关怎么跨机

```
A 机                                        仓库                                  B 机
────────────                                ────                                  ─────────
面板 保存                                                                          
  → ~/.dsh/config-sync-toggles.json                                                
  →（只同步 sync 项）    ────────────────→  settings/config-sync-toggles.json      
                                              │                                    
                                     git push │                        git pull    
                                              ▼                                    
                                                          apply.ps1 → Import-SyncTogglesFromRepo
                                                                     → ~/.dsh/config-sync-toggles.json
                                                                     → 仅本机项原样保留
```

- 仓库那份写的是 **65 个同步项的全量值**（不是差量）：差量叠到另一台机器的默认值上会算错。
- 导入时只合并这 65 个 id；12 个仅本机 id 保持本机原值。
- 仓库文件缺失或损坏时直接忽略，本机保持自己的值。

## 重新生成

```
node tools/gen-toggles-doc.mjs
```

会用 `toggles-schema.json` 重写 `docs/TOGGLES.md` 与 `docs/TOGGLES.en.md`。手写的导读文字在生成器里（`CAT_INTRO` 与配方表），改那里，不要改这两个文件。
