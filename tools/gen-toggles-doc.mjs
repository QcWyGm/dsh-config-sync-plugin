/**
 * 从 toggles-schema.json 生成 docs/TOGGLES.md 与 docs/TOGGLES.en.md。
 *
 *   node tools/gen-toggles-doc.mjs
 *
 * 为什么用生成而不是手写：77 项 × 说明 + 后果，手抄必然和 schema 漂移。
 * schema 改了就跑一次，文档里每一项的标签、说明、后果、默认值、是否随同步全部跟着变。
 * 手写的部分只有每类前面的「这一组为什么重要」和文档头尾的导读，都在本文件里。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const schema = JSON.parse(readFileSync(join(root, 'toggles-schema.json'), 'utf8'))

const CAT_INTRO = {
  compare: {
    zh: '决定「本机文件到底算不算变了」。这里关错，改动就永远进不了仓库 —— 这是漏同步的第一大来源，**不要动**。',
    en: 'Decides whether a local file counts as changed. Turn the wrong one off and edits never reach the repo — the number one source of missed syncs. Leave these alone.',
  },
  mirror: {
    zh: '「本机没有的，仓库里也删掉」。**这是唯一会销毁云端副本的一组**，其中原有 7 项默认全关；新增的 4 项 mnemon 子目录开关默认全开，保证跨机不缺内容。这 4 项来自 `plugin-toggle-registry.json` 的声明（面板上标「来自插件声明」），以后新插件可按同样方式声明自己的子开关，无需改 ps1。要两台机器完全一致时，原有 7 项先保持关闭：先确认内容都推上去了，再考虑逐个打开。',
    en: 'Delete the repo copy when it no longer exists locally. **The only group that destroys cloud copies**: the original seven are off by default, while four new mnemon subfolder toggles are on by default so no content is missing across machines. Those four come from declarations in `plugin-toggle-registry.json` (marked "plugin-declared" in the panel); future plugins can declare their own sub-toggles the same way, without changing the ps1 code. Keep the original seven off until you have confirmed everything is pushed, then enable one at a time.',
  },
  limits: {
    zh: '枚举深度、文件条数、报告条数。0.4.27 之前超限是静默的：文件没进仓库，面板也不说。现在每一条超限都会写一条「被规则跳过」提示，但**文件仍然进不来** —— 所以条数够不够要自己看提示。',
    en: 'Depth, file counts, report sizes. Before 0.4.27 overflow was silent: files never reached the repo and the panel said nothing. Every overflow now writes a skipped notice, but **the files still do not sync** — watch the notices.',
  },
  restore: {
    zh: '「还原备份」能不能真把同步前的配置写回去。0.4.27 实测：一份 680 个文件的快照只还原了 21 个（3.1%），且零内容校验。这里的默认值全部是「尽量还原 + 写完逐个校验」。',
    en: 'Whether Restore really writes the pre-sync config back. Measured on 0.4.27: a 680-file snapshot restored 21 files (3.1%) with zero verification. Defaults here are "restore everything" plus per-file verification.',
  },
  landing: {
    zh: '拉取写完之后，核对「仓库里的」和「本机落地的」是不是真的一样。0.4.27 只验 7 条结构，一个字节都不验 —— 文件少了一半也照样报成功。',
    en: 'After a pull, check that what landed locally really matches the repo. 0.4.27 verified 7 structural rules and not a single byte — losing half the files still reported success.',
  },
  sessions: {
    zh: '同一 session id 跨多个工作区目录（segment）重复，会让 DSH 工作区服务启动失败、会话管理插件不加载，面板表现为 Unexpected end of JSON input、左下角工作区/会话为空。这一组控制拉取落地检测、推送采集去重与还原写入策略；存量重复的备份隔离默认在面板手动执行（移动到 backups、可回滚），不自动删除数据。',
    en: 'The same session id across multiple workspace segments fails DSH\'s workspace service and leaves the panel empty with "Unexpected end of JSON input". These switches control pull landing detection, push capture dedup and restore write strategy; isolating existing duplicates defaults to a manual, reversible panel action (move to backups), never automatic deletion.',
  },
  notices: {
    zh: '哪些问题会被记下来、会不会显示出来。0.4.27 的 skipped 一类从来没有人发射，一行摘要还漏了 landing —— 所以「有东西没同步」这件事根本不会出现在窗口里。',
    en: 'Which problems get recorded and shown. Nothing ever emitted the skipped kind in 0.4.27 and the one-line summary dropped landing — so "something did not sync" never surfaced.',
  },
  safety: {
    zh: '越权检查、冲突备份、大文件指纹、待推送扫描。这几项决定「同步会不会自作主张」，以及面板上的「待推送」数字准不准。',
    en: 'Overrides, conflict backups, big-file fingerprints, pending scans. These decide how much the sync decides on its own, and whether the pending count on the panel is honest.',
  },
  selftest: {
    zh: '`tools/selftest.mjs` 到底验什么。0.4.27 的 1936 行 / 404 条断言里，执行 `.ps1` 的次数是 0 —— 全是 grep 源码。',
    en: 'What `tools/selftest.mjs` actually verifies. Across 1936 lines and 404 assertions in 0.4.27, the .ps1 files ran zero times — every check greps the source.',
  },
  restart: {
    zh: '同步动作写盘、推送、落地之后，要不要把 DSH 客户端重新启动起来。0.4.87 起先由「同步后重启总开关」`restart.master` 统一决定，再由下面每个场景开关独立微调，全部随同步。**总开关和其余场景默认都开，只有「自动推送后重启」是关的** —— 自动推送常发生在用户退出 DSH 的过程中，重启会把刚关掉的窗口又拉起来。旧版藏在 `settings.json` 里的 `autoRestart` 没有面板 UI、也不跨机同步，历史机器上 `autoRestart=false` 会静默否决所有场景开关，造成「拉取完成却不重启」；0.4.87 改用 `restart.master` 取代它，默认开且两机一致。',
    en: 'Whether DSH should be relaunched after a sync action finishes writing / pushing / landing. Since 0.4.87 a master switch `restart.master` decides globally, then each scenario switch below fine-tunes it; all synced. **The master switch and every scenario are on by default except "restart after automatic push"** — auto-push usually runs while the user is exiting DSH, so restarting would resurrect a window they just closed. The old `autoRestart` hidden in `settings.json` had no panel UI and no sync, so an old `autoRestart=false` silently overrode every scenario switch, causing "synced but no restart"; 0.4.87 replaces it with `restart.master`, on by default and identical on both machines.',
  },
  exclude: {
    zh: '哪些路径/文件不进同步仓库。0.4.94 起原先散落在 `.gitignore` 与 `config-sync-extra.json` 里的排除规则统一收编成这里的高级开关：仓库额外排除路径会在每次推送前写进本机 `.git/info/exclude`（不随仓库同步，避免两机改 .gitignore 冲突），插件数据排除通配与一级目录跳过直接影响抓取；`exclude.conversationsFiles` 关闭会让会话逐文件副本与 bundle 包双写，Gitee 1GB 配额压力翻倍。bundle 包本身已恢复入库（`.gitignore` 用 `!workspace/bundles/bundle-*.tgz` 放行）。',
    en: 'Which paths/files stay out of the sync repo. Since 0.4.94 the exclusions once scattered across `.gitignore` and `config-sync-extra.json` are consolidated into these advanced switches: extra repo paths are written to the local `.git/info/exclude` before each push (not synced, so two machines never fight over .gitignore), while plugin-data patterns and top-level skip dirs affect capture directly; turning off `exclude.conversationsFiles` double-writes per-file conversation copies plus bundles and doubles Gitee 1 GB quota pressure. Bundle packages are tracked in the repo again (`.gitignore` allows `!workspace/bundles/bundle-*.tgz`).',
  },
}

const fmtDefault = (t, en) => {
  if (t.type === 'list') return en ? `${t.default.length} entries` : `${t.default.length} 项`
  if (t.type === 'bool') return t.default ? (en ? 'on' : '开') : (en ? 'off' : '关')
  return String(t.default)
}
const fmtRange = (t) => (t.type === 'number' ? `${t.min}–${t.max}` : '—')

function build(en) {
  const L = en
    ? {
      title: 'Advanced toggles',
      lead: [
        'Every behaviour switch of dsh-config-sync in one place: 11 groups, 77 toggles.',
        '',
        '**The definition source is [`toggles-schema.json`](../toggles-schema.json)** — this document is generated from it (`node tools/gen-toggles-doc.mjs`), and so is the panel section. Change the schema, regenerate, and both stay in step.',
        '',
        'Values live in `~/.dsh/config-sync-toggles.json`, and only entries that differ from the default are written there.',
        'Items marked **synced** are exported to `<repo>/settings/config-sync-toggles.json` on push and merged back on pull, so both machines end up with the same policy. Items marked **local only** are this machine\'s own decisions and never travel.',
        '',
        '## Plugin-declared toggles (0.4.31)',
        '',
        'Toggle ids are not hard-coded to one plugin any more. [`plugin-toggle-registry.json`](../plugin-toggle-registry.json) declares each plugin\'s `dataDirToken` and its `partitions`; each partition names a `toggleId` defined here in `toggles-schema.json` plus `match` patterns for the files it owns. The runtime reads the registry, so a new plugin needs only a registry entry plus a schema toggle — the ps1 scripts stay untouched. Toggles sourced this way are marked **plugin-declared** in the panel.',
        '',
        '```json',
        '{ "version": 1, "plugins": [{ "id": "new-plugin", "dataDirToken": "{{APP_ROOT}}/new-plugin", "group": "new-plugin",',
        '  "partitions": [{ "toggleId": "mirror.newPluginData", "match": ["data/**", "state/**"] }] }] }',
        '```',
        '',
        'If a plugin writes data to `<DshHome>\\<plugin>\\`, it is collected automatically; use `dataDirToken` only for other locations.',
      ],
      howto: [
        '## How to change them',
        '',
        '1. Open the panel → click **Toggles** at the top right of the header (fixed there, visible while scrolling) → the dialog opens.',
        '2. Change what you need. Each row shows the label, a one-line description and a ⚠ consequence line.',
        '3. **Save** writes `config-sync-toggles.json`; synced items are also written into the repo immediately, so the other machine picks them up on its next pull.',
        '4. **Cancel** discards the draft. **Reset to defaults** restores the factory values — and the factory values are exactly the ones that keep both machines identical. Either way you still have to click Save.',
        '',
        'Changes take effect on the next capture / apply / restore. Nothing needs a restart, and nothing runs synchronously in the panel.',
      ],
      tableHead: '| Toggle | Type | Default | Range | Travels |',
      tableSep: '|---|---|---|---|---|',
      descLabel: 'What it does',
      riskLabel: '⚠ Risk (what happens if you set it the other way)',
      wiredLabel: 'Wired in',
      recipeTitle: '## Recipe: "both machines must be identical, nothing may be lost"',
      recipe: [
        'These are the settings that actually decide content loss. Everything else is ergonomics.',
        '',
        '| Setting | Value | Why |',
        '|---|---|---|',
        '| `compare.deepVerify` | **on** | Hash every file. Off means a same-size file with an older mtime is treated as unchanged and never reaches the repo. |',
        '| `compare.fastPath` | **off** | The size+mtime shortcut. On accepts missed syncs. |',
        '| `compare.binaryRawHash` | **on** | Otherwise `.zstd` session logs get decoded as text and two different files hash identically. |',
        '| `mirror.*` (original 7) | **off** | Every one of them deletes the cloud copy. A file that grew past 100MB or hit an ignore rule looks "deleted locally" and the repo copy is wiped. |',
        '| `mirror.mnemonRuntime` / `mirror.mnemonDocuments` / `mirror.mnemonSkills` / `mirror.mnemonMarket` | **on** | Keep every mnemon subfolder pushed; off means that folder never reaches the repo and the other machine ends up without it. |',
        '| `limits.truncationNotice` | **on** | So an enumeration cap shows up as a skipped notice instead of silence. |',
        '| `landing.contentVerify` | **on** | Per-file hash compare after a pull. Without it, content loss at landing time is invisible. |',
        '| `landing.countCompare` | **on** | Per-category file counts. Without it, losing half a folder looks fine. |',
        '| `landing.blockOnFail` | **on** *(optional)* | Fails the pull instead of only warning. Choose this when parity matters more than a half-landed DSH. |',
        '| `restore.verifyAfterWrite` | **on** | Hashes every restored file against the snapshot. |',
        '| `safety.fingerprintFull` | **on** | Whole-file fingerprints for big files; otherwise a middle-segment edit looks unchanged. |',
        '| `safety.localPendingFullScan` | **on** (the default) | Drops the 1500 ms / 20000-file budget so the pending count cannot under-report. |',
        '| `notices.emitSkipped` + `notices.summaryIncludeLanding` | **on** | Otherwise skipped work and landing failures never appear. |',
      ],
      syncTitle: '## How a toggle travels',
      syncBody: [
        '```',
        'machine A                                   repo                                  machine B',
        '────────────                                ────                                  ─────────',
        'panel Save                                                                         ',
        '  → ~/.dsh/config-sync-toggles.json                                                ',
        '  → (synced items only)  ────────────────→  settings/config-sync-toggles.json      ',
        '                                              │                                    ',
        '                                     git push │                        git pull    ',
        '                                              ▼                                    ',
        '                                                          apply.ps1 → Import-SyncTogglesFromRepo',
        '                                                                     → ~/.dsh/config-sync-toggles.json',
        '                                                                     → local-only items untouched',
        '```',
        '',
        '- The repo file holds **all 65 synced values** (not a diff): a diff merged onto another machine\'s defaults computes the wrong result.',
        '- On import only the 65 synced ids are merged; the 12 local-only ids keep whatever this machine had.',
        '- A repo file that is missing or corrupt is ignored — the machine keeps its own values.',
      ],
      foot: [
        '## Regenerating',
        '',
        '```',
        'node tools/gen-toggles-doc.mjs',
        '```',
        '',
        'It rewrites `docs/TOGGLES.md` and `docs/TOGGLES.en.md` from `toggles-schema.json`. Hand-written prose lives in the generator (`CAT_INTRO` and the recipe table), so edit there, not here.',
      ],
    }
    : {
      title: '高级开关',
      lead: [
        'dsh-config-sync 的全部行为开关：11 类，77 项。',
        '',
        '**唯一定义源是 [`toggles-schema.json`](../toggles-schema.json)** —— 本文档由它生成（`node tools/gen-toggles-doc.mjs`），面板那一节也由它生成。改 schema、重新生成，两边就不会漂。',
        '',
        '生效值存在 `~/.dsh/config-sync-toggles.json`，只写与默认不同的项。',
        '标 **随同步** 的项在推送时导出到 `<仓库>/settings/config-sync-toggles.json`，拉取时合并回本机，两台机器最后拿到同一套策略。标 **仅本机** 的项是本机自己的决定，不跨机。',
        '',
        '## 通用插件开关机制（0.4.31）',
        '',
        '开关 id 不再只为某一个插件写死。[`plugin-toggle-registry.json`](../plugin-toggle-registry.json) 声明每个插件的 `dataDirToken` 与 `partitions`；每个 partition 给出一个 `toggleId`（在本文档的 `toggles-schema.json` 里定义）和它覆盖文件的 `match` 模式。runtime 读这份声明，所以新插件只要加一条 registry 声明 + 一个 schema toggle，无需改 ps1；这类开关在面板上标「来自插件声明」。',
        '',
        '```json',
        '{ "version": 1, "plugins": [{ "id": "new-plugin", "dataDirToken": "{{APP_ROOT}}/new-plugin", "group": "new-plugin",',
        '  "partitions": [{ "toggleId": "mirror.newPluginData", "match": ["data/**", "state/**"] }] }] }',
        '```',
        '',
        '插件数据写在 `<DshHome>\\<插件名>\\` 会自动纳入；只有写在别处时才需要 `dataDirToken`。',
      ],
      howto: [
        '## 怎么改',
        '',
        '1. 打开面板 → 点页头右上角 **高级开关**（固定在那里，滚动时始终可见）→ 弹出弹窗。',
        '2. 改需要改的。每行有标签、一行说明和 ⚠ 后果行。',
        '3. **保存** 写 `config-sync-toggles.json`；随同步的项同时立刻写进仓库，另一台机器下次拉取就拿到。',
        '4. **取消** 丢弃草稿。**恢复默认** 填回出厂值 —— 出厂默认值本身就是「两台机器完全一致」该取的取值。两者都还要点保存才生效。',
        '',
        '改动在下次 capture / apply / restore 时生效。不用重启，面板里也不会有同步阻塞动作。',
      ],
      tableHead: '| 开关 | 类型 | 默认 | 范围 | 是否随同步 |',
      tableSep: '|---|---|---|---|---|',
      descLabel: '作用',
      riskLabel: '⚠ 风险（反着设会怎样）',
      wiredLabel: '生效位置',
      recipeTitle: '## 配方：「两台机器必须完全一致，不允许丢内容」',
      recipe: [
        '下面这些是真正决定「会不会丢内容」的项，其余是体验项。',
        '',
        '| 开关 | 取值 | 为什么 |',
        '|---|---|---|',
        '| `compare.deepVerify` | **开** | 每个文件都算哈希。关掉后同大小 + 旧 mtime 的文件被判「未变」，永远进不了仓库。 |',
        '| `compare.fastPath` | **关** | size+mtime 快筛。打开即接受漏同步。 |',
        '| `compare.binaryRawHash` | **开** | 否则 `.zstd` 会话日志被当文本解码，两个不同文件哈希相同。 |',
        '| `mirror.*`（原有 7 项） | **关** | 每一项都会删云端副本。文件涨过 100MB 或命中忽略规则时「看起来本机删了」，仓库那份就被清掉。 |',
        '| `mirror.mnemonRuntime` / `mirror.mnemonDocuments` / `mirror.mnemonSkills` / `mirror.mnemonMarket` | **开** | 让四个 mnemon 子目录都推送；关闭后对应目录不进仓库，另一台机器拉取后缺这部分内容。 |',
        '| `limits.truncationNotice` | **开** | 枚举到上限时至少留一条 skipped 提示，而不是静默。 |',
        '| `landing.contentVerify` | **开** | 拉取后逐文件比哈希。没有它，落地阶段丢内容完全不可见。 |',
        '| `landing.countCompare` | **开** | 按区比文件数。没有它，一个目录少一半文件看不出来。 |',
        '| `landing.blockOnFail` | **开**（可选） | 校验不过直接让拉取失败，而不只是警告。宁可拉取失败也不要半落地时选它。 |',
        '| `restore.verifyAfterWrite` | **开** | 每个还原的文件都与快照比 SHA256。 |',
        '| `safety.fingerprintFull` | **开** | 大文件整份算指纹；否则中间段改动被判「没变」。 |',
        '| `safety.localPendingFullScan` | **开**（这就是默认值） | 去掉 1500ms / 20000 文件预算，待推送数不再少报。 |',
        '| `notices.emitSkipped` + `notices.summaryIncludeLanding` | **开** | 否则被跳过的活和落地失败永远不显示。 |',
      ],
      syncTitle: '## 开关怎么跨机',
      syncBody: [
        '```',
        'A 机                                        仓库                                  B 机',
        '────────────                                ────                                  ─────────',
        '面板 保存                                                                          ',
        '  → ~/.dsh/config-sync-toggles.json                                                ',
        '  →（只同步 sync 项）    ────────────────→  settings/config-sync-toggles.json      ',
        '                                              │                                    ',
        '                                     git push │                        git pull    ',
        '                                              ▼                                    ',
        '                                                          apply.ps1 → Import-SyncTogglesFromRepo',
        '                                                                     → ~/.dsh/config-sync-toggles.json',
        '                                                                     → 仅本机项原样保留',
        '```',
        '',
        '- 仓库那份写的是 **65 个同步项的全量值**（不是差量）：差量叠到另一台机器的默认值上会算错。',
        '- 导入时只合并这 65 个 id；12 个仅本机 id 保持本机原值。',
        '- 仓库文件缺失或损坏时直接忽略，本机保持自己的值。',
      ],
      foot: [
        '## 重新生成',
        '',
        '```',
        'node tools/gen-toggles-doc.mjs',
        '```',
        '',
        '会用 `toggles-schema.json` 重写 `docs/TOGGLES.md` 与 `docs/TOGGLES.en.md`。手写的导读文字在生成器里（`CAT_INTRO` 与配方表），改那里，不要改这两个文件。',
      ],
    }

  const parts = []
  parts.push(`# ${L.title}`, '')
  parts.push(...L.lead, '')
  parts.push(...L.howto, '')

  for (const cat of schema.categories) {
    const intro = CAT_INTRO[cat.id]
    parts.push(`## ${cat.id} · ${en ? cat.titleEn : cat.titleZh}`, '')
    // 有手写导读就用手写的（面向文档读者，讲「为什么重要」）；没有就退回 schema 里的面板说明
    parts.push(intro ? (en ? intro.en : intro.zh) : (en ? cat.descEn : cat.descZh), '')
    parts.push('')
    parts.push(L.tableHead, L.tableSep)
    for (const t of cat.toggles) {
      parts.push(`| \`${t.id}\` | ${t.type} | ${fmtDefault(t, en)} | ${fmtRange(t)} | ${t.sync ? (en ? '**synced**' : '**随同步**') : (en ? 'local only' : '仅本机')} |`)
    }
    parts.push('')
    for (const t of cat.toggles) {
      parts.push(`### \`${t.id}\` — ${en ? t.labelEn : t.labelZh}`, '')
      parts.push(`- **${L.descLabel}**：${en ? t.descEn : t.descZh}`)
      const risk = en ? t.riskEn : t.riskZh
      if (risk) parts.push(`- **${L.riskLabel}**：${risk}`)
      if (t.wired) parts.push(`- **${L.wiredLabel}**：\`${t.wired}\``)
      parts.push('')
    }
  }

  parts.push(L.recipeTitle, '')
  parts.push(...L.recipe, '')
  parts.push(L.syncTitle, '')
  parts.push(...L.syncBody, '')
  parts.push(...L.foot, '')
  return parts.join('\n')
}

writeFileSync(join(root, 'docs', 'TOGGLES.md'), build(false), 'utf8')
writeFileSync(join(root, 'docs', 'TOGGLES.en.md'), build(true), 'utf8')
const n = schema.categories.reduce((a, c) => a + c.toggles.length, 0)
const synced = schema.categories.reduce((a, c) => a + c.toggles.filter((t) => t.sync !== false).length, 0)
console.log(`docs/TOGGLES.md + docs/TOGGLES.en.md 已生成：${schema.categories.length} 类 ${n} 项（${synced} 项随同步 / ${n - synced} 项仅本机）`)
