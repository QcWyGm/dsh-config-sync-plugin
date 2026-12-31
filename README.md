# dsh-config-sync-plugin

中文 | [English](README.en.md)

**当前稳定版：0.5.6** · **测试线：0.5.6-test.8（测试版）** · 包名 `dsh-config-sync-plugin`（npm 上的 `dsh-config-sync` 是另一个同名项目，不是本插件）

> 🧱 **0.5.6-test.8（测试版 · 云端仓库卡排版改版）**：只重排「云端仓库」这张卡，字段与行为不变。
> 1. **三块分组**：连接（远端地址 / SSH 私钥 / 当前生效远端 / 私钥来源 / 地址来源）· 仓库轮换（自动建仓、自动清理、保留最近 N 个仓、预览与立即清理）· 高级（设置文件；编辑态才出建仓令牌 / 仓库名前缀 / Gitee API 地址）。组间用细线 + 等宽小标题隔开，不再十几行一路堆到底。
> 2. **状态前置**：卡头右侧给「#序号」「余量正常 / 配额已满」两个胶囊；配额满的告警从卡底移到「仓库轮换」组首行。
> 3. **开关行统一**：复选框右侧挂「已开启 / 已关闭」胶囊（绿 / 灰），不再用一行灰字；操作按钮与说明同排，说明自动换行。
> 4. **长尾说明收敛**：三段说明收进卡底细线下的灰字区，卡片高度明显下降。
>
> 🎨 **0.5.6-test.7（测试版 · 面板 UI 改版）**：这一版只动界面，同步逻辑一行没改。
> 1. **落点摘要条（新增）**：本机路径卡标题下面多一行，直接说清本次拉取落了几项、有没有出根、有几个占位符没展开、有没有只有推导值的根。绿「全部就绪」/ 琥珀「待确认」/ 红「落点受阻」三档，数据来自 `apply` 写出的 `sync-landing-report.json`（`GET /config-sync/roots` 新增 `landing` 字段带回；没有报告就不显示，不会空占一行）。
> 2. **顶部分类导航改成胶囊分段控件**：浅灰底槽 + 选中项白底浮起，九个小节不用再靠细下划线找位置。
> 3. **卡片与层次**：内容区改浅灰底，卡片圆角 16px + 柔和投影，主按钮加轻投影，按钮/输入框圆角统一，长面板不再一片同色。
> 4. **开关清单无新增**（仍是 92 项），无需重新生成 `docs/TOGGLES*.md`；中英文文案保持同步。
>
> 🩹 **0.5.6-test.6（测试版 · 换机落点与登记表覆盖修复）**：上一轮用真实数据（75,544 个文件 / 1.9GB）搭三机夹具实测，数据内容基本一致，但发现三处「落点错位」和两处「会中断/误判」的缺陷，本版全部收掉：
> 1. **落点清单：落地点不再照抄数据里的源机绝对路径**。推送端新增 `sync-manifest.json`，把每个槽的落点写成占位符（`{{WORKSPACE_HOME}}/xxx`、`{{DSH_HOME}}/...`、`{{ROOT:userHome}}` 这类）；拉取端只按清单展开成本机路径。此前 `cordis.patch.yml` 里存的是 `dataDir: G:/DSH-Workspaces/mnemon` 这种纯绝对路径，`apply` 照抄就把 392 个记忆文件铺回了源机目录（本机等于没落地，还可能污染别的盘）。
> 2. **工作区登记表不再被「插件数据」整份覆盖**（issue #11 根因）。`storages` 槽里混着 DSH 自己的 `workspace.json`，整份搬进仓库后 `apply` 当普通文件还原，把「按 ID 合并」的结果覆盖掉——实测 B 机登记表与 A 机**逐字节相同**，路径还是源机的 `G:\DSH-Workspaces`、隐藏集合仍是源机的 1595 条。现在 `storages` 里的 `workspace.json` / `workspace-archives*.json` / `session_projcache` 不入库，还原时也保护本机合并结果（新开关 `pluginData.storagesRegistryExclude`，默认开）。
> 3. **记忆目录越界纠正 + 越界拒写**：解析出的 mnemon 落点若在本机根之外，按清单落点纠正并回写 `cordis.patch.yml`；仍越界就跳过并记 `out-of-root` 通知（`landing.refuseOutOfRoot`，默认开）。
> 4. **落点预检**（`landing.requireConfirmedRoots`，默认开）：本机路径没配置 / 只有推导值时**先停下并说明后果**（退出码 2、不写盘），确认无误可加 `-AcceptDefaults` 或在面板打开 `landing.acceptDefaults`；新增 `-WhatIfLanding` 只打印落点表不写盘；结果统一写 `sync-landing-report.json`（面板可读）。
> 5. **一致性门禁放宽**：首帧含正文但首行仍是合法 header 的短会话（1921 个里 167 个）不再判坏，只记 warning——此前它们会让推送在末尾「未提交/未推送」。
> 6. **抓取健壮性**：工作区复制遇到「枚举后被删/被查杀」的文件降级为跳过并记通知，不再整轮中断（此前一个被 Defender 吃掉的 exploit 文件就让整轮 capture 退出，工作区与会话全没写）。
> 7. **超长路径残留**：`.bundle-expand-*` 常规删除失败时走 `\\?\` 前缀兜底，删干净即从台账移除。
> 隔离实测（`G:\_lab-t6`）：软缺失时 `apply` exit 2 且登记表哈希不变、mnemon 不落地；确认后 20 个记忆文件落到 `B\ws\mnemon`（不是源机 `G:\DSH-Workspaces\mnemon`）、登记表保持本机合并结果；`-WhatIfLanding` 只出表不写盘；清单引用未配置的 `{{ROOT:unknown}}` 时 exit 2；`capture` 实测跳过 storages 登记表并生成 10 项落点清单；门禁对「首帧含正文」的会话从 error 降为 warning（test.5 同文件仍判坏）。**本版不进插件市场**，稳定版仍为 0.5.6。
>
> 🩹 **0.5.6-test.5（测试版 · 会话被同步藏掉的根因修复）**：现象是「左侧工作区都在，但每个工作区下面一条会话都不显示」。取证结论：不是会话丢了，而是登记表 `storages\workspace.json` 里的 `global.archivedSessionIds` 涨到了 **1595 条**，而本机登记的会话只有 1195 个，其中 **1168 个（97.8%）** 都在这个集合里 —— DSH 把它们全部归到「已归档」，侧边栏就整片空掉；会话文件本身完好（`sessions` 下 1910 个会话目录齐全，抽查首帧 `cwd` 与工作区路径完全一致），工作区级归档记录也是空的。
> 根因：`archivedSessionIds` 是「这个会话在我这台机器上被隐藏/归档」的 **UI 偏好**，但 0.4.41 起被当成普通数据「以仓库为准」整份并进来，于是任何一台机器的归档集合都会在下次拉取时灌到其它机器上，越滚越大。本版把它掰正：
> 1. **隐藏状态默认不再跨机同步**（新开关 `workspace.syncHiddenState`，默认关）。关着时：拉取完全不接收仓库的隐藏集合，本机隐藏状态原样保留（mnemon / 子代理那类后台会话仍按原逻辑自动隐藏）；推送时仓库只保留「后台会话确定性隐藏」，个人隐藏偏好不出本机。
> 2. **开着也带保护**：开启该开关即回到旧语义，但新增 `workspace.hiddenFloodPercent`（默认 60%）—— 仓库隐藏集合若会把本机登记会话的隐藏比例推过阈值、且比本机原来高 10 个百分点以上，判定为对端灌进来的历史集合，本轮整批不接收并记一条 `hidden-flood` 通知。
> 3. **孤儿隐藏条目清理**（`workspace.pruneOrphanHidden`，默认开）：隐藏集合里「没有任何工作区登记」的 id 落地时丢弃，归档计数不再无意义膨胀。
> 隔离夹具实测（12 个会话，仓库把 12 条全标隐藏）：默认策略下 12 条**全部可见**、隐藏 0；开同步 + 全量污染集合时保护触发、仍为 0；开同步 + 单条隐藏时正常同步 1 条；关同步时 `capture` 写进仓库的隐藏集合为 0。三项新开关都是**本机策略、不随同步走**。**本版不进插件市场**，稳定版仍为 0.5.6。
>
> 🧩 **0.5.6-test.4（测试版 · 全量推送/拉取实测收口）**：这一版由「全量同步」实测（假 A 机 → 空仓库 → 全新空 B 机，11 组数据逐项核对）驱动，主链路数据完整性本身通过，本版只修两个会**写错位置**或**误导判断**的缺陷：
> 1. **额外路径不再照抄源机绝对路径**。此前 `apply.ps1` 直接拿仓库 `extra\manifest.json` 里记的 `src`（源机的 `D:\...` 绝对路径）当落点，换机时会出现三种坏结果：盘符不存在直接失败、盘符存在却写进别的用途的目录、本机已经配了同 id 的路径也被仓库里的覆盖。现在按 **id 匹配本机 `config-sync-extra.json`** 的路径；本机没配这个 id 时，只有该路径在本机确实存在才继续，否则**跳过并写未同步清单**（`outside-roots`），面板提示「请在额外路径里添加同一 id 的本机目录后重新拉取」。日志同时标明路径来源（`本机配置` / `仓库路径（本机已存在）`）。
> 2. **干净仓库不再刷出 25 条历史插件缺失**。`apply.ps1` 里那段硬编码的历史目录名兜底清单（`dsh-config-sync-plugin-0.3.56` ~ `0.3.81` 等）原本在 `localPluginMap` 为空时无条件展开，全新机器 + 干净仓库实测会写出 27 条 `plugin-missing`，而真正缺的只有 3 个插件，面板被噪音淹没。现在兜底只在**确有线索**时启用：仓库 `local-plugins\` 里出现过该名字，或本机 `AppRoot` 下确实存在该目录；命中数量会在日志里报出来。
> 回归验证：同一套全量夹具（profile / prompt / skills / presets / storages-record / settings / mcp-connectors / plugin-data / extra / workspace / conversations 共 11 组）重跑后，`plugin-missing` 从 27 条降到 3 条且全部指向真实插件；额外路径未配置 id 时确实不落盘、通知可见；配置了 id 后按本机路径落地。**本版不进插件市场**，稳定版仍为 0.5.6。
>
> 🧩 **0.5.6-test.3（测试版 · 同步完整性收口）**：一轮严格隔离审查（假 A 机 → 假仓库 → 假 B 机双向实跑）证明主链路数据完整，但发现 3 个「换机后看着少了」的缺口，本版全部收口：
> 1. **默认工作区的资料终于会同步了**。此前 `capture.ps1` 按**标题**取槽（中文版叫「默认工作区」、英文版叫 `default-workspace`），`apply.ps1` 又只认 `slot=default-workspace`，两边永远对不上，于是默认工作区的资料从来没进过云端——本机 `default-workspace` 实测 **53 个文件 / 3.6MB** 一直没同步，换机后默认工作区就是空的。现在两侧统一用**跨机稳定槽** `default-workspace`（与默认工作区会话的 `--default-workspace--` 同一套规则），拉取端铺回**本机自己的**默认工作区目录；开关 `limits.defaultWorkspaceFiles` 默认改为**开**（不想要可关掉，只同步会话）。
> 2. **空目录也参与同步**。只搬文件时，「一个文件都没有」的目录会整体消失（工具约定的输出落点、占位目录、只用来分层的父目录都算）。现在 `capture.ps1` 把它们登记到 `workspace\workspace-dirs.json`（按**目录段**套用同一套忽略规则，`.git` / `node_modules` / `logs` 这类不会进清单），`apply.ps1` 按清单补建；新增开关 `limits.emptyDirs` 默认开。
> 3. **自检跟随新行为**：端到端 P3 用例从「默认工作区应当被跳过」改成「应当落地且不报缺失」，并补 3 条断言（稳定槽、空目录登记与重建、两项默认值）；顺手修掉自 0.5.6-test.2 起就红着的路由计数断言（`session-align` 让路由变 22 条，断言还停在 21）。
> 隔离实测：默认工作区 3 文件哈希双向一致、2 个空目录在目标机重建、`capture`/`apply` 各自复跑 **0 变更**（幂等）、目标机本机独有文件与独有会话均保留、105MB 超限文件照旧进「未同步清单」。**本版不进插件市场**，稳定版仍为 0.5.6。
>
> 🔧 **0.5.6-test.2（测试版 · 会话自动归位）**：数据根或工作区换过位置之后（覆盖升级把数据根清空又重建、把工作区迁到 `G:\DSH-Workspaces`、换盘换机），`sessions` 下按**旧路径编码**的目录和会话头里的 `cwd` 就跟登记表对不上了。界面表现就是「工作区都在，点进去是空的」「历史会话不见了」，同步也会把这些目录当孤儿跳过（`sessions.syncOrphanDirs` 默认关）。以前只能靠人手工改名 + 拼 spec 跑脚本，本版把整件事做成插件内置的自动流程：
> 1. **会话目录自动归位**：开机 20 秒后按登记表算出每个工作区的规范目录名，把「内容是某个工作区、名字却不是规范名」的目录改名过去；目标目录已存在就逐会话合并；同一个会话两边都有时以目标那份为准，源里那份搬进 `sessions\_conflicts\<旧目录名>\` 留档（**不删任何会话数据**）。
> 2. **会话头 cwd 自动修正**：复用 `runtime\tools\fix-session-cwd.mjs`，把会话日志首帧的 `cwd` 和投影缓存 `identity.cwd` 改成本机当前工作区路径；只重写第一帧，正文一帧不动（多帧 zstd 不会被重压、不会翻倍）。
> 3. **安全边界**：只动能通过登记表 `sessionIds` 明确归属的目录，认不出的（例如 `dsh-im` 那两个）原样保留并报告；DSH 运行期自动跑时 `minAgeMs=120s`，正在被追加写入的会话一律不碰；全过程幂等，出错只记日志不抛异常，不影响插件其它功能。
> 4. **可关、可手查**：`<DshHome>\config-sync.json` 里 `sessionSelfHeal: false` 可整体关闭；接口 `GET/POST /config-sync/session-align`（`plan` 干跑看会改什么 / `run` 立即执行 / `toggle` 开关），结果落 `<DshHome>\session-align-report.json` 与 `logs\session-align.log`。
> 本机实测：一次修正 **1741 条**会话头 `cwd` + **189 个**投影缓存，失败 0；合成场景自测 11/11 通过（改名、合并冲突隔离、正文不丢、幂等复跑无改动）。
>
> ✅ **0.5.6（稳定版，修 issue #11）**：0.5.1 的包内 `package.json` 把版本写成了 `0.5.01`（数字段带前导零，不是合法 SemVer）。npm 会把 `0.5.01` 规范化成 `0.5.1`，DSH 装完按 `name@version` 比对发现不一致，直接判 `unexpected-package` 拒绝安装并回滚，用户永远升不上去。0.5.6 与 0.5.1 **代码完全相同**（逐文件 SHA256 比对，只有 `package.json` 的 `version` 字段不同），只把版本号改成合法 SemVer；npm 上的 0.5.1 已标记 deprecated，直接升级到 0.5.6 即可，不用先卸载。同时 `tools\pack-plugin.ps1` 加了 semver 防呆——版本号带前导零会在打包阶段直接中止，这类包不会再发出去。本版不含数据根、会话目录、工作区迁移等改造，那些仍在 0.5.6-test.x 测试线上验证。
>
> ⚠️ 0.5.6-test.1 是**测试版本**（Beta）：只把版本号从非法的 `0.5.03-test.4` 规范成 `0.5.6-test.1`，代码与 0.5.03-test.4 一致；在 GitHub Release 预发布，同时发到 npm 的 `test` 标签（`npm i dsh-config-sync-plugin@test`），**不进插件市场**。本版修 0.5.02 在 DSH 4.x（登记表 v3）下的同步缺陷：会话目录名按目标机路径重编码、同路径去重与落地自检真正读到 v3 路径、数据根不再被单工作区父目录带偏、全新机器按客户端版本建 v3 登记表、迁移时旧目录先让位再建链接。
>
> **0.5.03-test.4（上一轮）**：**打包白名单收口，历史备份与测试残留不再随包发出**。此前的 tgz/npm 包里混进了 `runtime\_bak-0462*.ps1`、`runtime\Docs\…\mine.txt`、`runtime\{appD,dsh-home,ws}` 空目录树、`tools\_verify_ps1.cjs` 这些跑测试留下的东西，装到用户机上毫无用途却占了体积。现在 `tools\pack-plugin.ps1` 按「文件名 + 相对路径」双重排除，清掉排除后留下的空目录，打包结束还会自检条目，命中残留直接中止发布。包体从 92 个条目 / 916661 字节降到 60 个条目 / 841782 字节，**功能代码一行未改**。
>
> **0.5.03-test.3 追加（上一轮修的 3 处）**：
> 1. **拉取数据根不再被参数默认值抢走**：`apply.ps1` 的 `-WorkspaceHome` 默认值原本写死成 `%USERPROFILE%\Documents\deepseek-harness`，这个「默认值」会被数据根解析当成用户显式传入（优先级高于「本机工作区父目录」），面板调用时又从不传该参数——结果工作区实际不在 Documents 的机器一拉取就把工作区整体重建到 Documents 下，并把猜出来的位置写回 `roots.json`。现在只有**真正传了**才算数，全部候选都失败时才退回 DSH 默认位置且不写配置。
> 2. **孤儿会话目录默认不同步**（开关 `sessions.syncOrphanDirs`，默认关）：对不上任何已登记工作区的会话目录（目录名是源机路径编码）既不入库也不铺回，避免仓库和每台机器的 `sessions` 被永远认不出的死目录撑脏；打开开关即恢复旧行为。
> 3. **开关文档同步**：`docs/TOGGLES.md` / `docs/TOGGLES.en.md` 已重新生成（12 类 83 项）。

![panel](docs/panel-1.png)

## 一句话简介

把本机的**会话、技能、插件配置、工作区显示状态**，经过「本机 Git 仓库 → 云端 Git 仓库」在多台机器之间同步。你在面板里做的是**体检和排队**；真正写盘、推送、还原的动作，在客户端退出后由 `runtime\post-exit.ps1` 触发的脚本执行。

入口有两个：左侧栏一行「配置同步」点开是整页面板；「设置 → 通用」里还有一行摘要。面板文案跟客户端语言走（`zh-*` 显示中文，其余显示英文），没有面板内切换开关。

## 它解决什么问题

- **配置散落**：技能、`AGENTS.md`、插件配置、记忆、工作区登记、会话记录散在 `~\.dsh` 和各个盘符里，换台机器要一处一处拷。
- **绝对路径过不了机器**：一台机器是 `D:\DeepSeekHarness`，另一台没有 D 盘。插件把根路径写成占位符（`{{APP_ROOT}}` / `{{DSH_HOME}}` / `{{WORKSPACE_HOME}}` / `{{ROOT:<key>}}`），落地时展开成本机路径。
- **覆盖丢改动**：直接复制配置会把另一台机器的新会话、新插件覆盖掉。插件用 Git 仓库做中转，带状态体检、冲突清单和快照回滚。
- **运行时文件被占用**：`cordis.patch.yml` 在 DSH 运行时正被应用持有，`capture` 抓到的是半截状态，`apply` 写完又会被退出时的 DSH 回写覆盖。所以同步动作统一放在**客户端完全退出之后**执行。

## 快速开始

### 安装

| 方式 | 命令 / 入口 | 说明 |
|---|---|---|
| npm | `npm i dsh-config-sync-plugin` | 也可在 profile 的 `package.json` 写 `"dsh-config-sync-plugin": "^0.4.42"` 后 `pnpm i` |
| 插件市场 | 客户端「插件 → 发现」搜「配置同步」 | 走仓库根 `market-index.json` 登记的 git 提交 |
| 离线 tgz | `releases\dsh-config-sync-plugin-<ver>.tgz` | GitHub Release 附件，适合内网机器；面板「下载更新」拿的也是它 |

装好后插件目录是 `<客户端根>\dsh-config-sync-plugin-<ver>`。`appRoot` 留空时由插件位置反推客户端根，不用手填。

### 准备一台云端仓库

在 Gitee、GitHub、GitLab 或自建 Gitea/Forgejo 上建一个**空仓库**即可。插件不挑平台，只校验地址写法，`fetch` / `push` / `pull` / `ls-remote` 全交给 git。地址支持：

- `git@host:owner/repo.git`
- `ssh://git@host:port/owner/repo.git`
- `https://host/owner/repo.git`

SSH 私钥在面板里填**路径**（可以留空交给 `.ssh\config`）；HTTPS 用 Git 凭据管理器，插件不存密码。远端地址优先读 `git remote get-url origin`，没有才回落到设置文件。

### 第一台机器（源机器 A）：初始化推送

1. 装插件，打开「配置同步」面板。
2. 「同步目标」里填**本机仓库**（一个空目录或已有仓库）和**云端仓库**地址。
3. 点「初始化推送」（两边都空时按钮就叫这个）。

它会依次做：`git init` → 补 `origin` → 把插件 runtime 的 **6 个执行体**（`apply.ps1` / `capture.ps1` / `sync.ps1` / `restore.ps1` / `post-exit.ps1` / `dsh-sync-common.ps1`）和 `tools\fix-session-cwd.mjs` 拷进仓库根 → 写 `profile\host-contract.json`（本机客户端版本）→ `capture` 抓配置 → 提交 → `push -u origin main`。

首次推送的真实产物（隔离环境实测，15 个文件、commit `3fa3780`）：

```
apply.ps1  capture.ps1  dsh-sync-common.ps1  post-exit.ps1  restore.ps1  sync.ps1  tools/fix-session-cwd.mjs
profile/package.json  profile/cordis.patch.yml  profile/host-contract.json
settings/dsh-workspaces.json
workspace/workspace-registry.json  workspace/default-workspace/notes.md
conversations/session-index.json   conversations/session_projcache/s1.json
```

命令行等价（隔离实测用的就是这条）：

```powershell
pwsh -File runtime\sync.ps1 push `
  -RepoRoot <仓库目录> -DshHome <~\.dsh> -AppRoot <客户端根> `
  -WorkspaceHome <工作区根> -ProfileName desktop -SkipInstall -Force
```

`-SkipInstall` 跳过 `pnpm install`（隔离/离线场景必须加）；`-Force` 跳过「检测到 DSH 在运行」的保护。**真机请先完全退出客户端，别用 `-Force`。**

### 第二台机器（目标机器 B）：首次拉取

1. 装**同版本** DSH 客户端，先启动一次（只为生成 `profiles\desktop`，可以马上关掉）。
2. 装同版本插件，面板里填「本机仓库」（空目录即可）和同一个云端地址。
3. 点「拉取」。面板会先列出「本机领先几个提交 / 几项未提交」，确认才动手——它会用仓库版本覆盖本机配置。
4. 起来后检查三件事：工作区列表在、点开历史会话能回到原工作区、插件依赖齐全。

命令行等价：

```powershell
pwsh -File runtime\sync.ps1 pull `
  -RepoRoot <仓库目录> -DshHome <~\.dsh> -AppRoot <客户端根> `
  -WorkspaceHome <工作区根> -ProfileName desktop -SkipInstall -Force
```

首次拉取成功时能看到类似输出：

```
[OK] 宿主版本一致（app = 0.2.2）
[OK] 已还原工作区「default-workspace」→ <B>\app\workspace\SquadLink（1 个文件，字节保真）
[OK] 工作区登记表已按 ID 合并 → <B>\home\storages\workspace.json（1 个工作区）
[OK] 会话 projcache 的 cwd 已对齐本机路径：修正 1 个
[OK] 会话数据全量还原：写入/更新 1 个文件、备份 1 个
[OK] 全部 0 个插件依赖已就位
```

### 前置条件

| 项 | 要求 | 不满足时的表现 |
|---|---|---|
| 客户端版本 | 0.4.10 起**无需同版本**：版本不同只提示、不阻断拉取（实验性 bundle 仍会剔除） | 面板/日志提示「版本不一致」，配置照常同步 |
| 目标机器 `.dsh` | 至少启动过一次客户端，存在 `profiles\<profile>` | `[X] 目标 profile 不存在（本机还没装过 DSH？）` → 拉取退出 |
| Node / Electron 执行器 | 客户端自带（`<AppRoot>\node.exe` 或 `DeepSeek Harness.exe`） | `本机没有可用的内置运行时`，会话 cwd 无法改写，**会话列表会是空的** |
| 仓库骨架 | 源机器首次推送自动写入 | 只有 `settings\`、没有 `apply.ps1` → 目标机跑不起来，要重新初始化推送 |
| git | 两端都装（`git.exe` 在 PATH 或常见位置） | `找不到 git.exe` |

### 从零上手最容易踩的五个点

| 现象 | 原因 | 办法 |
|---|---|---|
| `参数里的 -AppRoot 对不上，已自动改用：D:\DeepSeekHarness` | `Resolve-DshAppRoot` 只认目录里有 `resources\app.asar` 或 `resources\app\package.json` | 显式传 `-AppRoot` 时确保该目录有这两者之一 |
| `[X] 已停止（未抓取、未提交）` | 检测到 `DeepSeek Harness.exe` 在跑，怕抓到写了一半的 `cordis.patch.yml` | 完全退出（含托盘）后重跑，或加 `-Force` |
| `目标 profile 不存在` | 新机器 `.dsh` 还没被客户端初始化 | 先装客户端并启动一次 |
| `本机没有可用的内置运行时` | `<AppRoot>` 下没有 node.exe / 客户端本体 | 装完整客户端，否则会话 cwd 不改写、会话列表为空 |
| 工作区资料到了，但 `~\.dsh\settings.json` 里的自定义键没同步 | 插件配置是**白名单制**（13 项逐个文件），不整份搬 `settings.json` | 确认要同步的配置属于白名单（见「插件配置跟得走」） |

## 核心概念：本机 / 仓库 / 云端

三个“位置”要分清：

| 位置 | 是什么 | 谁写 |
|---|---|---|
| **本机** | `~\.dsh`、`profile\node_modules`、工作区目录、会话目录 | DSH 自己写；`capture.ps1` 只读取、归一后写进仓库 |
| **仓库** | 你指定的本机 Git 工作目录，里面有 6 个执行体和同步内容 | `sync.ps1 push` / `pull` 写；你不要手工改执行体 |
| **云端** | Gitee / GitHub / 自建远端 | `git push` 写；`pull` 前用 `ls-remote` 探测 |

一次同步的完整链路是：**面板体检 → 排队 → DSH 正常退出 → `post-exit.ps1` 起可见进度窗口 → `sync.ps1` 执行 capture/apply/push/pull → 重启客户端**。推送、拉取、还原三条路都走这套。

### 仓库状态（面板「同步目标」看到的）

仓库判据：目录里同时有 `apply.ps1` 与 `profile\package.json`（再有 `sync.ps1` 才算能推拉）。

| `repo.phase` | 含义 | 能做什么 |
|---|---|---|
| `ok` | 真正的仓库 | 推送 / 拉取都可以 |
| `empty` | 空目录，等待首次拉取 | **只允许拉取**；推送按钮置灰，宿主 `auto(push-now)` 一律 400 |
| `missing` | 目录不存在 | 先建目录或改路径 |
| `unusable` | 有别的文件但不像仓库 | 换一个空目录重新初始化 |

`status` 还会给 `repo.remoteHeads` / `repo.remoteEmpty` / `repo.mode`（`ok|await-pull|await-init`）。云端有没有内容用 `git ls-remote --heads` 加一次临时 bare `fetch --depth 1 --filter=blob:none` + `ls-tree -r` 数**文件数**（15 秒超时）：探不到（离线/认证失败）就按老规矩只允许拉取；`remoteFiles===0` 一律算「两边都空」，用 `--force-with-lease` 覆盖那个空分支（树是空的，不丢数据）。

设置落在 `~\.dsh\dsh-config-sync.json`，**跟本机走、不进仓库**。地址校验只接受 `git@host:path` / `ssh://` / `https://`；填了私钥路径必须存在；git 失败会回滚设置文件。

### 什么时候真正执行（退出后执行）

插件在 DSH 运行时**不改配置**，只把动作排进队列。原因是 `cordis.patch.yml` 之类文件正被应用持有，运行时写就是写坏。

- 推拉由 `runtime\post-exit.ps1` 完成：插件先起 `-Phase wait`（**隐藏**）盯退出，真退了才用可见窗口起 `-Phase run`，标题「DSH 配置同步 · 拉取/推送」。**排队期间不弹窗。**
- 「启动时自动拉取」在启动 8 秒后只读 `git fetch` 比对；落后就弹系统确认框，选「是」当场退出整族客户端 → 可见窗口跑拉取 → 拉完自动重启。
- 「退出时自动推送」在三个来源任一命中时排队：本地领先提交、未提交改动、本机资料比上次同步新（新会话等）。每 2 分钟复查，点 × 关闭时也判一次。
- 点 × 由**后端窗口监视**识别（每 250ms 采样可见窗口数，见过窗口后连续 4 拍归零），不依赖浏览器信标；前端信标和 2 分钟预排保留作双保险。
- 一个时刻只跑一次同步：`~\.dsh\auto-sync.lock` 记 pid。退出用 `taskkill /IM "DeepSeek Harness.exe"`，3.5 秒后再补 `/F`。重启前清掉继承的 `ELECTRON_RUN_AS_NODE` / `ELECTRON_NO_ATTACH_CONSOLE` / `NODE_OPTIONS` / `NODE_PATH`，否则客户端“起来就退”。
- 拉取失败会回滚：`git reset --hard` 回原提交，再用这次 apply 前刚建的 `backups\config-<时间戳>` 跑 `restore.ps1`。
- 进度窗口跑完**不自动关闭**，把「同步已完成 / 日志路径」留在屏幕上，按键或点 × 才退出。客户端在这之前已由 `explorer.exe` 代启，与窗口无父子关系。
- 退出码：`0` 完成、`2` 等待超时、`3` 缺 `sync.ps1`、`4` 重启失败、`5` 同步失败（pull 已尝试回滚）。
- `sync.ps1` / `restore.ps1` 支持 `-Yes` 免确认（退出后自动路径使用）。

上次自动同步的结果写在 `~\.dsh\auto-sync-result.json`；若在 15 分钟内，客户端启动时会弹一条 5 秒浮层（成功/失败 + 原因 + 日志路径），同一份结果只播报一次（`announceLastResult`）。

### 占位符与路径确认

带绝对路径的配置不能原样搬到另一台机器：

| 占位符 | 含义 |
|---|---|
| `{{APP_ROOT}}` | 客户端安装目录（含 `DeepSeekHarness` 的那一层） |
| `{{DSH_HOME}}` | `.dsh` 目录（一般 `%USERPROFILE%\.dsh`） |
| `{{WORKSPACE_HOME}}` | 工作区根目录 |
| `{{ROOT:<key>}}` | 用户自选目录（ComfyUI 模型、代理路径等），键值在面板里定 |

`capture.ps1` 写仓库**前**归一（同一路径的原生反斜杠 / JSON 双反斜杠 / 正斜杠 / JSON 转义斜杠四种写法都认，长根先替换；仓库里一律正斜杠），`apply.ps1` 落地**前**展开。文本做占位符替换，`.db` / `.node` / `.exe` / 图片等二进制按字节保真。

首次同步会在 `~\.dsh\config-sync-roots.json` 落一份探测值（本机私有、不进仓库）。某机器缺某个根时 `apply.ps1` **跳过那个文件不写**，记进 `config-sync-pending-paths.json`；面板「本机路径」卡列出待确认项，填好保存再拉取一次即可。**宁可不写，也不把 `{{ROOT:xxx}}` 字面量写进配置。**

拉取前还有一条体检：铺配置是整份 `WriteAllText` 覆盖，改了路径没推送就拉取会被静默盖回。插件先把本机文件归一化（根 → 占位符、CRLF → LF、`our-free-model.json` 的三个时间戳置 0）与仓库版本比对，差异写进 `~\.dsh\config-sync-overwrite.json`，面板提示哪些被覆盖、备份在哪。想保住本机改动：**先推送，再拉取**。

## 面板功能分区说明

从上往下：

### 概览

标题行显示「本机 [一致/待推送/待拉取/有问题]　云端 [一致/不一致/待拉取]」。本机徽标看配置齐不齐、依赖缺不缺、有无未提交/未推送；云端全自动（打开面板查一次、之后每 2 分钟复查），没有手动按钮。页头右上角是一体化工具栏：本机路径 / 重新检测 / 高级开关 / 插件更新四个图标按钮，加自动拉取 / 自动推送开关与拉取 / 推送 / 取消按钮。

元信息行是 `app 版本 / Electron 版本 · 分支 @ 短 HEAD`。指标条给出本机/契约、bundle、依赖、备份快照、上次同步（后面 `(+N)` 表示之后又写入了几个文件）。有事才在下面出现「待办」：按同步内容的分组口径分类统计，点开能看具体会话名和文件名。

**「待推送」不只看 git**：`git status` 干净时新会话可能还在 `~\.dsh` 里没 capture。`status` 按 mtime 比对 `sessions`、`skills`、`.agent-presets`、`mnemon`、profile 文件、工作区目录，晚于上次同步的计入待推送（上限 20000 文件 / 1.5 秒）。「待拉取」= 本机仓库还是空目录，不报异常，橙色徽标提示「执行拉取会从云端拉到这里」。

### 同步冲突

拉取被本机文件挡住（同路径两边内容不同）时，git 默认整批 `Aborting`。插件的做法是**不 reset**：

1. `sync.ps1 pull` 先 `git fetch`，判断能否快进，再算交集；命中就逐文件两边都备份，写 `~\.dsh\sync-conflicts.json`，然后 `exit 6` 停下——仓库、配置、HEAD 都不动。
2. 备份在 `~\.dsh\backups\conflict-<时间>-拉取冲突-Pull-conflict\`，分 `本机-Local\<路径>` 和 `云端-Cloud\<路径>`（按字节落盘，二进制不转码），另有说明和清单。
3. 重启后面板出现「同步冲突」卡：一行一个文件，点整行展开两侧预览，每行「用本机 / 用云端」，底部有「全部用本机 / 全部用云端」，还能单独从备份还原。
4. 选完点「立即拉取」：两边副本都先撤让 git 快进，再把选「用本机」的从备份写回，变成一次本地改动，下次推送带上。

粒度只有逐项选边和单项还原，不做预览内编辑或手工合并。接口是 `GET/POST /config-sync/conflict`。

### 本机路径

默认**整块不渲染**，唯一入口是页头右上角一体化工具栏里的「本机路径」文件夹图标（有待确认项或上次拉取覆盖了本机配置时图标变橙）。卡内默认只读，点「修改」才变输入框；编辑态还能「用探测值」、删除自选目录、新增目录（键名只接受字母数字 `_ . -`）。保存过的值优先级最高，填错不是“没生效”，而是真的按错值展开成死路径。

### 同步目标

填本机仓库路径和云端地址（含 SSH 私钥路径）。卡片先只读，点「修改」解锁，改完「保存」生效。空目录不会被当成「仓库坏了」：它只是等首次拉取。没配过时卡片强制停在编辑态，不给「取消」，推送/拉取按钮禁用。

### 自动化与插件更新（在页头工具栏）

这两个功能**不再是页面分区**，都收在页头右上角的一体化工具栏里：

- **自动同步**：工具栏中「自动拉取」「自动推送」两个滑块开关，**默认都关**（具体行为见「核心概念」）；旁边「拉取」「推送」按钮与自动同步共用一个队列，点击即排队，退出 DSH 后执行，按门禁置灰并给提示（空仓库先推 / 云端为空先拉）；有排队时出现「取消」。
- **插件更新 / 版本回退**：工具栏最右侧的下载图标（有新版本时带橙点），点开弹出「插件更新」窗口，下面两项功能都在这个窗口里：
- **插件更新**：显示本地版本、云端版本和一行状态（绿色「已是最新」/ 橙色「有新版本」「已下载，待安装」「已安装，待重启」/ 红色「检查失败」）。清单 `version.json` 与安装包 `releases/dsh-config-sync-plugin-<版本>.tgz` 在公开仓库；清单多源按顺序试 `gh-proxy.com` → `ghfast.top` → GitHub raw，下载安装包按「读到清单的源 → 其余源」依次试，单次 30 秒超时。包下载到 `~\.dsh\update-staging\` 并校验 sha256，面板不会跳走；点「重启并安装」才退出 → 备份旧目录 → 覆盖安装 → 自动拉起，**全程只重启一次**。GitHub release 不通时自动兜底 npm 双源 `registry.npmmirror.com` + `registry.npmjs.org`，仍按权威 sha256 校验。私有库要填令牌，令牌只存本机、不进仓库；留空保存=不改动已存令牌，另有「清除已存令牌」。
- **版本回退**：按版本号退回 npm 上的历史版本。**版本清单从 npm packument 读**（每版带 `dist.tarball` 与 `dist.integrity`，是唯一「版本号 + 可校验」的来源），双源依次试镜像与官方；只列严格旧于当前且带校验信息的版本。`rollback-prepare` 只下载校验，`rollback` 才排队退出后安装；装前整份备份当前插件到 `<DshHome>\backups\plugin-<当前版本>-<时间戳>`，并回写 profile 的依赖版本。详见 FAQ 第一条。

### 还原备份

面板列出备份目录（默认 `~\.dsh\backups`）下的快照：名称、时间（带「3 分钟前」）、插件数、能否还原。列表**不显示体积**——每份快照是整份 profile，旧版每次刷新都逐个 stat，92 份 / 4.8 万文件实测 7.7 秒；现在只给必要字段，远端探测缓存 5 分钟、每次最多 2.5 秒，前端 status 15 秒超时 + 3 次重试。

点「立即还原」先取**差异预览**（撤走哪些插件、移走哪些新增文件、覆盖哪些文件、要重装什么），确认才排队 → 客户端正常退出 → 可见进度窗口跑 `restore.ps1 -RollbackToPoint` → 结果写 `auto-sync-result.json` → 自动重启。**时点还原**不是只拷回快照文件：快照后新增的文件移进 `backups\manual-<时间戳>\rollback\files`，之后装的插件只撤 junction（不穿进去删实体）或移进 `rollback\plugins`，每项记在 `rollback\rollback-manifest.json`，全部可再还原；动手前先把当前配置另存 `manual-<时间戳>`。

备份目录按内容分三类，各有入口：配置快照（`config-*` / `manual-*`）→「立即还原」；插件备份（`plugin-<版本>-*`）→「回滚插件」（先备份当前插件再逐层合并写回）；会话备份（`session-corrupt-*`）→「还原会话」（同名目录先留底）；认不出类型的给「手动还原」提示。空目录标「空备份」不给按钮，且只认备份根下真实存在的快照（越界、相对路径、引号换行都拒绝）。

### 同步内容

最下面「同步内容」卡，按组逐组列出、**默认全勾**；点一行展开明细，组和单项都能取消勾选（先只读，点「修改」才解锁）。MCP 连接器组只在存在 `storages\mcp_connector.json` 时显示：

| 组 | 云端目录 | 明细 |
|---|---|---|
| 本机 profile | `profile/` | package.json / lock / cordis 等（**必需组，整组与单项都锁定**） |
| MCP 连接器 | `storages/mcp_connector.json` | MCP 连接器配置（真实抓取与还原） |
| 提示词 | `prompt/` | `AGENTS.md`、`prompt-inject.md` |
| 技能 | `skills/` | 每个技能目录 |
| 预设 | `presets/` | 每个预设 |
| 技能市场台账 | `storages-record/` | 两个台账 json |
| 插件配置 | `settings/` | 13 个文件，可单独排除 |
| 记忆 | `mnemon/` | 整目录 |
| 本地插件 | `local-plugins/` | 每个 link 插件 |
| 插件数据 | `plugin-data/` | 每个插件一级目录（自动枚举，见下） |
| 额外路径 | `extra/` | 你加的绝对路径（见下） |
| 工作区 | `workspace/` | 每个登记的工作区（**必需组，整组不可关；单项可排除**，见下） |
| 会话 | `conversations/` | 每个工作区对应的会话（**必需组，整组不可关；单项可排除**） |

勾选记在 `~\.dsh\config-sync-scope.json`（本机私有、不进仓库，只存与默认不同的项，删掉就恢复全勾）。跳过**两侧都生效**：`capture.ps1` 不抓、`apply.ps1` 不还原；`-PruneSkills` 也不会把勾掉的本机技能当多余项删掉。另有「取消勾选时顺手删掉云端副本」开关，**默认关**；打开后取消勾选会真删仓库对应目录，不可恢复。

**必需组有三项**：本机 profile、工作区、会话记录，**整组锁定不可取消**——`apply.ps1` 落地时把它们当硬前提，仓库里没有 `profile\package.json` 或 `profile\cordis.patch.yml` 时拉取会 `[X] 仓库内容不完整` 退出；`profile\host-contract.json` 只用于「本机/契约」信息条展示，版本不同不再阻断拉取。

**0.4.61 起必需组的语义收窄了**（issue #6）：必需 = **整组不能关**，不再等于「组内每项也不能排除」。

- `profile` 仍然整组 + 单项全锁（`package.json` / `cordis.patch.yml` 缺一个 apply 就直接退出）。
- `workspace` / `conversations` 允许排除单个工作区。被排除的工作区**仍然写进** `workspace\workspace-registry.json`、仍然参与会话归属合并，只是不抓/不铺目录内容。这样把 `D:\Code` 这类父目录注册成工作区时，可以只排掉它的资料，不会一次推送把整棵项目树灌进配置仓库。

### 插件数据与额外路径

新装的第三方插件，配置和数据多半写在 `<DshHome>\<插件名>\`。

- **插件数据（`plugin-data/`）**：自动枚举 `<DshHome>` 的一级目录，一个目录一个槽，收成 `plugin-data\<槽名>\...` + `plugin-data\manifest.json`（`slots[{id,src,files,bytes}]`）。默认跳过 `backups`、`sessions` 两项：`sessions` 由 `conversations/` 专用会话链路同步，这里不保留 plugin-data 原始字节副本；其它一级目录默认纳入枚举，可在「高级开关 → 排除名单 → 插件数据一级目录跳过」增删。每个槽最多扫 8 层、4000 个文件。
- **额外路径（`extra/`）**：面板里自己加的绝对路径，目录或单个文件都行，落成 `extra\<id>\...` + `extra\manifest.json`。
- 文本做占位符归一（顺带 CRLF→LF），二进制字节保真；写回逐文件合并，被覆盖的旧文件先备份到 `backups\config-<时间戳>\...`。

规则文件 `~\.dsh\config-sync-extra.json`（本机私有）由面板直接改：

| 字段 | 含义 |
|---|---|
| `pluginData.enabled` | 插件数据整组开关（与「同步内容」那行联动） |
| `pluginData.maxFileBytes` | 单文件上限，**硬顶 104857600（100MB，GitHub 单文件硬限）** |
| `pluginData.exclude` | 排除名单，通配、一行一条，**整份替换** |
| `pluginData.skipDirs` | 枚举时跳过的一级目录名，同样整份替换 |
| `extra.enabled` / `extra.paths[]` | 额外路径开关与清单（`{id,src,label}`，src 必须绝对） |

默认排除 `*.db` / `*.sqlite*` / `*.node` / `*.exe` / `*.asar`、压缩包、媒体、`*.log`、`*.bak`、`api-key` / `*.pem|key|p12|pfx|crt`、`*cache*` / `*token*` / `*secret*` / `*credential*` / `*password*` / `*vault*`、`snapshots` / `rewind-snapshots` / `*-snapshots` / `checkpoints` / `versions` / `backups`、`node_modules` / `.git` 等。原因很直接：缓存和令牌每次运行都变，会让每次推送都有 diff；`.db` 常被插件锁着写，跨机还原容易坏；各插件的历史快照目录体积大且几乎不变，属于「一次性归档」，跟着每次推送走纯属浪费。额外路径放在 `~\.dsh\`、客户端目录或工作区根下最稳，会被归一成占位符；放别处只能按同一个绝对路径铺，对方机器没这路径就跳过并提示。

### 工作区显示

把 DSH 原生两套隐藏机制放进同一张卡（同步内容里还有一组独立的 **MCP 连接器**，对应 `storages\mcp_connector.json`），每个工作区可独立切三态：

| 操作 | 作用 | 落点 |
|---|---|---|
| 显示 | 工作区正常可见，会话全显示 | 清掉归档记录；会话移出 `archivedSessionIds` |
| 隐藏会话 | 工作区留在列表，名下会话进「已归档」 | `<DshHome>\storages\workspace.json` 的 `global.archivedSessionIds` |
| 归档工作区 | 整个工作区从列表消失，会话保留 | `<DshHome>\dsh-session-manager\workspace-archives.v1.json` 写 `archived:true` |

展开后还能对单个会话单独「隐藏 / 显示」，两者互不影响。改动经宿主 `workspaceRegistry` 落盘并推送会话列表更新，**切换后立刻生效**，不调 session-manager 的 Web API。隐藏/归档状态已纳入 `settings` 同步，所以也会跟着 push/pull 到另一台机。卡片默认折叠智能体子会话、空会话和 Mnemon 空闲审查父容器，标题行有勾选项可以放回来；整卡一个「修改」按钮，点进去统一解锁。

会话名按 provider 正式标题 > fallback > 无来源 title > 首条用户消息 的优先级取，与 DSH 面板一致；卡片默认折叠是为了不让自己会话被几十条智能体子会话淹没。

### 问题反馈

底部「问题反馈」卡，**GitHub Issue 是唯一真源**，不再往配置仓库塞 json：

1. 填标题 + 详情 → `POST /repos/QcWyGm/dsh-config-sync-plugin/issues`，label `feedback`，正文末尾自动附环境块（插件版本、机器名、时间、平台、安装目录、配置仓库路径）。
2. 列表直接读 Issue，按 `state` + 分页读（每页 50 条，最多 3 页 150 条），点标题去 GitHub 网页；每行标「面板提交」或「GitHub 网页」。PR 跳过。
3. 点「已解决」→ `PATCH issue {state:'closed'}`；只有仓库所有者的令牌能关单（服务端先 `GET /user` 校验）。
4. 连接状态三态：`已用 xxx 登录` / `令牌不属于所有者（只能读和提交）` / `匿名读取（提交走浏览器）`。

**读不需要令牌**：仓库公开，匿名请求能读（60 次/小时·每 IP）；有令牌走 5000 次/小时。**没令牌也能提交**：把标题、正文、环境块预填进 GitHub 新建 Issue 页面，浏览器里登录着点 Submit 即可。**令牌不用手填**：默认从本机 git 凭据 `git credential fill` 取一次，存 `<dshHome>\config-sync-gh.json`（本机私有、不进仓库）；取不到才需要粘一次，粘完立刻用 `/repos/{repo}` 验一遍。**断网不丢**：建 Issue 失败进 `config-sync-feedback-outbox.json`，联网后点「补发」逐条建，成功即出队。列表头的「未解决 / 已解决 / 全部」+ 搜索框全在本地筛选，不占匿名限额。

### 高级开关

页头右上角「高级开关」按钮打开弹窗（页头在滚动区之外，滚动时按钮始终在右上角）。**11 类 77 项**，唯一定义源是包根 `toggles-schema.json`：每项带中英文标签、说明、后果、默认值、范围、`sync` 标记和生效位置。面板和文档（`docs/TOGGLES.md` / `docs/TOGGLES.en.md`）都从它生成，改 schema 两边一起变。

弹窗按类分组，bool 复选框 / number 输入（带 min–max）/ list 展开 textarea；每行带「随同步」或「仅本机」徽标、「已改」标记和 ⚠ 后果行，还有逐项「默认」按钮；Esc / 点遮罩 / 点「关闭」都能收起。分类胶囊固定在弹窗顶部，翻到后半段也能一键换类。

- **默认值就是推荐值**：弹窗底部只有「恢复默认」一个按钮（只改表单，还要点「保存」才生效）。0.4.28 起不再有单独的「推荐值」字段。
- **65 项随同步 / 12 项仅本机**：随同步项保存时写全量到 `<仓库>/settings/config-sync-toggles.json`（写差量会叠错到另一台机器的默认值上），另一台拉取时只合并这 65 个 id；仅本机项（快照类型校验、时点回退、落地阻断、Force 越权、全量待推送扫描、三项自检等）永远保持本机设定。
- **同步后重启总开关 + 按场景独立配置**（0.4.87）：高级开关「同步后重启」新增总开关 `restart.master`，取代旧版藏在 `settings.json` 里的 `autoRestart`（无面板 UI、不跨机同步，历史机器 `autoRestart=false` 会静默否决所有场景开关，造成「拉取完成却不重启」）。现在总开关可在面板控制、随同步到另一台机器，默认开；其下 6 个开关分别决定自动拉取 / 自动推送 / 手动拉取 / 手动推送 / 空仓库初始化拉取 / 还原完成后是否把 DSH 拉回来，默认只有**自动推送后重启是关的**（自动推送多发生在退出 DSH 的过程中，重启会把刚关掉的客户端又拉起来），其余全开。7 项全部随同步。
- 接线覆盖变更判定、镜像删除、枚举上限、还原策略、落地校验、通知合并、冲突备份哈希、同步后重启等硬编码点。`selftest.endToEnd` 会在临时沙箱真跑 `capture.ps1` → `apply.ps1` 逐文件比 SHA256；`selftest.isolatedHome` 在 `import index.js` **之前**把 `DSH_HOME` 指到临时目录；`selftest.repoAutoDetect` 自动找配置仓库。另有一条接线断言：`toggles-schema.json` 里 77 个 id 必须在 `index.js` / `client.js` / `runtime/*.ps1` / `tools/*.mjs` 里被引用，漏一个就 `[X]`。

### 快捷入口

- 顶部快捷标签按分区实际顺序排列，点击平滑滚动；当前区跟随滚动高亮。页头固定、内容区独立滚动，标题栏不遮挡内容。
- 设置 → 通用 → 配置同步：一行四态 chip + 展开（仓库、远端、私钥）。展开时先 fetch 再刷新远端信息，每 30 秒自动刷新；「立即拉取 / 立即推送（会关闭 DSH）」两个按钮和主面板共用一个队列。

## 常见操作速查

| 想做什么 | 怎么做 |
|---|---|
| 推送 | 面板点「立即推送」；或退出后自动触发（见自动同步）。空目录 + 云端有内容时推送被门禁拒绝 |
| 拉取 | 面板点「立即拉取」；空目录时只允许拉取。拉取会先体检待办、覆盖差异和冲突，失败自动回滚 |
| 还原 | 「还原备份」选快照 → 看差异预览 → 确认还原 → 退出后跑 `restore.ps1 -RollbackToPoint` → 自动重启 |
| 冲突 | 拉取报冲突后重启客户端，「同步冲突」卡逐项选「用本机 / 用云端」→ 再点「立即拉取」 |
| 更新插件 | 「插件更新」看状态 → 「下载更新」→「重启并安装」（下载只落 staging，不会打断当前页面） |
| 回退插件 | 「插件更新 → 版本回退」选严格旧版 → `rollback-prepare` → `rollback`（退出后安装，装前备份并回写 profile 依赖） |
| 改了路径不想被拉取盖掉 | **先推送，再拉取**；否则本机改动被备份到 `backups\config-<时间戳>`，面板会提示 |
| 查上次同步结果 | 客户端启动 15 分钟内会弹 5 秒浮层；完整内容在 `~\.dsh\auto-sync-result.json` |
| 关掉新会话自动改默认工作区 | `~\.dsh\dsh-config-sync.json` 的 `defaultWorkspace` 填 `off`（或 `none`） |

### 没有同步上去的文件

只要出现「文件没进仓库」，三处会同时告诉你：

| 位置 | 形式 |
|---|---|
| 退出后的进度窗口 | 「同步已完成」横幅**之前**打印 `未同步的文件 N 个`，按类分组，每组最多 5 条，超出的给完整清单路径 |
| 面板 | 「上次自动同步」卡底部常驻黄框：分类计数 + 最多 30 条明细 |
| 机器可读 | `~\.dsh\sync-notices.json`（`at/mode/total/byKind/items`）与 `auto-sync-result.json` 的 `notices` |

四类 `kind`：`too-large`（超过单文件上限，>100MB 抓取跳过、≥95MB 提交前剔除、50–95MB 只警告）、`history`（本地历史提交里已有超限文件，远端会拒收整次推送）、`skipped`（按规则跳过或被占用）、`failed`（写入/修正失败或被远端拒收）。

推送前有两道预检：`git add -A` 后逐个 stat，≥95MB 的撤出索引并写进 `.git\info\exclude`（一个大文件不拖住整次同步）；再 `git ls-tree -r -l HEAD` 扫历史，命中超限就提前报「远端会拒收整次推送」，给「初始化推送到新空仓库」或 `git filter-repo` 清史两条路，**只报告不自动改写历史**。`git push` 的原始输出按特征归因（文件超限 / 仓库总量 / 远端拒收 / 网络认证），不再一律说「网络失败」。

## 高级设置与排障

### 自检命令

在仓库目录执行：

```powershell
node tools\selftest.mjs <仓库路径>    # 假 ctx 拉起宿主半身，断言路由 / JSON / 落地文件；必须显式传仓库路径
node tools\clientcheck.mjs             # 假 __ModuleLoader__ + react 替身跑客户端半身
pwsh -File tools\pack-plugin.ps1       # 打包并把 sha256 回填 version.json，必须用 PowerShell 7
```

`pack-plugin.ps1` 必须是 PowerShell 7：脚本是无 BOM UTF-8，5.1 按 GBK 读会把中文认错。自检里若出现环境性 X 项（例如没配远端地址、找不到配置仓库导致某段 SKIP），属正常，不是 README 改动引起的。

### HTTP 接口

| 接口 | 说明 |
|---|---|
| `GET /config-sync/status` | 体检 JSON：`repo.*`（source/configured/phase/empty/remoteHeads/remoteFiles/pushAllowed/pullAllowed）、`remote.*`、`backup.*`、`local.{lastSyncAt,pending}`、`auto.lastResult`、`conflicts`、`localPaths` |
| `POST /config-sync/settings` | 校验 → 写设置 →（地址变了才动 git），失败回滚并 400 |
| `POST /config-sync/auto` | `{action:'check'\|'pull-now'\|'push-now'\|'restore-preview'\|'restore-now'\|'cancel'}`；都不带 `/F` 关闭客户端（走正常退出，配置能存下来） |
| `GET/POST /config-sync/update` | `{action:'check'\|'prepare'\|'install-restart'\|'install-live'\|'restart'\|'apply'}` |
| `GET/POST /config-sync/scope` | 同步范围读写（含 MCP 连接器组） |
| `GET/POST /config-sync/extra-config` | 插件数据与额外路径规则读写（GET 另带 `defaults` 供「恢复默认」） |
| `GET/POST /config-sync/conflict` | 冲突清单与选择 |

跨站请求 403。客户端只 `fetch` 这几条，不 import 任何 `@deepseek-ai/dsh-client-*`，样式只用 `--dsw-alias-*` token。每个请求带 `accept-language`，宿主用 `AsyncLocalStorage` 转成中文或英文文案（一请求一语言）。

### 本机私有文件

仓库按上面的优先级定位；客户端根 `config.appRoot` 优先，留空由插件位置推出；`.dsh` 为 `config.dshHome` → `%DSH_HOME%` → `~\.dsh`。

| 文件 | 作用 |
|---|---|
| `~\.dsh\dsh-config-sync.json` | 插件设置（仓库路径、远端、私钥路径、自动开关、`backupRoot`、`defaultWorkspace`），**不进仓库** |
| `config-sync-roots.json` | 确认过的路径根 |
| `config-sync-pending-paths.json` | 因缺根而跳过的文件 |
| `config-sync-overwrite.json` | 上次拉取覆盖了哪些本机配置（含备份路径） |
| `config-sync-scope.json` | 同步范围勾选 |
| `config-sync-extra.json` | 插件数据与额外路径规则 |
| `config-sync-state.json` | 同步状态，由 `sync.ps1` 写、插件只读 |
| `sync-notices.json` / `auto-sync-result.json` | 未同步文件清单 / 上次同步结果 |
| `sync-conflicts.json` | 冲突清单 |
| `config-sync-gh.json` / `config-sync-feedback-outbox.json` | GitHub 令牌 / 离线反馈队列 |

### 打包发版（维护者）

改代码 → `pwsh -File tools\pack-plugin.ps1` 打包（自动把 sha256 回填 `version.json`）→ 改 `version.json` 的 `version` / `notes` → 把 `market-index.json` 里那条的 `version` 与 `commit` 换成新提交 → 推送。索引只引用 commit，旧版本随时能装回。打完包先跑 `node tools\selftest.mjs <仓库路径>` + `node tools\clientcheck.mjs`。

## 包内文件

| 路径 | 说明 |
|---|---|
| `index.js` | 宿主半身：`/config-sync/status`、`settings`、`auto`、`update`、`scope`、`conflict` 路由 |
| `client.js` | 浏览器半身：侧栏行、面板、设置摘要行 |
| `cordis.patch.yml` | bundle 补丁层（`id: config-sync`） |
| `runtime/` | 退出后执行的 PowerShell 脚本 + `fix-session-cwd.mjs`，随包发布 |
| `tools/` | `selftest.mjs`、`clientcheck.mjs`、`pack-plugin.ps1` |
| `toggles-schema.json` / `plugin-toggle-registry.json` | 高级开关定义 / 插件级数据声明 |
| `version.json` / `releases/` | 自更新清单与安装包 |
| `docs/TOGGLES.md` / `docs/TOGGLES.en.md` | 从 schema 生成的高级开关文档 |

入口注册位置：左侧栏 `sidebar.panellist`（`id: config-sync`）、面板 `main`（`key: config-sync`）、设置摘要 `settings.general.item`。两条 register 必须在**嵌套 inject** 里成对完成（只 inject `main` 时向 `sidebar.panellist` register 无效）。

---

## FAQ

**Q：拉取后插件版本从 0.4.26 掉回 0.4.17，而且 profile 依赖被钉死，怎么办？**
这是旧版缺陷，**0.4.27 已修**：`capture.ps1` 原来只把 `link:` 依赖归一成 npm 版本，`profile\package.json` 里是裸版本号（`"0.4.17"`）时就原样入库；插件自更新也只覆盖插件目录、不回写 profile 依赖，于是「自更新到新版 → 下次 capture 仍推旧版本 → 另一台 pull 装回旧版」形成闭环。现在 capture 一律按本机 `node_modules\dsh-config-sync-plugin\package.json` 的真实版本归一（`link:` 与裸版本号都改写），`post-exit.ps1` 的 update 模式装完立刻回写各 profile 的依赖版本。lockfile 不硬改，交给 apply 已有的 `--no-frozen-lockfile` 兜底重写。升级后重新点「立即拉取」即可。

**Q：「未同步的文件 N 个」下面一条明细都没有，只看到「清单文件：…\sync-notices.json」？**
也是旧版缺陷，**0.4.27 已修**：`post-exit.ps1` 的窗口小结原来只列六类 notice，漏了 `apply` 落地自检产生的 `landing` 类；只有 landing 一条时标题打出数字、明细为空。现在补了 landing 分组（排在 `context-state` 之后），面板标题括注也加上「N 项落地自检未通过」。

**Q：面板常驻「落地检查：storages / session_projcache / sessions」清不掉？**
**0.4.27 已修**：旧判据拿 `\{\{(APP_ROOT|WORKSPACE_HOME|DSH_HOME)\}\}` 匹配 projcache 的**整个文件正文**，可这类 json 存的是会话对话内容——用户贴的日志、`apply.ps1` 的注释、`selftest` 的输出里都带 `{{APP_ROOT}}` 字样，属误报。现在只认 `record.identity.cwd` 字段里的占位符，真残留才会报。

**Q：两台机器 DSH 版本不一样，还能同步吗？**
0.4.10 起可以，版本不同只提示不阻断拉取（实验性 bundle 仍会剔除）。但建议插件版本一致，避免状态口径不同。

**Q：为什么工作区能列出来，点开历史会话却指向对方机器的目录？**
跨机可用靠三处路径换成本机值：`workspace\workspace-registry.json` 的落点展开成 `{{APP_ROOT}}/xxx`；会话日志首帧的 `cwd` 按「本机这个工作区在哪」重写（靠 Node 解 zstd，找不到执行器时**宁可不铺**）；`conversations\session_projcache\<sessionId>.json` 的 `record.identity.cwd` 按登记表的 `sessionIds` 反查改写。推断不出来的就不改，留着让面板提示。默认工作区的资料各机独立，只同步会话（稳定名 `--default-workspace--`）。

**Q：新会话落在上次用的工作区，想固定回默认工作区？**
`<DshHome>\storages\workspace.json` 的 `global.defaultWorkspaceId` 决定落点。DSH 只在首次初始化写一次，之后同步几轮就可能停在「上次用的工作区」。`post-exit.ps1` 在客户端完全退出后、重新拉起前把它校正到默认工作区（早写会被退出时的回写盖掉）：默认找标题 `default-workspace` 或路径以 `\deepseek-harness\default-workspace` 结尾的工作区；要指定别的就在 `~\.dsh\dsh-config-sync.json` 的 `defaultWorkspace` 填 ID 或绝对路径；填 `off` / `none` 关掉。写前备份 `workspace.json.bak-<时间戳>`，写完回读校验，匹配不到不动。副作用：手动切换的「默认工作区」会被下次同步覆盖回来。

**Q：私有库怎么填令牌？**
插件更新卡里填 Gitee 个人令牌，清单与包改走 Gitee API raw 端点（`?ref=main&access_token=…`，分支用 `ref` 传、不能写进路径）。令牌只存本机、不进仓库；留空保存=不改动已存令牌。GitHub/GitLab 私有库 raw 匿名读会失败，是已知限制，优先用 SSH 地址。

**Q：dshmarket 里搜不到这个插件？**
正常。dshmarket 的列表只来自自己的精选目录（`awesome-dsh-plugin.com/plugins.json`），源码里没有自定义索引源这条路。要出现在那里只能向 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 提 PR 收录。本仓库根的 `market-index.json` 是给 DSH **官方发现页**用的索引（`format: 1`、`source.type: git` + 40 位 commit），需要在 profile 启用官方 `@deepseek-ai/dsh-experimental-plugin-market-bundle`。索引地址：

```
https://raw.githubusercontent.com/QcWyGm/dsh-config-sync-plugin/main/market-index.json
```

## 更新说明

### 0.5.02-test.1 测试版（工作区数据根 / v3 登记表 / 记忆目录跟随 / 迁移面板）

> ⚠️ 测试版（`prerelease: true`）：只发 GitHub Release 预发布，**不进插件市场**（`market-index.json` 不插版本），也不发 npm。验证通过后再转正。

**要解决的故障**：DSH 4.x 的覆盖升级（安装包整目录替换）会把建在安装目录内的工作区连同会话一起清空；而 0.5.01 之前的同步在 v3 登记表上读不到路径、也不区分「数据在安装目录里」这件事，于是丢了就是丢了。

- **工作区登记表 v3 适配**：新结构把路径从 `workspaces[id].path` 挪到 `tables.environments[envId].resources[{kind:'dir',path}]`。`capture` 读空串的问题已修（读到空串会把所有工作区撞成一条），`apply` 也按结构原生写（v2 只写 `path`、v3 只写 `environments`，不跨结构双写）。`index.js` 侧新增 `workspacePathOfEntry` / `workspaceEntriesOfRegistry`，面板待推送统计、分包候选、会话归属一并改用同一读法。
- **数据根 `<DATA_ROOT>`（可配置）**：默认 `安装目录的父级\DSH-Workspaces`，面板「本机路径」里可改。拒绝三种位置：安装目录之内、`.dsh` 之内、盘符根。解析优先级：面板设置 → 本机工作区父目录众数（保住老用户原有落点）→ 派生默认值 → `%LOCALAPPDATA%` 兜底。
- **记忆目录跟随配置**：`mnemon` 的 `dataDir` 不再是硬编码 `<APP_ROOT>\mnemon`。解析顺序 `MNEMON_DATA_DIR` → 本机 `cordis.patch.yml` → 默认；拉取铺完 profile 后再把 `dataDir` 改回本机实际位置（「配置随数据走」，混合版本也不会读空）。
- **新面板卡「工作区存储」**：逐条列出每个工作区的落点、风险标签（在安装目录里 / 已在数据根 / 数据根之外 / 目录不存在）、文件数与体积；勾选后一键「迁移到数据根」——robocopy 复制 → 文件数与字节数校验 → 改登记表 → 旧位置留 junction，**不删源**，迁移前需二次确认。默认工作区单独一栏单选：保留本机 / 也统一到数据根。另有「高级兼容」6 个开关（v3 适配、面板数据根优先、记忆目录对齐、自动补链接、本机路径优先、原子写），默认全开，出问题可单独关掉回到旧行为。
- **路径决策表（`apply` 落地前逐条判）**：本机该工作区已有路径且目录存在 → 用本机（与仓库不同只告警）；默认工作区永远走这条（解决 OneDrive 重定向的幽灵目录）；否则用仓库展开路径；仓库路径为空或只剩尾斜杠 → `<数据根>\<槽名>` 并告警（堵死「全部撞同一条」）；两个工作区算到同一落点 → 后者改到 `<数据根>\<槽名>`。
- **健壮性**：登记表读写改原子写（先 `.tmp-sync` 再替换）；单文件写入失败只记 `sync-notices.json` 并继续，不再整次拉取中断；登记表损坏时改名 `.broken-<时间戳>` 后按仓库重建；`Save-SyncRoots` 不再丢未知键（此前保存一次路径就会把数据根和兼容开关抹掉）。

### 0.5.01 正式版（0.4.107–0.4.111 测试轮次修复转正）

- 汇总 0.4.107–0.4.111 五轮隔离测试/审查的全部修复：二进制字节保真（运行时 5171/5171 一致）、运行时采集补全、落地核对与 Defender 事后删除复核、AppRoot 防误回落、`restore` 两处必崩根治、`capture` Defender 降级、`.bundle-expand-*` 残留治理、`remoteUrl` 脱敏、`.sh` LF 规范化与时点差提示。
- 发版为正式版（`prerelease: false`），详见下方 0.4.111 / 0.4.110 / 0.4.109 / 0.4.108 / 0.4.107 各节。

### 0.4.111 隔离功能审查缺陷全量修复（AppRoot 防护 / restore / capture / 残留治理）

- **P0-1 AppRoot 防误回落**：显式 `-AppRoot` / `$env:DSH_APP_ROOT` 无效时默认 `Die` 终止，确认要自动定位须显式加 `-AllowAppRootFallback`；隐式自动定位打印采用路径。`Test-AppRootDir` 对不存在的盘符返回 `$false`。
- **P1-1/P1-2 restore 两处必崩**：`-FromCommit` 按字节导出 commit 临时快照再走备份点统一还原链路（`finally` 清理）；写后校验改 `ArrayList` + `Test-SyncTokenNormalizedEqual` token 归一，仅校验发现差异时退出码 3 与落地失败区分。
- **P1-3 capture Defender 降级**：复用 `Test-BundleDefenderBlock`，仅降级 Defender 拦截并记 `sync-notices.json`，真实 IO 错误继续抛；push 结束汇总未入库文件与排除项引导。
- **P2-1/P2-3 残留与排除引导**：`.bundle-expand-*` 清理失败写 `bundle-expand-residuals.json` 台账与通知，启动时清理历史残留，工作区遍历排除；pull 收尾输出最小 Defender 排除目录与 `Add-MpPreference -ExclusionPath` 建议命令（只输出不执行）。
- **P3-3/P3-4/P3-5**：`remoteUrl` userinfo 入库前脱敏；`.sh` 文本仓库副本强制 LF；落地核对期间被外部改写的文件单列 `externalModified`。已装插件 `version.json` 与 `package.json` 对齐到 0.4.111。

### 0.4.110 复测遗留问题全量修复（落地复核口径 / 白名单子树 / 延迟复核）

- **P0 落地复核循环变量修复**：`apply.ps1` §6.5 中 `$_` 误用改为 `$sk`（原先 `$_.Rel` 恒空导致所有 Defender 跳过条目路径为空），并新增 `Resolve-BundleApplySkipFile` 统一归一化 `TargetFile` / `Target + Rel` 与全路径非空断言；`presentCnt` / `stillCnt` 仅统计有真实路径的条目。
- **P1 Defender 缺失口径单列**：`pull-landing-check.json` 新增 `defenderIssues` 顶层字段与 `verify.defenderMissing`，`checked` / `skipped` 按同一次复核结果同步修正；真正的内容/结构 `issues` 与 `verify.missing` 不再被 Defender 拦截污染，消除「缺 0 但有 1130 条拦截」的口径冲突。
- **P2 运行时白名单 `**` 子树剪枝修复**：`Test-SyncRuntimeWhitelistHit` 对 `prefixOnly` 与目录段放行前缀子树，修复 `python Lib` / `pnpm dist` / `include` 子树在祖先目录剪枝时被跳过；白名单扩展至 16 条，`$SyncRuntimeWhitelistDeny` 继续兜底 `*.pyc`/`.env`/`*.pem`/凭据/`__pycache__`。38 个最小必纳文件实测 `CAPTURED=38`（修复前 33）。
- **P3 延迟复核与复查命令**：内容核对完成后延迟 8 秒再次复核 `BundleApplyLanded`，捕获「复制成功 → 内容核对通过 → Defender 异步删除」窗口，标注 `post-verify-recheck` / `defender-post-delete` / `Stage='post-delete'`；新增 `defender-recheck.json` 记录 `lastConfirmedAt`、`deferredDetected` 与可直接执行的 `recheckCommand`。

### 0.4.109 隔离测试遗留问题全量根治（二进制保真 / 运行时补全 / 落地口径）

- **P0 二进制抓取损坏根治**：`capture.ps1` / `dsh-sync-common.ps1` / `dsh-bundle.ps1` 共 12 处严格 `UTF8Encoding($false,$true)` 探测；两处 `CopyTrackedTokens` 的 `if ($bin)` 移到 NUL 与严格 UTF-8 探测之后，消除 dead-store；白名单补齐 `.lib/.emf/.ppm` 与无扩展名文件；`BundleCodecVersion = '0.4.109-binary-faithful'` 强制旧缓存失效。4 个真实样本（`_pocketfft_umath.cp312-win_amd64.lib`、`America/Belize`、`docx-icon.emf`、`teapot.ppm`）抓包 SHA256 逐字节一致、`EF BF BD` 计数为 0。
- **P1 Defender 事后删除复核**：`BundleApplyLanded` 追踪落地文件，存在性复核区分 `PresentAtCheck` / `StillMissing` 与 `defender-post-delete`；仅 `StillMissing` 计入 issues，`defender-skipped.json` 仅导出 `Stage='post-delete'`。
- **P2 运行时采集补全**：`dsh-runtimes` 槽 12 条精确白名单 + 祖先目录剪枝放行（`node_modules`/ `.bin` / `*.libs` / `DLLs`，不放行 `__pycache__` 与无关 `node_modules`）；高置信度凭据正则收敛 secret 误伤；`bundle.hardMB` 默认 94；`Test-PrimaryRuntimeBootstrap` 与 `Repair-PrimaryRuntimeLink` 引导复核。38 个最小必纳文件 raw 133.83 MiB / gzip 48.77 MiB，捕获→打包→还原→哈希全链路通过。
- **P3 落地核对与 guard 权威版**：`default-workspace` 内容核对门控、`issuesOmitted` 满额递增、两份产物同源导出；`Get-SessionLogGuardPath` 与 `apply.ps1` 优先包内 20699B 权威版，`runtime/tools` 旧残留需含 `frame0HasBody` 才被采纳。

### 0.4.108 拉取复测缺陷根治（会话重复 / 二进制缓存 / Defender 降级 / 落地核对）

- **会话事件重复写入根治**：首帧仅 1 行 header 硬不变量（`frame0HasBody`）+ 重复 seq 检测；`session-log-guard.mjs` 快路径不信任污染首帧；`sync-consistency-gate.mjs` 拒绝带病入库；新增 `tools/repair-session-frame0.mjs`（默认 `--dry-run` 只读，`--apply` 原子替换并备份到仓库外），真实污染样本由 250 行 / 644756B 重建为 125 行 / 434116B 且二次运行幂等。
- **bundle 编解码版本失效与字节保真指纹**：`codecVersion = '0.4.108-binary-faithful'`，旧缓存一律重算；二进制直接按原始字节 SHA256，不再宽松 UTF8 / CRLF→LF；size+mtime 缓存带 codecVersion，修复 12/18 槽位复用旧损坏 tgz。
- **Defender 单文件拦截降级下沉**：`Copy-FileSafe` / `CopyMerge` 内建降级与记账，`apply.ps1` 三处接驳收敛并导出 `defender-skipped.json`，备份角色不写门禁项；非 Defender 错误仍原样抛出。
- **落地核对加严**：`plugin-data` / `extra` 增加长度/抽样字节比对（`byteSampled` / `byteDiff`），`conversations` 纳入语义/抽样核对；白名单补齐 `.pyd/.msg/.enc/.tcl/.pyi/.h/.py`。
- **运行时排除约定**：`dsh-runtimes` 中 exe/dll/pyc/node_modules 约 146.1MB 维持有意排除（Gitee 单文件 100MB / 总量 1GB 配额）；新机拉取后执行运行时自检/重装（设置 → 配置同步 → 运行时诊断，或 `runtime\restore.ps1`）补齐 `node.exe`、Python `*.pyd` 与依赖缓存；确认 `bundle-manifest.json` 中 `plugin-data:dsh-runtimes` 的 codecVersion 为 `0.4.108-binary-faithful`。

### 0.4.105 zstd 会话字节保真修复
1. **根因**：`runtime/capture.ps1` 两处 `CopyTrackedTokens` 的二进制扩展名白名单漏掉 `.zstd`/`.zst`；旧兜底 `$probe -contains 0` 在 zstd 压缩流没有 0x00 字节时误判为文本，`UTF8.GetString` 把每个非法字节写成 `EF BF BD`，体积膨胀约 1.96×，其中 2 个文件膨胀到 109.6MB/126.0MB 触发 Gitee 单文件配额拒收。
2. **修复**：两处白名单补齐 `.zstd`/`.zst`；探测只读前 64KB，同时检查 NUL 与非法 UTF-8 字节序列；整文件严格 UTF-8 解码失败也回退 `CopyTracked` 字节保真。大文件不再为探测被整读两遍。
3. **验证**：PowerShell Parser 对 `runtime/*.ps1` 逐个 syntaxErrs=0，BOM 与 BOM 后注释起始符复验；selftest 新增两处定义、白名单、64KB 探测、非法 UTF-8 回退断言，node --check ×4、clientcheck 全绿。

### 0.4.104 告警分类修正 + 推送可观测与增量口径
1. **P3 告警分类失配**：Bili 派生会话孤儿检测的判据改为按 `scriptRoot` 的父目录对齐派生会话目录；未匹配的派生会话不再误报。真机 09:41 日志中 494 条「仓库里没有这个会话的压缩记录」误报降到 7 条。
2. **P2 两段静默与清史降级**：建仓快照与清史阶段改为逐阶段进度日志 + Stopwatch 耗时，不再黑屏式等待；`gc --aggressive` 降级为 `gc --prune=now`，1GB+ 仓库实测从 24 分钟回到可接受范围（orphan 单根收益极小）。
3. **增量口径修正**：仓库总量闸门在非首推时只量 `origin/<branch>..HEAD` 增量 + 暂存文件体积，首推才量 HEAD 全树；大仓库不再因为「含 .git 全目录」被误判超限、反复重建 orphan 仓。selftest 新增契约断言，node --check ×4、clientcheck 全绿。


### 0.4.103 面板测试版徽章 + 修复「未检测」
1. **测试版徽章**：面板标题旁与眉标处新增醒目的「测试版 BETA」徽章，读本地 package.json 的 `prerelease` 标记经 status 透出，仅在测试版显示，正式版自动隐藏。
2. **修复「本机一致检查一直显示未检测」**：本机仓库只有 origin remote、没有 upstream 跟踪分支时，`git rev-list HEAD...@{upstream}` 失败 → behind=null → 面板把本机徽标判成 idle「未检测」且永远好不了。现 fallback 到 `origin/<branch>`，与既有云端判据一致。
3. **实测**：selftest 新增 version.prerelease 契约断言，node --check ×4、clientcheck 全绿。


### 0.4.102 配额满自动建仓续推（直连 Gitee REST）【测试版本 / Beta】
1. **问题**：Gitee 免费仓库 1GB 配额，配置同步仓库一旦超限，`git push` 被 pre-receive 拒收；清史后远端旧对象仍占空间，本地再怎么清也过不去，只能手工新建仓库、改地址、重新初始化推送。
2. **变更**：新增三个开关（默认关）——`autoCreateRepoOnQuota`（配额满自动建新仓续推）、`autoCleanupOldRepos`（建仓后自动清理旧仓）、`keepRepoCount`（保留最近 N 个，默认 2）。命中配额失败时：直连 Gitee REST 建 `config-<N>` 新仓 → 回写 `settings.remoteUrl` 与指针文件 → 把当前 HEAD 打成单根快照推到新仓；建仓成功后按保留数清理最老仓，活跃仓永不删。
3. **关键修复（0.4.102）**：建仓/清仓原先请求宿主本地 HTTP 路由（9074），但退出脚本在 DSH 完全退出后才跑，宿主已不在、端口还会漂移，请求方与被请求方永不同时存在。改为执行体侧直接调用 Gitee REST（token 只存本机、不进同步仓库），带 429 指数退避、https/ssh 跟随老仓、TLS12 兼容。彻底不依赖宿主进程与 9074 端口。
4. **实测**：本地 Gitee REST mock 端到端 24 项断言全过（建仓命名/序号/私有/地址回写/指针/清仓保留数/活跃仓保护/DryRun/无令牌失败/host 已死）；selftest 新增两条 AUDIT 断言，node --check ×4、clientcheck 全绿。


### 0.4.99 修复插件启用失败（打包去重误删依赖文件）

1. **问题**：0.4.88~0.4.98 装好后插件显示"启用失败"——安装本身成功，但运行时没起来。根因是打包脚本的去重逻辑把 `runtime/tools/session-log-lib.mjs` 当成 `tools/` 下的重复文件删掉了，而留在包里的 `session-cache-guard.mjs` 用相对路径 `./session-log-lib.mjs` 引用它，导致 `index.js` 一加载就报 `Cannot find module`、面板后端起不来。退出脚本同步不受影响，所以一直没被发现；旧版自检只做文本断言、从不真正加载模块，41 项全过也拦不住。
2. **修复**：打包去重名单去掉 `session-log-lib.mjs`，`runtime/tools/` 下保留该文件（与 `tools/` 下副本内容一致，包仅增大约 11KB）。
3. **防回归**：打包脚本在解包校验阶段新增"真实 `import` 一次 `index.js`"冒烟断言——任何模块缺失/解析失败即让打包失败、不产出 tgz，杜绝同类问题再次流出发版。
4. **本机即时恢复**：已装 0.4.88~0.4.98 的用户可先把 `tools\session-log-lib.mjs` 复制到 `runtime\tools\` 同名路径并重启 DSH，无需等新版本；升级 0.4.99 后自动修复。
5. **验证**：node --check 四项、selftest、clientcheck 全绿，所有 ps1 BOM/ParseFile OK；解包后真实 import 冒烟断言通过。

### 0.4.98 会话副本损坏/超限自动处理（不再需要手工清理）

1. **问题**：会话的原始字节副本（`plugin-data/sessions`）可能与 `conversations/` 专用链路双写、被写坏或膨胀成超大文件，导致仓库配额超限、推送失败、会话不可读；此前需要手工删损坏副本、重新采集、清史强推才能恢复。
2. **自动处理**：会话统一走 `conversations/` 专用链路（归一化 + 去重 + seq 护栏 + 跨机映射）；`exclude.pluginDataSkipDirs` 默认只留 `backups`、`sessions`，跳过 plugin-data 下的原始字节副本，避免重复/损坏/超大副本进仓库；`sessions.bak-*`、`attachments.bak-*`、`*.bak` 备份槽仍固定跳过。需要时可在「高级开关 → 排除名单 → 插件数据一级目录跳过」自行增删。
3. **排除规则统一入口**：仓库级与插件数据的排除规则收编成「高级开关 → 排除名单」5 个开关（随配置同步），推送前写入本机 `.git/info/exclude` 自动段，不再手改 `.gitignore`；旧的 `config-sync-extra.json` 只保留 `pluginData.enabled` 与 `extra.*`。
4. **会话头修复**：`fix-session-cwd.mjs` 改用 FHD 保留位校验首帧头、按首帧边界合理性判断，删除「重写后变小」守卫，损坏副本不再被误判成正常会话。
5. **排障可见**：`index.js` 的 `runGit` 合并 stdout/stderr，强制推送、先拉再推等失败时面板直接显示远端真实报错（配额、认证、冲突），一眼定位。
6. **验证**：node --check 四项、selftest（含 EXCLUDE/CAPTURE/会话头 FHD 断言）、clientcheck 全绿，所有 ps1 BOM/ParseFile OK。

### 0.4.97 修复单个被占用文件拖垮整次采集

1. `capture.ps1` 的 `CopyTrackedTokens` 对插件数据/额外路径的文本与二进制文件读取、写入增加单文件 `try/catch`：文件被占用或无法读取时跳过该文件、记录 `skipped` 通知，继续采集其余文件，不再中断整次同步。
2. 插件数据目录中的 `CrashpadMetrics-active.pma` 等被浏览器进程占用的文件，不再导致 `capture.ps1` 整体失败。
3. `tools/selftest.mjs` 增加单文件读取异常跳过断言，并保留原有 EXCLUDE 断言。

### 0.4.96 插件数据一级目录跳过默认值收窄为备份目录

1. `exclude.pluginDataSkipDirs`（插件数据一级目录跳过）默认值改为只保留 `backups`，不再默认跳过 `profiles`、`skills`、`.agent-presets`、`sessions`、`attachments`、`logs`、`cache` 等目录。
2. 需要继续跳过这些目录时，在「高级开关 → 排除名单 → 插件数据一级目录跳过」中自行添加；`sessions.bak-*`、`attachments.bak-*`、`*.bak` 备份槽仍由插件数据枚举逻辑固定跳过。
3. `toggles-schema.json`、`runtime/dsh-sync-common.ps1`、`index.js` 默认值同步，文档重新生成，selftest 断言同步更新。

### 0.4.95 排除名单默认值收窄为备份相关

1. `exclude.repoPaths`（仓库额外排除路径）默认值只保留三项备份相关路径：`conversations/_session-log-guard-backup/`、`plugin-data/sessions.bak-forcecloud-*/`、`plugin-data/attachments.bak-forcecloud-*/`。
2. 不再默认排除 `local-plugins/`、浏览器 profile、`_release-*`/`_dev-*`、`SquadLink` 逆向产物等目录；需要排除时可自行在「高级开关 → 排除名单 → 仓库额外排除路径」中添加。
3. `toggles-schema.json` 与 `runtime/dsh-sync-common.ps1` 默认值同步，文档重新生成，selftest 新增默认值一致性断言。

### 0.4.94 排除名单收编为高级开关 + bundle 包恢复入库

1. **排除规则统一入口**：原先散落在数据仓库 `.gitignore` 和 `config-sync-extra.json` 里的排除规则，收编成面板「高级开关 → 排除名单」分类下的 5 个开关（随配置同步）：`exclude.conversationsFiles`（会话逐文件副本排除）、`exclude.repoPaths`（仓库额外排除路径）、`exclude.pluginDataPatterns`（插件数据排除通配）、`exclude.pluginDataSkipDirs`（插件数据一级目录跳过）、`exclude.pluginDataMaxFileBytes`（插件数据单文件上限）。
2. **仓库级与跨机**：`exclude.repoPaths` 与 `exclude.conversationsFiles` 在每次推送前写入本机 `.git/info/exclude` 自动段（不随仓库同步，避免两台机器改 `.gitignore` 冲突）；插件数据相关开关由采集端直接读取，作为唯一权威源，旧的 `config-sync-extra.json` 只保留 `pluginData.enabled` 与 `extra.*`。
3. **bundle 包恢复入库**：数据仓库 `.gitignore` 改用 `!workspace/bundles/bundle-*.tgz` 放行 bundle 包（保留 `bundle-manifest.json`），让会话数据走 bundle 一条路进仓库。
4. **面板**：「插件数据与额外路径」卡移除单文件上限与排除名单编辑，提示到「高级开关 → 排除名单」修改。
5. **验证**：selftest 全绿（含新增 8 条 EXCLUDE 断言）、clientcheck、node --check 四项、所有 ps1 BOM/ParseFile OK。

### 0.4.93 修复 git 命令失败看不到真实原因

1. **问题**：面板执行强制推送、先拉再推等 git 操作失败时，只显示「非零退出」这样一句，看不到真实原因。根源在 `runGit` 只收集了 git 的 stdout、把 stderr 丢了——而 git 的报错（Gitee 配额超限、认证失败、merge 冲突、非快进等）几乎全部写在 stderr，stdout 往往是空的。
2. **修复**：`runGit` 把 stdout 和 stderr 合并透传，push / fetch / merge 失败时面板直接显示远端真实报错，一眼能判断是配额问题、凭据问题还是提交冲突。
3. **验证**：node --check 四项、selftest、clientcheck 全绿。


### 0.4.92 云端领先时面板可选处理方式（先拉再推 / 强制推送 / 停止）

1. **问题**：当云端比本机领先（远端有新提交、本机落后）时，原逻辑在推送前置检查处直接拦截退出，面板只提示停止、没有可点选的入口，用户只能手动 git 操作。
2. **修复**：同步冲突卡现在能识别「云端领先」这种情况，给出三个按钮——**先拉再推**（把云端快进合入再走拉取）、**强制推送**（备份后用本机 HEAD 覆盖云端）、**停止**（本次不推送）。前置检查把结构化冲突写进 `sync-conflicts.json`，后端 `POST /config-sync/auto` 新增 `resolve-behind` 动作，处理前先备份本机 git 状态到 `backups/divergence-*`。
3. **同时修复**：issue #8 sshKey 传导（spawnWatcher 注入 GIT_SSH_COMMAND）、高级开关生效性审计全项通过。
4. **验证**：selftest 194 项全绿、clientcheck、node --check×4、PS1 BOM+ParseFile 零错误。


### 0.4.91 备份数据不再入仓 + 根治仓库超限清史失效 + 推送被拒提示更准

1. **备份数据不再被同步进仓库**：`sessions.bak`、`attachments.bak`、`*.bak-*` 这类临时备份目录从采集源头就排除掉，不再被打包同步进 Gitee 仓库；仓库里的备份槽清单也同步更新。这样仓库体积不会再被一次次备份数据越撑越大。
2. **根治「仓库总量超限」清史开关永远走不到的问题**：原来 `bundle.repoCapMB` 总量闸门在提交/推送之前就直接拦截退出，而「推送失败后清史重试」只接在推送失败的分支里——也就是说闸门先拦下来了，清史那一步永远轮不到，开关打开了也没用，仓库再胖也清不了史。现在闸门检测到超限时，会先按开关条件自动清史并强推，成功就直接收尾，只有失败才落回拦截提示。
3. **推送被拒时给出准确指引**：清史后强推如果还是被拒，会明确提示远端可能仍有旧对象占着配额（Gitee 的 pre-receive 死锁），需要到仓库设置页触发「存储库 GC」或「清空仓库」后重推，不再是一句含糊的失败提示。
4. **验证**：selftest 365 项全绿（含备份排除、闸门前置清史、清史开关接线断言）、clientcheck、node --check 四项、8 个 ps1 的 BOM + ParseFile syntaxErrs=0。


### 0.4.90 修复一批高级开关「看着能开、实际没接线」

1. **问题**：对高级开关做了一次只读审查，发现一批开关在面板上能切换、schema 也声明生效，但执行体里要么根本没读、要么读的和描述不符，共 18 项。典型现象：镜像删除开关方向写反（默认关的反而被当成允许删除）；比较性能开关没真正接进比对；`skipped` 通知关不掉；10 个声明 `sync=true` 的开关没进跨机同步清单（其中 8 个连默认值表都没有，导出/导入时直接被门槛挡掉，改了也不跨机）；bundle 的自动识别 / 清史 / 仓库容量闸门三处没接真实执行点；两个 limits 开关只在采集侧拦、还原落地侧没拦；数字开关缺 min/max 能填任意值；bundle 徽标写死显示「已启用」。
2. **修复**：逐项按真实行为补齐接线，并把文档描述纠正为实际行为——5 组镜像删除统一走 `-not` 判定；`binaryRawHash` / `hybridMode` 真正接进比对；`emitSkipped` 关闭时不落库；10 个开关补进同步清单、8 个补进默认值表；`bundle.autoDetect` / `releaseHistory` / `repoCapMB` 接到真实执行点；两个 limits 开关在还原落地侧拦；补齐 min/max，修正 8 项描述与 wired 指向；徽标按 `bundle.enabled` 实际值渲染。
3. **验证**：selftest 新增 18 条 AUDIT 断言全绿、clientcheck、node --check 四项、8 个 ps1 的 BOM + ParseFile syntaxErrs=0。


### 0.4.89 首屏分两段加载：卡片先出轮廓，慢数据后台再补

1. **问题**：配置同步面板里最慢的是「本机待推送文件」——它要把整个同步目录扫一遍算指纹。但它和仓库状态、版本、依赖、上次同步时间这些快数据挤在同一个接口里，接口不返回，前端一个字都不显示。于是你看到的现象是：所有卡片一直空着，最后「唰」地一起冒出来。
2. **修复**：把接口拆成快、慢两趟。打开面板先请求 `fast=1`，跳过全盘扫描，只回快数据，前端立刻渲染出卡片轮廓和仓库真实状态，本地待办区先显示「正在检查本机文件改动…」；紧接着后台再跑完整请求，慢数据回来后把待推送数补上。快数据带 `partial` 标记、只走一次、不写缓存，避免把半截结果缓存下来污染后面的完整状态。
3. **验证**：实测快接口中位耗时 168ms、完整接口 313ms（约快 1.9 倍）；selftest 344 项、clientcheck、node --check 四项全绿。


### 0.4.88 修复「探测通过但推送失败」（issue #8：sshKey 未传导到执行体）

1. **问题**：面板状态探测会读 sshKey 拼出 `GIT_SSH_COMMAND`，所以「立即推送/拉取」看起来可用；但真正干活的 sync.ps1 进程链（launcher → 等待态 → 运行态 → sync.ps1 → Start-Job）此前不继承这份环境。没配 `~/.ssh/config` 的机器，git 不知道用哪把私钥，`ls-remote` 直接退出码 128，表现为「探测通过、推送失败」。
2. **修复**：spawnWatcher 用 `gitProbeEnv(readSettings(dshHome))` 构造 `syncEnv` 并作为子进程 env 注入，整条链自动继承；解析规则仍只有 `gitProbeEnv` 一份，面板与执行体不会两处漂移。
3. **验证**：node --check 四项、selftest（新增两条 issue#8 断言）、clientcheck 全绿。


### 0.4.85 修复两处跨机同步误报（pnpm-lock scope 包 + 未接管会话刷屏）

1. **问题**：capture 的 pnpm-lock 一致性正则认不出 pnpm v9 给 scope 包加的单引号（形如 `'@liustack/modlens@3.28.1':`），每次采集误报 3 个 scope 依赖不一致、白跑一次 `pnpm install --lockfile-only`；billion-context 压缩状态把从未接管的派生会话（mnemon-run/review/task、session-*）逐条当 missing 刷屏告警。
2. **修复**：正则改为行首锚定 + 可选引号 + 精确冒号/括号，实测 22 个依赖误报从 3 降到 0，真 stale（0.4.8 前缀、旧版本号）仍能识别；export 侧新增 unmanaged 分组聚合（按前缀归类、每组留 3 个样本、回传 unmanagedTotal），报告改为一行汇总且不再对未接管会话发 context-state 通知，真 missing 仍逐条告警。
3. **验证**：node --check 四项、selftest（新增 C1/C2/C3 断言）、clientcheck 全绿；8 个 runtime ps1 的 BOM+ParseFile syntaxErrs=0；另一台机报「首帧边界异常」的 25 个会话用当前算法在仓库副本上全部通过（end 173-250，0 异常），属旧版 0.4.80 数据问题，升级重拉可自愈。


### 0.4.84 静态大目录分包改为默认关闭、runtime 白名单退役

1. **变更**：undle.enabled 默认 alse（0.4.84 起需在高级开关里显式打开），Ensure-BundlePackageTracked 退化为 no-op 保留旧调用点，面板候选清单只在显式开启时展示；同时补齐 dsh-bundle.ps1 / dsh-sync-common.ps1 的 UTF-8 BOM（本机无 pwsh7、宿主回落 PS5.1 时无 BOM 中文文件会解析炸裂）。
2. **同步仓库**：dsh-config 孤儿快照重建（单提交 e4bfebe），剔除 dev/release 工作目录、workspace/bundles 包与凭据文件，.gitignore 收口。
3. **验证**：ParseFile 0 错误、
ode --check 0 错误、Test-BundleEnabled 默认值 False。

### 0.4.83 修复推送被拒时面板没有任何选择展示

1. **问题**：双机竞态下 push 被拒（non-fast-forward）时，`sync.ps1` 只 `Die` 输出文字，从不写 `sync-conflicts.json`；面板「同步冲突」卡只在清单存在时渲染，分叉处理按钮组（①查看分叉 git log ②保留本机提交 rebase→推送 ③丢弃本机提交 reset→拉取）也只在清单带 `divergence` 字段时出现，而清单只有 pull 路径（0.4.09）会写。
2. **修复**：push 被拒分类为 `nonFastForwardHit` 时补写与 pull 同构的分叉清单（`Get-DivergenceInfo` + `items=[]` + `divergence`），面板自动出现「同步冲突」卡与三个处理按钮；处理完自动排队「立即拉取」。
3. **验证**：清单结构 JSON 往返验证与 `index.js readConflicts/handleConflict` 兼容；`ParseFile` 语法 OK、BOM 保留；打包脚本新增 0.4.83 专属断言。
### 0.4.82 根治 bundle 陈旧指纹包无限累积导致 Gitee 仓库超限

1. **问题**：`Remove-StaleBundles` 一直是死代码（只定义、零调用），每次 bundle 指纹变化只新增包、从不删旧包。实测 `conversations_main` 一个 slot 堆 21 个包（3 指纹 × 7 分片）共 1157MB，全仓库 22 个 stale 包 901MB，把 Gitee 1GB 配额撑爆、push 被 pre-receive 拒绝。
2. **修复**：把 `Remove-StaleBundles` 接进 `Sync-BundleSlot` 的两条成功路径——新包落盘后按 slot 清理旧指纹包（每 slot 保留最近 1 个兜底），缓存命中路径也清理历史遗留包以便升级后自愈；删除包数写 skipped notice。active 包（manifest 引用）绝不被误删，非 bundle 文件不动，幂等。stale 正则统一为 `[0-9a-fA-F]` 与 0.4.81 白名单正则对齐。
3. **验证**：`node --check` 四项、selftest、clientcheck 全通过；隔离功能测试验证 active 保留/stale 清理/幂等/非包文件不动；全部 ps1 BOM+ParseFile syntaxErrs=0。其余同步行为与 0.4.81 一致。

### 0.4.81 修复新组 bundle 包漏加 .gitignore 白名单导致目标机校验失败

1. **问题**：仓库 `.gitignore` 用 `workspace/bundles/*.tgz` 忽略所有 bundle 包，靠手工逐组加 `!workspace/bundles/bundle-<slot>-*.tgz` 放行。0.4.80 新增 `conversations:main` 组时漏加白名单 → 7 个包从未被 `git add`/`push` → 目标机 pull 后 7/7 校验失败、只能回退逐文件副本；会话逐文件副本因为长期积累写坏首帧，暴露出历史遗留的坏帧问题（该部分由 0.4.79 的 `fix-session-cwd.mjs` 自愈）。
2. **修复**：`dsh-bundle.ps1` 新增 `Ensure-BundlePackageTracked`，按「实际生成的包名」提取 slot、自动写入 `!workspace/bundles/bundle-<slot>-*.tgz` 白名单；新包落盘与缓存命中两条路径都调用，升级前漏放行过的组重跑一次即可自愈。指纹变化不会让白名单无限增长（按 slot 而非按包名放行，幂等）。指纹正则兼容大写十六进制。
3. **验证**：`Ensure-BundlePackageTracked` AST 隔离测试（新增 2 组、幂等 0、git check-ignore 放行）、`node --check`、selftest（含端到端 capture→apply）、clientcheck 全通过；本机 49 个坏首帧会话已用 `_heal-spec.json` 自愈、复扫 damaged=0。其余同步行为与 0.4.80 一致。

### 0.4.80 会话记录改为整目录分包同步

1. **改动**：`capture` 在原有逐文件归一化 + cwd 占位符化 + billion-context 导出之后，把整个 `conversations/` 归一化目录打成 `conversations:main` 包；`apply` 在目录重映射 / cwd 改写 / seq 护栏 / billion-context 导入之前优先从该包解包还原。
2. **双写兜底**：逐文件副本继续保留（不接 bundle.autoRelease），作为坏包与无包时的兜底；指纹未变直接复用已有包，不重复打包。
3. **两处防回归**：解包坏包不再静默跳过，明确告警并提示重新推送；`bundle.excludeSlots` 拉黑 conversations 时在 capture 端显式跳过分包，让高级黑名单真正生效。
4. **验证**：node --check、selftest（含端到端 capture→apply）、clientcheck 全通过，隔离 smoke 验证 excludeSlots 门控五种写法。其余同步行为与 0.4.79 一致。

### 0.4.79 修复跨机会话头部修正被「重写后变小」守卫误判

1. **问题**：另一台机器拉取后，4 个会话日志报「会话头部修正失败：重写后变小（…），正文可能被丢，已跳过」。会话日志是多 zstd 帧追加文件，脚本只重写首帧 `cwd`、后续帧原样拼接，正文一帧不动；但真 Node 与客户端 Electron（`ELECTRON_RUN_AS_NODE`）的 zstd 压缩器对同一文本产出的首帧字节数不同，加上目标机 `cwd` 路径长度不同，新首帧合法地小 111~787 字节。旧的大小守卫 `rebuilt.length + 64 < buf.length` 把这个正常差值当成正文丢失直接跳过，导致 `cwd` 没改成目标机路径，DSH 校验头部 `cwd` 与目录名不符 → 判 corrupt → 会话不登记、进「未同步的文件」。
2. **修复**：`fix-session-cwd.mjs` 的帧头判定改为校验 zstd 帧头描述符保留位 `((b[i + 4] >> 3) & 0x3) === 0`（bit3 reserved / bit4 unused 必须为 0），排除压缩数据里碰巧出现的假 magic，且不再依赖「从该点能否独立解压」这种跨运行时不一致的行为；删除误判的大小守卫，改为首帧边界合理性守卫 `end > 65536`。真正防正文丢失靠的是边界正确 + 后续帧头自检，不看总字节数。
3. **验证**：本机 803 个会话首帧边界全部正确、delta 全在 0~11，FHD 字节位判定与 zstd 解压判定 0 分歧；5 个真实会话改写实测 `fixed=5 failed=[]`、帧数前后完全一致（73→73、199→199、340→340、53→53、71→71）、`cwd` 全部生效；`node --check`、selftest、clientcheck 全通过。其余同步行为与 0.4.78 一致。

### 0.4.78 修复插件自更新 sha256 校验崩溃

1. **问题**：`post-exit.ps1` 的 `update` 流程在安装前用 `Get-FileHash` 校验安装包 sha256，但该脚本故意不 dot-source `dsh-sync-common.ps1`（为在仓库目录缺失时也能独立运行），因此漏掉了 common / dsh-bundle 都有的「cmdlet 不存在就补一个」兜底。Windows PowerShell 5.1 的 PSModulePath 被其他版本目录污染时 `Get-FileHash` 会消失，实测更新到 0.4.77 时报「无法将 Get-FileHash 项识别为 cmdlet」，整条更新链中断、插件停在旧版本。
2. **修复**：`post-exit.ps1` 自带一份等价兜底（`[Security.Cryptography.HashAlgorithm]::Create` 直接算 SHA256/SHA1/MD5），与 common / dsh-bundle 同构，cmdlet 可用时零影响、缺失时自动补上。
3. **防回归**：`selftest.mjs` 新增断言「post-exit 自带 Get-FileHash 兜底」；Parser 语法校验、兜底函数隔离验证、`node --check` 四项、selftest、clientcheck 全通过。其余同步行为与 0.4.77 一致。

### 0.4.77 修复拉取后 bundle 工作区整槽 0 文件

1. **问题**：`apply.ps1` 只要看到 `bundle-manifest.json` 登记了某工作区的 bundle 包，就跳过逐文件还原。若这些包实际没进 Git、或 sha256 与登记不符，目标机该工作区**一个文件都不落地**——实测「DSH破甲」49111 个逐文件副本完整存在，却被整槽跳过。
2. **修复**：逐包跑 `Test-BundlePackage` 校验（存在 + sha256 一致）；只要有一个包缺失/校验不过，就整槽回退到逐文件副本还原，避免部分解包先污染目录再被覆盖。
3. **附带修复**：`fix-session-cwd.mjs` 重写多帧 zstd 会话日志首帧 cwd 时，旧二分法在不同 Node/Electron 运行时对「截断多帧前缀」的解压行为不一致，会算错首帧边界、触发「重写后变小」守卫而整帧跳过。改为优先扫描第二个 zstd frame magic 定位边界，二分法仅作单帧文件兜底（60/60 样本与正确边界一致）。
4. **验证**：最小沙箱 A/B 对照——旧 `apply.ps1` 整槽 0 文件、新 `apply.ps1` 6/6 全过；`selftest` 294/294、`clientcheck` 全通过。其余同步行为与 0.4.76 一致。

### 0.4.76 插件更新后重启不刷新同步分水岭

1. **问题**：0.4.75 及以前，插件更新（如 0.4.74 → 0.4.75）安装完成后重启会刷新「上次同步分水岭」，把本机刚写入、还没 capture 的实时会话日志错误登记成「已同步」，面板随即显示一致，真实待推送内容被掩盖，直到下一次 capture 才暴露。
2. **修复**：`post-exit.ps1` 的 `update`（插件更新后重启）与 `relaunch`（纯重启）两条路径一律以 `-SkipWatermark` 重启，只保留真正执行过 capture/apply 的 pull/push 成功路径刷新分水岭；同步失败路径仍不刷新（沿用 0.4.53 起的保护）。
3. **效果**：更新/纯重启后的启动首检照常按真实 mtime 提示本机待推送，不再误报一致。其余同步行为与 0.4.75 一致。

### 0.4.75 DSH 更新期间抑制自动同步

1. **更新即跳过**：前端订阅宿主 `updates`，进入 `installing` 阶段时写入 `config-sync-dsh-updating.json` 标志；周期复查、退出触发与退出信标三条自动同步入口在标志有效期内统一跳过，不再与 DSH 自动关闭抢写盘。
2. **标志防护**：标志 20 分钟 TTL 过期失效，并带时钟偏移与写盘失败安全回退；不会因坏时间戳永久掐死同步。
3. **其余不变**：pull-priority 排队、bundle 保留等同步功能与 0.4.74 一致。

### 0.4.74 修复实验性 bundle 被误删

1. **不再剔除**：`apply.ps1` 移除了「按宿主 app 版本强绑定剔除 `@deepseek-ai/dsh-experimental-*`」的门控；版本不一致或本机暂时找不到，也原样保留在 `profile\package.json`。
2. **从备份恢复**：本次同步丢失的 4 个 experimental bundle（`cot-translation` / `session-titles` / `voice-input` / `forge`）已从配置备份恢复到仓库与本机 `package.json`，bundle 清单 25 → 29 项。
3. **纯落地层修复**：pull-priority 排队与同步功能与 0.4.73 一致。

### 0.4.73 新增「云端待拉取」浮窗提醒

1. **待拉取浮窗**：自动推送与自动拉取同时开启、本机有待推送提交且云端有待拉取提交时，面板右下角常驻浮窗卡片提示「云端有 N 个提交待拉取」，提供「关闭本次」和「立即拉取」两个按钮。
2. **快速显示 + 真校正**：新增 `check-fast` 基于本地 ahead/behind 指纹在 1.5s 内先弹窗，随后用真实 `check` 校正，并每 2 分钟复查；关闭本次只存内存、不落盘，下次有新指纹仍会提醒。
3. **纯告知层**：浮窗不改动 pull-priority 排队逻辑，同步行为与 0.4.72 一致。

### 0.4.72 后台状态缓存改为高级开关、默认禁用

1. **新增高级开关 `notices.backgroundStatusCache`**（bool/默认关闭/随同步）：开启后面板未打开时也定时把过期的状态快照刷新到 localStorage，冷启动首帧不再因快照为空而闪骨架。
2. **默认零请求**：开关值镜像到 localStorage，插件加载时只读镜像决定是否挂定时器——默认不装定时器、不发任何请求、不触碰服务端 3 秒 status 缓存（修复审查发现的「默认关闭仍每 60s 请求并清缓存」缺陷）。
3. **动态装卸**：在高级开关面板保存/加载后即时装卸定时器，无需重启；任何失败静默处理。

同步功能与 0.4.71 一致。

### 0.4.71 配置同步面板展示对齐主界面

1. **工作区会话名称跟随主界面**：后端改读 `session_projcache` 里主界面正在显示的会话标题，并采用「最后一条标题生效」（用户重命名终于优先于旧的 provider 标题），不再固定按 provider/fallback 优先级取旧标题。
2. **版本回退更新说明悬停看全文**：过长的说明改为独立 fixed 浮层展示，鼠标悬停即可查看全文并滚动，修复原生 `title` 气泡在弹窗内显示不全、移入即消失的问题。
3. **工作区会话顺序对齐主界面**：按主界面 recency 规则（`createdAt`/`lastPromptAt` 降序 + pinned 置顶）排序，面板顺序与主界面一致。

纯展示改动，同步功能与 0.4.70 一致。

### 0.4.69 首屏加载提速

1. **砍掉挂载时的第二次 status 请求**：面板打开时 `useSync()` 已经拉过一次 status（带 5 秒短缓存 + localStorage 快照），紧跟其后的自动检查原本会再发一次 status。现在首调检查只把较新的 `drift` 字段补进已有快照，不整体覆盖 `data.auto`，保留 `lastResult`/`checking` 等字段避免状态行误判；刷新按钮与 2 分钟定时检查仍走强制刷新路径，覆盖外部 git 改动。
2. **status 进程级缓存 + 并发去重**：相同仓库配置（repoPath/profileName/dshHome/appRoot 四字段）的状态结果在 3 秒 TTL 内复用，并发请求共享同一个 in-flight Promise；前端强制刷新走 `?force=1` 绕过缓存。所有写请求（POST）响应结束时统一失效缓存，杜绝写后读到旧快照。
3. **云端探测完全后台化**：本地仓库未就位时探测云端是否有内容，原来会阻塞面板最多 2.5 秒。现在缓存未命中立即返回 unknown，探测在后台进行，完成后回推一次刷新清掉 status 缓存，下次读取即新鲜值（无 SSE 通道，最迟由 2 分钟定时检查兜底）。
4. **待推送扫描指纹增量缓存**：本机待推送扫描对未变更文件按 `mtime + size` 复用上次内容指纹，跳过昂贵的重复文件读取；扫描被预算或上限截断时采用 fail-safe，待推送数至少报 1 并标记 `maybe/timeout`，面板偏向显示「待推送」，遵循多报不漏报。

纯性能与展示改进，功能与 0.4.68 一致。

### 0.4.68 版本回退说明改为云端实时拉取 GitHub Releases

0.4.68 版本回退说明改为云端实时拉取 GitHub Releases：此前回退列表每个版本只显示「历史版本」占位，更新说明硬编码在 client.js 字典里，每发一个新版都要手动补一条、旧客户端永远看不到新说明。现在回退列表拉 GitHub Releases 的 body，自动概括成中英双语随版本返回（6 小时缓存 + gh-proxy 反代兜底 + 15 秒超时 + 单条失败回退本地字典）；英文概括若为占位符则回退本地字典。同时合并线上 0.4.67 的 capture.ps1 / dsh-sync-common.ps1 路径占位符正则修复（本地此前落后一版）。其余功能与 0.4.67 一致。

### 0.4.67 修复路径占位符归一化正则吞掉 JSON 转义反斜杠

修复 `capture.ps1` / `dsh-sync-common.ps1` 里 `{{DSH_HOME}}`、`{{APP_ROOT}}` 等路径占位符归一化正则的一个缺陷：旧正则的字符类没有排除反斜杠，遇到 mnemon trajectories 中「路径以转义引号结尾」（如 `...pnpm.cjs\"`）这类合法 JSON 时，会把转义反斜杠连同结尾引号一起吞进捕获组，再把反斜杠替换成正斜杠，产出裸引号导致 `JSON.parse` 失败。文件随后被落地自检 `Test-JsonFileParseable` 拦下，面板表现为「本机缺少 N 个文件 / 内容核对不一致」且反复拉取始终拉不下来。新正则用否定前瞻保护引号前的转义反斜杠，路径归一后 JSON 结构保持合法。其余功能与 0.4.66 一致。

### 0.4.66 「同步冲突」卡：分支分叉一键处理

「同步冲突」卡原来对「本地与云端分支分叉、无法快进」只显示一段手工 git 命令说明，现在改成三个按钮，点选后直接处理：

1. **查看分叉 git log**（只读）：跑 `git log --oneline --graph --decorate --all -20` 展示最近提交图，先看清两边各有哪些提交再决定。
2. **保留本机提交（rebase → 推送）**：`fetch origin --prune` → `rebase origin/<branch>` → `push origin <branch>`。rebase 出现冲突时自动 `git rebase --abort`，不 reset、不清冲突清单，本机状态不变，可改用其它方式处理。
3. **丢弃本机提交（reset → 拉取）**：`fetch origin --prune` → `git reset --hard origin/<branch>`，破坏性操作，有二次确认，明确不可撤销。

执行前会把 HEAD 与 `.git` 关键引用（HEAD / config / packed-refs / refs/heads/<branch>）备份到 `<DshHome>\backups\divergence-<时间戳>`，并写 `head-before.txt` 便于手动回滚。任一策略成功后清掉 `sync-conflicts.json`，前端自动排队一次「立即拉取」，不用再手动点。两个改写策略都在 `POST /config-sync/auto` 上做同源校验；`body.repo` 可指定仓库，默认取体检出的仓库路径。注意：执行时工作区需干净，若有未提交改动 git 可能拒绝，依赖上面的备份。

### 0.4.65 快照提示浮层化

1. **快照提示改为视口浮层**：0.4.64 的「正在获取实时状态…（下方为上次缓存）」原本是一行内联提示，会占页面布局空间、把下方内容顶下去。现在改成 `position: fixed` 的视口浮层（顶部居中），脱离文档流、不占空间，页面滚动时位置保持不变。
2. **显示缓存数据时间**：提示文案改为「正在获取实时状态…（下方为 HH:MM:SS 的缓存数据）」，时间取自快照写入 localStorage 的时刻（本地 24 小时制）。实时结果到位后浮层自动消失；没有快照时间时回退到原文案，不显示空白。

### 0.4.64 面板加载提速

1. **首帧 localStorage 快照秒显**：上次 status 结果（10 分钟内）写入 localStorage，打开配置同步页先显示最近一份完整数据，不再停在骨架页等待后端；后台拉到实时结果后立即覆盖。快照带时间戳，超过 10 分钟自动弃用，避免陈旧数据误导；隐私模式或存储配额满时静默跳过，不影响面板。
2. **时效性字段仍以实时为准**：徽标、待办、自动同步队列等会变的字段一律取后台实时结果，且这些动作本身走独立的 `/config-sync/auto` 接口，不受快照影响。没有快照时，加载行为与旧版完全一致（空白 → 实时）。
3. **后端 git 只读命令并发**：`inspect()` 里 remote / status / log / branch / ahead-behind 这 5 条无依赖的 git 命令由串行 `await` 改成 `Promise.all` 并发，首帧 status 从累计 0.8~1.5 秒压到最慢一条命令的耗时。git 失败的兜底语义不变（返回 null）。

### 0.4.63 徽标误报、推送失败后清史、同步大小显示、面板提速

1. **修复推送后徽标仍误报「有会话修改未推送」**：待推送扫描原来对镜像文件（twin）跳过了「指纹与基线一致」的豁免，而 DSH 宿主会重写会话 projcache / session-index **以及镜像文件**的时间戳；字节没变时因没走指纹比对被误判为待推送，需要二次推送才显示一致。现在无论是否镜像文件，只要当前指纹与上次同步基线一致就豁免，一次推送即显示一致。
2. **清理 git 历史：高级开关默认开，推送失败后才清史**：新增高级开关 `safety.cleanupGitHistoryOnPushFailure`（默认开、随同步）。日常先正常推送保证速度；仅当配额超限 / 文件超限 / pre-receive 拒收 / 历史大文件导致推送失败时，才自动 `checkout --orphan` 快照 → 清历史 → `gc --aggressive` → force push 重试。网络失败与远端领先（non-fast-forward）不触发。
3. **「同步内容」卡显示各项大小与顶部总量**：每组每项、卡片顶部都显示体积；改用 robocopy 原生 `/BYTES` 统计拿到完整体积（不再是 `199MB+` 截断），并套用同步排除规则，只显示实际会同步的体积；同时修正会话记录与工作区资料体积交叉重复的问题。
4. **面板加载提速**：工作区范围检测、问题反馈（GitHub API）改为浏览器空闲后再拉，status 增加 5 秒短缓存去重，首屏不再被同步阻塞卡住。
5. **发行包瘦身（方案A）**：去掉 `runtime\tools\` 下 4 个与 `tools\` 重复的 mjs 与 `.bak` 垃圾，tgz 更小，运行时零影响。

### 0.4.62 补齐 #4 的真根因：建链不读内容，可读性探测必须前置

0.4.61 给 #4 加的「单文件降级」其实进不去：`New-Item -ItemType HardLink` 只建目录项、**不打开文件数据**，被 `FileShare.None` 独占的文件（正在写的日志、正在下载的 `.part`、SQLite 的 `-wal` / `-shm`）建链照样成功，所以 `catch` 分支永远不触发，等 `tar` 去读内容才报 `Couldn't open ...: Permission denied`，整个包 `exit=1`，整槽退回逐文件同步——现象与 0.4.61 之前一样。

1. **可读性探测前置**（`runtime\dsh-bundle.ps1`）：新增 `Test-BundleFileReadable`，用 `[IO.File]::Open(..., Read, ReadWrite)` 真开一个只读句柄；`New-BundlePackages` 在**建链之前**先探测，读不到就 `skipped++` 并记一条 `skipped` 通知，跳过该文件继续打包其余文件。
2. **整组全占用不打空包**：`$staged -eq 0` 时记一条 `skipped` 通知后 `continue`，交回逐文件同步。空包会被 manifest 记成「已同步」，下次 pull 解出空目录，数据直接丢。
3. **`Files` 只计真正入包数**：包记录里 `Files` 原来写的是分组候选数（被跳过的也计入），pull 侧按 `Files` 判完整性会误判；现在改成 `Files = [int]$staged`，并新增 `Skipped` 字段。
4. **`selftest` 锁定顺序**：新增断言要求 `Test-BundleFileReadable $it.Full` 的位置在 `New-Item -ItemType HardLink` 之前，并覆盖 `if ($staged -eq 0)` 与 `Files = [int]$staged`。
5. **指纹计算同样要躲开这把锁**：`Get-BundleNormalizedHash` 里 `Get-FileHash` 与 `ReadAllBytes` 在 `FileShare.None` 下会往错误流写「文件正由另一进程使用」，`EAP=Stop` 时就是终止错误。现在先探测可读性，读不到返回固定哨兵 `unreadable`，既不产生噪声，又保证「锁住 → 解锁」必然改变指纹。

实测：`node --check` index/client/selftest 三项 OK；runtime 全部 ps1 的 BOM 与注释起始符、`Parser::ParseFile` 全为 0 错误；`selftest` 全绿（含 2 条新增断言）；`clientcheck` 全绿；隔离复现 7+10 条断言全过 —— 被独占的文件现在被跳过而非打死整包，全占用分组不产出空包，`Sync-BundleSlot` 全占用时返回 `$null` 交回逐文件同步。

### 0.4.61 修复四个 GitHub issue

1. **#4 分包 tar 把整次 push 打死**（`runtime\dsh-bundle.ps1`）：Windows 的 `tar.exe` 只要处理带盘符的路径就必然往 stderr 写一行 `tar.exe: Removing leading drive letter from member names`。脚本开头是 `$ErrorActionPreference='Stop'`，旧写法 `& $tar -czf $pkg . 2>&1 | Out-Null` 会把这一行提升成 `RemoteException` 终止错误，于是「tar 明明成功」的地方整次 push 崩掉，还留下半截 `.tgz`（下次被当成可用旧包复用，解出损坏内容）。现在 tar 调用段临时把 EAP 放回 `Continue`、自己收集 stderr、成败一律看 `$LASTEXITCODE`；失败时先删半截包再抛错。`Expand-BundlePackage` 里的 `tar -tf` / `tar -xzf` 与 `apply.ps1` 的两处 tar 调用同样处理。硬链接/复制被独占锁挡住时改为单文件降级：写一条 `skipped` 通知并跳过，不再打死整包。
2. **#5 插件数据默认排除漏了 cache 与历史快照目录**：`cache` 是插件槽名，槽根那一层不参与相对路径匹配，只能靠 `skipDirs` 挡，已加入默认；`snapshots` / `rewind-snapshots` / `*-snapshots` / `checkpoints` / `versions` / `backups` 加入默认 `exclude`。`dsh-sync-common.ps1` 与 `index.js` 两处默认值同步改。
3. **#6 必需组不允许排除单项**：必需组语义收窄为「整组不能关」。`profile` 仍整组 + 单项全锁；`workspace` / `conversations` 允许排除单个工作区，且被排除的工作区**仍写进** `workspace-registry.json`、仍合并会话归属，只是不抓/不铺目录内容。改动覆盖三层：`dsh-sync-common.ps1` 的 `Test-SyncItemEnabled`、`index.js` 的 `scopeItemLocked` 与 `handleScope` 落盘、`client.js` 的单项复选框按 `item.excludable` 判定。
4. **#7 云端徽标把「有更新」显示成「检查失败」**：`drift`（云端领先/落后）以前复用 `kind:'error'`，徽标变红底「检查失败」。现在 `drift` 有独立配色与「有更新」文案；`error` 只在 `lastCheckError` 非空时给出，不再把上一轮残留错误当成本轮失败。

实测：`node --check` index/client/selftest 三项语法 OK；runtime 全部 ps1 的 BOM 与解析复验通过；`selftest` 新增 7 条断言（issue #4/#5/#6/#7 各覆盖）全绿；`clientcheck` 全绿；隔离复现确认旧写法抛 `RemoteException :: tar.exe: Removing leading drive letter from member names`、新写法 `exit=0` 且 stderr 只入数组。

### 0.4.60 修复推送完成后徽标误报「会话有修改未推送」

推送完成后，会话日志文件本身的 mtime 会变化（宿主重写时间戳或写入 tool/call/step/start 等宿主事件），旧判据按文件 mtime 判断是否有未推送改动，因此即使刚刚成功推送，配置同步徽标仍误报「有修改未推送」。本版从两处根治：

1. **会话文件改用语义指纹**：新增 `sessionSubstantiveFingerprint`，只统计 `user` / `message` 等真实消息事件的内容，忽略 `tool` / `call` / `step` / `start` 等宿主事件。宿主重写时间戳、补写工具/步骤事件都不再改变语义指纹，判定「会话是否有实质修改」不再依赖 mtime。
2. **同步状态记录快照时刻**：同步状态里记录 `capturedAt`，与 `capture` 采集快照时刻对齐，使「快照之后是否有新改动」的判定窗口与采集本身一致，避免窗口错位造成的误报。

实测：`node --check` index/client/selftest/clientcheck 四项语法 OK；`selftest`（含新增断言）与 `clientcheck` 全绿；runtime 全部 ps1 的 BOM 与注释起始符复验通过。

### 0.4.59 「加载失败修复 / 会话重复与工作区健康」收进右上角扳手弹窗（本次更新）

「同步后加载失败修复」（`RepairDepsCard`）与「会话重复与工作区健康」（`SessionHealthCard`）是两张低频但操作较重的修复卡（诊断依赖、探测会话管理接口、检测/隔离重复会话副本），此前平铺在「概览」区，把首屏拉长。本版把它们合并收进页头右上角工具栏的**扳手图标**（位于「高级开关」齿轮与「插件更新」下载图标之间）。

1. **扳手入口 + 弹窗承载**：点扳手打开「修复与健康」弹窗，复用现有 `cs-tb-modal` 样式（与本机路径、高级开关、插件更新弹窗一致），两张卡纵向排列；卡片内的诊断/检测/一键修复/备份隔离按钮、后端路由（`/config-sync/repair-deps`、`/config-sync/session-health`）、输出区与二次确认框全部保持不变。
2. **按需挂载、不占首屏**：弹窗仅在打开时挂载两张卡，未打开不发诊断/检测请求；点遮罩或右上角 × 关闭。概览区不再平铺这两张卡，首屏只保留指标、分包卡与待办。
3. **纯前端整理，零行为变更**：本次只改 `client.js`（新增 `tbSvg.wrench`、`showRepair` 状态、`repairModal` 与工具栏按钮），无新增开关、无 `runtime`/脚本改动，`docs/TOGGLES.md` 不变；两卡组件与 `h(...)` 挂载保留，`clientcheck` 新增扳手入口与弹窗挂载契约。

实测：`node --check client.js` 语法 OK，`npm run verify`（selftest 全量 + clientcheck）全绿。弹窗复用既有样式，真机视觉以面板实际渲染为准；若更希望扳手点开为下拉菜单（两项分别开弹窗）或弹窗内 Tab 切换，可在此基础上快速调整。

### 0.4.58 跨机同步后「技能进化」原文件缺失黄条自动降级（本次更新）

故障机 PC-202506211140 拉取 0.4.57 后，技能管理 → 进化页选中 `dsh-config-sync-plugin-release` 卡时出现黄色提示「原技能文件已删除、移动或无法读取。请恢复文件，或在新位置打开技能并重新生成草案。」。根因不是技能正文没同步（项目级技能正文已随 `mnemon` 目录采集到仓库并还原），而是 **mnemon 进化台账 `mnemon\skills\ledger.json` 里的项目级更新建议（`skillKey=project-dsh:*`）写死了源机绝对路径**（如 `G:\DeepSeekHarness\...\SKILL.md`、`origin.workspace=G:\DeepSeekHarness\...`）；目标机 AppRoot 是 `D:\DeepSeekHarness`，dsh-mnemon 后端 `original()` 会按 `origin.workspace` 加载技能 catalog 并要求 `resolve(c.path)===resolve(origin.path)` 精确匹配，盘符/工作区不同即判定 `missing`，前端据此显示 skillGone 黄条。用户级建议（`user-dsh:*`，两机同为 `C:\Users\<用户>\.dsh\skills`）与新建建议（create，不依赖原文件）不受影响。

本版在 apply 还原 mnemon 台账后新增确定性适配（开关 `mnemon.crossMachineEvolution`，默认开、随同步）：

1. **自动降级悬空的项目级进化建议**：对 `status=pending`、`action=update`、`skillKey=project-*` 且 `origin.path` 在本机确实不存在的建议，置为 `dismissed`（完整记录与证据保留、可逆），并把关联的 `ready` 草案置为 `discarded`（与 mnemon 插件自身「忽略」建议的联动一致），使其从「待处理」列表消失、不再显示原文件缺失黄条。改动前把原台账备份到 `<DshHome>\backups\mnemon-cross-machine-<时间戳>\skills\ledger.json`。
2. **只处理确定悬空的建议，不误伤**：`origin.path` 在本机存在（盘符/工作区一致、技能已就位）的建议保持 pending；`user-dsh:*` 默认不动（路径两机一致、通常可移植，需要时可加 `--include-user`）；`create`、已采纳/已忽略的建议不动；脚本幂等，重复 apply 不会重复降级或重复备份。
3. **离线手动工具** `tools/adapt-mnemon-evolution.mjs`：默认 dry-run（只报告将降级的建议与将丢弃的草案，不写文件、不备份）；`--apply` 执行降级并备份；`--ledger=<path>` 或 `--mnemon-dir=<mnemon目录>` 指定台账，`--dsh-home=<DshHome>` 指定备份根，`--include-user` 同时处理用户级建议，`--no-drafts` 不联动草案，`--out=<result.json>` 把结果落文件（apply 内部即用此通道，规避 Electron stdout 抓取）。退出码 0 成功（含 dry-run/无候选）、2 参数或 JSON/IO 错误。

**如何恢复 / 重新采纳**：降级只改台账状态、不删除任何技能或证据。若日后在本机把技能恢复到 `origin.path`（或在源机重新采纳并重新同步台账），可把对应建议的 `status` 从 `dismissed` 改回 `pending`；也可用备份 `backups\mnemon-cross-machine-<时间戳>\skills\ledger.json` 整体还原。若希望关闭自动降级，在面板「高级开关」里关闭 `mnemon.crossMachineEvolution`（随同步，两机一致），关闭后回到旧行为（悬空建议保留并显示黄条）。

**顺带补齐 0.4.57 开关的运行时默认值/跨机白名单漂移**：`mnemon.validateJson`、`sessions.autoHideCapture`、`sessions.smArchiveAlign` 此前已在 `toggles-schema.json` 声明默认值与 `sync=true`，但 `runtime/dsh-sync-common.ps1` 的 `$SyncToggleDefaults` 与 `$SyncToggleSyncIds` 漏接，导致无人值守 apply 时 `Test-SyncToggle` 回退 `$false`、且不随 settings 跨机导出；本版一并补入（validateJson/autoHideCapture 默认开、smArchiveAlign 默认关，均随同步），并在 selftest 增加 schema↔defaults 一致性回归断言。

实测：三个 runtime ps1 AST 解析 OK、`node --check` 工具与 index/client 语法 OK、`npm run verify`（selftest 全量 + clientcheck）全绿，其中新增 0.4.58 夹具 38 项（源码契约 9 项 + 运行时 dry-run/apply/备份/草案联动/不误伤/幂等/坏 JSON/缺参/include-user/--out 29 项）。

### 0.4.57 记忆台账 JSON 防扩散 + 后台会话隐藏跨机回传 + session-manager 归档通道对齐（本次更新）

故障机 PC-202506211140 在 2026-12-05 10:13 拉取后暴露两个症状：①技能管理页红条 `Skills Source file is unreadable: ...\mnemon\skills\ledger.json: Expected ',' or '}' ...`（台账 JSON 在技能正文的 PowerShell 字符串里含未转义引号/反斜杠被写坏，又经 capture 入库、apply 覆盖跨机扩散，技能页停在加载中）；②同步后左侧增强工作区树（由 dsh-session-manager 0.7.10 渲染）仍显示本应隐藏的历史会话。本版从「采集/还原校验、隐藏状态回传、第三方归档通道对齐」三层根治：

1. **mnemon 记忆台账 JSON 采集/还原校验（`mnemon.validateJson`，默认开，随同步）**：capture 采集 `mnemon\**\*.json` 前先解析，损坏文件只告警并写 `invalid-json` 同步通知、**不入库**（仓库保留上一合法版，避免坏文件跨机扩散）；apply 还原前校验仓库 JSON，损坏则**不覆盖本机合法台账**（本机也缺失/损坏时先备份到 `backups\mnemon-bad-repo-<时间戳>\` 再跳过），两端都不再把坏 JSON 当正常文件镜像。新增离线修复工具 `tools/repair-mnemon-ledger.mjs`（默认 dry-run；`--apply` 备份后隔离/修复，`--restore-last-valid` 从 git 历史与 `~/.dsh/backups` 递归找回最后一个可解析版本，跨卷 rename 失败自动回退复制+删除，退出码 0/1/2）。
2. **后台会话隐藏状态推送回传（`sessions.autoHideCapture`，默认开，随同步）**：capture 的工作区清单 manifest 此前只回传工作区登记，不回传 `global.archivedSessionIds`，导致 A 机在 DSH 原生通道隐藏的后台会话（`mnemon-*`、纯 uuid 等非 `session-` 前缀）到 B 机丢失。本版推送时把各工作区 `sessionIds` 中的非 `session-` 前缀会话与本机 `global.archivedSessionIds` 取并集、去重排序写入仓库 manifest，apply 端沿用既有「仓库为准」合并，跨机隐藏一致；只写仓库 manifest，不改源机 live 状态。
3. **session-manager 工作区归档通道对齐**：`settings\workspace-archives.json`（对应 `dsh-session-manager\workspace-archives.v1.json`）采集/还原前增加 JSON 校验，损坏不入库、不覆盖本机并备份留证，避免坏 archives 让 session-manager 启动抛 `workspace-archives-corrupt`。新增 `sessions.smArchiveAlign`（默认**关**，随同步）：显式开启后 apply 把每个工作区下的后台会话聚合写入 session-manager 归档文件（`archived:true` + `sessionIds`），让增强侧边栏按其归档通道整区隐藏。**注意粒度**：session-manager 的工作区归档语义是「整个工作区从增强侧边栏消失」（可在其面板恢复），比 DSH 原生会话级隐藏粗，故默认关闭；普通会话级隐藏仍由 `global.archivedSessionIds` 负责。

**如实说明第三方插件边界**：dsh-session-manager 0.7.10 的增强侧边栏在 `filter=all` 时不直接按 DSH 原生 `global.archivedSessionIds` 过滤，0.4.57 通过 archives 文件通道同步/校验与可选对齐保证一致性，但无法替第三方插件改变其默认筛选；若希望增强侧边栏默认只看活跃会话，可在 session-manager 面板切到「活跃」筛选，或在其升级到 0.7.13 后单独验证（本版不绑定升级）。

同步语义：mnemon 台账与 archives 仅在采集/还原两侧加「坏文件不扩散」防护，正常文件同步行为不变；autoHide 只回传隐藏清单、不删除会话；smArchiveAlign 默认关、开启后也只写可恢复的归档记录。实测：三个 runtime ps1 语法解析 OK、`node --check` 工具与 index/client 语法 OK、selftest 全绿（含端到端 capture→apply 与 0.4.56 重复会话 19 项夹具）。

### 0.4.56 会话 ID 跨目录重复检测/备份隔离 + 采集去重（本次更新）

故障机 PC-202506211140 左下角「工作区/会话为空」、插件市场一直「正在加载插件目录」、dsh-session-manager 启用失败，根因是**同一个 session id 同时存在于多个工作区目录（segment）**：工作区路径迁移（旧 `D:\Backup\Documents\...` 与新 `C:\Users\...`）遗留的旧副本与新副本并存，DSH 的 dsh-workspace 启动扫描到重复 session 后整表 failed、workspaceRegistry 缺失，依赖它的 dsh-session-manager 等插件全部 pending，`/session-manager/api/workspaces` 返回 404 空 body（前端即 Unexpected end of JSON input）。0.4.55 已覆盖「工作区路径重复」与会话 cwd/seq 护栏，但缺「同 sid 跨 segment 物理重复」的检测与预防。本版补齐：

1. **只读检测 + 面板一键备份隔离（存量修复，默认不自动移动）**：新增 `tools/repair-session-duplicates.mjs`（dry-run / `--plan` / `--apply`），按「工作区注册表归属 + 首帧 cwd 匹配 + segment 编码」给每个重复 sid 评权威副本，无法判定的孤儿组标 ambiguous 跳过；`--apply` 只把非权威副本**移动**到 `~\.dsh\backups\session-dup-<时间戳>\`（同盘 rename，失败回退复制+删除，写 RESTORE-README，可回滚、不删除），幂等。面板概览新增「会话重复与工作区健康」卡（`/config-sync/session-health`，GET 只读 / POST `{fix:true}` 备份隔离），展示重复组、权威与将隔离副本，二次确认后执行并提示完全退出重启。
2. **拉取落地只读告警（apply 侧）**：`sessions.duplicateDetect`（默认**开**，随同步）——pull/还原会话后自动跑 dry-run，发现重复写 `session-dup-check.json` 与同步 landing 提示（只告警、不移动）；`sessions.autoRepairDuplicates`（默认**关**，随同步）——显式开启后 apply/post-exit 才在 DSH 退出状态下自动备份隔离（默认保守，避免运行中文件占用与误移动）。
3. **推送采集按 sid 去重（capture 侧，写入侧预防）**：`sessions.captureDedup`（默认**开**，随同步）——capture 前先取 `--plan` 权威表，镜像会话文件时同一 sid 只从权威 segment 采集，避免把跨目录多份副本推到仓库、再在另一台机还原出重复；取不到计划时降级为旧行为全量采集，不阻断推送。
4. **还原保守钩子（可选）**：`sessions.applyCanonicalOnly`（默认**关**，随同步）——开启后 pull 还原跳过无法映射到本机注册工作区的孤儿 segment（仅拦 `--ws-<id>--` 失配与旧盘符路径式目录，`--im-forward-confirm--` 等特殊透传名放行）；默认关以保持旧行为、避免误伤有意透传目录。

同步语义：conversations 仍跨机同步，仅在采集/落地两侧按权威去重与告警；存量重复默认人工确认后备份隔离，不自动删数据、不阻断重启。实测：node --check、selftest（新增 19 项 repair 夹具：检测/权威评分/ambiguous/plan/apply 备份/幂等，含端到端 capture→apply）、clientcheck（新增会话健康卡断言）全绿。

### 0.4.55 pull 落地核对提速 + 第三方插件 API 运行时探测（本次更新）

故障机 PC-202506211140 拉取在「自检」后卡住约 10 分钟：定位为落地内容核对 `Invoke-PullContentVerify` 对 63115 个文件双端全量 SHA256（其中 workspace/DSH破甲 槽位约 4.9 万文件、49046 条噪音 diff），且循环无进度输出。本版两项提速 + 一项自助诊断：

1. **大目录降级 + 进度 + size 预检（pull 提速）**：新增 `landing.contentVerifyMaxFiles`（默认 20000，0=不限，随同步）——单个核对区/工作区槽位文件数超阈值时本轮只核「文件是否落地」、不逐文件哈希；新增 `landing.contentVerifyWorkspace`（默认**关**，随同步）——工作区槽位（常含脚本、构建产物与 DSH 运行时改写文件，跨机换行符/本机改动会造成大量假 diff）默认只做缺失 + 总量计数，需要字节级对账时在高级开关打开；全量哈希区先比文件长度，长度不同直接判异、省掉双端哈希；核对循环每 500 个文件打印一行进度与耗时，不再像卡死。降级区与耗时写入 `pull-landing-check.json` 的 `verify.degraded`。
2. **面板内第三方插件 API 只读探测（空响应自助定位）**：「同步后加载失败修复」卡新增「探测会话管理接口」按钮，在 DSH 面板浏览器上下文同源请求 `/session-manager/api/annotations`、`/workspaces`（命令行无凭证打不通，面板内可以），按 HTTP 状态与响应体区分 **正常 / 未授权(401/403) / 路由缺失(404，插件 host 未加载) / 空响应(200 空 body，即 Unexpected end of JSON input 同源) / 服务错误(5xx) / 断连或协议未代理**，并给出对应处置（完全退出 DSH 含托盘重启、插件页禁用再启用 dsh-session-manager、必要时升级第三方插件）。只读，不修改任何插件。
3. **跨机一致性复核**：两机 app 均为 0.2.2-rc.5、dsh-session-manager 均 0.7.10、config-sync 均 0.4.54、23 依赖/28 bundle 完全一致，排除「版本漂移」；本版把 pull 后插件运行时健康的可见性补到面板，配合 0.4.54 的依赖层修复卡形成「依赖 → 路由 → 运行时」三层诊断。

同步语义零改动（contentVerify/countCompare 默认仍开，仅工作区哈希默认策略与大目录阈值变化，均可在高级开关调回）。实测：node --check、selftest（含端到端 capture→apply）、clientcheck 全绿。

### 0.4.54 跨机同步后「会话标记/工作区加载失败：Unexpected end of JSON input」修复（本次更新）

故障机 PC-202506211140 同步后前端报「会话标记加载失败 / 工作区加载失败：Unexpected end of JSON input」。排查确认磁盘 JSON 全部合法、DSH 重启后本地服务正常，根因是同步/重装窗口期插件 host 与前端 API 空响应（`response.json()` 解析空 body）。插件侧三处加固：

1. **capture 自动对齐 lockfile（源头）**：capture.ps1 复制 `pnpm-lock.yaml` 前先比对 `profile/package.json` 与 lock 中的裸版本依赖（重点 dsh-config-sync-plugin）；不一致时用内置 pnpm `install --lockfile-only` 刷新并复检，失败给出明确告警。此前插件经市场/自更新升到新版后 package.json 变了、lock 仍钉旧版（实测主力机 package.json=0.4.53、lock=0.4.50），另一台 `--frozen-lockfile` 必挂（ERR_PNPM_OUTDATED_LOCKFILE），只能 `--no-frozen-lockfile` 软兜底；兜底失败即插件 host 不加载、API 返回空 body。
2. **面板一键诊断/修复依赖（兜底）**：新增 `/config-sync/repair-deps` 路由（GET 只读诊断 / POST `{fix:true}` 修复），复用 `tools/repair-profile-deps.mjs`（link 目标缺失、node_modules 缺失、版本脱节、bundle 不可解析；`--fix` 自动改可修 link 并跑 pnpm install）；同步面板新增「同步后加载失败修复」卡，诊断输出与修复结果直接展示，修复后提示完全退出 DSH（含托盘）再启动。
3. **同步前 DSH 退出拦截复核**：sync.ps1 pull 与 restore.ps1 在 DSH 运行且未 `-Force` 时均 Die 拦截（0.4.53 已含），避免运行时覆盖 profile/node_modules 造成半更新；本次复核确认两条路径均在。

同步语义零改动。实测：node --check（index.js/client.js）、capture.ps1 解析与 UTF-8 BOM、selftest、clientcheck 全绿。

### 0.4.53 restore 校验上限 + 骨架自检 + dsh-bundle 刷新（本次更新）

0.4.53 三项防静默故障增强：
1. **restore 校验上限**：还原写后逐文件 SHA256 新增 `restore.verifyMaxFiles`（默认 5000，0=不限）。skills/presets 目录文件多时防止收尾卡住；超上限按清单顺序采样核验前 N 个，其余跳过并在统计标明 verified/skipped——发现问题的能力保留，时间可控。
2. **骨架自检**：apply.ps1 / capture.ps1 点源 dsh-bundle.ps1 前先 `Select-String` 探 `Expand-BundlePartition`，缺失从插件 runtime 副本 `Copy-Item` 覆盖仓库骨架；runtime 也没有才报错并给明确修复路径（根因：0.4.40 加 dsh-bundle.ps1 但骨架清单没跟上，另一台机 reset 后 apply 调 Expand-BundlePartition 直接炸，真实故障 2026-12-04 PC-202506211140）。
3. **推送前骨架刷新**：sync.ps1 在 capture 后、git add 前把 7 个执行体（含 dsh-bundle.ps1）按 SHA256 对齐到插件版本，Ok `已把仓库骨架对齐到插件版本：{N} 个执行体`。

同步语义零改动。实测：node --check 四件、selftest（含端到端 capture→apply）、clientcheck 全绿。

### 0.4.52 配额溢出修复（本次更新）

0.4.52 配额溢出修复：会话日志护栏备份落点从配置同步仓库内改到本机 DshHome 外（backups\session-log-guard），与 apply.ps1 对齐。此前 capture.ps1 把 zstd 会话日志备份写进仓库 conversations\_session-log-guard-backup，只增不减，实测累积 573MB 撑爆 Gitee 1GB 配额、后续 push 全被拒。修复后备份不再进入同步仓库，配合 .gitignore 防复发。纯 bug 修复，同步语义不变。

### 0.4.51 连接器账号凭据跨机同步（本次更新）

新增「连接器账号」同步组：白名单同步 `~/.dsh/.trae-auth*.json` 与 `workbuddy-vault/<region>/<accountId>.json`，随 `profile/cordis.patch.yml` 一起到目标机后，Trae / WorkBuddy 账号与模型可直接复用。凭据文件含明文令牌，只写入用户自己的私有配置同步仓库；设备 salt、心跳、桌面 App 原始 auth 目录、Trae storage.json 与各缓存一律排除。还原后需重启/重载 DSH 生效。实测：node --check 四项、selftest（含端到端 capture→apply）、clientcheck 全绿。

### 0.4.50 分包卡片信息降噪（本次更新）

分包卡片进一步降噪：「已分包候选」没有内容时整块不渲染（不再显示「仓库里暂无可分包候选」占位），有内容才显示分区标题与列表；「已决定」空内容时同样整块不渲染，有内容时默认收起，只显示标题 + 计数 + 展开箭头，点标题行展开明细、再点收起。纯前端展示优化，分包/同步语义零改动。

### 0.4.49 分包卡片优化 + 主动探测开关（本次更新）

分包卡片样式重做：分区眉标（已分包候选 / 本机探测结果 / 已决定）+ 圆点 + 圆角行 + 徽标，信息层级更清晰。「已分包候选」也加「走分包 / 不走分包」按钮，可直接决策并自动刷新；已决定的槽（命中 include/exclude）不再出现在该列表。主动探测新增高级开关 `bundle.probeEnabled`（**默认关闭**，避免误触遍历本机磁盘），需要时到高级开关打开。纯交互/样式增强，同步语义零改动。
### 0.4.48 分包决策与高级开关联动（本次更新）

主动探测结果里每个候选新增「走分包 / 不走分包」按钮：点击即把槽名写入高级开关的 `bundle.includeSlots` / `bundle.excludeSlots`（打开高级开关就能看到，且随同步到另一台机器）。已决定的槽不再出现在自动探测候选中，而是单独列在「已决定」区，可一键撤销。纯交互增强，分包/同步语义零改动。
### 0.4.47 分包卡片增加主动探测按钮（本次更新）

静态大目录分包卡片新增「主动探测」按钮：点击后扫描本机三分区源目录（workspace / plugin-data / extra），列出所有符合分包条件、但可能尚未分包的槽名（含分区徽标、文件数、判定理由、本机路径）。判定口径与实际分包逻辑一致（结构特征 / 文件数阈值 / 强制分包白名单 / 排除黑名单）。此前卡片只展示仓库侧已分包的候选（带缓存），看不到本机可分包但未分包的目录。纯功能增强，同步语义零改动。
### 0.4.46 静态大目录分包泛化到所有同步分区（本次更新）

此前 bundle 只对仓库 `workspace\<槽名>\` 已存在的目录有效，`plugin-data`（插件数据）与 `extra`（额外路径）里的大目录即使被强制分包也不生效。本次让所有同步大目录都能走分包：manifest key 加分区前缀（workspace 沿用纯名向后兼容，plugin-data/extra 用 `分区:槽名`，三分区同名槽互不覆盖）；`includeSlots`/`excludeSlots` 支持裸槽名与 `分区:槽名` 两种写法、排除优先于强制；capture 的 plugin-data/extra 两段接入 bundle 快路径（指纹基于本机源目录、打包基于仓库侧归一化目录，autoRelease 后不写回再删空转）；apply 的 plugin-data/extra 还原优先从 bundle 解包；面板候选扫描从只看 workspace 泛化到三分区。同步语义零改动。实测：selftest 全绿（含端到端 capture→apply）、clientcheck 全绿、三个端到端运行时探针通过。
### 0.4.45 bundle 重打包字符串格式化崩溃修复（本次更新）

修复推送时 `tar.exe: Can't convert a path to a wchar_t string` 导致整轮 push 失败：工作区含中文文件名时，旧版 bundle 打包用 `tar -T <清单文件>`，Windows tar.exe 按系统 locale 解码 UTF-8 清单失败。改为在 stage 里硬链接好当前分片的文件后直接 `tar -czf <pkg> .` 打整个目录，彻底绕开清单编码问题；解包侧配套跳过 `./` 首条目。DSH破甲 这类中文名工作区不再中断推送。纯 bug 修复，同步语义零改动。
### 0.4.35 面板顶部重设计（本次更新）

页头右上角新增一体化工具栏（本机路径 / 重新检测 / 高级开关 / 插件更新图标 + 自动拉取/推送开关 + 拉取/推送按钮）；「自动化与插件更新」收进工具栏与弹窗；插件更新按钮按有无更新等五种状态区分；版本回退改为打开即展示的版本卡片网格（带各版说明、按窗口大小首次加载、加载更多每次 4 条）。纯界面改动，同步功能零改动。
### 0.4.36 更新说明排版（本次更新）

「检查更新」里的版本说明改为独立区块，按 `##` 小标题 / `1)` 列表 / 段落分行显示，不再挤成一行。纯界面改动，同步功能零改动。
### 0.4.37 弹窗化改造（本次更新）

本机路径改为弹窗展示（页头工具栏文件夹图标进入），不再占页面分区与跳转 tab；本机路径与插件更新两个弹窗内去掉卡片边框/底色/阴影等效果。纯界面改动，同步功能零改动。
### 0.4.38 跨版本更新说明（本次更新）

插件更新说明会列出从当前版本到目标版本之间跨越的每个版本及其发布说明（此前只显示目标版本一条）。纯展示改动，同步功能零改动。
### 0.4.39 页头工具栏三行布局（本次更新）

页头工具栏改成纵向三块：图标按钮一行、自动同步开关一行、拉取/推送按钮一行；整体高度压缩到 92px，不再超出左边标题行。纯 UI 布局改动，同步功能零改动。
### 0.4.40 静态大目录分包（本次更新）

长期不变的超多小文件目录改走本地缓存索引 + 内容寻址分包：日常推送只比一次目录指纹，命中缓存 0 次深哈希，5 万文件推送从分钟级降到秒级。高级开关新增 bundle 分类（含强制分包/排除目录），默认双写不删文件。纯提速，同步语义零改动。
### 0.4.41 会话隐藏状态跨机一致（本次更新）

修复拉取后两台机器会话隐藏状态不一致：隐藏/取消隐藏现在都能完整传播。隐藏状态改为以仓库为准，仅保留本机独有会话的隐藏；会话内容零改动。
### 0.4.42 配置面板状态加载提速（本次更新）

进入配置同步页面不再等待几秒：状态接口的候选扫描改为读缓存索引 + 5 分钟结果缓存，冷启动 2058ms→113ms（18×），热缓存 0ms。纯性能优化，同步语义零改动。

详细测试数据见对应版本的 Release Notes。
