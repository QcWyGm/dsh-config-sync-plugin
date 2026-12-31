/**
 * dsh-config-sync — 宿主半身（Host half）
 *
 * 职责边界（重要）
 * ----------------
 * DSH 运行期间直接跑 push/pull 不安全：capture 要读正在被应用持有的 cordis.patch.yml，
 * apply 写完之后会被退出时的进程回写覆盖。所以同步动作统一走「排队 → 退出后执行」：
 *   1. 只读体检：两端版本契约、仓库领先/落后、待提交文件、bundle 能否在本机解析；
 *   2. 立即推送/拉取/还原：点按钮经 /config-sync/auto 排进 watcher，DSH 退出后由
 *      post-exit.ps1 真实执行，完成后自动重启；不再生成需要手动双击的 .cmd 脚本。
 *
 * 约束
 * ----
 * - apply() 不抛异常：抛了会让 loader 那条 fiber 失败，启动期报 "Failed to load plugins"。
 * - 只 inject 一定存在的服务（webServer），否则 fiber 会一直 PENDING 拖住整棵插件树。
 * - 零第三方依赖：只用 node:* 内建（第三方插件不能 import @deepseek-ai/*，它们在 app.asar 里）。
 */
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
import { createRequire } from 'node:module'
import { TextDecoder } from 'node:util'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
// 0.3.76：会话投影缓存守卫（agent-busy 自动清缓存，让缓存按日志重建）
import { runGuard, clearSessionCaches, appendGuardLog } from './runtime/tools/session-cache-guard.mjs'
// 0.3.76：工作区显示状态（三态 + 会话独立隐藏），自包含读写 DSH 两个权威文件
import { readView } from './runtime/tools/workspace-view.mjs'
// 0.3.82：实时通道。拿不到 workspaceRegistry 时，这两个函数内部自动退回上面的文件写法。
import { setWorkspaceStateLive, setSessionStateLive } from './runtime/tools/workspace-view.mjs'
// 0.5.6-test.2：会话目录自动归位 + 会话头 cwd 自动修正（数据根换位置后会话「消失」的根治）
import { alignSessions } from './runtime/tools/session-align.mjs'

const pluginRequire = createRequire(import.meta.url)

const PACKAGE_ID = 'dsh-config-sync-plugin'
const ROUTE_STATUS = '/config-sync/status'
const ROUTE_SETTINGS = '/config-sync/settings'
const ROUTE_UPDATE = '/config-sync/update'
const ROUTE_SCOPE = '/config-sync/scope'
const ROUTE_CONFLICT = '/config-sync/conflict'
// 0.3.30：跨机路径确认（每台机器把自己的根目录报给插件一次）与问题反馈（落仓库 feedback\ 再推 GitHub）
const ROUTE_ROOTS = '/config-sync/roots'
const ROUTE_FEEDBACK = '/config-sync/feedback'
// 0.3.76：会话投影缓存守卫（GET 只读扫描 / POST scan|sweep|clear|busy）
const ROUTE_CACHE_GUARD = '/config-sync/cache-guard'
// 0.3.76：工作区显示状态（GET 读 / POST workspace 三态 | session 独立隐藏）
const ROUTE_WORKSPACE_VIEW = '/config-sync/workspace-view'
// 0.5.02：工作区存储（GET inspect 体检 / POST migrate 迁移 | setpolicy 默认工作区策略 | setcompat 兼容开关）
// 后端是 runtime\workspace-storage.ps1，stdout 只吐一行 JSON，这里解析后原样回给面板。
const ROUTE_WORKSPACE_STORAGE = '/config-sync/workspace-storage'
// 0.5.6-test.2：会话目录自动归位（GET 只读体检 / POST plan 干跑 | run 真改）
// 后端是 runtime\tools\session-align.mjs，开机自动跑一次，这里给面板手动触发与查看结果。
const ROUTE_SESSION_ALIGN = '/config-sync/session-align'
// 0.3.96：页面卸载信标（pagehide/beforeunload 的 navigator.sendBeacon）。
// 不依赖 Electron 的 closed 事件——插件跑在 host 子进程里拿不到 app，且 browser-window-created 在插件 apply 时早就错过了。
const ROUTE_AUTO_EXIT = '/config-sync/auto-exit'
// [local] DSH 更新中抑制自动同步：前端 subscribe updates.phase==='installing' 时写标志。
// 更新会自动关闭 DSH，此刻排 pull/push watcher 会在更新重启后跑出半截同步状态。
const ROUTE_UPDATE_GUARD = '/config-sync/update-guard'
const DSH_UPDATING_TTL_MS = 20 * 60 * 1000
// 0.4.47：静态大目录分包主动探测（GET，前端按钮触发）。扫描本机三分区源目录，
// 按 bundle 判定口径列出「符合条件、可分包」的槽名，不吃 status 的 5 分钟缓存。
const ROUTE_BUNDLE_PROBE = '/config-sync/bundle-probe'
// 0.4.54：profile 依赖层诊断/修复（跨机同步后 API 空响应兜底），GET 只读 / POST {fix:true} 修复
const ROUTE_REPAIR_DEPS = '/config-sync/repair-deps'
// 0.4.56：会话 ID 跨 project segment 重复检测/备份隔离（GET 只读 dry-run；POST {fix:true} 备份隔离非权威副本）
const ROUTE_SESSION_HEALTH = '/config-sync/session-health'
const SETTINGS_NAME = 'dsh-config-sync.json'
// 0.4.100：配额满自动建新仓续推。Gitee REST base 可覆盖，便于离线实测：
//   环境变量 GITEE_API_BASE 优先 → settings.giteeApiBase 兜底 → 官方 v5 默认。
//   建仓 / 列仓库 / 删仓三类请求统一走 giteeApiBaseOf() 得到的 base。
const GITEE_API_BASE_DEFAULT = 'https://gitee.com/api/v5'
const POINTER_NAME = 'config-sync-pointer.json'
const QUOTA_MARKER_NAME = 'config-sync-quota.json'
// git push stderr 里 Gitee 配额拒绝的特征（大小写不敏感）
const QUOTA_RE = /(repo(sitory)?\s*size|exceeds?\s+(the\s+)?quota|quota\s+(exceeded|limit)|仓库容量|容量上限|total repository size)/i
const ROUTE_CREATE_REPO = '/config-sync/create-repo'
const ROUTE_REMOTE_STATUS = '/config-sync/remote-status'
// 0.4.101：建仓后自动清理最老仓（预览 / 真删共用一条路由）
const ROUTE_CLEANUP_REPOS = '/config-sync/cleanup-repos'
/** 本插件自己的安装目录（插件根，含 runtime\ 与 index.js）—— 插件备份还原时的目标。 */
const PLUGIN_ROOT = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]+$/, '')

/**
 * 双语：面板是中文还是英文，跟客户端语言走（客户端每个请求都带 accept-language）。
 * t(zh, en) 只在**面向用户**的文案上用；生成的 .cmd 脚本内容、日志一律保持中文。
 */
const langStore = new AsyncLocalStorage()

function pickLang(req) {
  try {
    const raw = String((req && req.headers && (req.headers['accept-language'] || req.headers['Accept-Language'])) || '').toLowerCase()
    if (!raw) return 'zh'
    return raw.includes('zh') ? 'zh' : 'en'
  } catch { return 'zh' }
}

function t(zh, en) {
  return langStore.getStore() === 'en' ? en : zh
}

// ---- 插件自身的版本与更新源 ----
// 插件目录就是 index.js 所在目录（apply 会把它部署成 <AppRoot>\dsh-config-sync-plugin-<ver>\）。
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
// pluginRoot()/pluginVersion() 是历史调用点保留的同义包装，统一回到这一份定义，避免三处口径漂移。
function pluginRoot() { return PLUGIN_DIR }
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
    return String(pkg.version || '')
  } catch { return '' }
})()
// 0.4.103：本地 package.json 的 prerelease=true 表示该版本是测试版；面板顶部据此显示醒目徽章。
const pluginPrerelease = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
    return pkg.prerelease === true
  } catch { return false }
})()
// version.json 放在公开插件仓库根：{ version, notes, releasedAt, tgz, sha256 }
// 更新检查只读这一个文件，几百字节，不拉整包。公开仓库不需要令牌。
//
// 为什么不止一个地址：raw.githubusercontent.com 在这类网络上时通时不通（本机实测一次 20 秒超时 code=000、
// 另一次 538ms 正常），而宿主的 fetch 是 Node 内置实现、**不读系统代理**，超时一到就被 AbortController 掐断，
// 面板上只剩一句 "This operation was aborted"。
//
// 候选顺序：两个实时反代（gh-proxy / ghfast，实测 1 秒内拿到最新清单，且能把 tgz 一起拉下来）→ 直连 raw。
// **不要**用 jsDelivr 兜清单：它对 `@main` 这类分支别名有明显缓存（实测发版后仍返回上一版清单，purge 接口也没
// 立刻刷新），拿它当清单源会让"有新版本"晚几小时才出现，比读不到更误导人。
// 用户自己在设置里填了清单地址时只用他那一个 —— 不掺镜像，免得"读到的其实不是他指定的源"。
const RAW_MANIFEST_URL = 'https://raw.githubusercontent.com/QcWyGm/dsh-config-sync-plugin/main/version.json'
const UPDATE_MANIFEST_MIRRORS = [
  'https://gh-proxy.com/https://raw.githubusercontent.com/QcWyGm/dsh-config-sync-plugin/main/version.json',
  'https://ghfast.top/https://raw.githubusercontent.com/QcWyGm/dsh-config-sync-plugin/main/version.json',
  RAW_MANIFEST_URL,
]
const UPDATE_MANIFEST_URL = RAW_MANIFEST_URL
// 30 秒：慢链路 10 秒根本不够（raw 通的时候也要几百毫秒到十几秒不等）
const UPDATE_FETCH_TIMEOUT = 30 * 1000
const UPDATE_CHECK_TTL = 30 * 60 * 1000

// 版本回退卡片更新说明：GitHub Releases 实时拉取 + 6 小时进程内缓存。
// 成功才写缓存；网络失败时旧缓存继续可用，绝不因为 GitHub 抖动影响回退列表本身。
const RELEASE_NOTES_CACHE_TTL = 6 * 3600 * 1000
let releaseNotesCache = { at: 0, notes: null, source: '' }

/**
 * 定位客户端根目录（AppRoot）。
 * 首选 config.appRoot；其次由插件自身位置反推（插件被 apply 部署在 <AppRoot>\dsh-config-sync-plugin-<ver>\，
 * 上一级就是 AppRoot，换机不用改配置）；都对不上时按常见安装位置探测。
 * 判据：解包版有 resources\app\package.json，打包版有 resources\app.asar —— 只看目录名会让装错位置的情况蒙混过去，
 * 只认解包版又会让 asar 构建的机器全部落空（那台会把"插件所在目录"当成客户端根）。
 */
function isAppRoot(path) {
  if (!path) return false
  if (isFile(join(path, 'resources', 'app', 'package.json'))) return true
  // 打包版：判据是 resources\app.asar 存在。
  // 注意 Electron 主进程里 statSync('...\\app.asar') 报的是**目录**（asar 被当成一个只读目录挂载），
  // 只写 .isFile() 会让真实客户端里永远认不出客户端根 —— 外面用普通 node 验证却一切正常，极易漏掉。
  const asar = join(path, 'resources', 'app.asar')
  try {
    const st = statSync(asar)
    return st.isFile() || st.isDirectory()
  } catch { return false }
}

/** 宿主自带 bundle 的落点：解包版 resources\app\dsh\node_modules，打包版 resources\app.asar.unpacked\dsh\node_modules。 */
function hostDshNodeModules(appRoot) {
  if (!appRoot) return []
  return [
    join(appRoot, 'resources', 'app', 'dsh', 'node_modules'),
    join(appRoot, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'),
  ]
}

/** 注册表里的 InstallLocation 最权威：客户端被卸载重装到别的盘时，只有它立刻指向新位置。
 *  用 PowerShell 读三条 Uninstall 根（HKLM / WOW6432Node / HKCU），失败就当没读到。 */
let registryAppRootCache = null
let registryAppRootLoaded = false
function readRegistryAppRoot() {
  if (registryAppRootLoaded) return registryAppRootCache
  registryAppRootLoaded = true
  registryAppRootCache = null
  try {
    const script = "$k=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
      "'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
      "'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');" +
      "Get-ItemProperty -Path $k -ErrorAction SilentlyContinue | " +
      "Where-Object { $_.DisplayName -like '*DeepSeek Harness*' -and $_.InstallLocation } | " +
      "Select-Object -First 1 -ExpandProperty InstallLocation"
    const out = execFileSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 8000, encoding: 'utf8' })
    const value = String(out || '').trim().replace(/[\\/]+$/, '')
    if (value && (isFile(join(value, 'resources', 'app.asar')) || isFile(join(value, 'resources', 'app', 'package.json'))) ) {
      registryAppRootCache = value
    }
  } catch { /* 读不到就退回按位置探测 */ }
  return registryAppRootCache
}

function resolveAppRoot(explicit) {
  const candidates = []
  if (explicit) candidates.push(explicit)
  try { candidates.push(dirname(dirname(fileURLToPath(import.meta.url)))) } catch { /* 忽略 */ }
  if (process.env.DSH_APP_ROOT) candidates.push(process.env.DSH_APP_ROOT)
  const fromRegistry = readRegistryAppRoot()
  if (fromRegistry) candidates.push(fromRegistry)
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeekHarness'))
  // 客户端会被卸载重装到别的盘（每台机器不一定同盘），所以把现有盘符都扫一遍；
  // 判据仍是 resources\app.asar / resources\app\package.json，不看目录名。
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    candidates.push(`${letter}:\\DeepSeekHarness`, `${letter}:\\DSH`)
  }
  for (const c of candidates) {
    if (isAppRoot(c)) return c
  }
  // 一个都认不出就返回空，让上层明确报错；绝不把插件自己所在的那一级当成客户端根。
  return ''
}

/**
 * 读客户端 app 版本：解包版直接读 resources\app\package.json；打包版从 app.asar 里取 dsh\package.json。
 * 读不到返回 null（调用方只告警，不阻断）。
 */
function readAppMeta(appRoot) {
  if (!appRoot) return null
  const plain = readJson(join(appRoot, 'resources', 'app', 'package.json'))
  if (plain) return plain
  const asar = join(appRoot, 'resources', 'app.asar')
  // Electron 主进程把 asar 当目录挂载：直接按「目录 + 内部路径」读最省事（外面普通 node 读不到就是 null，不用管）。
  const viaMount = readJson(join(asar, 'dsh', 'package.json'))
  if (viaMount) return viaMount
  if (!isFile(asar)) return null
  try {
    const fd = openSync(asar, 'r')
    try {
      const head = Buffer.alloc(16)
      readSync(fd, head, 0, 16, 0)
      const headerSize = head.readUInt32LE(4)
      const jsonLen = head.readUInt32LE(12)
      if (jsonLen < 2 || jsonLen > 64 * 1024 * 1024) return null
      const json = Buffer.alloc(jsonLen)
      readSync(fd, json, 0, jsonLen, 16)
      const header = JSON.parse(json.toString('utf8'))
      const entry = header?.files?.dsh?.files?.['package.json'] || header?.files?.['package.json']
      if (!entry || entry.size == null || entry.offset == null) return null
      const body = Buffer.alloc(Number(entry.size))
      readSync(fd, body, 0, Number(entry.size), 8 + headerSize + Number(entry.offset))
      return JSON.parse(body.toString('utf8'))
    } finally { closeSync(fd) }
  } catch { return null }
}

/** 读 JSON；失败返回 null，绝不抛。 */
function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function readText(path) {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}

// [local] DSH 更新中抑制自动同步标志。前端 subscribe(updates).phase==='installing' 时写这里，
// 后端两条自动链（周期复查 / 退出钩子）读到此标志就早退，避免更新自动关 DSH 时排 pull/push。
// 用磁盘文件而非内存：pagehide sendBeacon 到达的可能是另一个重启后的插件实例。
// TTL 兜底：更新若中途失败、没走到清除，最多 20 分钟后自动失效，不会永久卡死自动同步。
function updateGuardPathOf(dshHome) { return join(dshHome, 'config-sync-dsh-updating.json') }
function resolveGuardDshHome(config) {
  return config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
}
function isDshUpdating(config) {
  try {
    const j = readJson(updateGuardPathOf(resolveGuardDshHome(config)))
    if (!j || j.installing !== true) return false
    const at = Number(j.at) || 0
    // 时钟倒退/手写坏 at 时必须回落「不在更新中」：显著的未来时间不能让标志永久生效
    // 只留 5 秒 clock-skew 容差（正常写入 age 是小正数）
    const age = Date.now() - at
    if (!at || age > DSH_UPDATING_TTL_MS || age < -5000) return false
    return true
  } catch { return false }
}
function setDshUpdating(config, on) {
  try {
    const file = updateGuardPathOf(resolveGuardDshHome(config))
    if (on) writeFileSync(file, JSON.stringify({ installing: true, at: Date.now() }) + '\n', 'utf8')
    else { try { unlinkSync(file) } catch (e) { if (existsSync(file)) return false } }
    return true
  } catch { return false }
}

/**
 * 本机同步设置（仓库路径 + 远端地址 + SSH 私钥路径）。
 * 只存路径不存密钥内容；文件跟着本机走、不进仓库，所以换机重填一次即可。
 */
function settingsPath(dshHome) {
  return join(dshHome, SETTINGS_NAME)
}

function readSettings(dshHome) {
  const raw = readJson(settingsPath(dshHome)) || {}
  return {
    repoPath: typeof raw.repoPath === 'string' ? raw.repoPath : '',
    remoteUrl: typeof raw.remoteUrl === 'string' ? raw.remoteUrl : '',
    sshKey: typeof raw.sshKey === 'string' ? raw.sshKey : '',
    // 两个自动化开关，默认关：不打开就完全保持原来的手动流程
    autoPull: raw.autoPull === true,
    autoPush: raw.autoPush === true,
    autoRestart: raw.autoRestart !== false,
    // 更新清单地址（留空用内置默认）；换镜像/自建仓库或本地测试时才会填
    updateManifestUrl: typeof raw.updateManifestUrl === 'string' ? raw.updateManifestUrl : '',
    // 仓库是私有库时，读清单/下包都要带只读令牌（Gitee 私人令牌）；留空就按匿名 raw 读
    updateToken: typeof raw.updateToken === 'string' ? raw.updateToken : '',
    // 备份快照放哪：留空 = 默认 <DshHome>\backups（apply.ps1 每次跑之前都往那儿打一份）
    backupRoot: typeof raw.backupRoot === 'string' ? raw.backupRoot : '',
    // 同步完成重启前把 DSH 的「默认工作区」校正到谁：
    // 留空 = 自动找名字/路径是 default-workspace 的工作区；可填工作区路径或 ID；填 off 关闭。
    defaultWorkspace: typeof raw.defaultWorkspace === 'string' ? raw.defaultWorkspace : '',
    // 0.3.76：会话投影缓存守卫，默认开。关掉后既不定时扫描，也不理会客户端的 agent-busy 上报。
    cacheGuard: raw.cacheGuard !== false,
    // 0.5.6-test.2：会话目录自动归位（数据根/工作区换位置后会话消失的根治），默认开。
    // 关掉后只在面板手动点「立即归位」时才动文件。
    sessionSelfHeal: raw.sessionSelfHeal !== false,
    // 0.4.100：配额满自动建新仓续推（默认关）。token 只存本机、不进同步仓库；
    // 新仓命名 <repoNamePrefix>-N，N 从已有仓库的最大序号递增。
    autoCreateRepoOnQuota: raw.autoCreateRepoOnQuota === true,
    giteeCreateToken: typeof raw.giteeCreateToken === 'string' ? raw.giteeCreateToken : '',
    repoNamePrefix: typeof raw.repoNamePrefix === 'string' && raw.repoNamePrefix.trim() ? raw.repoNamePrefix.trim() : 'config',
    // Gitee REST base 覆盖（离线实测可填 http://127.0.0.1:PORT/api/v5）；环境变量 GITEE_API_BASE 优先级更高。
    giteeApiBase: typeof raw.giteeApiBase === 'string' ? raw.giteeApiBase : '',
    // 0.4.101：建仓成功后自动清理旧仓（默认关）；保留最近 N 个，非法/缺省 clamp 到 >=1（默认 2）。
    autoCleanupOldRepos: raw.autoCleanupOldRepos === true,
    keepRepoCount: Number.isFinite(Number(raw.keepRepoCount)) ? Math.max(1, Math.floor(Number(raw.keepRepoCount))) : 2,
  }
}

/** 备份根：设置里填了就用填的，否则用默认 <DshHome>\backups。 */
function backupRootOf(dshHome, settings) {
  const custom = settings && typeof settings.backupRoot === 'string' ? settings.backupRoot.trim() : ''
  return custom || join(dshHome, 'backups')
}

function writeSettings(dshHome, s) {
  const payload = JSON.stringify({
    repoPath: s.repoPath || '',
    remoteUrl: s.remoteUrl || '',
    sshKey: s.sshKey || '',
    autoPull: s.autoPull === true,
    autoPush: s.autoPush === true,
    autoRestart: s.autoRestart !== false,
    updateManifestUrl: s.updateManifestUrl || '',
    updateToken: s.updateToken || '',
    backupRoot: s.backupRoot || '',
    defaultWorkspace: s.defaultWorkspace || '',
    cacheGuard: s.cacheGuard !== false,
    autoCreateRepoOnQuota: s.autoCreateRepoOnQuota === true,
    giteeCreateToken: s.giteeCreateToken || '',
    repoNamePrefix: s.repoNamePrefix || 'config',
    giteeApiBase: s.giteeApiBase || '',
    autoCleanupOldRepos: s.autoCleanupOldRepos === true,
    keepRepoCount: Number.isFinite(Number(s.keepRepoCount)) ? Math.max(1, Math.floor(Number(s.keepRepoCount))) : 2,
  }, null, 2) + '\n'
  writeFileSync(settingsPath(dshHome), payload, 'utf8')
}

/** 没配过时给一个能用的默认私钥：优先 gitee 那把，其次通用 id_ed25519。 */
function defaultSshKey() {
  const dir = join(homedir(), '.ssh')
  for (const name of ['id_ed25519_gitee', 'id_ed25519', 'id_rsa']) {
    const p = join(dir, name)
    if (isFile(p)) return p
  }
  return ''
}

/** ssh.exe 与私钥：生成脚本时用它们拼 GIT_SSH_COMMAND，免依赖 .ssh\config。
 *  GIT_SSH_COMMAND 的第一个词必须是可执行程序；Windows 上 Git 有两种安装位（系统级 / 用户级），
 *  只查 %ProgramFiles% 会让用户级安装的机器拼出「-i …」这种非法命令（git 交给 sh 后报 invalid option）。
 */
function sshExeCandidates() {
  const list = []
  const add = (p) => { if (p) list.push(p) }
  const lad = process.env.LOCALAPPDATA
  if (lad) {
    add(join(lad, 'Programs', 'Git', 'usr', 'bin', 'ssh.exe'))
    add(join(lad, 'Programs', 'Git', 'mingw64', 'bin', 'ssh.exe'))
  }
  for (const r of [process.env.ProgramFiles, process.env.ProgramW6432, process.env['ProgramFiles(x86)']]) {
    if (r) add(join(r, 'Git', 'usr', 'bin', 'ssh.exe'))
  }
  add(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'))
  for (const dir of String(process.env.PATH || '').split(';')) {
    const d = dir.trim()
    if (d) add(join(d, 'ssh.exe'))
  }
  return list
}

function resolveSshExe() {
  for (const p of sshExeCandidates()) {
    if (isFile(p)) return p
  }
  return ''
}

/** git 的 core.sshCommand 优先级最高：用户显式写的命令本身带 ssh 程序，直接照用。 */
function readSshCommandFromGitConfig(repo) {
  const files = [join(homedir(), '.gitconfig')]
  if (repo) files.push(join(repo, '.git', 'config'))
  for (const f of files) {
    try {
      if (!isFile(f)) continue
      const m = readFileSync(f, 'utf8').match(/^\s*sshCommand\s*=\s*(.+)$/mi)
      if (m && m[1].trim()) return m[1].trim()
    } catch { /* 忽略 */ }
  }
  return ''
}

function isDir(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

function isFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}

/**
 * 一个目录算不算 dsh-config 仓库：判据是同时有 apply.ps1 与 profile/package.json
 * （避免把同名目录认错）。sync.ps1 用来看「能不能真的推送/拉取」。
 */
function isRepoDir(dir) {
  return Boolean(dir) && isFile(join(dir, 'apply.ps1')) && isFile(join(dir, 'profile', 'package.json'))
}

/**
 * 定位 dsh-config 仓库，并说清这个路径是怎么来的（设置文件 → 插件配置 → 自动探测）。
 * 设置文件优先：用户可以在面板里改，不该被 cordis.patch.yml 里的旧值锁死。
 */
function resolveRepo(explicit, dshHome) {
  const settingsRepo = dshHome ? readSettings(dshHome).repoPath : ''
  const tried = []
  const pick = (value, source) => {
    if (!value) return null
    tried.push(`${source}:${value}`)
    // 空目录也是有效答案：新机器先把路径填好、等首次拉取，这时不该被自动探测到的另一个仓库顶掉
    const phase = repoPhase(value)
    return (phase === 'ok' || phase === 'empty') ? { repo: value, source } : null
  }
  // 设置里的路径是用户在面板里亲手填的：填了但已失效（目录被移走/改名）就原样报回去，
  // 让面板停在"未配置"强制他重设，而不是静默换成自动探测到的另一个仓库。
  if (settingsRepo && !isRepoDir(settingsRepo)) {
    return { repo: settingsRepo, source: 'settings', tried }
  }
  for (const hit of [
    pick(settingsRepo, 'settings'),
    pick(explicit, 'config'),
    (() => {
      const env = process.env.DSH_CONFIG_REPO || ''
      return env ? pick(env, 'env') : null
    })(),
  ]) {
    if (hit) return hit
  }

  const home = homedir()
  for (const c of ['D:\\dsh-config', 'G:\\dsh-config', 'C:\\dsh-config', join(home, 'dsh-config')]) {
    if (isRepoDir(c)) {
      tried.push(`自动探测:${c}`)
      return { repo: c, source: 'auto' }
    }
  }
  // 都没命中：把「用户填过但不对」的那个原样带回去，面板才能显示他填了什么、错在哪。
  return { repo: settingsRepo || '', source: settingsRepo ? 'settings' : (explicit ? 'config' : 'none'), tried }
}

/**
 * git 可执行文件的位置。
 * Electron 主进程的 PATH 往往不含 Git（用户双击启动时继承的环境很干净），
 * 裸 'git' 会 ENOENT，体检就只剩一堆 null。所以按常见安装位置先探测一遍。
 */
let gitExeCache = null
function resolveGitExe() {
  if (gitExeCache !== null) return gitExeCache
  const envRoot = process.env.ProgramFiles || 'C:\\Program Files'
  const candidates = [
    process.env.DSH_SYNC_GIT || '',
    join(envRoot, 'Git', 'cmd', 'git.exe'),
    join(process.env.ProgramW6432 || envRoot, 'Git', 'cmd', 'git.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'cmd', 'git.exe'),
    join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'cmd', 'git.exe'),
    'C:\\Program Files\\Git\\bin\\git.exe',
  ].filter((p) => p && p !== '\\' && !p.startsWith('\\'))
  gitExeCache = candidates.find((p) => { try { return existsSync(p) } catch { return false } }) || 'git'
  return gitExeCache
}

/** 跑 git，拿标准输出；找不到 git 或失败返回 null。 */
function git(repo, args) {
  return new Promise((resolve) => {
    execFile(resolveGitExe(), ['-C', repo, ...args], { windowsHide: true, timeout: 20000 }, (err, stdout) => {
      resolve(err ? null : String(stdout || '').trim())
    })
  })
}

/**
 * 云端仓库到底有没有「可拉的内容」。
 * 之前只看分支数（ls-remote --heads），结果踩了个大坑：远端 main 还在、树却被删空了，
 * 分支数=1 → 判「有内容，只许拉取」，可拉下来是个空目录，状态永远停在 await-pull，
 * 初始化推送的入口也永远不出现，人就被卡死。所以真正的判据是「分支指向的树里有没有文件」。
 *
 * 分两步，省网络：
 *   1) ls-remote --heads 数分支 —— 0 个分支直接就是空仓库，不用再 fetch 了；
 *   2) 有分支才探树：临时 bare 仓库 fetch --depth 1（优先 --filter=blob:none 只取树对象，
 *      远端不支持就退回普通浅取），再 ls-tree 数文件。探测完删掉临时目录，不碰用户仓库。
 * 返回 { heads, files }：files===null 表示判不了（离线/认证失败/超时），调用方按保守处理。
 */
const remoteProbeCache = new Map()
// 缓存放长到 5 分钟：探测是打一次真实的 ls-remote（+ 可能一次 fetch），不该每分钟都来一遍。
// 云端真变了也不怕：写操作（推送/拉取）都会自己取最新状态，这个值只用于面板上的「云端有没有内容」。
const REMOTE_PROBE_TTL = 300000

function gitProbeEnv(settings) {
  const key = (settings && settings.sshKey) || defaultSshKey()
  const hasKey = Boolean(key) && isFile(key)
  const coreSsh = readSshCommandFromGitConfig('')
  const sshExe = coreSsh ? '' : resolveSshExe()
  const env = { ...process.env }
  if (hasKey && coreSsh) env.GIT_SSH_COMMAND = coreSsh
  else if (hasKey && sshExe) env.GIT_SSH_COMMAND = `"${sshExe}" -i "${key}" -o BatchMode=yes -o StrictHostKeyChecking=accept-new`
  return env
}

/** 跑一次 git，返回 { ok, out }；失败不抛。 */
function runGit(args, env, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(resolveGitExe(), args, { windowsHide: true, timeout, env }, (err, stdout, stderr) => {
      const out = [String(stdout || '').trim(), String(stderr || '').trim()].filter(Boolean).join('\n')
      resolve({ ok: !err, out })
    })
  })
}

/** 临时 bare 仓库里数一次远端某个分支的文件数；失败返回 null。 */
async function remoteFileCount(url, settings) {
  const env = gitProbeEnv(settings)
  let dir = ''
  try {
    dir = mkdtempSync(join(tmpdir(), 'dcs-probe-'))
    if (!(await runGit(['init', '--bare', '--quiet', dir], env, 15000)).ok) return null
    // 只取树对象；远端不认 partial clone 时退回普通浅取
    let fetched = await runGit(['-C', dir, 'fetch', '--depth', '1', '--no-tags', '--filter=blob:none', url, 'HEAD'], env, 45000)
    if (!fetched.ok) fetched = await runGit(['-C', dir, 'fetch', '--depth', '1', '--no-tags', url, 'HEAD'], env, 45000)
    if (!fetched.ok) return null
    const tree = await runGit(['-C', dir, 'ls-tree', '-r', '--name-only', 'FETCH_HEAD'], env, 15000)
    if (!tree.ok) return null
    const files = tree.out.split('\n').filter((line) => line.trim()).length
    return files
  } catch {
    return null
  } finally {
    if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { } }
  }
}

async function probeRemote(url, settings) {
  if (!url) return null
  const hit = remoteProbeCache.get(url)
  if (hit && Date.now() - hit.at < REMOTE_PROBE_TTL) return hit.value
  // 先数分支（便宜），0 个分支就不用 fetch 了
  const headsEnv = gitProbeEnv(settings)
  const heads = await new Promise((resolve) => {
    execFile(resolveGitExe(), ['ls-remote', '--heads', url], { windowsHide: true, timeout: 15000, env: headsEnv }, (err, stdout) => {
      resolve(err ? null : String(stdout || '').split('\n').filter((line) => line.includes('refs/heads/')).length)
    })
  })
  let value = null
  if (heads === null) value = { heads: null, files: null }
  else if (heads === 0) value = { heads: 0, files: 0 }
  else value = { heads, files: await remoteFileCount(url, settings) }
  remoteProbeCache.set(url, { at: Date.now(), value })
  return value
}

/** 只读缓存，不触发任何网络动作。 */
function probeRemoteCached(url) {
  const hit = remoteProbeCache.get(url)
  return hit && Date.now() - hit.at < REMOTE_PROBE_TTL ? hit.value : null
}

/**
 * 启动预热：插件装载后先探一次云端（只在本机仓库还没就位时才值得探）。
 * 失败无所谓——probeRemote 自身全兜底，探不到就缓存 null，面板照常工作。
 */
function warmRemoteProbe(config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const settings = readSettings(dshHome)
  const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
  if (repo && repoPhase(repo) === 'ok') return
  const url = settings.remoteUrl || ''
  if (!url) return
  probeRemote(url, settings).catch(() => { })
}

/**
 * 给 status 用的「带预算的探测」：缓存命中立刻返回；没命中就让探测在后台跑，
 * 自己最多等 budgetMs —— 超时先返回「判不了」（heads/files 都是 null）。
 *
 * 为什么要有预算：Gitee 上 ls-remote 实测 2.5 秒，原样 await 会让整次 status 到
 * 11 秒（还有备份统计的 7.7 秒），前端那一次 fetch 就很容易被宿主/浏览器掐掉，
 * 表现成「几率性读取失败」。这里把等待压到一个可接受的常数，探测本身继续跑，
 * 下次刷新（或后台预热）就能读到真值。
 */
function probeRemoteQuick(url, settings, budgetMs) {
  if (!url) return Promise.resolve(null)
  const cached = probeRemoteCached(url)
  if (cached) return Promise.resolve(cached)
  // 0.4.69 完全后台化：缓存未命中立即返回 unknown，探测在后台跑（probeRemote 内部写
  // remoteProbeCache），完成后 emitStatusRefresh() 回推一次清 status 缓存。budgetMs 保留
  // 签名兼容调用点，但不再阻塞。__0469_probe_background__
  const unknown = { heads: null, files: null }
  try {
    Promise.resolve(probeRemote(url, settings)).then(
      () => { try { emitStatusRefresh() } catch { } },
      () => { try { emitStatusRefresh() } catch { } },
    )
  } catch { }
  return Promise.resolve(unknown)
}

function readBundles(profileDir) {
  const pkg = readJson(join(profileDir, 'package.json'))
  return {
    bundles: Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [],
    deps: Object.keys(pkg?.dependencies || {}),
  }
}

/**
 * 打包版客户端把宿主 bundle 塞在 app.asar 里（dsh/node_modules/<pkg>），磁盘上没有目录。
 * 只查路径会把 asar 版的 20 多个自带 bundle 全判成「缺失」，进而误删实验性 bundle —— 所以读包内包名。
 * 读不到（没 node 运行环境/头损坏）返回 null，调用方当作「判不了」，不要报缺失。
 */
let asarNamesCache = new Map()
function asarBundleNames(appRoot) {
  if (!appRoot) return null
  const asar = join(appRoot, 'resources', 'app.asar')
  if (asarNamesCache.has(asar)) return asarNamesCache.get(asar)
  let names = null
  try {
    if (isFile(asar)) {
      const fd = openSync(asar, 'r')
      try {
        const head = Buffer.alloc(16)
        readSync(fd, head, 0, 16, 0)
        const jsonLen = head.readUInt32LE(12)
        const json = Buffer.alloc(jsonLen)
        readSync(fd, json, 0, jsonLen, 16)
        const header = JSON.parse(json.toString('utf8'))
        const root = header?.files?.dsh?.files?.node_modules || header?.files?.node_modules
        names = []
        const walk = (node, prefix, depth) => {
          if (!node || !node.files || depth > 2) return
          for (const [k, v] of Object.entries(node.files)) {
            const name = prefix ? `${prefix}/${k}` : k
            if (v && v.files) { names.push(name); walk(v, name, depth + 1) }
          }
        }
        walk(root, '', 1)
      } finally { closeSync(fd) }
    }
  } catch { names = null }
  asarNamesCache.set(asar, names)
  return names
}

/** bundle 解析顺序与 DSH 一致：profile\node_modules 优先，再宿主的 node_modules（解包版路径 / asar 包内）。 */
function unresolvedBundles(bundles, profileDir, appRoot) {
  const searchRoots = [join(profileDir, 'node_modules'), ...hostDshNodeModules(appRoot)]
  const inAsar = asarBundleNames(appRoot)
  const missing = []
  for (const b of bundles) {
    const rel = String(b).replace(/\//g, '\\')
    let found = false
    for (const root of searchRoots) {
      if (isFile(join(root, rel, 'package.json'))) { found = true; break }
    }
    if (!found && inAsar) found = inAsar.includes(String(b))
    // 包内清单读不到时（inAsar === null）按「判不了」放过，绝不误报缺失
    if (!found && inAsar !== null) missing.push(b)
  }
  return missing
}

function missingDeps(deps, profileDir) {
  return deps.filter((d) => !isDir(join(profileDir, 'node_modules', String(d).replace(/\//g, '\\'))))
}

/**
 * 读快照根上的 package.json（没有或读不动就 null）。
 * 不用 isFile 单独判：Windows 上目录同名也会让 isFile 真，读一次最省事也最准。
 */
function readSnapshotPkg(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) } catch { return null }
}

/**
 * 一份备份快照到底是「哪一类备份」。
 *
 * 备份根 ~\.dsh\backups 是**多用途共用**的，不只是配置快照：
 *   profile  apply / restore 打的整份配置快照     顶层 package.json，name = dsh-profile-<名字>，带 dependencies
 *   plugin   插件自更新前打的插件本体备份          顶层 package.json，name = dsh-config-sync-plugin（带 dsh 字段），
 *                                                  或只有一个 dsh-config-sync-plugin-<ver>\ 子目录（半截残留）
 *   session  修会话前的会话目录备份                顶层全是 --<路径编码>-- 目录
 *   other    冲突对照 / 手工拷来的 / 认不出来的     只给手动还原指引
 *
 * 为什么不能只看「有没有 package.json」：插件包自己也带 package.json，
 * 按那个判据会把插件备份当成配置快照，还原时把插件的 package.json 写进 profile，依赖清单直接丢。
 */
function classifySnapshot(name, dir) {
  const pkg = readSnapshotPkg(dir)
  const pkgName = String((pkg && pkg.name) || '')
  // profile 优先：profile 的 package.json 里**也有** dsh 字段（dsh.profile.bundles），
  // 拿 dsh 判插件会把整份配置快照误判成插件备份 —— 实测 config-* / manual-* 全部中招。
  if (pkg && (/^dsh-profile-/i.test(pkgName) || (pkg.dsh && pkg.dsh.profile))) return 'profile'
  if (pkg && pkgName === PACKAGE_ID) return 'plugin'
  if (pkg && pkg.dependencies) return 'profile'
  if (pkg && pkg.dsh) return 'plugin'
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return 'other' }
  if (entries.length) {
    // 会话目录在 sessions 下是 --<路径编码>--，原样被拷进快照
    if (entries.every((e) => e.isDirectory() && /^--.*--$/.test(e.name))) return 'session'
    if (entries.some((e) => e.isFile() && e.name === 'client.js') || entries.some((e) => e.isDirectory() && e.name === 'runtime')) return 'plugin'
    if (entries.length === 1 && entries[0].isDirectory() && /^dsh-config-sync/i.test(entries[0].name)) return 'plugin'
  }
  // 名字兜底：目录名本身就是产出来源（空目录 / 半截残留也认得出是哪类）
  if (/^plugin-/i.test(name)) return 'plugin'
  if (/^session/i.test(name)) return 'session'
  if (/^config-|^manual-/i.test(name)) return 'profile'
  return 'other'
}

/**
 * 还原会用到的快照。规则与 restore.ps1 保持一致：不加 -BackupDir 时取
 * 「备份根」下按修改时间最新的一份；备份根默认 <DshHome>\backups，可在面板里改。
 * 返回的不只是"最新一份"：面板要列出所有快照让人挑，所以带上全量列表（最多 60 份）。
 */
function inspectBackup(dshHome, rootOverride) {
  const root = rootOverride || join(dshHome, 'backups')
  const defaultRoot = join(dshHome, 'backups')
  const empty = { root, defaultRoot, custom: root !== defaultRoot, exists: false, latest: '', latestAt: null, count: 0, latestFiles: 0, candidates: [], snapshots: [] }
  let names = []
  try { names = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return empty }
  const all = []
  for (const name of names) {
    const dir = join(root, name)
    try {
      const st = statSync(dir)
      // 体积/文件数**不在这里统计**：每个快照都是一份完整的 profile（几千个文件），
      // 92 份快照 = 4.8 万个文件，逐个 statSync 要 7.7 秒 —— 而 status 每次刷新都会走这里。
      // 列表只给「名字 + 时间 + 插件数 + 能不能还原」，体积交给资源管理器。
      let plugins = 0
      let bundles = 0
      // 先分类，再决定怎么解析：只有 profile 快照的 package.json 才有「插件数」这层含义
      const kind = classifySnapshot(name, dir)
      const hasProfile = kind === 'profile' && isFile(join(dir, 'package.json'))
      if (hasProfile) {
        try {
          const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
          plugins = Object.keys(pkg?.dependencies || {}).length
          bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles.length : 0
        } catch { }
      }
      // 非 profile 快照：顶层条目数就是「里面有几个东西」，面板上直接给个数（不递归，不拖慢刷新）
      let entries = null
      let entryNames = null
      if (!hasProfile) {
        try {
          const list = readdirSync(dir, { withFileTypes: true })
          entries = list.length
          entryNames = list.slice(0, 6).map((e) => e.name)
        } catch { }
      }
      all.push({ name, dir, at: st.mtimeMs, files: null, bytes: null, hasProfile, plugins, bundles, kind, entries, entryNames })
    } catch { }
  }
  all.sort((a, b) => b.at - a.at)
  if (!all.length) return { ...empty, exists: true }
  const usable = all.filter((x) => x.hasProfile)
  const latestPick = usable[0] || all[0]
  const shape = (x) => ({
    name: x.name,
    dir: x.dir,
    at: x.at,
    files: x.files,
    bytes: x.bytes,
    // usable = 能一键还原。
    //   profile：必须有 package.json（otherwise 那是空快照）
    //   plugin / session：里面得真有东西（空目录还原只会得到一个空动作）
    //   other：认不出类型 → 不给自动还原，面板改给「手动还原」指引
    usable: x.kind === 'profile' ? x.hasProfile : (x.kind === 'plugin' || x.kind === 'session') ? (Number(x.entries || 0) > 0) : false,
    kind: x.kind,
    entries: x.entries,
    entryNames: x.entryNames,
    plugins: x.plugins,
    bundles: x.bundles,
  })
  return {
    root,
    defaultRoot,
    custom: root !== defaultRoot,
    exists: true,
    latest: latestPick.dir,
    latestAt: latestPick.at,
    count: all.length,
    latestFiles: latestPick.files,
    candidates: all.slice(0, 8).map(shape),
    snapshots: all.slice(0, 60).map(shape),
  }
}

/**
 * 还原预览：算出「还原到这份快照会发生什么」，给面板的确认框用。
 *
 * 口径必须和 restore.ps1 -RollbackToPoint 完全一致，否则确认框会骗人：
 *   willWrite / willOverwrite = 快照里有、会被写回（内容不同才列入 overwrite）
 *   willRemove                = 当前 profile 有、快照没有 → 会被移进 manual\rollback\files
 *   pluginsRemove             = 当前依赖有、快照没有 → 会被撤走（链接删掉或实体目录移入 rollback）
 *   pluginsInstall            = 快照依赖有、当前没有 → 还原后由 pnpm install 装上
 */
function restorePreview(dshHome, snapshotDir, config) {
  const profileDir = join(dshHome, 'profiles', config?.profileName || 'desktop')
  const profileFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml']
  const homeFiles = ['AGENTS.md', 'prompt-inject.md']

  const willWrite = []
  const willOverwrite = []
  const same = (a, b) => {
    try { return readFileSync(a, 'utf8') === readFileSync(b, 'utf8') } catch { return false }
  }
  for (const f of profileFiles) {
    const src = join(snapshotDir, f)
    if (!isFile(src)) continue
    const dst = join(profileDir, f)
    if (!isFile(dst)) { willWrite.push(f); continue }
    if (!same(src, dst)) willOverwrite.push(f)
  }
  for (const f of homeFiles) {
    const src = join(snapshotDir, f)
    if (!isFile(src)) continue
    const dst = join(dshHome, f)
    if (!isFile(dst)) { willWrite.push(f); continue }
    if (!same(src, dst)) willOverwrite.push(f)
  }
  const settingsDir = join(snapshotDir, 'settings')
  if (isDir(settingsDir)) {
    let names = []
    try { names = readdirSync(settingsDir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) } catch { }
    for (const n of names) {
      const src = join(settingsDir, n)
      const dst = join(dshHome, n)
      if (!isFile(dst)) { willWrite.push(`settings/${n}`); continue }
      if (!same(src, dst)) willOverwrite.push(`settings/${n}`)
    }
  }

  // 会移走的文件：当前 profile 目录里有、快照里没有（node_modules 单独按插件算）
  const snapSet = new Set()
  const walk = (root, onFile) => {
    const stack = [root]
    while (stack.length) {
      const cur = stack.pop()
      let entries = []
      try { entries = readdirSync(cur, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        const p = join(cur, e.name)
        if (e.isDirectory()) stack.push(p)
        else onFile(p, relative(root, p))
      }
    }
  }
  walk(snapshotDir, (_full, rel) => snapSet.add(rel))
  const willRemove = []
  walk(profileDir, (full, rel) => {
    const normalized = rel.split('/').join('\\')
    if (normalized.toLowerCase().startsWith('node_modules\\')) return
    if (!snapSet.has(rel)) willRemove.push(normalized)
  })

  const readDeps = (p) => {
    try { return Object.keys(JSON.parse(readFileSync(p, 'utf8'))?.dependencies || {}) } catch { return null }
  }
  const snapDeps = readDeps(join(snapshotDir, 'package.json')) || []
  const curDeps = readDeps(join(profileDir, 'package.json'))
  const pluginsRemove = curDeps === null ? [] : curDeps.filter((d) => !snapDeps.includes(d))
  const pluginsInstall = snapDeps.filter((d) => !(curDeps || []).includes(d))

  const CAP = 300
  return {
    snapshot: snapshotDir,
    willWrite: willWrite.slice(0, CAP),
    willOverwrite: willOverwrite.slice(0, CAP),
    willRemove: willRemove.slice(0, CAP),
    pluginsRemove,
    pluginsInstall,
    truncated: (willWrite.length + willOverwrite.length + willRemove.length) > CAP,
  }
}

/**
 * 插件备份 / 会话备份的还原预览。
 *
 * 这两类不是「回到某个时间点的 profile」，所以不复用 restorePreview 的差异口径：
 *   plugin   把快照里的插件文件写回当前插件安装目录（先整份备份当前插件）
 *   session  把快照里的 --<路径编码>-- 会话目录写回 ~\.dsh\sessions（先备份当前同名目录）
 * 面板只需要「写到哪、写几个东西、先备份到哪」，不要给一堆 willRemove 让人误以为是时点回退。
 */
function restorePreviewForKind(snap, dshHome) {
  const kind = snap.kind
  if (kind === 'plugin') {
    // 半截备份会多一层 dsh-config-sync-plugin-<ver>\：真正要写回的是里面的内容
    let srcRoot = snap.dir
    let entries = []
    try { entries = readdirSync(srcRoot, { withFileTypes: true }) } catch { }
    if (entries.length === 1 && entries[0].isDirectory() && /^dsh-config-sync/i.test(entries[0].name)) {
      srcRoot = join(srcRoot, entries[0].name)
      try { entries = readdirSync(srcRoot, { withFileTypes: true }) } catch { entries = [] }
    }
    return {
      snapshot: snap.dir,
      kind: 'plugin',
      target: PLUGIN_ROOT,
      source: srcRoot,
      items: entries.slice(0, 40).map((e) => (e.isDirectory() ? e.name + '\\' : e.name)),
      total: entries.length,
      backupTo: join(dshHome, 'backups', `plugin-<当前版本>-<时间戳>`),
      note: t(
        '会把这份插件备份的文件写回当前插件安装目录，覆盖前先把当前插件整份备份成 plugin-<版本>-<时间戳>；还原后客户端重启才生效',
        'This plugin backup will be written back into the current plugin folder. The current plugin is copied to plugin-<version>-<timestamp> first; the client must restart to pick it up.',
      ),
    }
  }
  let dirs = []
  try { dirs = readdirSync(snap.dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { }
  return {
    snapshot: snap.dir,
    kind: 'session',
    target: join(dshHome, 'sessions'),
    items: dirs.slice(0, 40),
    total: dirs.length,
    backupTo: join(dshHome, 'backups', 'session-<时间戳>'),
    note: t(
      '会把这份备份里的会话目录写回 ~\\.dsh\\sessions，同名目录先整份备份成 session-<时间戳> 再覆盖；写回的是会话历史文件，不影响配置与插件',
      'These session folders will be written back into ~\\.dsh\\sessions. Any folder with the same name is copied to session-<timestamp> first. Only conversation history is touched — config and plugins are not.',
    ),
  }
}

/**
 * 校验「要还原哪一份快照」：存在、在备份根之下、能认出类型、按类型具备还原条件。
 * prepare（生成 cmd）、restore-preview、restore-now 共用，避免三处判断漂移。
 * 返回 { dir, kind }：kind = profile | plugin | session。
 */
function resolveSnapshotDir(dshHome, backupDirRaw) {
  const backupDir = String(backupDirRaw || '').trim()
  if (!backupDir) throw new Error(t('没有指定要还原的备份目录', 'No backup directory was given'))
  if (/["\r\n]/.test(backupDir)) throw new Error(t('备份路径里不能含引号或换行', 'The backup path must not contain quotes or newlines'))
  if (!isDir(backupDir)) throw new Error(t(`备份目录不存在：${backupDir}`, `Backup directory does not exist: ${backupDir}`))
  const root = backupRootOf(dshHome, readSettings(dshHome))
  const rel = relative(root, backupDir)
  if (rel.startsWith('..') || rel === '' || isAbsolute(rel)) {
    throw new Error(t(`只能在备份根 ${root} 下选快照，不接受 ${backupDir}`, `Only snapshots under ${root} can be restored; refusing ${backupDir}`))
  }
  const kind = classifySnapshot(basename(backupDir), backupDir)
  if (kind === 'other') {
    throw new Error(t(
      `这份备份认不出是哪一类（不是配置快照、插件备份或会话备份），不能自动还原：${backupDir}`
      + '。请按面板「还原备份」里的手动还原指引，把里面的文件拷到对应位置',
      `Cannot tell what this backup is (not a config snapshot, plugin backup or session backup), so it cannot be restored automatically: ${backupDir}`
      + '. Follow the manual restore hint shown on the Restore card and copy the files into place yourself.',
    ))
  }
  if (kind === 'profile' && !isFile(join(backupDir, 'package.json'))) {
    throw new Error(t(
      `这份配置快照里没有 profile 文件（package.json），还原会失败：${backupDir}`,
      `This config snapshot has no profile files (package.json) and cannot be restored: ${backupDir}`,
    ))
  }
  return { dir: backupDir, kind }
}

/**
 * 本机仓库当前处在哪个阶段。面板上的「能不能推送 / 能不能拉取」全按它来判：
 *   ok       真仓库（有 .git 且是 dsh-config 结构）→ 推送、拉取都可以
 *   empty    目录在、但里面是空的（新机器刚建目录，或只有生成过的 同步-*.cmd）
 *            → 这是「等着从云端拉」的正常状态，不算异常；拉取会自动 init + fetch + checkout
 *   missing  目录不存在（路径写了但没建）
 *   unusable 目录在、但既不是空目录也不是仓库（多半填错路径了）
 */
function repoPhase(dir) {
  if (!dir) return 'missing'
  if (isRepoDir(dir)) return 'ok'
  if (!isDir(dir)) return 'missing'
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return 'unusable' }
  // 只有本插件自己生成的脚本、或隐藏项（.git 等）才算「空」：其余文件说明这目录本来就有别的东西
  const others = entries.filter((e) => !e.name.startsWith('.') && !/^同步-[\s\S]*\.cmd$/i.test(e.name))
  return others.length === 0 ? 'empty' : 'unusable'
}

/**
 * 仓库三态 → 推送/拉取门禁的唯一判据来源（面板 inspect 与后端自动同步共用口径）。
 * phase: ok=真仓库 / empty=空目录 / missing=未建 / unusable=填错路径。
 * remoteFiles: 云端分支树文件数，0=空、null=判不了。
 * 注：判据与 0.4.10 原实现逐字一致，抽取只为消除三处重复，不改变任何放行行为。
 */
function canPush(phase, remoteFiles) {
  return phase === 'ok' || (phase === 'empty' && remoteFiles === 0)
}
function canPull(phase, remoteFiles) {
  return phase === 'ok' || ((phase === 'empty' || phase === 'missing') && remoteFiles !== 0)
}

/**
 * 体检。全部只读，不写任何文件（除了 prepare 那次由用户显式触发的 cmd 生成）。
 */
/**
 * 静态大目录分包候选扫描（只读，0.4.40+）。
 * 只统计仓库 workspace\<slot>\ 的文件数与总字节，返回适合打成内容寻址包的候选目录。
 * 判定口径与 runtime/dsh-bundle.ps1 Get-BundleCandidates 对齐：
 *   structure = 含依赖/源码标记（pyproject.toml / package.json / site-packages / exploitdb / toolchain …）
 *   many-static = 文件数 ≥ minFiles
 * 只统计一层 slot 目录的文件总数，不递归哈希，开销 = 一次目录遍历。
 */
// 0.4.42 性能：候选扫描结果内存缓存 5 分钟。inspect() 每次进面板都会调，
// 而递归 statSync 6.7 万文件实测 ~2 秒 —— 面板进入慢的元凶。缓存期间直接复用。
let bundleCandidatesCache = { at: 0, data: [] }
const BUNDLE_SCAN_TTL = 300000

function scanBundleCandidates(repo, minFiles = 2000, dshHome = '') {
  if (!repo) return []
  const now = Date.now()
  if (bundleCandidatesCache.data.length && now - bundleCandidatesCache.at < BUNDLE_SCAN_TTL) return bundleCandidatesCache.data
  // 0.4.46：泛化到所有同步分区（workspace / plugin-data / extra），不再只看 workspace\。
  // slot 字段对 workspace 保持纯名（向后兼容），其它分区用 "<分区>:<名>" 与 bundle manifest key 对齐。
  const partitions = [
    { name: 'workspace', dir: join(repo, 'workspace') },
    { name: 'plugin-data', dir: join(repo, 'plugin-data') },
    { name: 'extra', dir: join(repo, 'extra') },
  ]
  const slots = []
  for (const part of partitions) {
    let ds = []
    try { ds = readdirSync(part.dir, { withFileTypes: true }) } catch { continue }
    for (const d of ds) {
      if (!d.isDirectory()) continue
      if (part.name === 'workspace' && d.name === 'bundles') continue
      slots.push({ part: part.name, name: d.name, dir: join(part.dir, d.name) })
    }
  }
  if (slots.length === 0) return []
  const structureMarkers = ['pyproject.toml', 'package.json', 'requirements.txt', 'site-packages', 'exploitdb', 'toolchain', 'vendor', 'node_modules']

  // 数据源1（最快 0 扫描）：bundle 缓存索引 <DshHome>\config-sync-bundle-cache.json 记录了每个 slot 的
  // { files:{rel:{size,mtime,sha}}, fingerprint }。直接读它的条目数/字节和，不再遍历磁盘。
  const cacheIndex = {}
  if (dshHome) {
    try {
      const p = join(dshHome, 'config-sync-bundle-cache.json')
      const j = JSON.parse(readFileSync(p, 'utf8'))
      for (const [k, v] of Object.entries(j)) {
        const fs2 = v && v.files ? Object.values(v.files) : []
        let bytes = 0
        for (const f of fs2) bytes += Number(f && f.size) || 0
        cacheIndex[k] = { files: fs2.length, bytes }
      }
    } catch { }
  }

  const out = []
  for (const s of slots) {
    const key = s.part === 'workspace' ? s.name : (s.part + ':' + s.name)
    let files = 0, bytes = 0, hasMarker = false, fromCache = false
    if (cacheIndex[key]) {
      // 缓存索引里有过这个 key：用它的文件数/字节；目录结构标记从顶层目录名快速判断。
      files = cacheIndex[key].files
      bytes = cacheIndex[key].bytes
      hasMarker = structureMarkers.some(m => s.name === m || s.name.includes(m))
      fromCache = true
    }
    if (!fromCache) {
      // 缓存没有：早退扫描。数到 minFiles 即停，且只对早退范围内 statSync（不再数完 5 万文件）。
      const walk = (dir, depth) => {
        if (depth > 8) return
        let es
        try { es = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of es) {
          const full = join(dir, e.name)
          if (e.isDirectory()) {
            if (structureMarkers.some(m => e.name === m || e.name.includes(m))) hasMarker = true
            walk(full, depth + 1)
          } else if (e.isFile()) {
            files++
            try { bytes += statSync(full).size } catch { }
          }
          if (files >= minFiles && !hasMarker) return
        }
      }
      walk(s.dir, 0)
    }
    const reason = hasMarker ? 'structure' : (files >= minFiles ? 'many-static' : '')
    if (reason) out.push({ slot: key, partition: s.part, files, bytes, reason, mb: Math.round(bytes / 1048576 * 10) / 10 })
  }
  const result = out.sort((a, b) => b.bytes - a.bytes)
  bundleCandidatesCache = { at: now, data: result }
  return result
}

/**
 * 0.4.47：主动探测本机哪些目录符合分包条件（与 status 里的 bundleCandidates 不同）：
 * - status 扫的是「仓库侧已存在的槽」，带 5 分钟缓存，展示"已分包"；
 * - 这里扫的是「本机源目录」，无缓存，列出"可分包"——用户点按钮主动触发。
 * 三分区口径与 runtime/dsh-bundle.ps1 的 Test-BundleCandidatePath / Get-BundleCandidates 对齐：
 *   workspace 槽名用 Get-SlotName(title,id) 同款算法；plugin-data 用一级目录名；extra 用登记 id。
 *   structure 标记命中 / 文件数 ≥ minFiles / includeSlots 强制 → 候选；excludeSlots 命中 → 排除（优先）。
 */
const BUNDLE_STRUCTURE_MARKERS = ['pyproject.toml', 'requirements.txt', 'package.json', '.git', 'site-packages', 'vendor', 'exploitdb', 'toolchain', 'node_modules']

function countFilesEarly(dir, cap) {
  let n = 0
  try {
    const stack = [dir]
    while (stack.length && n < cap) {
      const cur = stack.pop()
      let entries = []
      try { entries = readdirSync(cur, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        if (n >= cap) break
        if (e.isDirectory()) { stack.push(join(cur, e.name)); continue }
        if (e.isFile()) n++
      }
    }
  } catch { }
  return n
}

function hasStructureMarker(dir) {
  try {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return false }
    for (const e of entries) {
      if (BUNDLE_STRUCTURE_MARKERS.some((m) => e.name === m || (e.name && e.name.includes(m)))) return true
    }
  } catch { }
  return false
}

function slotNameLikeCapture(title, id) {
  let s = (typeof title === 'string' && title.trim()) ? title.trim() : String(id || '')
  s = s.replace(/[\\/:*?<>|]/g, '_').trim().replace(/\.+$/, '')
  if (!s.trim()) s = String(id || '')
  return s
}

function probeBundleCandidates(config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const flat = flattenToggleSchema(readToggleSchema() || { categories: [] })
  const tv = readToggleValues(dshHome, flat)
  const enabled = tv['bundle.enabled'] === true; // 0.4.84：bundle 默认关闭，显式 opt-in
  const minFiles = Math.max(1, Math.floor(Number(tv['bundle.minFiles']) || 2000))
  const incl = Array.isArray(tv['bundle.includeSlots']) ? tv['bundle.includeSlots'].map(String) : []
  const excl = Array.isArray(tv['bundle.excludeSlots']) ? tv['bundle.excludeSlots'].map(String) : []
  const appRoot = resolveAppRoot(config?.appRoot) || ''
  const wsHome = guessWorkspaceHome(dshHome)
  // 判定口径：完整 key / 去前缀 / 末段三种写法都认，排除优先
  const hit = (list, key, plain) => list.some((x) => x === key || x === plain || x === key.split(':').pop())

  // 收集本机源目录：{ partition, slot, key, src }
  const sources = []
  // 1) workspace：storages/workspace.json 的 tables.workspaces（title + path；v3 路径在 environments 里）
  try {
    const reg = readJson(join(dshHome, 'storages', 'workspace.json')) || {}
    for (const ent of workspaceEntriesOfRegistry(reg)) {
      if (!ent.path) continue
      const slot = slotNameLikeCapture(ent.title, ent.id)
      sources.push({ partition: 'workspace', slot, key: slot, src: ent.path })
    }
  } catch { }
  // 2) plugin-data：DshHome 一级目录，排除 skipDirs（与 dsh-sync-common Get-PluginDataSlots 一致）
  let skipDirs = [...EXTRA_DEFAULT_SKIP_DIRS]
  let extraCfg = { extra: { paths: [] }, pluginData: { enabled: true } }
  try { extraCfg = readExtraConfig(dshHome) } catch { }
  if (extraCfg.pluginData && Array.isArray(extraCfg.pluginData.skipDirs)) skipDirs = extraCfg.pluginData.skipDirs.map(String)
  for (const name of listSubDirs(dshHome)) {
    // 0.4.91：备份槽（sessions.bak-* / attachments.bak-*）不列入同步候选，与 dsh-sync-common
    // 的 Get-PluginDataSlots 保持一致——面板体积估算不应把不会入仓的备份目录算进去。
    if (skipDirs.some((s) => s === name) || name.startsWith('.') || /\.bak(-|$)/i.test(name)) continue
    sources.push({ partition: 'plugin-data', slot: name, key: 'plugin-data:' + name, src: join(dshHome, name) })
  }
  // 3) extra：config-sync-extra.json 里登记的目录型路径（用 id 作槽名）
  for (const p of (extraCfg.extra && Array.isArray(extraCfg.extra.paths) ? extraCfg.extra.paths : [])) {
    if (!p || typeof p.src !== 'string' || !p.src) continue
    let isDir = false
    try { isDir = statSync(p.src).isDirectory() } catch { }
    if (!isDir) continue
    const slot = String(p.id || basename(p.src))
    sources.push({ partition: 'extra', slot, key: 'extra:' + slot, src: p.src })
  }

  const candidates = []
  const decided = []   // 0.4.48：用户已在高级开关里决定走/不走分包的槽，不再列入待决策候选
  const scanned = []
  for (const s of sources) {
    let files = 0
    let reason = ''
    let exists = false
    try { exists = statSync(s.src).isDirectory() } catch { }
    if (exists) {
      const structure = hasStructureMarker(s.src)
      files = countFilesEarly(s.src, minFiles)
      if (structure) reason = 'structure'
      else if (files >= minFiles) reason = 'many-static'
    }
    // 已决策（命中 includeSlots/excludeSlots）的槽单独列出，自动探测不再把它当候选
    // —— 用户已经决定过，就不该反复出现在"待决策"列表里。
    if (hit(excl, s.key, s.slot)) {
      decided.push({ slot: s.slot, partition: s.partition, key: s.key, src: s.src, files, decision: 'exclude' })
      continue
    }
    if (hit(incl, s.key, s.slot)) {
      decided.push({ slot: s.slot, partition: s.partition, key: s.key, src: s.src, files, decision: 'include' })
      continue
    }
    scanned.push({ slot: s.slot, partition: s.partition, src: s.src, files, exists })
    if (!reason) continue
    candidates.push({
      slot: s.slot,
      partition: s.partition,
      key: s.key,
      src: s.src,
      files,
      reason,
      canBundle: enabled,
    })
  }
  candidates.sort((a, b) => b.files - a.files)
  decided.sort((a, b) => b.files - a.files)
  return {
    ok: true,
    enabled,
    minFiles,
    includeSlots: incl,
    excludeSlots: excl,
    candidates,
    decided,
    scannedCount: scanned.length,
    scanned: scanned.slice(0, 30),
    at: new Date().toISOString(),
  }
}

async function inspect(config, opts = {}) {
  // 方案A：fast 模式跳过 localPending 全盘扫描（sessions/skills/mnemon/工作区…，稳态 ~1s+，
  // 冷启动更久），用安全占位代替。其余 git/版本/依赖/备份/remote 等全部照算，只是快。
  const fast = opts.fast === true
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const resolved = resolveRepo(config?.repoPath, dshHome)
  const repo = resolved.repo
  const appRoot = resolveAppRoot(config?.appRoot)
  const profileDir = join(dshHome, 'profiles', config?.profileName || 'desktop')

  const localApp = readAppMeta(appRoot)
  const localVersion = typeof localApp?.version === 'string' ? localApp.version : ''
  const electronVersion = readText(join(appRoot, 'version')).trim()
  const contract = readJson(join(repo, 'profile', 'host-contract.json'))
  const contractVersion = typeof contract?.appVersion === 'string' ? contract.appVersion : ''

  const { bundles, deps } = readBundles(profileDir)
  const unresolved = unresolvedBundles(bundles, profileDir, appRoot)
  const missing = missingDeps(deps, profileDir)

  const settings = readSettings(dshHome)
  // 0.4.64 提速：这 5 条 git 只读命令原本串行 await，每条一次进程 spawn（Windows 上每次 ~150-300ms，
  // 5 条累计 0.8-1.5s，正是首帧 status 的大头）。它们彼此无依赖，改成 Promise.all 并发，
  // 总耗时压到最慢那一条。git() 内部对失败返回 null，并发后语义不变。
  const hasGitDir = Boolean(repo && isDir(join(repo, '.git')))
  const [gitRemoteUrl, gitStatus, head, branch, counts] = await Promise.all([
    hasGitDir ? git(repo, ['remote', 'get-url', 'origin']) : null,
    hasGitDir ? git(repo, ['status', '--porcelain']) : null,
    repo ? git(repo, ['log', '-1', '--pretty=%h %s']) : null,
    repo ? git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']) : null,
    repo ? git(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']) : null,
  ])
  const sshKey = settings.sshKey || defaultSshKey()
  let ahead = null
  let behind = null
  // 0.4.103：@{upstream} 未设置时（仓库只有 origin remote、没建跟踪分支），rev-list 会失败返回 null，
  // 面板据此把本机徽标判成 idle「未检测」且永远好不了。fallback 到 origin/<branch>——
  // 与 1700/1721 行既有做法一致，branch 已在上面 Promise.all 里读到。
  let countsResolved = counts
  if (!countsResolved && branch && branch !== 'HEAD') {
    countsResolved = await git(repo, ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`])
  }
  if (countsResolved) {
    const parts = countsResolved.split(/\s+/)
    ahead = Number(parts[0] ?? '')
    behind = Number(parts[1] ?? '')
    if (!Number.isFinite(ahead)) ahead = null
    if (!Number.isFinite(behind)) behind = null
  }

  const dirty = gitStatus === null ? null : gitStatus.split('\n').filter(Boolean).length
  const versionMatch = Boolean(localVersion && contractVersion && localVersion === contractVersion)
  // 本机数据（会话/资料）有没有比"上次同步"更新：git 干净也可能有新会话没 capture
  const syncState = readSyncState(dshHome)
  // fast 占位保留 lastSyncAt（让「上次同步」格显示真实时间），pending=0 且 known 由 lastSyncAt
  // 决定；前端靠 partial 标记避免把这一步误判成「本机一致」。full 请求会重算并覆盖，
  // 占位数据绝不进缓存（见 inspectCached）。
  const local = fast
    ? { known: Boolean(syncState.lastSyncAt), pending: 0, newestAt: '', sample: [], groups: [] }
    : localPending(dshHome, syncState.lastSyncAt, config?.profileName, { repo, appRoot }, syncState.capturedAt || syncState.lastSyncAt)

  const advice = []
  // 本机仓库处在哪个阶段：空白目录 = 等首次拉取，是正常状态，不该报异常
  const phase = repoPhase(repo)
  // 云端有没有「可拉的内容」：只在本地仓库还没就位时才探（真仓库不需要每次刷面板都打一次网络）
  const remoteProbeUrl = gitRemoteUrl || settings.remoteUrl || ''
  const remoteProbe = (remoteProbeUrl && phase !== 'ok') ? await probeRemoteQuick(remoteProbeUrl, settings, 0) : null
  const remoteHeads = remoteProbe ? remoteProbe.heads : null
  // 分支指向的树里有几个文件 —— 这才是「有没有内容」的真判据：分支还在但树被删空，等同空中空
  const remoteFiles = remoteProbe ? remoteProbe.files : null
  if (!appRoot) {
    advice.push(t(
      '定位不到客户端根目录：插件不在 <客户端根> 下（如 D:\\DeepSeekHarness\\dsh-config-sync-plugin-0.3.67），'
      + '或客户端是打包版（resources\\app.asar）而这里没认出来 —— 三份同步脚本会因此生成不了',
      'Cannot locate the client root: the plugin is not under <client root> (e.g. D:\\DeepSeekHarness\\dsh-config-sync-plugin-0.3.67), '
      + 'or this is a packaged build (resources\\app.asar) that was not recognized — the three sync scripts cannot be generated.',
    ))
  }
  if (!repo) {
    advice.push(t(
      '还没有配置仓库目录：请在下面的「本机仓库」卡里点「设置路径」，指向那台机器上的 dsh-config 仓库（含 apply.ps1 和 profile\\package.json）',
      'The repo directory is not set: use the Local repo card below to point at the dsh-config repo on this machine (it must contain apply.ps1 and profile\\package.json).',
    ))
  } else if (phase === 'empty' || phase === 'missing') {
    const where = phase === 'missing'
      ? t(`目录还不存在（${repo}）`, `the folder does not exist yet (${repo})`)
      : t(`还是空目录（${repo}）`, `is still an empty folder (${repo})`)
    if (remoteFiles === 0) {
      advice.push(t(
        `本机仓库${where}，云端仓库也还没有任何内容：点「初始化推送」把本机配置当作初始内容推上去（自动 git init + capture + 提交 + 推送）`,
        `The local repo ${where} and the cloud has nothing yet: use "Initialize push" to upload this machine's config as the initial content (git init + capture + commit + push).`,
      ))
    } else if (remoteFiles === null && remoteHeads === 0) {
      advice.push(t(
        `本机仓库${where}，云端连不上/判不了（离线或认证失败）：按老规矩先只允许拉取`,
        `The local repo ${where} and the cloud cannot be determined (offline or auth failure): only Pull is allowed, as before.`,
      ))
    } else if (remoteHeads !== null && remoteHeads > 0 && remoteFiles === 0) {
      advice.push(t(
        `云端仓库只有分支、里面一个文件都没有（历史被删空了）：点「初始化推送」可以把本机配置重新推成初始内容`,
        `The cloud repo has a branch but not a single file (its history was emptied): use "Initialize push" to upload this machine's config as the initial content again.`,
      ))
    } else {
      advice.push(t(
        `本机仓库${where} —— 执行「拉取」会从云端把仓库内容拉到这里（首次拉取自动初始化，不需要推送）`,
        `The local repo ${where} — running Pull brings the repo down from the cloud (the first pull initializes it; no push needed).`,
      ))
    }
  } else if (!isRepoDir(repo)) {
    advice.push(t(
      `这个目录既不是空目录、也不像 dsh-config 仓库（缺 apply.ps1 或 profile\\package.json）：${repo} —— 请在「本机仓库」卡里重新设路径`,
      `That folder is neither empty nor a dsh-config repo (no apply.ps1 or profile\\package.json): ${repo} — set the path again in the Local repo card.`,
    ))
  } else if (!isFile(join(repo, 'sync.ps1'))) {
    advice.push(t(
      `仓库目录里没有 sync.ps1，推送/拉取跑不起来：${repo}`,
      `The repo directory has no sync.ps1, so push/pull cannot run: ${repo}`,
    ))
  }
  if (repo && !(gitRemoteUrl || settings.remoteUrl)) {
    advice.push(t(
      '还没有配置云端仓库地址：推送/拉取生成不了，请在「云端仓库」卡里填远端地址并保存',
      'The cloud repo is not set: push/pull cannot be generated — fill in the remote URL in the Cloud repo card and save.',
    ))
  }
  if (!localVersion) {
    advice.push(t(
      `读不到客户端版本（${appRoot ? `${appRoot}\\resources\\app\\package.json 或 resources\\app.asar` : 'AppRoot 没定位到'}）`,
      `Cannot read the client version (${appRoot ? `${appRoot}\\resources\\app\\package.json or resources\\app.asar` : 'AppRoot not found'})`,
    ))
  }
  // 0.4.10 起：本机/契约版本不同只是提示信息，不再当作「要处理的问题」——拉取不再因版本不一致被阻断。
  // version 字段仍带 local/contract/match，仅供面板左上角的「本机 / 契约」信息条展示，不构成待办。
  if (localVersion && contractVersion && !versionMatch) {
    advice.push(t(
      `本机与仓库客户端版本不同（本机 ${localVersion}，契约 ${contractVersion}）：0.4.10 起不影响拉取，配置照常同步（实验性 bundle 会剔除）`,
      `Local and repo client versions differ (local ${localVersion}, contract ${contractVersion}): since 0.4.10 this no longer blocks pull — configs sync as usual (experimental bundles are dropped).`,
    ))
  }
  if (unresolved.length) {
    advice.push(t(
      `${unresolved.length} 个 bundle 在本机解析不到，启动会在 entry loading 崩溃：${unresolved.join(', ')}`,
      `${unresolved.length} bundle(s) cannot be resolved on this machine and will crash entry loading: ${unresolved.join(', ')}`,
    ))
  }
  if (missing.length) {
    advice.push(t(
      `${missing.length} 个依赖没装（pnpm install 没跑成）：${missing.join(', ')}`,
      `${missing.length} dependency(ies) missing (pnpm install did not finish): ${missing.join(', ')}`,
    ))
  }
  if (behind !== null && behind > 0) {
    advice.push(t(`仓库落后 ${behind} 个提交：退出 DSH 后执行「拉取」`, `The repo is ${behind} commit(s) behind: run Pull after DSH exits.`))
  }
  if (ahead !== null && ahead > 0) {
    advice.push(t(`仓库领先 ${ahead} 个提交（本机改过还没推）：退出 DSH 后执行「推送」`, `${ahead} local commit(s) not pushed yet: run Push after DSH exits.`))
  }
  if (dirty !== null && dirty > 0) {
    advice.push(t(`工作区有 ${dirty} 项未提交：退出 DSH 后跑「推送」会一并提交`, `${dirty} uncommitted change(s): running Push after DSH exits commits them too.`))
  }
  if (local.known && local.pending > 0) {
    advice.push(t(
      `本机有 ${local.pending} 个文件在上次同步之后有更新（新会话/资料之类），仓库里还没有：退出 DSH 后跑「推送」`,
      `${local.pending} file(s) changed since the last sync (new sessions/materials) and are not in the repo yet: run Push after DSH exits.`,
    ))
  }
  // 方案A：fast 阶段还没扫本机文件，此时说「一致」是假结论（full 回来可能冒出十几项待推送）。
  if (!advice.length) {
    advice.push(fast
      ? t('正在检查本机文件改动…', 'Scanning local files…')
      : t('仓库与本机一致，没有待办', 'The repo matches this machine — nothing to do.'))
  }

  return {
    ok: true,
    at: Date.now(),
    // 方案A：true = 这是跳过了本机全盘扫描的部分数据，前端据此先渲染快数据再等 full 补齐。
    partial: fast,
    repo: {
      path: repo,
      // 有路径 ≠ 目录还在：路径被移走/改名时这里必须是 false，面板才会重新强制设置。
      exists: Boolean(repo) && isRepoDir(repo),
      // 空目录 = 等首次拉取（正常状态，不报异常）；pushAllowed/pullAllowed 就是按它算出来的门禁
      phase,
      empty: phase === 'empty',
      // 云端仓库的分支数：0=空仓库，null=没探成（离线/认证失败/真仓库时不探）
      remoteHeads,
      // 分支树里的文件数：0=有分支但内容为空（历史被删空也算），null=判不了
      remoteFiles,
      // 「云端有没有东西可拉」的真判据——不是分支数，是树里的文件数
      remoteEmpty: remoteFiles === 0,
      // 仓库三态，面板据此决定强调哪个按钮：
      //   ok         真仓库，推送/拉取都行
      //   await-pull 本机空、云端有内容 → 只允许拉取
      //   await-init 两边都空（含「云端只剩空分支」）→ 只允许推送，而且这次推送就是「初始化推送」
      mode: phase === 'ok'
        ? 'ok'
        : (remoteFiles === 0 ? 'await-init' : 'await-pull'),
      // 推送：真仓库，或「空目录 + 云端确实没文件」的首次推送（判不了时不放行，宁可按老规矩只拉）
      pushAllowed: canPush(phase, remoteFiles),
      // 拉取：真仓库，或空目录/没建目录且云端确实有文件（sync.ps1 的 Initialize-RepoIfNeeded 会自动 init + fetch + checkout）
      pullAllowed: canPull(phase, remoteFiles),
      // 路径是怎么来的：settings=本机设置（面板可改）、config=插件配置、env=环境变量、auto=自动探测、none=没配
      source: resolved.source,
      configured: Boolean(settings.repoPath || config?.repoPath),
      tried: resolved.tried || [],
      branch: branch || '',
      head: head || '',
      dirty,
      ahead,
      behind,
      // 本机待同步（还没 capture 进仓库的会话/配置改动），与 git 工作树 dirty 是两件事。
      pending: (local && local.pending) || 0,
      // 面板上用户理解的「未提交」= git 工作树改动 + 本机还没同步的改动，反映「还没进云端的本机改动总数」。
      uncommitted: (dirty || 0) + ((local && local.pending) || 0),
    },
    // 0.4.103：把本地 package.json 的 prerelease 标记透出给面板，面板据此显示醒目「测试版」徽章。
    // 契约字段 versionMatch 只比版本号，prerelease 单独带，不影响版本一致性判定。
    version: { local: localVersion, contract: contractVersion, electron: electronVersion, match: versionMatch, prerelease: pluginPrerelease },
    // 本机数据侧：上次同步时间 + 「之后又写过多少文件」，与 repo.dirty 是两件事
    local: { ...syncState, ...local },
    bundles: { total: bundles.length, unresolved },
    deps: { total: deps.length, missing },
    // 静态大目录分包候选（只读扫描，面板提示卡用）。bundle.enabled=false 时返回空数组。
    // 0.4.49：①透出 bundleProbeEnabled 供前端控制探测按钮；②过滤掉用户已在高级开关里
    // 决定过（includeSlots/excludeSlots 命中）的槽——已决定的槽不再出现在"已分包候选"里。
    // 0.4.89 审查修复：透出 bundle.enabled 实际值，供面板徽标条件渲染（默认关闭）。
    bundleEnabled: (() => {
      try { return readToggleValues(dshHome, flattenToggleSchema(readToggleSchema() || { categories: [] }))['bundle.enabled'] === true } catch { return false }
    })(),
    bundleProbeEnabled: (() => {
      try { return readToggleValues(dshHome, flattenToggleSchema(readToggleSchema() || { categories: [] }))['bundle.probeEnabled'] !== false } catch { return true }
    })(),
    bundleCandidates: (() => {
      try {
        const tv = readToggleValues(dshHome, flattenToggleSchema(readToggleSchema() || { categories: [] }))
        if (tv['bundle.enabled'] !== true) return []; // 0.4.84：默认关闭，显式 opt-in 才出清单
        const minFiles = Number(tv['bundle.minFiles']) || 2000
        const all = scanBundleCandidates(repo, minFiles, dshHome)
        const incl = Array.isArray(tv['bundle.includeSlots']) ? tv['bundle.includeSlots'].map(String) : []
        const excl = Array.isArray(tv['bundle.excludeSlots']) ? tv['bundle.excludeSlots'].map(String) : []
        const keyOf = (c) => c.slot || ''
        const leafOf = (c) => String(keyOf(c)).split(':').pop()
        const decided = (list, c) => list.some((x) => x === keyOf(c) || x === leafOf(c))
        return all.filter((c) => !decided(incl, c) && !decided(excl, c))
      } catch { return [] }
    })(),
    advice,
    backup: inspectBackup(dshHome, backupRootOf(dshHome, settings)),
    remote: {
      url: gitRemoteUrl || settings.remoteUrl || '',
      urlSource: gitRemoteUrl ? 'git' : (settings.remoteUrl ? 'settings' : 'none'),
      // 配没配过云端仓库：推送/拉取都以它为前置，缺了面板就强制先设
      configured: Boolean(gitRemoteUrl || settings.remoteUrl),
      sshKey,
      sshKeyExists: Boolean(sshKey) && isFile(sshKey),
      sshKeyFrom: settings.sshKey ? 'settings' : (sshKey ? 'default' : 'none'),
      sshConfig: isFile(join(homedir(), '.ssh', 'config')),
      updateTokenSet: Boolean(settings.updateToken),
      // 备份根：留空=默认。面板「还原备份」卡据此显示当前值并判断是否被改过
      backupRoot: backupRootOf(dshHome, settings),
      backupRootCustom: Boolean(settings.backupRoot),
      settingsPath: settingsPath(dshHome),
      // 0.4.100：配额满自动建仓续推。指针文件是当前生效远端的权威来源。
      autoCreateRepoOnQuota: settings.autoCreateRepoOnQuota === true,
      giteeCreateTokenSet: Boolean(settings.giteeCreateToken),
      repoNamePrefix: settings.repoNamePrefix || 'config',
      giteeApiBase: giteeApiBaseOf(settings),
      pointer: readPointer(repo),
      quotaFull: Boolean(readQuotaMarker(dshHome)),
    },
    paths: { appRoot, dshHome, profileDir },
    // 「本机路径」区平时不在页面上出现（0.3.37）。面板靠这三个计数决定标题行按钮是不是该变橙色，
    // 所以计数必须在 status 里给出——不能等用户把那一区点开才知道有没有事。
    localPaths: (() => {
      const countItems = (doc, key) => {
        const list = doc && Array.isArray(doc[key]) ? doc[key] : []
        return list.length
      }
      const pendingDoc = readJson(pendingPathOf(dshHome)) || {}
      const ovDoc = readJson(overwritePathOf(dshHome)) || {}
      const pending = countItems(pendingDoc, 'missing')
      const overwrite = countItems(ovDoc, 'items')
      // 两类都算告警：待确认路径、被覆盖的本机配置。根外绝对路径清单已随 0.4.32 移除。
      // alert 与 total 目前同值，字段分开留着：面板只看 alert，以后要拆开也不用改前端。
      const total = pending + overwrite
      return { pending, overwrite, alert: total, total }
    })(),
    auto: {
      pull: settings.autoPull === true,
      push: settings.autoPush === true,
      restart: settings.autoRestart !== false,
      checking: autoState.checking,
      lastCheckAt: autoState.lastCheckAt,
      lastCheckError: autoState.lastCheckError,
      drift: autoState.drift,
      pending: autoState.pending,
      watcherStartedAt: autoState.watcherStartedAt,
      script: autoScript(dshHome, repo),
      // post-exit.ps1 上次执行的结果（成功/失败/是否回滚），客户端启动后据此弹 5 秒提示
      lastResult: readAutoResult(dshHome),
    },
    // 拉取被本机文件挡住时 sync.ps1 留下的冲突清单，面板「同步冲突」卡据此渲染
    conflicts: (() => {
      const c = readConflicts(dshHome)
      if (!c) return { exists: false, total: 0, pending: 0, at: '', backupDir: '' }
      const pending = c.items.filter((it) => !it.choice).length
      return { exists: true, total: c.items.length, pending, at: c.at || '', backupDir: c.backupDir || '' }
    })(),
    // 0.3.76：会话投影缓存守卫状态（面板「会话缓存守卫」卡用）
    cacheGuard: cacheGuardSnapshot(config),
  }
}

/** 只在 Host 本机、且来源可信时放行（防任意网页 POST 进来）。 */
function originAllowed(req) {
  const host = String(req.headers.host || '')
  const hostLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase()
  if (site === 'cross-site' || site === 'same-site') return false
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return true
  if (origin === 'null') return hostLocal
  if (/^app:/i.test(String(origin))) return hostLocal
  try { return new URL(String(origin)).host === host } catch { return false }
}

function sendJson(res, code, body) {
  try {
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  } catch { /* 客户端已断开就忽略 */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (c) => {
      data += c
      if (data.length > 64 * 1024) { reject(new Error('body too large')); req.destroy() }
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

/**

/* ============================ 自动同步 / 自动推送 ============================
 * 插件跑在 DSH 主进程里：DSH 一退出插件就没了，所以"等 DSH 完全关闭再同步"不能由插件自己盯。
 * 做法是：需要动手时，插件用 detached 方式拉起 runtime\post-exit.ps1（它只等本进程 pid 消失），
 * 由那个外部脚本在退出后执行 pull / push，必要时再重启客户端。
 * 两个开关默认关；关着一行代码都不会跑。
 */

const ROUTE_AUTO = '/config-sync/auto'

const autoState = {
  checking: false,
  lastCheckAt: 0,
  lastCheckError: '',
  drift: null,          // { ahead, behind, at }
  pending: null,        // { mode, at, reason?, restarted? } 已排队、等退出后执行
  watcherStartedAt: 0,
  timer: null,
  interval: null,       // 每 2 分钟的复查（会话/资料是运行中产生的，只判一次会全漏）
  // 0.4.06：窗口监视。前端信标（pagehide→sendBeacon）在 DSH 真退出时送不到后端，
  // 所以「点 × 」这个动作改由后端自己看：DSH 曾经有可见窗口、之后一个可见窗口都不剩，
  // 就是用户在关。这条链路不经过浏览器，DSH 怎么退出都拦不住它。
  windowTimer: null,
  windowHadVisible: false,
  windowZeroTicks: 0,
  windowFired: false,
}

function autoScript(dshHome, repo) {
  const fromPlugin = join(pluginRoot(), 'runtime', 'post-exit.ps1')
  if (isFile(fromPlugin)) return fromPlugin
  const fromRepo = join(repo || '', 'post-exit.ps1')
  return isFile(fromRepo) ? fromRepo : ''
}

/**
 * 上次「退出后自动同步」的结果（post-exit.ps1 落的盘）。
 * 只读，读不到/坏掉都返回 null，绝不影响客户端启动。
 * 字段：{ mode, ok, at(ms), code, message, restored, log, notices }
 * notices：本次没同步成的文件清单（post-exit 从 sync-notices.json 带过来）
 */
function readAutoResult(dshHome) {
  try {
    const file = join(dshHome, 'auto-sync-result.json')
    if (!isFile(file)) return null
    const j = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (!j || typeof j !== 'object') return null
    return {
      mode: j.mode === 'push' ? 'push' : 'pull',
      ok: j.ok === true,
      at: Number(j.at) || 0,
      code: Number(j.code) || 0,
      message: String(j.message || ''),
      restored: j.restored === true,
      log: String(j.log || ''),
      notices: readNoticeList(dshHome, j.notices),
    }
  } catch { return null }
}

/**
 * 未同步文件清单：优先用结果文件里带的那份；结果文件里没有（比如面板刷新时这次还没跑完）
 * 就回落到 ~/.dsh/sync-notices.json。两种情况都做裁剪，避免一个几万文件的仓库把 /status 撑爆。
 */
function readNoticeList(dshHome, fromResult) {
  // 0.5.03：新 kind 必须三处同改——runtime 的 byKind 白名单、这里、以及 client.js 的文案表。
  // 少一处就是「通知落了库但面板看不到/统计成 0」。
  const KINDS = ['plugin-missing', 'context-state', 'history', 'too-large', 'failed', 'skipped', 'landing', 'in-app-root', 'outside-roots', 'workspace-unavailable']
  let raw = fromResult
  if (!raw || !Array.isArray(raw.items)) {
    try {
      const file = join(dshHome, 'sync-notices.json')
      if (isFile(file)) raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    } catch { raw = null }
  }
  if (!raw || !Array.isArray(raw.items) || !raw.items.length) return null
  const items = raw.items
    .filter((it) => it && it.path)
    .slice(0, 30)
    .map((it) => ({
      kind: KINDS.includes(it.kind) ? it.kind : 'skipped',
      path: String(it.path),
      bytes: Number(it.bytes) || 0,
      reason: String(it.reason || ''),
    }))
  const byKind = {}
  for (const k of KINDS) byKind[k] = 0
  for (const it of raw.items) {
    const k = KINDS.includes(it && it.kind) ? it.kind : 'skipped'
    byKind[k] += 1
  }
  return {
    at: Number(raw.at) || 0,
    mode: String(raw.mode || ''),
    total: Number(raw.total) || raw.items.length,
    byKind,
    items,
    truncated: (Number(raw.total) || raw.items.length) > items.length,
  }
}

/** 只读探询：fetch 一次再比 HEAD 与 origin/<branch>。任何失败都返回 null，绝不影响客户端启动。 */
async function checkDrift(repo) {
  if (!repo || !isDir(join(repo, '.git'))) return null
  const branch = await currentBranch(repo)
  const fetched = await git(repo, ['fetch', 'origin', '--quiet'])
  if (fetched === null) return null
  const counts = await git(repo, ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`])
  if (!counts) return null
  const [ahead, behind] = counts.trim().split(/\s+/).map((n) => Number(n) || 0)
  const headRaw = await git(repo, ['rev-parse', `origin/${branch}`])
  return { ahead, behind, branch, head: (headRaw || '').trim(), at: Date.now() }
}

/**
 * 0.3.96：页面卸载信标专用——只用本地 tracking ref 算 ahead/behind，绝不 git fetch。
 * checkDrift 会阻塞在 `git fetch origin`（网络，秒级），而 sendBeacon 到达后端后，
 * 插件进程随时可能随 DSH 退出被杀，必须在毫秒级内完成 spawnWatcher。
 * 本地 rev-list 用的是上次 fetch 留下的 origin/<branch>，对「离开时判一次」足够：
 *   - 本地领先/未提交改动是即时的，push 判据准；
 *   - 云端领先可能滞后到上次 fetch，但 2 分钟复查/面板 check 会持续刷新 tracking ref，
 *     且真有云端更新时 pull 模式 watcher 自己会再 fetch 一次，不会漏。
 * 本地算不出来就退回 autoState.drift 缓存；再没有就返回 null，由调用方保守处理。
 */
async function checkDriftFast(repo) {
  if (!repo || !isDir(join(repo, '.git'))) return autoState.drift
  const branch = await currentBranch(repo)
  if (!branch) return autoState.drift
  const counts = await git(repo, ['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`])
  if (!counts) return autoState.drift
  const [ahead, behind] = counts.trim().split(/\s+/).map((n) => Number(n) || 0)
  const headRaw = await git(repo, ['rev-parse', `origin/${branch}`])
  return { ahead, behind, branch, head: (headRaw || '').trim(), at: Date.now(), fast: true }
}

/** 系统确认框（立在 DSH 窗口前面，不开面板也看得见）。Yes → true。 */
function askConfirm(title, text) {
  return new Promise((resolve) => {
    // 参数走 spawn 的数组形式，不经过 shell 解析，所以文本里的引号/换行不会被二次解释。
    const safe = (s) => String(s).replace(/'/g, "''")
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
      `$r = [System.Windows.Forms.MessageBox]::Show('${safe(text)}', '${safe(title)}', ` +
        '[System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)',
      'if ($r -eq [System.Windows.Forms.DialogResult]::Yes) { exit 6 } else { exit 7 }',
    ].join('\n')
    const ps = spawn(powershellExe(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, stdio: 'ignore' })
    ps.on('error', () => resolve(false))
    ps.on('close', (code) => resolve(code === 6))
    // 12 分钟没人点就当取消，别把后台挂着
    const timer = setTimeout(() => { try { ps.kill() } catch { } resolve(false) }, 12 * 60 * 1000)
    try { timer.unref?.() } catch { }
  })
}

/**
 * 找 PowerShell 的绝对路径。
 * 不能只写 'powershell.exe' 靠 PATH：Electron 主进程继承的 PATH 可能被裁剪（本机实测就是
 * spawn 返回对象、pid 看着有，但进程根本没起来、post-exit 的日志一行都没落 —— 假成功）。
 *
 * 0.4.28（issue #3）：先找 pwsh 7 —— 它原生支持长路径（`LongPathsEnabled` 对 PS 5.1 不生效），
 * 是「会话目录名超长把 capture 打死」最省事的一条路。找不到再退回 5.1。
 * 注意：这只是**加分项**，不能当唯一依赖 —— 长路径防护在 runtime 里另有一层
 * （Get-TreeFiles 逐目录枚举 + `\\?\` 前缀），没装 pwsh 的机器同样不会整轮失败。
 */
let _pwshExeCache
function powershellExe() {
  if (_pwshExeCache !== undefined) return _pwshExeCache
  const root = process.env.SystemRoot || 'C:\\Windows'
  const cands = []
  // ① pwsh 7：常见安装位置（安装器默认在 ProgramFiles；Store 版在 WindowsApps）
  if (process.env.ProgramFiles) cands.push(join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'))
  if (process.env['ProgramFiles(x86)']) cands.push(join(process.env['ProgramFiles(x86)'], 'PowerShell', '7', 'pwsh.exe'))
  if (process.env.LOCALAPPDATA) cands.push(join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe'))
  cands.push('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  // ② Windows PowerShell 5.1
  cands.push(
    join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  )
  for (const c of cands) {
    if (isFile(c)) { _pwshExeCache = c; return c }
  }
  _pwshExeCache = 'powershell.exe'
  return _pwshExeCache
}

/** 当前选中的执行器是不是 pwsh 7（面板/日志里说明「长路径已由 PS7 兜住」用）。 */
function powershellIsPwsh() {
  return /pwsh(\.exe)?$/i.test(powershellExe())
}

/** 记录"起守护进程"这件事本身：成功/失败都留痕，否则失败时只剩一个不存在的 pid。 */
function logLaunch(dshHome, text) {
  try {
    const dir = join(dshHome, 'logs')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'auto-sync-launch.log'), `[${new Date().toISOString()}] ${text}\n`, { flag: 'a' })
  } catch { }
}

/** 拼 PowerShell 单引号字面量（路径里有单引号就双写）。 */
function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

/**
 * 拉起外部守护：等本进程退出后执行一次同步。
 *
 * 两个坑都在这踩过：
 * 1. spawn() 找不到可执行文件是**异步**报错，不会抛异常 —— 只看 try/catch 会"假装成功"；
 *    所以下面要等 launcher 的 exit 码，失败就如实返回，并写 auto-sync-launch.log。
 * 2. 直接用 `detached: true` 起 powershell，在 Windows 上它会**当场退出**：
 *    实测（同一个 exe、同一个脚本）detached=true 时进程 3 秒后已消失、post-exit 日志一行没有；
 *    detached=false 立刻就在写日志。所以这里不 detached，而是让一个短命 powershell 用
 *    Start-Process 把真正的 post-exit 起成独立进程 —— 父进程（DSH）退出后它照样活着。
 */
async function spawnWatcher({ mode, repo, appRoot, dshHome, restart, extraArgs = [] }) {
  const script = autoScript(dshHome, repo)
  if (!script) return { ok: false, error: t('插件与仓库里都没有 post-exit.ps1，无法排队', 'post-exit.ps1 is in neither the plugin nor the repo — cannot queue') }

  // 同一时刻只允许一次同步。实测过的坑：启动首检排了 push、用户在确认框点确认又排了 pull，
  // 两个守护都在等同一个 pid —— DSH 一退出它们**同时开工**，一次推送一次拉取并行跑、各重启一次，
  // 配置可能互相覆盖。锁文件记 pid，进程还活着就拒掉后来者。
  const lockFile = join(dshHome, 'auto-sync.lock')
  try {
    if (isFile(lockFile)) {
      const lockText = readFileSync(lockFile, 'utf8')
      const lockPid = Number((lockText.match(/"pid"\s*:\s*(\d+)/) || [])[1])
      const lockWatchPid = Number((lockText.match(/"watchPid"\s*:\s*(\d+)/) || [])[1])
      if (lockPid > 0) {
        let alive = false
        try { process.kill(lockPid, 0); alive = true } catch { alive = false }
        const lockMode = (lockText.match(/"mode"\s*:\s*"([a-z]+)"/) || [])[1]
        // 僵死判定：锁文件没记 watchPid（旧版本锁），或记的 DSH pid 已经不在了。
        // 场景：插件更新重启后，旧 watcher 还在等已经死掉的旧 DSH 进程，却被「进程名还有新实例」
        // 挡着不敢开工，一直占着锁。此时它永远不会执行，必须杀掉重排，绝不能复用。
        let watcherOwnerAlive = false
        if (lockWatchPid > 0) { try { process.kill(lockWatchPid, 0); watcherOwnerAlive = true } catch { watcherOwnerAlive = false } }
        const stale = !lockWatchPid || !watcherOwnerAlive
        if (alive && !stale) {
          // 锁里的 DSH 还活着、watcher 也在 → 才是真正「同一个同步正在等」，可以直接复用
          if (lockMode === mode) return { ok: true, pid: lockPid, reused: true }
          // 不同的同步正在等（例如首检排了推送、用户在确认框点了拉取）：用户的手动动作优先，
          // 干掉那个还没开工的等待进程，改排这一次。它此时只可能在等 DSH 退出，没有副作用。
          try { process.kill(lockPid) } catch { }
          logLaunch(dshHome, `取消上一个等待中的 ${lockMode || '同步'}（pid ${lockPid}），改排 ${mode}`)
        } else if (alive && stale) {
          try { process.kill(lockPid) } catch { }
          logLaunch(dshHome, `清理僵死 watcher（pid ${lockPid}，其 DSH pid ${lockWatchPid || '未记录'} 已退出），改排 ${mode}`)
        }
      }
      try { unlinkSync(lockFile) } catch { }
    }
  } catch { }

  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    // 这一段是「等待态」：隐藏进程只盯着 DSH 退出，退出后才由它拉起一个可见窗口干活，
    // 否则排队期间（可能几小时）会一直挂着一个挡视线的空窗口。
    '-Mode', mode, '-WatchPid', String(process.pid), '-Phase', 'wait', '-DshHome', dshHome]
  if (repo) args.push('-RepoRoot', repo)
  if (appRoot) args.push('-AppRoot', appRoot)
  if (restart) args.push('-Restart')
  // 更新模式要带上下载地址与校验值，交给 post-exit 的 run 段执行
  if (Array.isArray(extraArgs) && extraArgs.length) args.push(...extraArgs)
  const exe = powershellExe()
  const inner = [
    // 等待态进程保持**隐藏**；可见窗口由 post-exit.ps1 在 DSH 真正退出后自己弹（-Phase run）。
    `$p = Start-Process -FilePath ${psQuote(exe)} -ArgumentList @(${args.map(psQuote).join(', ')}) -WindowStyle Hidden -PassThru`,
    'Write-Output $p.Id',
  ].join('; ')
  const encoded = Buffer.from(inner, 'utf16le').toString('base64')
  let child
  // issue #8：面板探测走 gitProbeEnv() 读 sshKey 拼 GIT_SSH_COMMAND，但真正干活的
  // sync.ps1 进程链（launcher → 等待态 → 运行态 → sync.ps1 → Start-Job）此前不继承它，
  // 于是「探测通过、推送失败（ls-remote 退出码 128）」。把同一套解析结果注入子进程环境，
  // 整条链自动继承；规则只有 gitProbeEnv 一份，面板与执行体不会两处漂移。
  const syncEnv = gitProbeEnv(readSettings(dshHome))
  try {
    child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: syncEnv })
  } catch (error) {
    const msg = String((error && error.message) || error)
    logLaunch(dshHome, `启动失败 ${mode} exe=${exe}：${msg}`)
    return { ok: false, error: t(`拉不起 powershell（${exe}）：${msg}`, `Cannot launch PowerShell (${exe}): ${msg}`) }
  }
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (c) => { stdout += c })
  child.stderr.on('data', (c) => { stderr += c })
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 8000)
    child.once('exit', (c) => { clearTimeout(timer); resolve(c) })
    child.once('error', (e) => { clearTimeout(timer); resolve('error:' + ((e && e.message) || e)) })
  })
  if (code !== 0) {
    const detail = String(stderr || stdout || code).trim().slice(0, 300)
    logLaunch(dshHome, `启动失败 ${mode} exe=${exe}：${detail}`)
    return { ok: false, error: t(`拉不起 post-exit（launcher 退出码 ${code}）：${detail}`, `Cannot launch post-exit (launcher exit code ${code}): ${detail}`) }
  }
  const pid = Number(String(stdout).trim().split(/\s+/).pop()) || 0
  autoState.watcherStartedAt = Date.now()
  try {
    writeFileSync(lockFile, JSON.stringify({ pid, mode, watchPid: process.pid, at: Date.now() }), 'utf8')
  } catch { }
  logLaunch(dshHome, `已启动 ${mode} pid=${pid} exe=${exe} script=${script}`)
  return { ok: true, pid }
}

/**
 * 宿主是 Electron 主进程（插件就装在主进程里），所以能拿到 app —— 但 CLI 形态运行、
 * 或加载器换了模块解析时取不到，一律返回 null，调用方退回 taskkill。
 */
function electronApp() {
  try {
    const mod = pluginRequire('electron')
    return mod && mod.app && mod.BrowserWindow ? mod : null
  } catch { return null }
}

/**
 * 请求客户端退出（手动「立即推送/拉取/还原」排队后走这条）。
 *
 * 实现顺序（注释与实现保持一致，勿再写成「优先 app.quit」）：
 *   1) 先按映像名发一次礼貌关闭 taskkill /IM（不带 /F），让 Electron 走正常关闭流程；
 *   2) 3.5 秒后 /F 强杀残留进程族（插件跑在子进程里，只杀 process.pid 杀不干净）；
 *   3) 拿到 electron 句柄时另发一次 app.quit()（走 before-quit 落盘）。
 * 返回 true 表示「已发起退出请求」，不代表进程已确认退出（spawn 结果无法同步取得）。
 * 退出后自动同步那条链路用 forceCloseDshDetached（独立进程延迟强杀），不要混用。
 */
function closeDsh() {
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  const imageName = 'DeepSeek Harness.exe'
  const run = (args) => {
    try { spawn(isFile(exe) ? exe : 'taskkill', args, { stdio: 'ignore', windowsHide: true, detached: false }) } catch { }
  }

  // 先走一次「礼貌关闭」（不带 /F 只对带窗口的进程有效，会让 Electron 走正常关闭流程）。
  run(['/IM', imageName])
  // 3.5 秒后强制收尾：实测点关闭后 7 个进程全部残留（单杀 process.pid 只打掉一个子进程，
  // 因为插件跑在子进程里、进程号不是客户端主进程），必须按映像名整族收掉，
  // 否则「退出后自动推送」的等待进程会一直等到 30 分钟超时。
  const timer = setTimeout(() => { run(['/IM', imageName, '/F']) }, 3500)
  try { timer.unref?.() } catch { }

  // Electron 主进程形态下 app.quit 更温和（有 before-quit 落盘）；拿到了就先用它
  const el = electronApp()
  if (el) { try { setTimeout(() => { try { el.app.quit() } catch { } }, 150) } catch { } }
  return true
}

/**
 * 0.3.97：页面卸载信标检测到「待拉取/待推送」后，主动、强制退出 DSH 进程族，
 * 让刚排好的 watcher 立刻从 wait 进入 run，而不是干等用户把 DSH 关干净（实测常残留 7 个进程，
 * 之前只能等 post-exit 的 30 分钟超时）。
 *
 * 决定性约束：必须在 detached 的独立进程里做延迟强杀 —— 插件就跑在 DSH 的 host 子进程里，
 * 强杀会把插件自己也带走，任何挂在插件进程内的 setTimeout 都来不及执行。
 * 用 cmd /c + ping 做秒级延时（timeout.exe 在无控制台的非交互进程里会报错），
 * 先给点 × 触发的正常关闭流程一点时间落盘，再 /F 兜底残留进程。
 */
let _forceCloseLastAt = 0
function forceCloseDshDetached(config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  // 幂等：同一次退出事件里「窗口关闭 / 信标 / 定时预排」三处入口可能接连触发，
  // 1.5s 内只发一次独立强杀，避免重复 spawn。每次都是杀同一进程族，最终状态一致。
  const _now = Date.now()
  if (_now - _forceCloseLastAt < 1500) {
    logLaunch(dshHome, 'auto-exit：1.5s 内已发起过强杀，本次幂等跳过（同一进程族）')
    return true
  }
  _forceCloseLastAt = _now
  const sys = process.env.SystemRoot || 'C:\\Windows'
  const cmd = join(sys, 'System32', 'cmd.exe')
  const taskkill = join(sys, 'System32', 'taskkill.exe')
  const imageName = 'DeepSeek Harness.exe'
  // ping -n 3 ≈ 2s：给正常关闭 + watcher 读锁的余量，之后 /F 强杀残留进程族
  const script = `ping -n 3 127.0.0.1 >nul & "${taskkill}" /IM "${imageName}" /F`
  try {
    const child = spawn(cmd, ['/c', script], { stdio: 'ignore', windowsHide: true, detached: true })
    try { child.unref?.() } catch { }
    logLaunch(dshHome, `auto-exit：已排队同步，触发强制退出 DSH 进程族（${imageName} /F，独立进程延迟强杀）`)
    return true
  } catch (error) {
    logLaunch(dshHome, `auto-exit：触发退出失败：${(error && error.message) || error}`)
    return false
  }
}

function isProcessAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

/**
 * 0.4.06：后端窗口监视 —— 不依赖前端信标判断「用户点了 ×」。
 *
 * 为什么必须放在后端：0.3.96～0.4.05 一直靠 `pagehide → navigator.sendBeacon('/config-sync/auto-exit')`
 * 通知后端，实测 DSH 真正退出时这个请求根本到不了（launch.log 里点 × 时段没有任何信标到达）。
 * 0.4.05 加了「2 分钟定时预排」绕开它，但预排有窗口期：用户在两次复查之间点 ×，
 * 那一刻既没有预排 watcher、信标又送不到 → 退出后什么都不执行。
 *
 * 这里用一条和浏览器完全无关的链路补上这个窗口期：起一个常驻 PowerShell 子进程，
 * 每 250ms 报一次「DeepSeek Harness 里可见窗口数 / 进程总数」。判据是
 * 「曾经有过可见窗口、现在连续 4 拍（约 1 秒）一个都没有」= 用户在关窗口（最小化不算，最小化仍有窗口句柄）。
 * 命中后当场判一次 drift、排好 watcher，再强杀残留进程族让 watcher 立刻开工。
 *
 * 零副作用保证：窗口从没出现过（CLI / 无窗口启动）时 windowHadVisible 一直是 false，永不触发。
 * 采样进程带三个退出条件（DSH 全消失 / 宿主消失 / 30 分钟上限），宿主退出后不会留下空转进程。
 */
function startWindowWatcher(config) {
  if (autoState.windowTimer) return
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const exe = powershellExe()
  // 一个进程内死循环采样：比每次 spawn 一个 powershell 便宜得多（后者每秒一次会明显吃 CPU）
  // 采样进程要能活过宿主消失的那一拍：detached + 自带退出条件（宿主没了 / DSH 没了 / 硬上限）。
  // 否则宿主一退就变成永远转圈的空转进程。
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$parent = ${Number(process.pid) || 0}`,
    '$parentSeen = $false',
    '$deadline = (Get-Date).AddMinutes(30)',
    'while ($true) {',
    "  $all = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)",
    '  $vis = @($all | Where-Object { $_.MainWindowHandle -ne 0 }).Count',
    '  try { Write-Output ("{0} {1}" -f $vis, $all.Count) } catch { break }',
    '  if ($all.Count -eq 0) { break }',
    // 父进程存活检查必须「先见过再判死」：首拍查不到（权限/竞态）不能当成已退出，
    // 否则采样进程刚起来就自杀，窗口归零那一拍永远发不出去。
    '  if ($parent -gt 0) {',
    '    if (Get-Process -Id $parent -ErrorAction SilentlyContinue) { $parentSeen = $true }',
    '    elseif ($parentSeen) { break }',
    '  }',
    '  if ((Get-Date) -gt $deadline) { break }',
    '  Start-Sleep -Milliseconds 250',
    '}',
  ].join('\n')
  let child
  try {
    // 必须走 -EncodedCommand：把多行脚本塞进 -Command 在非交互窗口下实测零输出（心跳全丢）。
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    // 绝不能 detached：实测 detached=true 时这条 stdout 管道**一行都收不到**（0 行 vs 12 行）。
    // 也不需要 detached —— 「窗口归零」那一拍必然发生在宿主还活着的时候（点 × 关的是窗口，不是进程），
    // 整个判定与排队都在宿主动作，采样进程不需要活过宿主。
    child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  } catch (error) {
    logLaunch(dshHome, `窗口监视启动失败：${(error && error.message) || error}`)
    return
  }
  const handle = { stop: () => { try { child.kill() } catch { } } }
  autoState.windowTimer = handle
  try { child.unref?.() } catch { }

  let buffer = ''
  const onSample = (line) => {
    const m = /^(\d+)\s+(\d+)$/.exec(line)
    if (!m) return
    const visible = Number(m[1])
    const total = Number(m[2])
    if (visible > 0) {
      autoState.windowHadVisible = true
      autoState.windowZeroTicks = 0
      // 窗口又回来了（用户重新打开 / 重载）：允许下一次关闭再触发一次
      autoState.windowFired = false
      return
    }
    // 进程都不在了：DSH 已经自己退干净，watcher 会按进程名判定开工，这里不用管
    if (total === 0) return
    if (!autoState.windowHadVisible) return
    autoState.windowZeroTicks++
    // 连续 4 拍（250ms × 4 ≈ 1 秒）都没有可见窗口才算数。
    // 取 1 秒而不是更长：Electron 关窗到进程族全退只有 1-3 秒，判太慢插件自己就没机会排队了。
    // 安全性由「曾经见过窗口」保证——页面重载不销毁 BrowserWindow、最小化仍有窗口句柄，
    // 真正让句柄归零的只有关闭窗口。
    if (autoState.windowZeroTicks < 4) return
    if (autoState.windowFired) return
    autoState.windowFired = true
    logLaunch(dshHome, `窗口监视：可见窗口已全部关闭（残留进程 ${total} 个），开始判一次自动同步`)
    onWindowClosedSync(config, dshHome)
  }
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk)
    let idx = buffer.indexOf('\n')
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      onSample(line)
      idx = buffer.indexOf('\n')
    }
    if (buffer.length > 4096) buffer = ''
  })
  child.stderr.on('data', () => { })
  child.on('error', (error) => {
    logLaunch(dshHome, `窗口监视进程异常：${(error && error.message) || error}`)
    try { autoState.windowTimer = null } catch { }
  })
  child.on('exit', () => {
    // 被我们自己 kill（插件卸载）时不要把状态清掉，否则重装会重复挂
    if (autoState.windowTimer === handle) autoState.windowTimer = null
  })
}

/**
 * 「窗口已关闭」那一刻的动作：先判一次是否需要拉取/推送，需要就排队，再强杀残留进程族。
 *
 * forceClose 只在**确实有活要干**时才做（排上了 / 复用了已排队的 watcher）。没有待同步内容时
 * 让 DSH 自己走正常退出流程，绝不无端强杀 —— 强杀会跳过客户端自己的落盘。
 */
async function onWindowClosedSync(config, dshHome) {
  try {
    const pendingAlive = autoState.pending && isProcessAlive(autoState.pending.watcherPid)
    if (pendingAlive) {
      logLaunch(dshHome, `窗口监视：复用已排队的 ${autoState.pending.mode}，强杀残留进程让它开工`)
      forceCloseDshDetached(config)
      return
    }
    const result = await triggerAutoSyncOnClose(config, { fast: true })
    const mode = result && result.mode ? result.mode : ''
    if (result && (result.queued || result.reused)) {
      logLaunch(dshHome, `窗口监视：已排队 ${mode}（${result.queued ? '新排' : '复用'}），强杀残留进程让它开工`)
      forceCloseDshDetached(config)
      return
    }
    logLaunch(dshHome, `窗口监视：没有待拉取/待推送（${(result && result.reason) || 'no_action_needed'}），不强制退出`)
  } catch (error) {
    logLaunch(dshHome, `窗口监视：处理失败 ${(error && error.message) || error}`)
  }
}
const STATE_NAME = 'config-sync-state.json'

/**
 * 上次同步成功的时间（由 sync.ps1 在 push/pull 成功后写进 <DshHome>\config-sync-state.json）。
 * 面板拿它当"本机数据有没有比仓库新"的分界线 —— 以前只比 git status，新会话还没 capture 时
 * 面板会显示"仓库与本机一致"，看着像没同步，其实只是没跑 capture。
 */
function readSyncState(dshHome) {
  const s = readJson(join(dshHome, STATE_NAME)) || {}
  return {
    lastSyncAt: typeof s.lastSyncAt === 'string' ? s.lastSyncAt : '',
    // 0.4.59-badge-fix A：capture 完成时刻（push 时序对齐）。没有时用 lastSyncAt 回落。
    capturedAt: typeof s.capturedAt === 'string' ? s.capturedAt : '',
    mode: typeof s.mode === 'string' ? s.mode : '',
    head: typeof s.head === 'string' ? s.head : '',
  }
}

/**
 * 工作区路径的**唯一读法**（0.5.02）。
 *
 * v2 的 workspace.json 把路径直接放在 tables.workspaces[id].path；
 * DSH 44.11 起升到 v3：workspaces[id] 只剩 { title, defaultEnvironmentId, sessionIds, ... }，
 * 真路径在 tables.environments[defaultEnvironmentId].resources[] 里 kind='dir' 的那一条。
 * 只读 w.path 的老写法在 v3 上拿到空串 —— 工作区会被当成「没有路径」，
 * 面板待推送统计、分包候选、会话归属全都跟着错。
 */
function workspacePathOfEntry(id, w, reg) {
  if (w && typeof w.path === 'string' && w.path.trim()) return w.path
  const envs = reg && reg.tables && reg.tables.environments
  const pick = (env) => {
    if (!env) return ''
    const res = Array.isArray(env.resources) ? env.resources : []
    for (const r of res) {
      if (r && typeof r.path === 'string' && r.path.trim() && (!r.kind || r.kind === 'dir')) return r.path
    }
    return ''
  }
  const envId = w && w.defaultEnvironmentId
  const direct = envId && envs ? pick(envs[envId]) : ''
  if (direct) return direct
  // 兜底：有的版本没写 defaultEnvironmentId，就按会话/工作区 id 找唯一那条指向它的环境
  if (envs && typeof envs === 'object') {
    for (const env of Object.values(envs)) {
      const p = pick(env)
      if (p) return p
    }
  }
  return ''
}

/** 登记表里的全部工作区条目：[{ id, title, path }]（v2 / v3 都认） */
function workspaceEntriesOfRegistry(reg) {
  const r = reg || {}
  const table = (r.tables && r.tables.workspaces) || r.workspaces || {}
  const items = Array.isArray(table)
    ? table.map((w, i) => [String((w && w.id) || i), w])
    : Object.keys(table).map((id) => [id, table[id]])
  return items.map(([id, w]) => ({
    id,
    title: (w && typeof w.title === 'string' && w.title.trim()) ? w.title.trim() : id,
    path: workspacePathOfEntry(id, w, r),
  }))
}

/** 本机登记的工作区目录（capture 会把它们镜像进仓库，所以它们变了也算待推送）。 */
function workspaceRoots(dshHome) {
  try {
    const reg = readJson(join(dshHome, 'storages', 'workspace.json')) || {}
    return workspaceEntriesOfRegistry(reg).map((x) => x.path).filter(Boolean)
  } catch { return [] }
}

// 本机待推送文件按「同步内容」的分组归类；标签与 collectScopeGroups 的 titleZh/titleEn 对齐
const PENDING_GROUP_LABEL = {
  profile: ['本机 profile', 'Local profile'],
  prompt: ['全局提示', 'Global prompts'],
  skills: ['Skills', 'Skills'],
  presets: ['Agent 预设', 'Agent presets'],
  'storages-record': ['技能市场台账', 'Skill market ledger'],
  settings: ['插件设置与工作流', 'Plugin settings & workflows'],
  mnemon: ['记忆数据', 'Memory data'],
  'local-plugins': ['本地源码插件包', 'Local plugin packages'],
  'plugin-data': ['插件数据', 'Plugin data'],
  extra: ['额外路径', 'Extra paths'],
  workspace: ['工作区资料', 'Workspace files'],
  conversations: ['会话记录', 'Conversations'],
  other: ['其它', 'Other'],
}

function pendingGroupOf(file, dshHome, profileDir, workspacePaths) {
  const norm = String(file).replace(/\\/g, '/')
  const base = String(dshHome).replace(/\\/g, '/').replace(/\/+$/, '')
  const prof = String(profileDir).replace(/\\/g, '/').replace(/\/+$/, '')
  if (prof && norm.startsWith(prof + '/')) return 'profile'
  if (/\/AGENTS\.md$|\/prompt-inject\.md$/i.test(norm)) return 'prompt'
  if (norm.startsWith(base + '/skills/')) return 'skills'
  if (norm.startsWith(base + '/.agent-presets/')) return 'presets'
  if (norm.startsWith(base + '/mnemon/')) return 'mnemon'
  if (norm.startsWith(base + '/sessions/')) return 'conversations'
  for (const w of workspacePaths || []) {
    const wn = String(w).replace(/\\/g, '/').replace(/\/+$/, '')
    if (wn && norm.startsWith(wn + '/')) return 'workspace'
  }
  return 'other'
}

// 会话文件的标题：投影缓存 record.rows.title.val 就是 DSH 面板显示的会话名
function sessionTitleOf(dshHome, sessionId) {
  if (!sessionId) return ''
  try {
    const p = join(dshHome, 'storages', 'session_projcache', 'sessions', sessionId + '.json')
    const o = JSON.parse(readFileSync(p, 'utf8'))
    const t = o && o.record && o.record.rows && o.record.rows.title && o.record.rows.title.val
    return typeof t === 'string' && t.trim() ? t : ''
  } catch { return '' }
}

/**
 * 本机 DSH 数据里「上次同步之后内容真正变了」的文件有多少个。
 * 先用 mtime 快筛，再对 mtime 变过的文件比内容指纹（**不跑 capture**，那要复制整个工作区，几 GB）。
 * 代价控制：跳过 node_modules / models / .git 等，最多 20000 个文件、最多 1.5 秒。
 *
 * 为什么要补一层内容比对：`profile\cordis.patch.yml` 这类文件 **DSH 每次启动都会重写**
 * （把仓库里存的 `{{APP_ROOT}}` 占位符展开成真实安装路径），mtime 永远比上次同步新，
 * 只看 mtime 就会出现「明明什么都没改，面板却一直建议推送」。所以对这几个有仓库对应物的
 * 单文件，mtime 更新后再把内容归一（占位符还原、换行统一）比一次，相同就不计入。
 */
// 0.4.59-badge-fix A（时序对齐）：新增可选第 5 参 capturedAt（capture 完成时刻）。
// push 的 lastSyncAt 是 git push 成功时刻，晚于 capture；用户在这段窗口里点开会话会产生
// mtime 晚于 lastSyncAt 但已被 capture 收录的事件，用 lastSyncAt 当分水岭会误报 pending。
// 用 capturedAt 当 since，让「上次同步真正抓取内容的时刻」成为唯一分水岭。
// 传空/旧版不传时回落 lastSyncAt，向后兼容。readContentBaseline/writeContentBaseline 共用这个 since。
// 0.4.69 指纹增量缓存：同一文件 mtime+size 未变时复用上次指纹，跳过昂贵的
// contentFingerprint / sessionSubstantiveFingerprint 文件读取（冷启动大头之一）。写后由
// invalidateFingerprintCache() 清空（invalidateStatusCache 触发时一并清）。__0469_fp_cache__
const fingerprintCache = new Map() // path -> { mtimeMs, size, fp }
function invalidateFingerprintCache() { fingerprintCache.clear() }

function localPending(dshHome, lastSyncAt, profileName, ctx = {}, capturedAt = null) {
  const since = capturedAt ? Date.parse(capturedAt) : (lastSyncAt ? Date.parse(lastSyncAt) : NaN)
  if (!Number.isFinite(since)) return { known: false, pending: 0, newestAt: '', sample: [], groups: [] }
  const skip = new Set(['node_modules', '.git', 'models', '_tmp', 'staging', 'logs', 'attachments'])
  const profile = join(dshHome, 'profiles', profileName || 'desktop')
  const workspacePaths = workspaceRoots(dshHome)
  const stack = [
    join(dshHome, 'sessions'),
    join(dshHome, 'skills'),
    join(dshHome, '.agent-presets'),
    join(dshHome, 'mnemon'),
    join(dshHome, 'AGENTS.md'),
    join(dshHome, 'prompt-inject.md'),
    join(profile, 'package.json'),
    join(profile, 'pnpm-lock.yaml'),
    join(profile, 'cordis.patch.yml'),
    join(profile, 'host-contract.json'),
    ...workspaceRoots(dshHome),
  ]
  // 有仓库对应物的单文件：路径 → 仓库里的那份。只有这些才值得读内容比对。
  const repoRoot = String(ctx.repo || '')
  const mirrored = new Map()
  if (repoRoot) {
    mirrored.set(join(dshHome, 'AGENTS.md'), join(repoRoot, 'prompt', 'AGENTS.md'))
    mirrored.set(join(dshHome, 'prompt-inject.md'), join(repoRoot, 'prompt', 'prompt-inject.md'))
    for (const f of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'host-contract.json']) {
      mirrored.set(join(profile, f), join(repoRoot, 'profile', f))
    }
  }
  // 非镜像文件的基线（会话记录 / skills / mnemon / 工作区 …）由本插件维护在本机，
  // 记录上次同步时刻的指纹；lastSyncAt 没变时用它判断 mtime 变化是否只是一次无内容重写。
  // 基线文件缺失或 lastSyncAt 对不上时先按 mtime-only 计，完整扫描结束后重建基线。
  // pendingKeys：建基线那一刻就已经 pending 的文件。它们后续即使指纹与基线相同也继续计入，
  // 防止「升级后首次 inspect 建基线 → 刷新一次就把真改动洗白」；直到 lastSyncAt 前进
  // （真正完成一次同步）重建基线才清除。
  const contentBaseline = readContentBaseline(dshHome, since)
  const baselineValid = Boolean(contentBaseline.lastSyncAt)
  // safety.localPendingFullScan（默认开，0.4.28 起默认值即推荐值）：去掉 1500ms 预算与
  // 20000 文件上限，扫完为止。关掉才是 0.4.27 的行为：扫描被截断时 pending 数偏少
  // （truncated 时不重建基线，所以不会洗白），但「点×有待推送」会漏报 —— 要绝对一致就别关。
  const fullScan = hostToggle(dshHome, 'safety.localPendingFullScan', true)
  const deadline = fullScan ? Number.MAX_SAFE_INTEGER : Date.now() + 1500
  const scanCap = fullScan ? Number.MAX_SAFE_INTEGER : 20000
  let scanned = 0
  let pending = 0
  let newest = 0
  const sample = []
  const groupCount = new Map()
  // 每组保留具体明细名称（会话记录名 / 本机 profile 文件名 …），供面板展开查看
  const groupItems = new Map()
  // 基线失效（lastSyncAt 前进/首次）时，扫描到的当前内容就是新基准；完整扫描后一次性重建
  const rebuild = !baselineValid ? {} : null
  // 重建时记录「建基线这一刻就已经 pending」的文件 key，随基线一起落盘（兼容旧基线缺省 []）
  const rebuildPendingKeys = new Set()
  const baselinePendingKeys = new Set(Array.isArray(contentBaseline.pendingKeys) ? contentBaseline.pendingKeys : [])
  const DETAIL_CAP = 50
  while (stack.length && scanned < scanCap && Date.now() < deadline) {
    const cur = stack.pop()
    let st
    try { st = statSync(cur) } catch { continue }
    if (st.isDirectory()) {
      if (skip.has(basename(cur))) continue
      let entries = []
      try { entries = readdirSync(cur) } catch { continue }
      for (const e of entries) stack.push(join(cur, e))
      continue
    }
    scanned++
    const key = contentKey(cur)
    const twin = mirrored.get(cur)
    let fp = null
    // 基线有效时只为 mtime>since 的文件算指纹（判定内容是否真变）；重建时为所有扫描到的文件算。
    // 0.4.59-badge-fix B（会话语义指纹）：会话日志走语义 fp（只看实质事件），
    // 纯宿主事件（session/title、step/start、model/selection…）变化不再误报 pending；
    // 非会话文件仍用 contentFingerprint。语义 fp 异常时回落 contentFingerprint。
    if (rebuild || st.mtimeMs > since) {
      const cachedFp = fingerprintCache.get(cur)
      if (cachedFp && cachedFp.mtimeMs === st.mtimeMs && cachedFp.size === st.size && cachedFp.fp) {
        fp = cachedFp.fp
      } else {
        try {
          fp = basename(cur) === 'session.v4.jsonl.zstd'
            ? sessionSubstantiveFingerprint(cur, ctx.appRoot)
            : contentFingerprint(cur, ctx.appRoot)
        } catch { fp = contentFingerprint(cur, ctx.appRoot) }
        fingerprintCache.set(cur, { mtimeMs: st.mtimeMs, size: st.size, fp })
      }
    }
    if (rebuild && fp) rebuild[key] = fp
    if (st.mtimeMs > since) {
      // 镜像文件的 mtime 更新可能只是宿主重写占位符：内容归一后一致就不算待推送
      if (twin && isFile(twin)) {
        try {
          if (mirrorText(cur, ctx.appRoot) === mirrorText(twin, ctx.appRoot)) continue
        } catch { }
      }
      // 0.4.59-badge-fix B：会话日志只有宿主事件（无 user/message、assistant/message）时，
      // 没有需要推送的真实沟通内容。"点开会话"会让 DSH 写 session/title、step/start 等宿主事件，
      // 这些一律不算新沟通；一旦追加 user/message，语义 fp 立即变化，正常计入 pending。
      const isSessionLog = basename(cur) === SESSION_LOG_BASENAME
      if (isSessionLog && fp === EMPTY_SUBSTANTIVE_FP) continue
      // mtime 更新后再跟「上次同步时刻的指纹」比，无论是否镜像文件，真正变了才算待推送。
      // DSH 宿主会重写会话 projcache / session-index 等文件的时间戳，字节没变时指纹一致 → 不计 pending。
      // 但建基线时已经 pending 的文件（pendingKeys）不能靠「指纹==基线」洗白，必须持续计入。
      if (baselineValid && fp && contentBaseline.files[key] === fp && !baselinePendingKeys.has(key)) continue
      if (rebuild && !twin) rebuildPendingKeys.add(key)
      pending++
      if (st.mtimeMs > newest) newest = st.mtimeMs
      const gid = pendingGroupOf(cur, dshHome, profile, workspacePaths)
      groupCount.set(gid, (groupCount.get(gid) || 0) + 1)
      // 会话文件显示会话标题而不是目录 ID；其余显示父目录/文件名
      let label = `${basename(dirname(cur))}/${basename(cur)}`
      if (gid === 'conversations') {
        const sid = basename(dirname(cur)) // sessions/<workspace>/<sessionId>/session.v4.jsonl.zstd
        const title = sessionTitleOf(dshHome, sid)
        if (title) label = title
        else label = `${sid}（会话）`
      } else if (gid === 'profile') {
        label = basename(cur) // 本机 profile 文件：package.json / cordis.patch.yml …
      }
      if (sample.length < 3) sample.push(label)
      // 按组收集明细名（去重、限量）：面板展开可看具体会话记录名 / 本机 profile 文件
      let items = groupItems.get(gid)
      if (!items) { items = []; groupItems.set(gid, items) }
      if (items.length < DETAIL_CAP && !items.includes(label)) items.push(label)
    }
  }
  const truncated = scanned >= scanCap || Date.now() >= deadline
  // 只有「基线缺失/过期 + 本次完整扫描」才重建：此时磁盘内容就是 lastSyncAt 那次同步的内容。
  // 基线有效时绝不更新——否则一直没同步的真实改动会被下一次面板刷新「洗白」成基线。
  if (rebuild && !truncated) {
    const fresh = { path: join(dshHome, CONTENT_BASELINE_NAME), lastSyncAt: since, complete: true, files: rebuild, pendingKeys: [...rebuildPendingKeys] }
    writeContentBaseline(fresh, since)
  }
  const groups = [...groupCount.entries()]
    .map(([id, count]) => ({
      id,
      zh: PENDING_GROUP_LABEL[id]?.[0] || id,
      en: PENDING_GROUP_LABEL[id]?.[1] || id,
      count,
      items: groupItems.get(id) || [],
    }))
    .sort((a, b) => b.count - a.count)
  // 0.4.69 fail-safe：扫描被预算/上限截断时清单不完整，绝不能报 0 待办（漏报比慢严重）。
  // pending 至少置 1，并标记 maybe/timeout，让面板偏向显示「待推送」。__0469_failsafe__
  const wasTruncated = truncated
  const safePending = wasTruncated ? Math.max(pending, 1) : pending
  return {
    known: true,
    pending: safePending,
    maybe: wasTruncated ? true : false,
    timeout: wasTruncated ? true : false,
    newestAt: newest ? new Date(newest).toISOString() : '',
    sample,
    groups,
    profileName: profileName || 'desktop',
    truncated: wasTruncated,
  }
}

/** 读成"可比较的文本"：换行统一、去尾部空白、把真实安装路径还原成 {{APP_ROOT}} 占位符。 */
function mirrorText(file, appRoot) {
  let text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\s+$/, '')
  const root = String(appRoot || '').replace(/[\\/]+$/, '')
  if (root) {
    for (const variant of new Set([root, root.replace(/\\/g, '/'), root.replace(/\//g, '\\')])) {
      if (variant) text = text.split(variant).join('{{APP_ROOT}}')
    }
  }
  return text
}

// ---- 内容级 pending：DSH 重写 mtime 但字节没变的文件不再误报 ----
// 基线由后端自己维护在 <dshHome>\.config-sync-content-baseline.json，不依赖 capture/ps1 配合。
// 基线记录「上次同步时刻（lastSyncAt）」各文件的指纹；只要 lastSyncAt 没变就不更新，
// 于是 mtime 被 DSH 重写但内容没变的文件（会话 projcache / session-index 等）能被识别并跳过，
// 真内容变化则指纹不同继续计入 pending，直到下一次同步（lastSyncAt 变化）才重建基线。
// pendingKeys 记录建基线那刻已 pending 的文件：首次建基线时真改动会被基线收录，若不额外记住，
// 刷新一次就会因「指纹==基线」被洗白；这些 key 持续 pending 到 lastSyncAt 前进重建为止。
// 指纹口径：文本统一 CRLF→LF、去尾部空白、把 appRoot 变体还原成 {{APP_ROOT}}，再 sha256；
// .db/.sqlite 家族全量分块 sha256（原地页更新，size 不变但内容可变）；其他二进制（.zstd/.png/…）
// 按 size + 头/中/尾采样 sha256，绝不做 UTF8 解码。
const CONTENT_BASELINE_NAME = '.config-sync-content-baseline.json'
const CONTENT_SAMPLE_BYTES = 262144 // 单文件最多读 256KB：几个 MB 的会话 zstd 也只读头/中/尾三段

function isTextContentFile(file) {
  const ext = extname(file).toLowerCase()
  if (!ext) return true // AGENTS.md 类的无扩展名文本 / README
  return ['.md', '.txt', '.json', '.jsonl', '.yml', '.yaml', '.ps1', '.mjs', '.js', '.ts', '.toml', '.ini', '.csv'].includes(ext)
}

function normalizeForContentHash(text, appRoot) {
  let s = String(text).replace(/\r\n/g, '\n').replace(/\s+$/, '')
  const root = String(appRoot || '').replace(/[\\/]+$/, '')
  if (root) {
    for (const variant of new Set([root, root.replace(/\\/g, '/'), root.replace(/\//g, '\\')])) {
      if (variant) s = s.split(variant).join('{{APP_ROOT}}')
    }
  }
  return s
}

/** 原地同尺寸更新型文件（SQLite 页覆盖）：头/中/尾采样会漏检中间页改动，需全量 hash。 */
function isInPlaceUpdateFile(file) {
  return ['.db', '.sqlite', '.sqlite3', '.mdb', '.accdb', '.realm'].includes(extname(file).toLowerCase())
}
const CONTENT_FULL_HASH_CAP = 67108864 // 64MB：超过则退回采样，避免单个巨型 db 吃掉 1.5s 扫描预算

/**
 * 内容指纹：小文本（<=256KB）归一后 sha256；db/sqlite 家族全量分块 sha256；
 * 其余大文件/二进制按 size + 头/中/尾字节采样 sha256。
 * 会话日志 zstd、未压缩的大 jsonl 都走采样分支，绝不做 UTF8 解码。
 */
/**
 * 宿主侧开关读取（0.4.28）
 * ----------------------
 * 只给 index.js 自己那几处硬编码用（大文件指纹、待推送扫描预算），不参与 schema 渲染。
 * 直接读 <DshHome>\config-sync-toggles.json 的 values 袋；文件缺失/坏了返回调用方给的默认值。
 * 不做缓存：面板保存后立刻生效，不用重启插件。
 */
function hostToggle(dshHome, id, dflt) {
  try {
    const p = join(dshHome || (process.env.DSH_HOME || join(homedir(), '.dsh')), 'config-sync-toggles.json')
    if (!isFile(p)) return dflt
    const j = JSON.parse(readFileSync(p, 'utf8'))
    const bag = j?.values && typeof j.values === 'object' ? j.values : (j?.toggles && typeof j.toggles === 'object' ? j.toggles : null)
    if (!bag || !Object.prototype.hasOwnProperty.call(bag, id)) return dflt
    const v = bag[id]
    if (typeof dflt === 'boolean') return v === true
    const n = Math.floor(Number(v))
    return Number.isFinite(n) ? n : dflt
  } catch { return dflt }
}

/**
 * 同步完成后的重启开关：先过总开关 restart.master（0.4.87），再按场景读 restart.<scenario>。
 * 面板没保存过时按 schema 默认（master 开、autoPush 关、其余开）。
 * 0.4.87 起彻底不再读 settings.json 里藏起来的 autoRestart：它没有面板 UI、也不跨机同步，
 * 历史机器里 autoRestart=false 会静默否决所有场景开关，造成「开关都开却不重启」。
 * 现在总开关 restart.master 可在面板控制、随同步到另一台机器，取代老 autoRestart。
 */
function autoRestartEnabled(dshHome, scenario, settings) {
  const schemaDefault = scenario === 'autoPush' ? false : true
  // 完整 id 字面量集中在此，check-toggles-wired 能逐项对上，加新场景时也只需补一行。
  const idByScenario = {
    autoPull: 'restart.autoPull',
    autoPush: 'restart.autoPush',
    manualPull: 'restart.manualPull',
    manualPush: 'restart.manualPush',
    emptyPull: 'restart.emptyPull',
    restore: 'restart.restore',
  }
  const toggle = hostToggle(dshHome, idByScenario[scenario] || ('restart.' + scenario), schemaDefault)
  const master = hostToggle(dshHome, 'restart.master', true)
  return toggle === true && master === true
}

function contentFingerprint(file, appRoot) {
  const st = statSync(file)
  const h = createHash('sha256')
  h.update(`size:${st.size}\n`)
  // safety.fingerprintFull（默认开）：大文件也算全文，不再采样。
  // 关掉会回到 0.4.27 的采样（头 128KB + 中 16KB + 尾 128KB）：中间段改动被当成「没变」，
  // 面板显示已同步、实际没推 —— 这正是「两台机器不一致」的一个来源。
  const fullHash = hostToggle(null, 'safety.fingerprintFull', true)
  if (isTextContentFile(file) && (fullHash ? st.size <= CONTENT_FULL_HASH_CAP : st.size <= CONTENT_SAMPLE_BYTES)) {
    h.update(normalizeForContentHash(readFileSync(file, 'utf8'), appRoot))
  } else if (isInPlaceUpdateFile(file) && st.size <= CONTENT_FULL_HASH_CAP) {
    // SQLite / db 是页级原地覆盖：size 不变但中间页可能已改，全量分块读，避免采样漏检。
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.allocUnsafe(65536)
      let off = 0
      let n
      while ((n = readSync(fd, buf, 0, buf.length, off)) > 0) {
        h.update(n === buf.length ? buf : buf.subarray(0, n))
        off += n
      }
    } finally { closeSync(fd) }
  } else {
    const fd = openSync(file, 'r')
    try {
      const n = st.size
      // 全文模式（safety.fingerprintFull 开）：整份读进来算哈希，不再采样中段
      if (fullHash && n <= CONTENT_FULL_HASH_CAP) {
        const buf = Buffer.allocUnsafe(n)
        let off = 0
        while (off < n) off += readSync(fd, buf, off, Math.min(1048576, n - off), off)
        h.update(buf)
      } else if (n <= CONTENT_SAMPLE_BYTES) {
        const buf = Buffer.allocUnsafe(n)
        let off = 0
        while (off < n) off += readSync(fd, buf, off, Math.min(65536, n - off), off)
        h.update(buf)
      } else {
        // 大文件：头 128KB + 中 16KB + 尾 128KB，覆盖 zstd 帧头/checksum 与末尾事件
        const CHUNK = 131072
        const buf = Buffer.allocUnsafe(CHUNK)
        let off = 0
        while (off < CHUNK) off += readSync(fd, buf, off, Math.min(65536, CHUNK - off), off)
        h.update(buf)
        const mid = Buffer.allocUnsafe(16384)
        off = 0
        const midPos = Math.floor((n - 16384) / 2)
        while (off < mid.length) off += readSync(fd, mid, off, Math.min(8192, mid.length - off), midPos + off)
        h.update(mid)
        const tail = Buffer.allocUnsafe(CHUNK)
        off = 0
        while (off < tail.length) off += readSync(fd, tail, off, Math.min(65536, tail.length - off), n - CHUNK + off)
        h.update(tail)
      }
    } finally { closeSync(fd) }
  }
  return h.digest('hex')
}

// ---- 0.4.59-badge-fix B：会话日志语义指纹 ----
// 问题：用户推送后只是"点开会话"，DSH 就往 session.v4.jsonl.zstd 追加 session/title、
// step/start、model/selection 等纯宿主事件；mtime 变新、字节也变了，但没有任何新沟通。
// 现有内容指纹（含全文 sha256）会把这些宿主事件当成真改动，面板一直提示有待推送。
// 语义指纹只认"沟通事件"白名单：user/message、assistant/message。
// 事件里的 seq/time/turn/step 是重放序号，取稳定字段（type + data.content）序列化后哈希；
// 纯宿主事件变化不改变 fp，追加 user/message 立刻改变 fp。
// 帧数上限 20000、解压失败、魔数异常 → 回落 contentFingerprint，保证功能不降级。
const SESSION_LOG_BASENAME = 'session.v4.jsonl.zstd'
const SESSION_SUBSTANTIVE_TYPES = new Set(['user/message', 'assistant/message'])
// 真实 26MB 会话日志实测有 19202 帧，20000 太低会误触发回落；用 bytesWritten 推进后单帧开销极低，放宽到 20 万。
const SESSION_MAX_FRAMES = 200000
const SESSION_FP_PREFIX = 'session-substantive-v1:'
const EMPTY_SUBSTANTIVE_FP = createHash('sha256').update(SESSION_FP_PREFIX).digest('hex')

function sessionSubstantiveFingerprint(file, appRoot) {
  const buf = readFileSync(file)
  const h = createHash('sha256')
  h.update(SESSION_FP_PREFIX)
  const isMagic = (p) => p + 4 <= buf.length
    && buf[p] === 0x28 && buf[p + 1] === 0xb5 && buf[p + 2] === 0x2f && buf[p + 3] === 0xfd
  let off = 0
  let frames = 0
  let sawMagic = false
  while (off + 4 <= buf.length) {
    if (!isMagic(off)) { off++; continue }
    sawMagic = true
    // node 的 zstdDecompressSync(buf.subarray(off), {info:true}) 只解第一帧，
    // engine.bytesWritten 给出该帧压缩字节数——直接推进，避免逐帧二分造成 O(n·帧数) 重复解压。
    let rr, consumed
    try {
      rr = zstdDecompressSync(buf.subarray(off), { info: true })
      consumed = rr.engine && rr.engine.bytesWritten
      if (!consumed || consumed <= 0 || off + consumed > buf.length) return contentFingerprint(file, appRoot)
    } catch {
      return contentFingerprint(file, appRoot)
    }
    let text
    try {
      text = rr.buffer.toString('utf8')
    } catch {
      return contentFingerprint(file, appRoot)
    }
    for (const line of text.split('\n')) {
      const s = line.trim()
      if (!s) continue
      let ev
      try { ev = JSON.parse(s) } catch { continue } // 非 JSON 行跳过（帧尾可能残留半行）
      if (!ev || typeof ev !== 'object') continue
      if (!SESSION_SUBSTANTIVE_TYPES.has(ev.type)) continue
      const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
      // 固定字段顺序：seq/time/turn/step 等宿主序号不进哈希，只取真实沟通内容
      h.update(JSON.stringify({ type: ev.type, content: data.content === undefined ? null : data.content }) + '\n')
    }
    frames++
    if (frames > SESSION_MAX_FRAMES) return contentFingerprint(file, appRoot)
    off += consumed
  }
  if (!sawMagic) return contentFingerprint(file, appRoot)
  return h.digest('hex')
}

/**
 * 读取本机内容基线：{ lastSyncAt, files: { "<本机绝对路径(正斜杠)>": "<sha256>" }, pendingKeys: [...] }。
 * 只有记录的 lastSyncAt 与当前一致才有效；lastSyncAt 变化（完成一次同步）后视为过期，
 * 由 localPending 在扫描结束后重写基线，不依赖任何 ps1。
 * 旧基线（无 pendingKeys 字段）兼容为 []。
 */
function readContentBaseline(dshHome, since) {
  const p = join(dshHome, CONTENT_BASELINE_NAME)
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'))
    // complete 必须是上一次完整扫描写出的；超时/超限的半截基线不采纳，下次重建。
    // 0.4.59-badge-fix B：fpVersion 不符（旧版内容指纹基线）视为失效并重建，避免语义 fp 与采样 fp 混用。
    if (parsed && parsed.complete === true && parsed.fpVersion === 2 && parsed.lastSyncAt === since && parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) {
      return { path: p, lastSyncAt: parsed.lastSyncAt, complete: true, fpVersion: 2, files: parsed.files, pendingKeys: Array.isArray(parsed.pendingKeys) ? parsed.pendingKeys : [] }
    }
  } catch { }
  return { path: p, lastSyncAt: '', complete: false, files: {}, pendingKeys: [] }
}

/** 把本次完整扫描到的指纹写回基线（含扫描到的所有文件，不只 mtime 变的那批）。 */
function writeContentBaseline(baseline, since) {
  try {
    writeFileSync(baseline.path, JSON.stringify({ lastSyncAt: since, complete: true, fpVersion: 2, at: Date.now(), files: baseline.files, pendingKeys: Array.isArray(baseline.pendingKeys) ? baseline.pendingKeys : [] }, null, 2) + '\n', 'utf8')
  } catch { /* 写不了就下次全量重建，功能不降级 */ }
}

/** 本机绝对路径（统一正斜杠、去尾斜杠）作为基线 key，避免 capture 侧会话目录 remap 造成键不匹配。 */
function contentKey(file) {
  return String(file).replace(/\\/g, '/').replace(/\/+$/, '')
}


/** 当前分支名（游离 HEAD 时给出 'main' 兜底，跟以前的行为一致）。 */
async function currentBranch(repo) {
  const raw = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const name = String(raw || '').trim()
  return name && name !== 'HEAD' ? name : 'main'
}

/**
 * 本机领先远端多少提交。
 * 不能把分支名写死成 origin/main（以前就是这么写的，分支叫 master 或改了名时「领先」永远算 0）。
 * 优先用上游追踪（HEAD --not @{upstream}），没有上游时用当前分支对应的 origin/<分支>。
 */
async function aheadCount(repo) {
  const parse = (s) => Number(String(s || '').trim()) || 0
  const viaUpstream = await git(repo, ['rev-list', '--count', 'HEAD', '--not', '@{upstream}'])
  if (viaUpstream) return parse(viaUpstream)
  const branch = await currentBranch(repo)
  return parse(await git(repo, ['rev-list', '--count', 'HEAD', '--not', `origin/${branch}`]))
}

/** action 白名单：单个动作，或 all=一次性生成三个脚本。 */


/** 远端地址只接受三种写法，别的一律拒（避免把乱七八糟的东西塞进 git remote）。 */
const REMOTE_RE = /^(git@[\w.\-]+:[^\s]+|ssh:\/\/[^\s]+|https:\/\/[^\s]+)$/i

/* ---------- 0.4.100：配额满自动建新仓续推（host 侧） ----------
 * 分工：host 侧负责建仓、写指针、切本机 origin；执行体（runtime/*.ps1）在 push 命中
 * 配额拒绝时调 POST /config-sync/create-repo，下一轮 push 读指针文件推到新地址。
 * 跨机发现新地址靠仓库内 config-sync-pointer.json（随 capture/apply 同步）。
 */

/** Gitee REST base：环境变量 GITEE_API_BASE 优先 → settings 兜底 → 官方 v5。三类请求共用。 */
function giteeApiBaseOf(settings) {
  const env = String(process.env.GITEE_API_BASE || '').trim().replace(/\/+$/, '')
  if (env) return env
  const cfg = String((settings && settings.giteeApiBase) || '').trim().replace(/\/+$/, '')
  if (cfg) return cfg
  return GITEE_API_BASE_DEFAULT
}

/** git push stderr 是否命中配额拒绝。 */
export function isQuotaError(text) {
  return QUOTA_RE.test(String(text || ''))
}

/** 指针文件放仓库根，随仓库内容被 capture/apply 同步。 */
function pointerPathOf(repo) {
  return repo ? join(repo, POINTER_NAME) : ''
}

export function readPointer(repo) {
  const p = pointerPathOf(repo)
  const j = p && isFile(p) ? readJson(p) : null
  if (!j || typeof j !== 'object') return null
  return {
    activeRemoteUrl: typeof j.activeRemoteUrl === 'string' ? j.activeRemoteUrl : '',
    sequence: Number.isFinite(Number(j.sequence)) ? Number(j.sequence) : 1,
    updatedAt: typeof j.updatedAt === 'string' ? j.updatedAt : '',
  }
}

/** 写指针。sequence 未显式给出时按当前指针自动 +1（首次为 1），updatedAt 始终写 ISO。 */
export function writePointer(repo, info) {
  const p = pointerPathOf(repo)
  if (!p) return ''
  const input = info && typeof info === 'object' ? info : { activeRemoteUrl: String(info || '') }
  const prev = readPointer(repo)
  const sequence = Number.isFinite(Number(input.sequence))
    ? Number(input.sequence)
    : (prev ? prev.sequence + 1 : 1)
  const activeRemoteUrl = String(input.activeRemoteUrl || '')
  const payload = JSON.stringify({ activeRemoteUrl, sequence, updatedAt: new Date().toISOString() }, null, 2) + '\n'
  writeFileSync(p, payload, 'utf8')
  return p
}

/** 按已有仓库名取 <prefix>-N 的最大 N 递增，得到下一个仓库名；无匹配时从 <prefix>-2 起。 */
export function nextRepoName(existingNames, prefix) {
  const p = String(prefix || 'config')
  const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp('^' + esc + '-(\\d+)$', 'i')
  let maxN = 1
  for (const it of (Array.isArray(existingNames) ? existingNames : [])) {
    const name = String((it && typeof it === 'object' && (it.name || it.path)) || it || '')
    const m = re.exec(name)
    if (m) maxN = Math.max(maxN, Number(m[1]))
  }
  return `${p}-${maxN + 1}`
}

/**
 * 纯函数：调用 Gitee REST 建仓。fetchImpl 可注入（默认全局 fetch），便于脱离宿主做 smoke 测试。
 * 返回 { name, full_name, url, ssh_url, html_url, json }。
 */
export async function createRepo(options) {
  const opts = options || {}
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch
  const base = String(opts.apiBase || '').trim().replace(/\/+$/, '') || GITEE_API_BASE_DEFAULT
  const name = String(opts.name || '')
  if (!name) throw new Error('createRepo: name is required')
  const url = new URL(base + '/user/repos')
  if (opts.token) url.searchParams.set('access_token', String(opts.token))
  const body = {
    name,
    private: opts.private === false ? 'false' : 'true',
    auto_init: opts.autoInit === true ? 'true' : 'false',
  }
  const res = await fetchImpl(url.toString(), {
    method: 'POST',
    headers: { Accept: 'application/json', 'User-Agent': PACKAGE_ID, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: new URLSearchParams(body).toString(),
  })
  const raw = await res.text()
  let json = null
  try { json = raw ? JSON.parse(raw) : null } catch { json = null }
  if (!res.ok) {
    const msg = String((json && (json.message || json.error)) || raw || '').slice(0, 200)
    throw new Error(`Gitee repo creation failed (${res.status}): ${msg}`)
  }
  return {
    name: String((json && json.name) || name),
    full_name: String((json && json.full_name) || ''),
    url: String((json && (json.html_url || json.ssh_url || json.clone_url)) || ''),
    ssh_url: String((json && json.ssh_url) || ''),
    html_url: String((json && json.html_url) || ''),
    json,
  }
}

/** 配额标记文件放本机 dshHome（不入仓库）：执行体 push 命中配额写它，建仓成功后清它。 */
function quotaMarkerPathOf(dshHome) {
  return join(dshHome, QUOTA_MARKER_NAME)
}

function readQuotaMarker(dshHome) {
  const p = quotaMarkerPathOf(dshHome)
  const j = isFile(p) ? readJson(p) : null
  return j && typeof j === 'object' ? j : null
}

function writeQuotaMarker(dshHome, info) {
  const p = quotaMarkerPathOf(dshHome)
  const payload = JSON.stringify({ quotaHit: true, at: new Date().toISOString(), ...(info || {}) }, null, 2) + '\n'
  writeFileSync(p, payload, 'utf8')
  return p
}

function clearQuotaMarker(dshHome) {
  try { unlinkSync(quotaMarkerPathOf(dshHome)) } catch { }
}

/** 统一的 Gitee REST 请求：access_token 走 query（Gitee 原生鉴权，DELETE 也能用）。 */
async function giteeApi(method, pathname, token, body, settings, fetchImpl) {
  const base = giteeApiBaseOf(settings)
  const url = new URL(pathname.startsWith('http') ? pathname : base + pathname)
  if (token) url.searchParams.set('access_token', token)
  const init = { method, headers: { Accept: 'application/json', 'User-Agent': PACKAGE_ID } }
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8'
    init.body = new URLSearchParams(body).toString()
  }
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  const res = await doFetch(url.toString(), init)
  const raw = await res.text()
  let json = null
  try { json = raw ? JSON.parse(raw) : null } catch { json = null }
  return { ok: res.ok, status: res.status, json, text: raw }
}

/** Gitee 有速率限制：429 指数退避重试。 */
async function giteeApiWithRetry(method, pathname, token, body, settings, fetchImpl) {
  const maxAttempts = 4
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const r = await giteeApi(method, pathname, token, body, settings, fetchImpl)
    if (r.status !== 429) return r
    if (attempt === maxAttempts - 1) return r
    await new Promise((resolve) => setTimeout(resolve, 800 * (2 ** attempt)))
  }
  return { ok: false, status: 429, json: null, text: 'rate limited' }
}

/* ---------- 0.4.101：建仓后自动清理最老仓（保留最近 N 个，活跃仓永不删） ---------- */

/** 仓库名序号：<prefix> → 0，<prefix>-N → N；不匹配返回 null。 */
function repoSequenceOf(repo, prefix) {
  const name = String((repo && repo.name) || '')
  if (!name) return null
  const esc = String(prefix || 'config').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp('^' + esc + '(?:-(\\d+))?$', 'i').exec(name)
  if (!m) return null
  return m[1] === undefined ? 0 : Number(m[1])
}

/** activeRemoteUrl 是否指向这个仓：/{name}.git、:{name}.git 或以 /{name} 结尾。 */
function isActiveRepo(repo, activeRemoteUrl) {
  const name = String((repo && repo.name) || '')
  const url = String(activeRemoteUrl || '')
  if (!name || !url) return false
  return url.includes('/' + name + '.git')
    || url.includes(':' + name + '.git')
    || url.endsWith('/' + name)
}

/** keepRepoCount：非法/缺省 → 2，其余 clamp 到 >=1 的整数。 */
function keepCountOf(settings) {
  const n = Number(settings && settings.keepRepoCount)
  if (!Number.isFinite(n)) return 2
  return Math.max(1, Math.floor(n))
}

/**
 * 纯函数：算出保留 / 待删 / 受保护的仓。数组元素是原 repo 对象引用。
 * 排序：序号升序（无序号在前），序号相同按 created_at 升序。
 * keep = 序号最大的 N 个；remove = 其余排除 protected；protected = 活跃仓。
 */
export function planCleanup(repos, settings, activeRemoteUrl) {
  const prefix = String((settings && settings.repoNamePrefix) || 'config')
  const keepCount = keepCountOf(settings)
  const matched = []
  for (const repo of (Array.isArray(repos) ? repos : [])) {
    const seq = repoSequenceOf(repo, prefix)
    if (seq === null) continue
    matched.push({ repo, seq })
  }
  matched.sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq
    const ca = String((a.repo && a.repo.created_at) || '')
    const cb = String((b.repo && b.repo.created_at) || '')
    return ca < cb ? -1 : (ca > cb ? 1 : 0)
  })
  const protectedRepos = matched.filter((x) => isActiveRepo(x.repo, activeRemoteUrl)).map((x) => x.repo)
  const protectedSet = new Set(protectedRepos)
  const cut = Math.max(0, matched.length - keepCount)
  const keep = matched.slice(cut).map((x) => x.repo)
  const remove = matched.slice(0, cut).map((x) => x.repo).filter((r) => !protectedSet.has(r))
  return { keep, remove, protected: protectedRepos }
}

/**
 * 真删旧仓：列仓 → planCleanup → DELETE（429 走 giteeApiWithRetry 退避）。
 * fetchImpl 可注入，dryRun 只返回计划不发 DELETE。
 */
export async function cleanupOldRepos(options) {
  const opts = options || {}
  const dshHome = opts.dshHome
  const config = opts.config
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch
  const dryRun = opts.dryRun === true
  const settings = readSettings(dshHome)
  const token = settings.giteeCreateToken
  if (!token) throw new Error(t('没有配置 Gitee 建仓令牌（giteeCreateToken）', 'No Gitee create token configured (giteeCreateToken)'))
  const list = await giteeApiWithRetry('GET', '/user/repos?per_page=100&page=1', token, undefined, settings, fetchImpl)
  if (!list.ok) throw new Error(t(
    `列 Gitee 仓库失败（${list.status}）：${String((list.json && list.json.message) || list.text || '').slice(0, 200)}`,
    `Failed to list Gitee repos (${list.status}): ${String((list.json && list.json.message) || list.text || '').slice(0, 200)}`,
  ))
  const repos = Array.isArray(list.json) ? list.json : []
  const repo = resolveRepo(config?.repoPath, dshHome).repo || settings.repoPath || ''
  const pointer = readPointer(repo)
  const activeRemoteUrl = (pointer && pointer.activeRemoteUrl) || settings.remoteUrl || ''
  const plan = planCleanup(repos, settings, activeRemoteUrl)
  const nameOf = (r) => String((r && r.name) || '')
  const result = {
    ok: true,
    kept: plan.keep,
    removed: [],
    errors: [],
    keptNames: plan.keep.map(nameOf),
    removedNames: [],
    activeRemoteUrl,
    keepRepoCount: keepCountOf(settings),
    dryRun,
  }
  if (dryRun) {
    result.removed = plan.remove
    result.removedNames = plan.remove.map(nameOf)
    return result
  }
  for (const repoObj of plan.remove) {
    const name = nameOf(repoObj)
    const full = String((repoObj && repoObj.full_name) || '')
    const owner = full.includes('/') ? full.split('/')[0] : ''
    if (!owner) {
      result.errors.push(t(`仓库 ${name} 缺 full_name，无法删除`, `Repo ${name} has no full_name; skipped`))
      continue
    }
    const r = await giteeApiWithRetry(
      'DELETE', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      token, undefined, settings, fetchImpl,
    )
    if (r.ok) {
      result.removed.push(repoObj)
      result.removedNames.push(name)
    } else {
      result.errors.push(t(
        `删除仓库 ${name} 失败（${r.status}）：${String((r.json && r.json.message) || r.text || '').slice(0, 200)}`,
        `Failed to delete repo ${name} (${r.status}): ${String((r.json && r.json.message) || r.text || '').slice(0, 200)}`,
      ))
    }
  }
  result.ok = result.errors.length === 0
  return result
}

/** 建仓：列已有仓库取 <prefix>-N 最大序号 → POST 建仓 → 写指针 → 切本机 origin。 */
async function createGiteeRepo(dshHome, config, reason) {
  const settings = readSettings(dshHome)
  const token = settings.giteeCreateToken
  if (!token) throw new Error(t('没有配置 Gitee 建仓令牌（giteeCreateToken）', 'No Gitee create token configured (giteeCreateToken)'))
  const prefix = settings.repoNamePrefix || 'config'
  const list = await giteeApiWithRetry('GET', '/user/repos?per_page=100&page=1', token, undefined, settings)
  if (!list.ok) throw new Error(t(
    `列 Gitee 仓库失败（${list.status}）：${String((list.json && list.json.message) || list.text || '').slice(0, 200)}`,
    `Failed to list Gitee repos (${list.status}): ${String((list.json && list.json.message) || list.text || '').slice(0, 200)}`,
  ))
  const name = nextRepoName(Array.isArray(list.json) ? list.json : [], prefix)
  let created
  try {
    created = await createRepo({ apiBase: giteeApiBaseOf(settings), token, name, private: true, autoInit: false })
  } catch (error) {
    throw new Error(t(
      `Gitee 建仓失败：${String((error && error.message) || error).slice(0, 200)}`,
      `Gitee repo creation failed: ${String((error && error.message) || error).slice(0, 200)}`,
    ))
  }
  const activeRemoteUrl = created.ssh_url || created.html_url || created.url || ''
  const repo = resolveRepo(config?.repoPath, dshHome).repo || settings.repoPath || ''
  const pointerPath = writePointer(repo, { activeRemoteUrl, sequence: Number(name.slice(name.lastIndexOf('-') + 1)) || 2 })
  let gitSet = false
  if (repo && isDir(join(repo, '.git')) && activeRemoteUrl) {
    const cur = await git(repo, ['remote', 'get-url', 'origin'])
    const args = cur === null
      ? ['-C', repo, 'remote', 'add', 'origin', activeRemoteUrl]
      : ['-C', repo, 'remote', 'set-url', 'origin', activeRemoteUrl]
    const result = await new Promise((resolve) => {
      execFile(resolveGitExe(), args, { windowsHide: true, timeout: 20000 }, (err, _out, stderr) => resolve({ err, stderr }))
    })
    if (!result.err) {
      gitSet = true
      writeSettings(dshHome, { ...settings, remoteUrl: activeRemoteUrl })
    }
  }
  clearQuotaMarker(dshHome)
  // 0.4.101：建仓并切 origin 成功后按需清理旧仓。清理失败不能让建仓整体失败。
  let cleanup = null
  if (settings.autoCleanupOldRepos === true) {
    try {
      cleanup = await cleanupOldRepos({ dshHome, config, dryRun: false })
    } catch (error) {
      cleanup = {
        ok: false,
        kept: [], removed: [], errors: [String((error && error.message) || error)],
        keptNames: [], removedNames: [],
      }
    }
  }
  return {
    name,
    sequence: Number(name.slice(name.lastIndexOf('-') + 1)) || 2,
    activeRemoteUrl,
    pointerPath,
    gitRemoteSet: gitSet,
    reason: String(reason || ''),
    at: new Date().toISOString(),
    cleanup,
  }
}

async function handleCreateRepo(req, res, config) {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
    const result = await createGiteeRepo(dshHome, config, body.reason)
    invalidateStatusCache()
    sendJson(res, 200, { ok: true, ...result })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/** 0.4.101：清理旧仓。POST {dryRun?:boolean}；预览或真删。 */
async function handleCleanupRepos(req, res, config) {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
    const result = await cleanupOldRepos({ dshHome, config, dryRun: body.dryRun === true })
    invalidateStatusCache()
    sendJson(res, 200, result)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/** 当前生效远端 / 序号 / 是否配额满：来自指针文件 + 本机配额标记 + git origin。 */
async function handleRemoteStatus(req, res, config) {
  if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'GET only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const settings = readSettings(dshHome)
  const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
  const pointer = readPointer(repo) || { activeRemoteUrl: '', sequence: 0, updatedAt: '' }
  const marker = readQuotaMarker(dshHome)
  const gitUrl = repo ? await git(repo, ['remote', 'get-url', 'origin']) : null
  sendJson(res, 200, {
    ok: true,
    activeRemoteUrl: pointer.activeRemoteUrl || gitUrl || settings.remoteUrl || '',
    sequence: pointer.sequence,
    pointerUpdatedAt: pointer.updatedAt,
    pointerPath: pointerPathOf(repo),
    quotaFull: Boolean(marker && marker.quotaHit),
    quotaAt: marker ? marker.at : '',
    autoCreateRepoOnQuota: settings.autoCreateRepoOnQuota === true,
    repoNamePrefix: settings.repoNamePrefix || 'config',
    giteeApiBase: giteeApiBaseOf(settings),
    autoCleanupOldRepos: settings.autoCleanupOldRepos === true,
    keepRepoCount: keepCountOf(settings),
  })
}

/**
 * 保存仓库路径 / 远端地址 / 私钥路径。三样都可以单独改，也可以一起改。
 * 顺序：先校验 → 写设置文件 → 改 git remote（失败就回滚设置文件），不会留下半截状态。
 */
async function handleSettings(req, res, config) {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const file = settingsPath(dshHome)
  const prevRaw = isFile(file) ? readFileSync(file, 'utf8') : null
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k)
    const before = readSettings(dshHome)

    let repoPath = before.repoPath
    if (has('repoPath')) {
      repoPath = String(body.repoPath || '').trim().replace(/[\\/]+$/, '')
      if (!repoPath) throw new Error(t('仓库路径不能为空', 'Repo path cannot be empty'))
      // 新机器上这个目录常常还不存在、或者是个空目录（等着首次拉取去初始化）：都允许存。
      // 只有「已经有别的东西、又明显不是 dsh-config 仓库」才拒，免得住错地方把人家目录写乱。
      // 判据统一交给 repoPhase，跟面板、体检那边保持同一套口径；带 .git\HEAD 的目录
      // （可能正克隆到一半）也放行，否则刚 init 完的目录会被拒。
      if (repoPath && repoPhase(repoPath) === 'unusable' && !isFile(join(repoPath, '.git', 'HEAD'))) {
        throw new Error(t(
          `这个目录里已经有别的东西，又不像 dsh-config 仓库（缺 apply.ps1 或 profile\\package.json）：${repoPath}`,
          `That directory already holds something else and does not look like a dsh-config repo (no apply.ps1 or profile\\package.json): ${repoPath}`,
        ))
      }
    }

    let remoteUrl = before.remoteUrl
    if (has('remoteUrl')) {
      remoteUrl = String(body.remoteUrl || '').trim()
      if (!remoteUrl) throw new Error(t('远端地址不能为空', 'Remote URL cannot be empty'))
      if (!REMOTE_RE.test(remoteUrl)) throw new Error(t('远端地址只支持 git@host:path、ssh:// 或 https:// 三种写法', 'Remote URL must be git@host:path, ssh:// or https://'))
    }

    let sshKey = before.sshKey
    if (has('sshKey')) {
      sshKey = String(body.sshKey || '').trim()
      if (sshKey && !isFile(sshKey)) throw new Error(t(`私钥文件不存在：${sshKey}`, `Private key file does not exist: ${sshKey}`))
    }

    // 更新令牌：私有仓库读清单/下包要用。字段没给就沿用原值，明确 clearUpdateToken 才清空。
    let updateToken = before.updateToken
    if (body.clearUpdateToken === true) updateToken = ''
    else if (has('updateToken')) updateToken = String(body.updateToken || '').trim()

    // 更新清单地址：留空=用内置默认；填了必须 http(s)，免得写成半截路径
    let updateManifestUrl = before.updateManifestUrl
    if (body.clearUpdateManifestUrl === true) updateManifestUrl = ''
    else if (has('updateManifestUrl')) {
      updateManifestUrl = String(body.updateManifestUrl || '').trim()
      if (updateManifestUrl && !/^https?:\/\//i.test(updateManifestUrl)) {
        throw new Error(t('清单地址只能是 http(s) 链接；想用内置默认地址就留空', 'The manifest URL must be an http(s) link; leave it empty to use the built-in default'))
      }
    }

    // 备份根：留空 = 恢复默认 <DshHome>\backups；填了必须是绝对路径（相对路径会随 cwd 漂）
    let backupRoot = before.backupRoot
    if (body.clearBackupRoot === true) backupRoot = ''
    else if (has('backupRoot')) {
      backupRoot = String(body.backupRoot || '').trim().replace(/[\\/]+$/, '')
      if (backupRoot && !isAbsolute(backupRoot)) {
        throw new Error(t('备份目录要填绝对路径（例如 D:\\DSH备份）', 'The backup folder must be an absolute path (e.g. D:\\DSH-backups)'))
      }
      if (/["\r\n]/.test(backupRoot)) throw new Error(t('备份路径里不能含引号或换行', 'The backup path must not contain quotes or newlines'))
    }

    // 默认工作区：留空 = 自动（找名字/路径是 default-workspace 的工作区）；off = 不干预；
    // 其它值按工作区 ID 或绝对路径匹配，匹配不到时脚本会跳过并记日志，不会乱指。
    let defaultWorkspace = before.defaultWorkspace
    if (body.clearDefaultWorkspace === true) defaultWorkspace = ''
    else if (has('defaultWorkspace')) {
      defaultWorkspace = String(body.defaultWorkspace || '').trim()
      if (/["\r\n]/.test(defaultWorkspace)) throw new Error(t('默认工作区里不能含引号或换行', 'The default workspace must not contain quotes or newlines'))
    }

    // 两个自动化开关：只能布尔；字段没给就沿用原值（面板保存单个字段时不会把开关冲掉）
    const autoPull = has('autoPull') ? body.autoPull === true : before.autoPull
    const autoPush = has('autoPush') ? body.autoPush === true : before.autoPush
    const autoRestart = has('autoRestart') ? body.autoRestart !== false : before.autoRestart
    // 0.3.76：会话投影缓存守卫开关，字段没给就沿用原值
    const cacheGuard = has('cacheGuard') ? body.cacheGuard !== false : before.cacheGuard
    // 0.4.100：配额满自动建仓续推三件套 + Gitee base 覆盖。字段没给就沿用原值。
    const autoCreateRepoOnQuota = has('autoCreateRepoOnQuota') ? body.autoCreateRepoOnQuota === true : before.autoCreateRepoOnQuota
    let giteeCreateToken = before.giteeCreateToken
    if (body.clearGiteeCreateToken === true) giteeCreateToken = ''
    else if (has('giteeCreateToken')) giteeCreateToken = String(body.giteeCreateToken || '').trim()
    let repoNamePrefix = before.repoNamePrefix
    if (has('repoNamePrefix')) {
      repoNamePrefix = String(body.repoNamePrefix || '').trim() || 'config'
      if (!/^[A-Za-z0-9_.\-]+$/.test(repoNamePrefix)) throw new Error(t('仓库名前缀只能含字母、数字、点、下划线、连字符', 'Repo name prefix allows only letters, digits, dot, underscore and hyphen'))
    }
    let giteeApiBase = before.giteeApiBase
    if (body.clearGiteeApiBase === true) giteeApiBase = ''
    else if (has('giteeApiBase')) {
      giteeApiBase = String(body.giteeApiBase || '').trim().replace(/\/+$/, '')
      if (giteeApiBase && !/^https?:\/\//i.test(giteeApiBase)) throw new Error(t('Gitee API 地址只能是 http(s) 链接；想用官方默认就留空', 'Gitee API base must be an http(s) link; leave empty for the official default'))
    }
    // 0.4.101：建仓后自动清理旧仓（默认关）+ 保留数量（clamp >=1）
    const autoCleanupOldRepos = has('autoCleanupOldRepos') ? body.autoCleanupOldRepos === true : before.autoCleanupOldRepos
    let keepRepoCount = before.keepRepoCount
    if (has('keepRepoCount')) {
      const n = Number(body.keepRepoCount)
      keepRepoCount = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 2
    }

    if (!has('repoPath') && !has('remoteUrl') && !has('sshKey') &&
        !has('autoPull') && !has('autoPush') && !has('autoRestart') &&
        !has('backupRoot') && !has('defaultWorkspace') && !has('cacheGuard') &&
        !has('updateToken') && !has('updateManifestUrl') && body.clearUpdateToken !== true && body.clearUpdateManifestUrl !== true && body.clearBackupRoot !== true && body.clearDefaultWorkspace !== true &&
        !has('autoCreateRepoOnQuota') && !has('giteeCreateToken') && !has('repoNamePrefix') && !has('giteeApiBase') &&
        !has('autoCleanupOldRepos') && !has('keepRepoCount') &&
        body.clearGiteeCreateToken !== true && body.clearGiteeApiBase !== true) {
      throw new Error(t(
        '没有要保存的字段（repoPath / remoteUrl / sshKey / autoPull / autoPush / autoRestart / backupRoot / defaultWorkspace / cacheGuard / updateToken / updateManifestUrl / autoCreateRepoOnQuota / giteeCreateToken / repoNamePrefix / giteeApiBase / autoCleanupOldRepos / keepRepoCount 至少给一个）',
        'Nothing to save (provide at least one of repoPath / remoteUrl / sshKey / autoPull / autoPush / autoRestart / backupRoot / defaultWorkspace / cacheGuard / updateToken / updateManifestUrl / autoCreateRepoOnQuota / giteeCreateToken / repoNamePrefix / giteeApiBase / autoCleanupOldRepos / keepRepoCount)',
      ))
    }

    // 新仓库路径一落盘，后面的 git remote 要对它做，别用改之前解析出来的旧仓库。
    const repo = repoPath || (resolveRepo(config?.repoPath, dshHome).repo || '')
    writeSettings(dshHome, { repoPath, remoteUrl, sshKey, autoPull, autoPush, autoRestart, updateToken, updateManifestUrl, backupRoot, defaultWorkspace, cacheGuard, autoCreateRepoOnQuota, giteeCreateToken, repoNamePrefix, giteeApiBase, autoCleanupOldRepos, keepRepoCount })

    const changed = {
      repoPath: before.repoPath !== repoPath,
      remoteUrl: before.remoteUrl !== remoteUrl,
      sshKey: before.sshKey !== sshKey,
      autoPull: before.autoPull !== autoPull,
      autoPush: before.autoPush !== autoPush,
      backupRoot: before.backupRoot !== backupRoot,
      defaultWorkspace: before.defaultWorkspace !== defaultWorkspace,
      cacheGuard: before.cacheGuard !== cacheGuard,
      autoCreateRepoOnQuota: before.autoCreateRepoOnQuota !== autoCreateRepoOnQuota,
      giteeCreateToken: before.giteeCreateToken !== giteeCreateToken,
      repoNamePrefix: before.repoNamePrefix !== repoNamePrefix,
      giteeApiBase: before.giteeApiBase !== giteeApiBase,
      autoCleanupOldRepos: before.autoCleanupOldRepos !== autoCleanupOldRepos,
      keepRepoCount: before.keepRepoCount !== keepRepoCount,
    }
    let gitSet = null
    if (repo && isDir(join(repo, '.git')) && remoteUrl) {
      const current = await git(repo, ['remote', 'get-url', 'origin'])
      if (current !== remoteUrl) {
        // 没有 origin 的新仓库（拷目录/解 tgz 得来的、不是 clone 的）不能 set-url，要先 add。
        const args = current === null
          ? ['-C', repo, 'remote', 'add', 'origin', remoteUrl]
          : ['-C', repo, 'remote', 'set-url', 'origin', remoteUrl]
        const result = await new Promise((resolve) => {
          execFile(resolveGitExe(), args,
            { windowsHide: true, timeout: 20000 }, (err, _out, stderr) => resolve({ err, stderr }))
        })
        if (result.err) {
          // 回滚：设置文件恢复原样，别让面板显示一个 git 并未采用的地址
          if (prevRaw === null) { try { unlinkSync(file) } catch { } } else { writeFileSync(file, prevRaw, 'utf8') }
          throw new Error(t(
            `${current === null ? 'git remote add' : 'git remote set-url'} 失败：${String(result.stderr || result.err.message || result.err).trim()}`,
            `${current === null ? 'git remote add' : 'git remote set-url'} failed: ${String(result.stderr || result.err.message || result.err).trim()}`,
          ))
        }
        gitSet = remoteUrl
      }
    }

    const sshKey2 = sshKey || defaultSshKey()
    const response = {
      ok: true,
      changed,
      gitRemoteSet: Boolean(gitSet),
      repo: {
        path: repo || '',
        exists: Boolean(repo) && isRepoDir(repo),
        source: repoPath ? 'settings' : (resolveRepo(config?.repoPath, dshHome).source || 'none'),
        hasGit: Boolean(repo) && isDir(join(repo, '.git')),
        hasSync: Boolean(repo) && isFile(join(repo, 'sync.ps1')),
      },
      remote: {
        url: remoteUrl,
        sshKey: sshKey2,
        sshKeyExists: Boolean(sshKey2) && isFile(sshKey2),
        sshKeyFrom: sshKey ? 'settings' : (sshKey2 ? 'default' : 'none'),
        updateTokenSet: Boolean(updateToken),
        updateManifestUrl: updateManifestUrl || '',
        backupRoot: backupRoot || backupRootOf(dshHome, { backupRoot: '' }),
        backupRootCustom: Boolean(backupRoot),
        defaultWorkspace: defaultWorkspace,
        defaultWorkspaceAuto: !defaultWorkspace,
        settingsPath: file,
        autoCreateRepoOnQuota,
        giteeCreateTokenSet: Boolean(giteeCreateToken),
        repoNamePrefix,
        giteeApiBase: giteeApiBaseOf({ giteeApiBase }),
        autoCleanupOldRepos,
        keepRepoCount,
      },
    }
    // autoPull/autoPush 开关变更时，若已开启则立即判断并排队（不等 2 分钟周期）
    // shouldCloseDsh: false —— 用户只是在面板改开关，不想自动退出 DSH
    if (changed.autoPull || changed.autoPush) {
      const repoPathResolved = repo || resolveRepo(config?.repoPath, dshHome).repo || ''
      const appRoot = resolveAppRoot(config?.appRoot) || ''
      const newSettings = readSettings(dshHome)
      if (repoPathResolved && isDir(join(repoPathResolved, '.git'))) {
        await checkAndQueueAutoSync(dshHome, config, newSettings, repoPathResolved, appRoot, { isManualTrigger: true, shouldCloseDsh: false })
      }
    }
    invalidateStatusCache(); sendJson(res, 200, response)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/**
 * 插件自身的更新检查。
 *
 * 老版本机器上怎么知道有新版本：插件每次打开面板（以及每 30 分钟）读一次云端仓库根目录的
 * version.json，只比版本号，几百字节，不拉整包。有新版 → 面板标题下多一条「有新版本 x.y.z」
 * 和「更新」按钮；点更新才真正下载 tgz（带 sha256 校验）。
 */
const updateState = {
  checkedAt: 0,
  checking: false,
  manifest: null,   // { version, notes, releasedAt, tgz, sha256 }
  error: '',
  requestUrl: '',   // 用户配置的清单地址（空 = 用内置候选列表）
  url: '',          // 这次实际读到清单的源（tgz 的相对地址按它解析）
  sources: [],      // 依次试过的源与各自结果，面板要能看见"为什么不通"
  // DSH 运行中把包装好之后记在这里：{ version, at, backup, log }
  // 只是本进程内存态：重启后 PLUGIN_VERSION 就是新版本，自然不需要它了
  liveInstall: null,
  // 只下载、不安装时记在这里：{ version, sha256, file, size, at, url }
  // 覆盖插件目录的动作留到 DSH 退出后（post-exit -Mode update），
  // 因为运行中覆盖会让宿主重建插件树、把用户正在看的面板卸载掉。
  prepared: null,
  // 0.4.29 版本回退：已经下好的旧版包 { version, file, size, sha256, at, from, url }
  // 与 prepared 分开记，免得「下载了新版」与「下载了旧版」互相覆盖对方的 ready 判断。
  rollbackPrepared: null,
}

function versionParts(v) {
  return String(v || '').replace(/^v/i, '').split(/[.\-+]/).map((x) => Number(String(x).replace(/[^0-9]/g, '')) || 0)
}

/** a>b 返回 1，相等 0，a<b 返回 -1。 */
function compareVersion(a, b) {
  const pa = versionParts(a)
  const pb = versionParts(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

/**
 * 0.3.89：npm registry 的 tarball 地址（双源）。npm 包与 GitHub release 的 tgz 是同一份
 * 发布产物（实测 sha256 完全一致），GitHub release 不通时自动从 npm 取。两个源都列：
 * npmmirror 国内快、但发版后有同步窗口期会短暂 404；官方 registry 更权威、不受镜像延迟影响。
 * 清单里的权威 sha256 照常校验，换源不放宽校验。
 */
function npmTgzUrls(version) {
  // npm 按 semver 规范化版本号：0.4.01 → 0.4.1（数字段去前导零）。
  // 版本号本身在 version.json / GitHub release / market 里保留用户指定的 0.4.01，
  // 但拼 npm tarball 文件名必须用规范化后的版本，否则兜底下载 404。
  const raw = String(version || '').trim()
  const semver = raw.replace(/^(\d+)\.(\d+)\.(\d+)/, (_m, a, b, c) => `${Number(a)}.${Number(b)}.${Number(c)}`)
  const v = semver.replace(/[^0-9A-Za-z.+\-]/g, '')
  if (!v) return []
  const f = `dsh-config-sync-plugin-${v}.tgz`
  return [
    `https://registry.npmmirror.com/dsh-config-sync-plugin/-/${f}`,
    `https://registry.npmjs.org/dsh-config-sync-plugin/-/${f}`,
  ]
}

/**
 * 0.4.29 版本回退：npm packument 双源。
 *
 * 为什么回退不读 version.json：它只有**最新一版**的 version/sha256，没有历史。
 * market-index.json 有历史版本号，但每项只有 {version, publishTimestamp, source.commit}，
 * **没有哈希** —— 拿它回退等于装一个不校验的包。
 * npm packument 每版都带 dist.tarball 与 dist.integrity（sha512），是唯一"版本号 + 可校验"的来源。
 */
function npmPackumentUrls() {
  return [
    'https://registry.npmmirror.com/dsh-config-sync-plugin',
    'https://registry.npmjs.org/dsh-config-sync-plugin',
  ]
}

/** 读 npm packument（双源依次试）。返回 { ok, json, url } 或 { ok:false, error, tried } */
async function fetchPackument() {
  if (typeof fetch !== 'function') return { ok: false, error: t('当前运行环境没有 fetch，读不到版本清单', 'fetch is unavailable — cannot read the version list'), tried: [] }
  const tried = []
  for (const url of npmPackumentUrls()) {
    try {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctrl ? setTimeout(() => { try { ctrl.abort() } catch { } }, 20 * 1000) : null
      let res
      try {
        res = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      if (!json || !json.versions || typeof json.versions !== 'object') throw new Error(t('返回里没有 versions', 'the response has no "versions"'))
      tried.push({ url, host: (() => { try { return new URL(url).host } catch { return url } })(), ok: true })
      return { ok: true, json, url, tried }
    } catch (error) {
      tried.push({
        url,
        host: (() => { try { return new URL(url).host } catch { return url } })(),
        ok: false,
        error: String((error && error.message) || error),
      })
    }
  }
  const detail = tried.map((x) => `${x.host}：${x.error}`).join('；')
  return { ok: false, error: t(`两个 npm 源都读不到版本清单（${detail}）`, `Neither npm registry could return the version list (${detail})`), tried }
}

function stripReleaseMarkdown(text) {
  return String(text || '')
    .replace(/\[([^\]]+)\]\((?:https?:)?\/\/[^)]+\)/g, '$1')
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\u0060[^\u0060]*\u0060/g, '')
    .replace(/\*\*|__|~~|\*|_|\u0060/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

function releaseBodyLines(body) {
  const out = []
  const rawLines = String(body || '').replace(/\r\n?/g, '\n').split('\n')
  for (let line of rawLines) {
    let x = line.trim()
    if (!x) continue
    if (/^#{1,6}\s/.test(x)) continue
    if (/^>\s?/.test(x)) x = x.replace(/^>\s?/, '').trim()
    if (x === '---' || x === '***' || x === '___') continue
    if (/^\|.*\|$/.test(x)) continue
    if (/^\u0060\u0060\u0060/.test(x)) continue
    // 版本号行（如 0.4.67 修复…）不能被当成编号列表，否则 "0." 会被吃掉
    if (!/^\d+\.\d+\.\d+/.test(x)) x = x.replace(/^([-*•]\s+|\d+[.)]\s*|\d+\s*、\s*)/, '').trim()
    x = x.replace(/\*\*|__|~~|\u0060/g, '')
    if (!x) continue
    if (/^[\p{P}\p{S}]+$/u.test(x)) continue
    out.push(x)
  }
  return out
}

function clipCnText(text, max = 40) {
  const s = stripReleaseMarkdown(text)
  const cn = Array.from(s).filter((ch) => /[\u3400-\u9fff]/.test(ch)).length
  if (!cn) return ''
  return Array.from(s).slice(0, max).join('') + (Array.from(s).length > max ? '…' : '')
}

function clipEnText(text, max = 160) {
  let s = stripReleaseMarkdown(text)
  s = s.replace(/https?:\/\/[^\s)]+/gi, '').replace(/\b[\w.-]+@[\w.-]+\b/g, '').trim()
  if (!/(?:[A-Za-z][A-Za-z'’-]*\s+){3,}[A-Za-z][A-Za-z'’-]*/u.test(s)) return ''
  if (/[\u3400-\u9fff]/.test(s) && (s.match(/[A-Za-z]+/g) || []).length < 4) return ''
  return s.length > max ? s.slice(0, max).replace(/\s+\S*$/, '') + '…' : s
}

export function summarizeReleaseNotes(body, version) {
  const lines = releaseBodyLines(body)
  if (!lines.length) return { zh: '历史版本', en: 'Historical version', fullZh: '', fullEn: '' }
  const zhLines = lines.filter((x) => /[\u3400-\u9fff]/.test(x))
  const enLines = lines.filter((x) => !/[\u3400-\u9fff]/.test(x))
  // 列表里仍显示短摘要（zh/en），悬浮全文用未截断的 fullZh/fullEn —— 原实现把正文
  // clipCnText(merged, 40) 截成 40 字，导致回退卡片 title/float 显示的永远是残句。
  const fullZh = zhLines.join('\n')
  const fullEn = enLines.join('\n')
  let zh = ''
  if (zhLines.length) {
    const merged = zhLines.join('；')
    zh = clipCnText(merged, 40)
  }
  if (!zh) zh = '历史版本'
  let en = ''
  for (const line of enLines) {
    en = clipEnText(line)
    if (en) break
  }
  if (!en) en = `See release notes for v${String(version || '').replace(/^v/, '') || 'this version'}`
  return { zh, en, fullZh, fullEn }
}

function releaseNotesTimeoutSignal() {
  if (typeof AbortController !== 'function') return { signal: undefined, cancel() {} }
  const ctrl = new AbortController()
  const timer = setTimeout(() => { try { ctrl.abort() } catch { } }, 15 * 1000)
  return { signal: ctrl.signal, cancel() { clearTimeout(timer) } }
}

async function fetchReleaseNotesPage(url, token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': PACKAGE_ID,
  }
  if (token) headers.Authorization = `Bearer ${token}`
  const ctl = releaseNotesTimeoutSignal()
  try {
    const res = await fetch(url, { headers, cache: 'no-store', signal: ctl.signal })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    return { ok: res.ok, status: res.status, json, text }
  } finally {
    ctl.cancel()
  }
}

export async function fetchReleaseNotesMap(options = {}) {
  if (typeof fetch !== 'function') return { ok: false, notes: null, error: 'fetch is unavailable', tried: [] }
  if (options.force !== true && releaseNotesCache.notes && (Date.now() - releaseNotesCache.at) < RELEASE_NOTES_CACHE_TTL) {
    return { ok: true, notes: releaseNotesCache.notes, source: releaseNotesCache.source, cached: true }
  }

  let token = ''
  try {
    if (Object.prototype.hasOwnProperty.call(options, 'token')) token = String(options.token || '')
    else token = (await ghToken(null, options.dshHome || '')).token || ''
  } catch { token = '' }

  const repoPath = '/repos/QcWyGm/dsh-config-sync-plugin/releases'
  const endpoints = [
    { name: 'github-releases', base: `https://api.github.com${repoPath}` },
    { name: 'github-releases-proxy', base: `https://gh-proxy.com/https://api.github.com${repoPath}` },
  ]
  const notesMap = {}
  const tried = []
  let source = ''
  let lastError = ''
  let directStatus = 0

  for (const ep of endpoints) {
    if (ep.name === 'github-releases-proxy' && directStatus === 401) continue
    let gotAny = false
    for (const page of [1, 2]) {
      const url = `${ep.base}?per_page=100&page=${page}`
      try {
        const r = await fetchReleaseNotesPage(url, token)
        if (ep.name === 'github-releases') directStatus = r.status
        tried.push({ url, ok: r.ok, status: r.status })
        if (!r.ok) {
          lastError = `HTTP ${r.status}`
          break
        }
        if (!Array.isArray(r.json)) {
          lastError = 'release response is not an array'
          break
        }
        if (!r.json.length) break
        gotAny = true
        for (const rel of r.json) {
          const ver = String((rel && (rel.tag_name || rel.name)) || '').replace(/^v/, '').trim()
          if (!ver) continue
          notesMap[ver] = summarizeReleaseNotes(rel && rel.body, ver)
        }
        source = ep.name
        if (r.json.length < 100) break
      } catch (error) {
        lastError = String((error && error.message) || error)
        tried.push({ url, ok: false, error: lastError })
        break
      }
    }
    if (gotAny) break
  }

  if (!Object.keys(notesMap).length) {
    return { ok: false, notes: null, error: lastError || 'could not read GitHub releases', tried }
  }
  releaseNotesCache = { at: Date.now(), notes: notesMap, source }
  return { ok: true, notes: notesMap, source, cached: false }
}

/**
 * 可回退的版本列表：严格低于当前版本的，按版本号从新到旧。
 *
 * 为什么不列"比当前新的"：升级走已有的「检查更新 → 下载更新 → 重启并安装」那条路，
 * 这里只解决"新版本有问题，想退回上一版"这一个诉求，列混了反而容易点错方向。
 * 每项带上 tarball 与 integrity —— 回退同样要校验，不能"因为是旧版就免检"。
 */
async function listRollbackVersions(currentVersion, limit = 40, dshHome = '') {
  const notesPromise = fetchReleaseNotesMap({ dshHome })
  const got = await fetchPackument()
  const notesResult = await notesPromise
  if (!got.ok) return { ok: false, error: got.error, tried: got.tried, versions: [] }
  const notesMap = (notesResult && notesResult.ok && notesResult.notes) || {}
  const all = got.json.versions || {}
  const out = []
  for (const key of Object.keys(all)) {
    const entry = all[key] || {}
    const dist = entry.dist || {}
    const version = String(entry.version || key)
    // 只收「有 tarball 且有 integrity」的版本：缺任何一项都无法校验，宁可不出现在列表里
    if (!dist.tarball || !dist.integrity) continue
    if (compareVersion(version, currentVersion) >= 0) continue
    out.push({
      version,
      at: String((got.json.time && got.json.time[version]) || ''),
      tarball: String(dist.tarball),
      integrity: String(dist.integrity),
      shasum: String(dist.shasum || ''),
      fileCount: Number(dist.fileCount) || 0,
      unpackedSize: Number(dist.unpackedSize) || 0,
      notes: notesMap[version] || null,
    })
  }
  out.sort((a, b) => compareVersion(b.version, a.version))
  return {
    ok: true,
    current: String(currentVersion || ''),
    source: got.url,
    total: out.length,
    versions: out.slice(0, limit),
    notesSource: (notesResult && notesResult.ok && notesResult.source) || '',
    notesCached: Boolean(notesResult && notesResult.cached),
  }
}

/** 判断 URL 是否为 npm registry 源（需用 npmSha256 校验） */
function isNpmRegistryUrl(url) {
  const u = String(url || '')
  return u.includes('registry.npmmirror.com') || u.includes('registry.npmjs.org')
}

/** 根据 URL 选择对应的 sha256：npm 源用 npmSha256，GitHub release 用 sha256 */
function pickSha256ForUrl(url, githubSha256, npmSha256) {
  return isNpmRegistryUrl(url) ? (npmSha256 || githubSha256) : githubSha256
}
// 兼容旧调用：返回首选 npm 兜底地址
function npmTgzUrl(version) {
  const list = npmTgzUrls(version)
  return list.length ? list[0] : ''
}

/**
 * 清单里 tgz 可以写相对路径（releases/xxx.tgz），也可以是绝对 GitHub release 地址。
 * 下载地址按"读到清单的那个源"优先，其余镜像依次兜底；末尾追加 npm 镜像作为最终兜底
 * —— GitHub release 整段不通时（国内常见），仍能走 npm 把包下下来。
 */
function resolveTgzCandidates(manifest, manifestUrl = '') {
  const tgz = String((manifest && manifest.tgz) || '')
  const npmList = npmTgzUrls(manifest && manifest.version)
  const withNpm = (list) => {
    const out = list.slice()
    for (const u of npmList) if (u && !out.includes(u)) out.push(u)
    return out
  }
  // 清单没给 tgz 时，也留 npm 这两条路（有版本就能拼出 tarball）
  if (!tgz) return npmList.slice()
  // 清单里写了绝对地址：先照它来，末尾追加 npm 双源兜底（0.3.89 起不再直接 return）
  if (/^https?:\/\//i.test(tgz)) return withNpm([tgz])
  const rel = tgz.replace(/^\.?\//, '')
  const bases = []
  const actual = String(manifestUrl || '').replace(/[^/]*$/, '')
  if (actual) bases.push(actual)
  for (const cand of UPDATE_MANIFEST_MIRRORS) {
    const base = cand.replace(/[^/]*$/, '')
    if (base && !bases.includes(base)) bases.push(base)
  }
  return withNpm(bases.map((base) => base + rel))
}

/** version.json 里的 tgz 可以写相对路径（releases/xxx.tgz），拼在仓库 raw 根上。 */
function resolveTgzUrl(manifest, manifestUrl = UPDATE_MANIFEST_URL) {
  const list = resolveTgzCandidates(manifest, manifestUrl)
  if (list.length) return list[0]
  // 没给 tgz 时保留原来的兜底行为（返回空串，调用方自己报错）
  return ''
}

async function fetchManifest(url, timeoutMs = UPDATE_FETCH_TIMEOUT) {
  if (typeof fetch !== 'function') throw new Error(t('当前运行环境没有 fetch，无法检查更新', 'fetch is unavailable in this runtime — cannot check for updates'))
  const seconds = Math.round(timeoutMs / 1000)
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null
  let timedOut = false
  const timer = ctrl ? setTimeout(() => { timedOut = true; try { ctrl.abort() } catch { } }, timeoutMs) : null
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}${res.status === 403 ? t('（私有仓库要填只读令牌）', ' (a read-only token is required for private repos)') : ''}`)
    }
    const json = await res.json()
    if (!json || !json.version) throw new Error(t('version.json 里没有 version 字段', 'version.json has no "version" field'))
    return json
  } catch (error) {
    // abort 的原话是 "This operation was aborted"，看不出是谁的问题，换成能看懂的话
    if (timedOut) throw new Error(t(`超时（${seconds} 秒内没有响应）`, `timed out (no response in ${seconds}s)`))
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 读清单：自定义地址只用它自己；没配则按 UPDATE_MANIFEST_MIRRORS 依次试，第一个成功的就用。
 * 全失败时把每个源各自的失败原因汇总抛出 —— 面板上一眼能看出是超时、HTTP 状态还是解析失败。
 */
async function fetchManifestAuto(targetUrl, token = '', timeoutMs = UPDATE_FETCH_TIMEOUT) {
  const custom = String(targetUrl || '').trim()
  const candidates = custom ? [custom] : UPDATE_MANIFEST_MIRRORS.slice()
  const tried = []
  for (const cand of candidates) {
    try {
      const manifest = await fetchManifest(withAccessToken(cand, token), timeoutMs)
      tried.push({ url: cand, ok: true })
      return { manifest, url: cand, tried }
    } catch (error) {
      const msg = String((error && error.message) || error)
      let host = cand
      try { host = new URL(cand).host } catch { }
      tried.push({ url: cand, host, ok: false, error: msg })
      if (custom) break
    }
  }
  const detail = tried.map((x) => `${x.host || x.url}：${x.ok ? 'ok' : x.error}`).join('；')
  const error = new Error(t(`所有更新源都读不到（${detail}）`, `No update source could be reached (${detail})`))
  error.sources = tried
  throw error
}

/**
 * 私有仓库的 raw 链接匿名读会 403，必须换成 Gitee API 的 raw 端点再带 access_token。
 * 注意 API 的 raw 端点不吃"分支写进路径"，分支要单独给 ref：
 *   https://gitee.com/<owner>/<repo>/raw/<branch>/<path>
 * → https://gitee.com/api/v5/repos/<owner>/<repo>/raw/<path>?ref=<branch>&access_token=…
 * 公开库不填令牌时保持原样，行为跟以前一致。
 */
function withAccessToken(url, token) {
  const raw = String(url || '')
  if (!token) return raw
  let target = raw
  const m = /^https:\/\/gitee\.com\/([^/]+)\/([^/]+)\/raw\/([^/]+)\/(.+)$/.exec(raw.split('?')[0])
  if (m) target = `https://gitee.com/api/v5/repos/${m[1]}/${m[2]}/raw/${m[4]}?ref=${encodeURIComponent(m[3])}`
  const sep = target.includes('?') ? '&' : '?'
  return target + sep + 'access_token=' + encodeURIComponent(token)
}

async function checkUpdate({ force = false, url = '', token = '' } = {}) {
  const custom = String(url || '').trim()
  const now = Date.now()
  if (!force && updateState.requestUrl === custom && updateState.token === token && updateState.checkedAt && now - updateState.checkedAt < UPDATE_CHECK_TTL && (updateState.manifest || updateState.error)) {
    return updateState
  }
  updateState.checking = true
  updateState.requestUrl = custom
  updateState.token = token
  try {
    const got = await fetchManifestAuto(custom, token)
    updateState.manifest = got.manifest
    updateState.url = got.url
    updateState.sources = got.tried
    updateState.error = ''
  } catch (error) {
    updateState.manifest = null
    if (Array.isArray(error && error.sources)) updateState.sources = error.sources
    updateState.error = String((error && error.message) || error)
  } finally {
    updateState.checking = false
    updateState.checkedAt = Date.now()
  }
  return updateState
}

function updatePayload(state, settings = {}) {
  const remote = state.manifest
  const custom = String(settings.updateManifestUrl || '')
  const installed = state.liveInstall || null
  // 装好了但进程还在跑旧代码 = 需要重启；重启后 PLUGIN_VERSION 追上来，这条自然消失
  const restartRequired = Boolean(installed && compareVersion(installed.version, PLUGIN_VERSION) > 0)
  return {
    ok: !state.error,
    local: { version: PLUGIN_VERSION || t('未知', 'unknown'), dir: PLUGIN_DIR },
    // 更新相关的配置集中在这里（清单地址、令牌是否已存），别散到「云端仓库」卡里
    config: {
      manifestUrl: custom || UPDATE_MANIFEST_MIRRORS[0],
      manifestUrlIsDefault: !custom,
      manifestSources: custom ? [] : UPDATE_MANIFEST_MIRRORS.slice(),
      tokenSet: Boolean(settings.updateToken),
    },
    remote: remote ? {
      version: String(remote.version || ''),
      notes: String(remote.notes || ''),
      // 清单里的说明是中英两份（notes / notesEn），由客户端按自己的语言挑
      notesEn: String(remote.notesEn || ''),
      releasedAt: String(remote.releasedAt || ''),
      tgz: resolveTgzUrl(remote, state.url),
      // 0.3.89：GitHub release 不通时的 npm 兜底下载地址（双源，面板显示首选），面板上单独显示一行
      npmTgz: npmTgzUrl(remote.version),
      npmTgzUrls: npmTgzUrls(remote.version),
      sha256: String(remote.sha256 || ''),
    } : null,
    hasUpdate: remote ? compareVersion(remote.version, PLUGIN_VERSION) > 0 : false,
    checking: state.checking,
    checkedAt: state.checkedAt || 0,
    error: state.error || '',
    // 这次实际用上的源，以及每个源的成败 —— 检查失败时面板直接把原因列出来
    sourceUsed: state.url || '',
    sources: Array.isArray(state.sources) ? state.sources : [],
    installed,
    // 已经下到暂存目录、等着退出后安装的那个包；ready = 版本比当前进程里的新
    prepared: state.prepared
      ? {
        version: String(state.prepared.version || ''),
        file: String(state.prepared.file || ''),
        size: Number(state.prepared.size) || 0,
        sha256: String(state.prepared.sha256 || ''),
        at: Number(state.prepared.at) || 0,
        ready: compareVersion(state.prepared.version, PLUGIN_VERSION) > 0,
      }
      : null,
    restartRequired,
    // 0.4.29 版本回退：已经下好的旧版包。ready = 确实比当前旧（下完但没装成时面板要能显示出来，
    // 否则刷新一次页面这条信息就没了，用户会以为没下）。
    rollback: state.rollbackPrepared
      ? {
        version: String(state.rollbackPrepared.version || ''),
        file: String(state.rollbackPrepared.file || ''),
        size: Number(state.rollbackPrepared.size) || 0,
        sha256: String(state.rollbackPrepared.sha256 || ''),
        at: Number(state.rollbackPrepared.at) || 0,
        from: String(state.rollbackPrepared.from || ''),
        ready: compareVersion(state.rollbackPrepared.version, PLUGIN_VERSION) < 0,
      }
      : null,
    pending: autoState.pending,
  }
}

/**
 * 把新版本的包**只下载到暂存目录**，一个字节都不碰插件目录。
 *
 * 为什么不能边运行边装：覆盖插件目录会让宿主重新同步插件树，把「配置同步」这个 main 面板
 * 卸载掉 —— 用户正在看的页面在装到一半时自己跳走，还得点回来才能按「重启」。
 * 所以把流程拆成两段：这里只负责落盘 + 校验 sha256，真正的覆盖交给退出后的 post-exit。
 *
 * 候选地址逐个试（raw 常常不通，反代在前面兜着），全失败时把每个源的原因汇总抛出。
 * 返回 { ok, file, size, sha256, url } 或 { ok:false, error }
 */
async function downloadPackage({ urls, sha256, npmSha256, version, dshHome, integrity = '', shasum = '', filePrefix = '' }) {
  if (typeof fetch !== 'function') return { ok: false, error: t('当前运行环境没有 fetch，无法下载更新包', 'fetch is unavailable in this runtime — cannot download the update package') }
  const dir = join(dshHome, 'update-staging')
  try { mkdirSync(dir, { recursive: true }) } catch { }
  const file = join(dir, `${filePrefix || 'dsh-config-sync-plugin-'}${version}.tgz`)
  const errors = []
  // 两个已知合法 sha256，允许任一匹配即通过（兼容 URL 分类边界、重定向等极端情况）
  const validSha256 = new Set([String(sha256 || '').toLowerCase(), String(npmSha256 || '').toLowerCase()].filter(Boolean))
  // 0.4.29 版本回退：走 npm packument 的 dist.integrity（sha512-…）或 dist.shasum（sha1）。
  // 回退同样必须校验 —— 「旧版就免检」等于把降级做成一条不设防的通道。
  const wantIntegrity = String(integrity || '').trim()
  const wantShasum = String(shasum || '').trim().toLowerCase()
  for (const rawUrl of urls) {
    const url = String(rawUrl || '').trim()
    if (!url) continue
    try {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctrl ? setTimeout(() => { try { ctrl.abort() } catch { } }, 120 * 1000) : null
      let res
      try {
        res = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length) throw new Error(t('下载到的文件是空的', 'the downloaded file is empty'))
      const hash = createHash('sha256').update(buf).digest('hex')
      if (wantIntegrity) {
        // integrity 形如 "sha512-<base64>"；前缀可能是 sha512 / sha256 / sha1
        const m = /^(sha512|sha256|sha1)-(.+)$/i.exec(wantIntegrity)
        if (!m) throw new Error(t(`清单里的 integrity 格式不对：${wantIntegrity}`, `the manifest integrity is malformed: ${wantIntegrity}`))
        const algo = m[1].toLowerCase()
        const got = createHash(algo).update(buf).digest('base64')
        if (got !== m[2]) throw new Error(t(`integrity 不一致（拿到 ${algo}-${got}）`, `integrity mismatch (got ${algo}-${got})`))
      } else if (wantShasum) {
        const got = createHash('sha1').update(buf).digest('hex')
        if (got !== wantShasum) throw new Error(t(`shasum 不一致（拿到 ${got}）`, `shasum mismatch (got ${got})`))
      } else if (validSha256.size && !validSha256.has(hash)) {
        // 只要命中任一合法 sha256 即通过（兼容 URL 分类/重定向边界情况）
        throw new Error(t(`sha256 不一致（拿到 ${hash}，合法值：${[...validSha256].join('、')}）`, `sha256 mismatch (got ${hash}, valid: ${[...validSha256].join(', ')})`))
      }
      writeFileSync(file, buf)
      return { ok: true, file, size: buf.length, sha256: hash, url }
    } catch (error) {
      let host = url
      try { host = new URL(url).host } catch { }
      errors.push(`${host}：${(error && error.message) || String(error)}`)
    }
  }
  return { ok: false, error: t('下载更新包失败（每个地址都试过了）：', 'cannot download the update package (every URL was tried): ') + errors.join(t('；', '; ')) }
}

/**
 * 运行中直接把新版本装进插件目录（不退出 DSH）。
 *
 * 注意：界面**不再走这条**。运行中覆盖插件目录会让宿主把当前面板卸载掉，
 * 用户看到的就是"更新到一半页面自己跳走"。面板改为「prepare 下载 → 退出后安装」，
 * 见 downloadPackage 的注释。这个函数留给 CLI / 兼容场景。
 *
 * 为什么当年能这么干：插件的 ps1 只是磁盘上的脚本，index.js 已经读进内存 —— 覆盖文件不会让当前进程崩，
 * 只是"文件是新的、进程还是旧的"，所以装完必须提示重启才生效。
 * 真正干活的是 runtime/install-plugin.ps1：它自己依次尝试候选下载地址、校验 sha256、解包、
 * 备份旧目录（<DshHome>\backups\plugin-<旧版本>-<时间戳>）、覆盖，失败就把备份拷回去。
 * 返回 { ok, version, backup, log, error }
 */
function runInstallPlugin({ version, sha256, urls, dshHome }) {
  const script = join(PLUGIN_DIR, 'runtime', 'install-plugin.ps1')
  if (!isFile(script)) return Promise.resolve({ ok: false, error: t('插件目录里没有 runtime\\install-plugin.ps1', 'runtime\\install-plugin.ps1 is missing from the plugin directory') })
  const ps = powershellExe()
  const args = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-PluginDir', PLUGIN_DIR,
    '-Version', String(version || ''),
    '-Sha256', String(sha256 || ''),
    '-TgzUrls', urls.join('|'),
    '-DshHome', dshHome,
  ]
  return new Promise((resolve) => {
    execFile(ps, args, { windowsHide: true, timeout: 6 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout || '') + String(stderr || '')
      // 脚本最后一行固定是 RESULT:{json}；前面是给人看的进度
      const line = text.split(/\r?\n/).filter((l) => l.startsWith('RESULT:')).pop()
      if (!line) {
        resolve({ ok: false, error: t('安装脚本没有返回结果：', 'The installer returned no result: ') + (text.trim().slice(-400) || String((err && err.message) || '无输出')) })
        return
      }
      try { resolve(JSON.parse(line.slice('RESULT:'.length))) } catch { resolve({ ok: false, error: t('安装脚本返回的结果不是合法 JSON', 'The installer result is not valid JSON') }) }
    })
  })
}

/**
 * 校验「要回退到哪个版本」并返回它的下载与校验信息。
 * rollback-prepare / rollback 共用，避免两处判断漂移。
 *
 * 三条拒绝理由，都在动手之前：
 *   - 没给版本号
 *   - 版本不比当前旧（升级请走「下载更新」，回退不是升级的旁路）
 *   - 清单里没有这个版本，或它缺 tarball / integrity（宁可不装，也不装不校验的包）
 */
async function pickRollbackVersion(want) {
  const version = String(want || '').trim()
  if (!version) throw new Error(t('没有指定要回退到哪个版本', 'No target version was given'))
  if (compareVersion(version, PLUGIN_VERSION) >= 0) {
    throw new Error(t(
      `回退目标 ${version} 不比当前版本 ${PLUGIN_VERSION} 旧；升级请用「下载更新」`,
      `The rollback target ${version} is not older than the current ${PLUGIN_VERSION}; use "Download update" to upgrade`,
    ))
  }
  // 重新读清单拿这个版本的 integrity —— 不信任前端传回来的哈希
  const list = await listRollbackVersions(PLUGIN_VERSION)
  if (!list.ok) throw new Error(String(list.error || t('读不到版本清单', 'cannot read the version list')))
  const pick = (list.versions || []).find((x) => x.version === version)
  if (!pick) {
    throw new Error(t(
      `版本清单里没有 ${version}（可能已被作者撤销，或该版本缺少校验信息）`,
      `${version} is not in the version list (it may have been unpublished, or it has no checksum)`,
    ))
  }
  return pick
}

/**
 * 更新接口：
 *   GET  /config-sync/update             读缓存（30 分钟内不重复拉）
 *   POST {action:'check'}                强制重新检查
 *   POST {action:'prepare'}              只下载（不动插件目录）
 *   POST {action:'install-restart'}      退出 DSH 后安装已下好的包并自动重启
 *   POST {action:'rollback-list'}        列出比当前旧的可用版本（0.4.29）
 *   POST {action:'rollback-prepare'}     只下载某个旧版本（0.4.29）
 *   POST {action:'rollback'}             退出 DSH 后降级安装该旧版本并自动重启（0.4.29）
 *   POST {action:'install-live'}         运行中下载+校验+覆盖安装（不退出 DSH），装完提示重启生效
 *   POST {action:'restart'}              排队"退出后重启"，立刻关闭 DSH，由退出后的脚本用 explorer 代启拉回来
 *   POST {action:'apply'}                兜底：退出 DSH → 可见窗口下载/校验/安装 → 自动重启
 */
async function handleUpdate(req, res, config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const settings = readSettings(dshHome)
  // 清单地址允许被设置覆盖：换镜像/自建仓库、或本地搭测试服务时不改动插件源码。
  // 留空 = 用内置候选列表（jsDelivr 优先、raw 兜底）
  const manifestUrl = String(settings.updateManifestUrl || '')
  const updateToken = String(settings.updateToken || '')
  try {
    if (req.method === 'GET') {
      sendJson(res, 200, updatePayload(await checkUpdate({ url: manifestUrl, token: updateToken }), settings))
      return
    }
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET or POST only' }); return }
    if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const action = String(body.action || 'check')

    if (action === 'check') {
      const state = await checkUpdate({ force: true, url: manifestUrl, token: updateToken })
      sendJson(res, 200, { ok: !state.error, action, ...updatePayload(state, settings) })
      return
    }

    // 只下载：把包落到 <DshHome>\update-staging\，校验 sha256，**不动插件目录**。
    // 面板点「下载更新」走这条 —— 页面不会因为插件被改写而重置。
    if (action === 'prepare') {
      const state = await checkUpdate({ force: true, url: manifestUrl, token: updateToken })
      const remote = state.manifest
      if (!remote) throw new Error(t(`读不到更新清单：${state.error || '未知原因'}`, `Cannot read the update manifest: ${state.error || 'unknown reason'}`))
      if (compareVersion(remote.version, PLUGIN_VERSION) <= 0) {
        throw new Error(t(`已经是最新版本（${PLUGIN_VERSION}），无需更新`, `Already on the latest version (${PLUGIN_VERSION}) — no update needed`))
      }
      // 同一个版本已经下好就不重复下（DSH 一直开着时用户可能点第二次）
      const prev = updateState.prepared
      if (prev && prev.version === String(remote.version) && isFile(prev.file)) {
        sendJson(res, 200, { ok: true, action, prepared: prev, ...updatePayload(state, settings) })
        return
      }
      const urls = resolveTgzCandidates(remote, state.url)
      if (!urls.length) throw new Error(t('version.json 里没有给 tgz 下载地址', 'version.json gives no tgz download URL'))
      const got = await downloadPackage({ urls, sha256: String(remote.sha256 || ''), npmSha256: String(remote.npmSha256 || ''), version: String(remote.version), dshHome })
      if (!got.ok) throw new Error(String(got.error || t('下载失败', 'download failed')))
      updateState.prepared = {
        version: String(remote.version),
        sha256: got.sha256,
        file: got.file,
        size: got.size,
        at: Date.now(),
        url: got.url,
      }
      sendJson(res, 200, { ok: true, action, prepared: updateState.prepared, ...updatePayload(state, settings) })
      return
    }

    // 装并重启：退出 DSH → 退出后的脚本用**已经下好的本地包**覆盖安装 → 自动拉起
    // 覆盖发生在 DSH 已退出之后，所以运行中的面板不会被打断，用户也不会被弹走。
    if (action === 'install-restart') {
      const prepared = updateState.prepared
      if (!prepared || !isFile(prepared.file)) {
        throw new Error(t('还没有下好的更新包，请先点「下载更新」', 'No downloaded package yet — click "Download update" first'))
      }
      if (compareVersion(prepared.version, PLUGIN_VERSION) <= 0) {
        updateState.prepared = null
        throw new Error(t(`已经是最新版本（${PLUGIN_VERSION}），无需安装`, `Already on the latest version (${PLUGIN_VERSION}) — nothing to install`))
      }
      const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
      const appRoot = resolveAppRoot(config?.appRoot) || ''
      const started = await spawnWatcher({
        mode: 'update',
        repo,
        appRoot,
        dshHome,
        restart: true,
        extraArgs: [
          '-PluginDir', PLUGIN_DIR,
          '-UpdateTgz', prepared.file,
          '-UpdateVersion', String(prepared.version),
          '-UpdateSha256', String(prepared.sha256 || ''),
        ],
      })
      if (!started.ok) throw new Error(started.error)
      autoState.pending = { mode: 'update', at: Date.now(), version: String(prepared.version), restart: true, watcherPid: started.pid, installFrom: prepared.file }
      const closed = closeDsh()
      autoState.pending.closeRequested = closed
      sendJson(res, 200, { ok: true, action, started: true, pending: autoState.pending, closeRequested: closed, ...updatePayload(await checkUpdate({ force: false, url: manifestUrl, token: updateToken }), settings) })
      return
    }

    // 运行中直接装（不退出 DSH，**界面已不再使用**，留给 CLI/兼容）：下载 → 校验 sha256 → 备份旧版 → 覆盖插件目录
    if (action === 'install-live') {
      const state = await checkUpdate({ force: true, url: manifestUrl, token: updateToken })
      const remote = state.manifest
      if (!remote) throw new Error(t(`读不到更新清单：${state.error || '未知原因'}`, `Cannot read the update manifest: ${state.error || 'unknown reason'}`))
      if (compareVersion(remote.version, PLUGIN_VERSION) <= 0) {
        throw new Error(t(`已经是最新版本（${PLUGIN_VERSION}），无需更新`, `Already on the latest version (${PLUGIN_VERSION}) — no update needed`))
      }
      const urls = resolveTgzCandidates(remote, state.url)
      if (!urls.length) throw new Error(t('version.json 里没有给 tgz 下载地址', 'version.json gives no tgz download URL'))
      // 包只有一百多 KB，同步做完再回包：前端把按钮置灰等这一下就够了
      const report = await runInstallPlugin({ version: String(remote.version), sha256: String(remote.sha256 || ''), urls, dshHome })
      if (!report.ok) throw new Error(String(report.error || t('安装失败', 'install failed')))
      updateState.liveInstall = {
        version: String(remote.version),
        at: Date.now(),
        backup: String(report.backup || ''),
        log: String(report.log || ''),
      }
      // 注意 hasUpdate 仍是 true：进程里跑的还是旧代码，重启后 PLUGIN_VERSION 才追上来。
      // 面板靠 restartRequired 换成「已装好，重启生效」
      sendJson(res, 200, { ok: true, action, installed: updateState.liveInstall, ...updatePayload(state, settings) })
      return
    }

    // 只重启：排队"退出后拉起"，由 post-exit 的 relaunch 模式用 explorer 代启（不继承本窗口作业）
    if (action === 'restart') {
      const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
      const appRoot = resolveAppRoot(config?.appRoot) || ''
      const started = await spawnWatcher({ mode: 'relaunch', repo, appRoot, dshHome, restart: true })
      if (!started.ok) throw new Error(started.error)
      autoState.pending = { mode: 'relaunch', at: Date.now(), restart: true, watcherPid: started.pid }
      const closed = closeDsh()
      autoState.pending.closeRequested = closed
      sendJson(res, 200, { ok: true, action, pending: autoState.pending, closeRequested: closed })
      return
    }

    // ---- 0.4.29 版本回退：先列可回退版本，再按选中的版本号降级安装 ----
    // 为什么单独一条 action 而不是复用 prepare/install-restart：那两个都硬编码
    // 「目标版本必须比当前新」（compareVersion(remote.version, PLUGIN_VERSION) <= 0 就抛错），
    // 回退正好相反 —— 硬塞进去会把「已经是最新版本，无需更新」当成错误弹给用户。
    if (action === 'rollback-list') {
      const list = await listRollbackVersions(PLUGIN_VERSION, 40, dshHome)
      sendJson(res, 200, { ok: list.ok, action, local: { version: PLUGIN_VERSION, dir: PLUGIN_DIR }, ...list })
      return
    }

    // 只下载、不安装：与更新的 prepare 同一条思路 —— 运行期把包装到 update-staging 并校验，
    // 覆盖留给退出后。拆出这一步的另一个用处是让「下载+校验」可被单独测到。
    if (action === 'rollback-prepare') {
      const want = String(body.version || '').trim()
      const pick = await pickRollbackVersion(want)
      const got = await downloadPackage({
        urls: [pick.tarball, ...npmTgzUrls(want)],
        version: want,
        dshHome,
        integrity: pick.integrity,
        shasum: pick.shasum,
        filePrefix: 'dsh-config-sync-plugin-rollback-',
      })
      if (!got.ok) throw new Error(String(got.error || t('下载失败', 'download failed')))
      updateState.rollbackPrepared = {
        version: want, file: got.file, size: got.size, sha256: got.sha256, at: Date.now(),
        from: PLUGIN_VERSION, url: got.url,
      }
      sendJson(res, 200, { ok: true, action, prepared: updateState.rollbackPrepared })
      return
    }

    if (action === 'rollback') {
      const want = String(body.version || '').trim()
      const pick = await pickRollbackVersion(want)
      // 已经下好同一版本就直接用；否则现在下载（同样校验 integrity）
      let prepared = updateState.rollbackPrepared
      if (!prepared || prepared.version !== want || !isFile(prepared.file)) {
        const got = await downloadPackage({
          urls: [pick.tarball, ...npmTgzUrls(want)],
          version: want,
          dshHome,
          integrity: pick.integrity,
          shasum: pick.shasum,
          filePrefix: 'dsh-config-sync-plugin-rollback-',
        })
        if (!got.ok) throw new Error(String(got.error || t('下载失败', 'download failed')))
        prepared = { version: want, file: got.file, size: got.size, sha256: got.sha256, at: Date.now(), from: PLUGIN_VERSION, url: got.url }
        updateState.rollbackPrepared = prepared
      }
      const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
      const appRoot = resolveAppRoot(config?.appRoot) || ''
      const started = await spawnWatcher({
        mode: 'update',
        repo,
        appRoot,
        dshHome,
        restart: true,
        extraArgs: [
          '-PluginDir', PLUGIN_DIR,
          '-UpdateTgz', prepared.file,
          '-UpdateVersion', want,
          '-UpdateSha256', String(prepared.sha256 || ''),
        ],
      })
      if (!started.ok) throw new Error(started.error)
      autoState.pending = {
        mode: 'update', at: Date.now(), version: want, restart: true,
        watcherPid: started.pid, installFrom: prepared.file, rollbackFrom: PLUGIN_VERSION,
      }
      const closed = closeDsh()
      autoState.pending.closeRequested = closed
      sendJson(res, 200, {
        ok: true, action, started: true, from: PLUGIN_VERSION, to: want,
        pending: autoState.pending, closeRequested: closed,
      })
      return
    }

    if (action === 'apply') {
      const state = await checkUpdate({ force: true, url: manifestUrl, token: updateToken })
      const remote = state.manifest
      if (!remote) throw new Error(t(`读不到更新清单：${state.error || '未知原因'}`, `Cannot read the update manifest: ${state.error || 'unknown reason'}`))
      if (compareVersion(remote.version, PLUGIN_VERSION) <= 0) {
        throw new Error(t(`已经是最新版本（${PLUGIN_VERSION}），无需更新`, `Already on the latest version (${PLUGIN_VERSION}) — no update needed`))
      }
      const tgz = resolveTgzUrl(remote, state.url)
      if (!tgz) throw new Error(t('version.json 里没有给 tgz 下载地址', 'version.json gives no tgz download URL'))
      const notes = String((langStore.getStore() === 'en' ? (remote.notesEn || remote.notes) : remote.notes) || '').trim()
      const yes = await askConfirm(
        t('更新「配置同步」插件', 'Update the Config Sync plugin'),
        t(
          `把插件从 ${PLUGIN_VERSION} 更新到 ${remote.version}？`
          + (notes ? `\n\n${notes}` : '')
          + '\n\n更新过程：退出 DSH → 下载并校验安装包 → 备份旧版 → 覆盖安装 → 自动重启。',
          `Update the plugin from ${PLUGIN_VERSION} to ${remote.version}?`
          + (notes ? `\n\n${notes}` : '')
          + '\n\nSteps: exit DSH → download and verify the package → back up the old version → install over it → relaunch automatically.',
        ),
      )
      if (!yes) { sendJson(res, 200, { ok: true, action, cancelled: true, ...updatePayload(state, settings) }); return }

      const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
      const appRoot = resolveAppRoot(config?.appRoot) || ''
      const started = await spawnWatcher({
        mode: 'update',
        repo,
        appRoot,
        dshHome,
        restart: true,
        extraArgs: [
          '-PluginDir', PLUGIN_DIR,
          '-UpdateVersion', String(remote.version),
          '-UpdateTgz', tgz,
          '-UpdateSha256', String(remote.sha256 || ''),
          ...(updateToken ? ['-UpdateToken', updateToken] : []),
        ],
      })
      if (!started.ok) throw new Error(started.error)
      autoState.pending = { mode: 'update', at: Date.now(), version: String(remote.version), restart: true, watcherPid: started.pid }
      const closed = closeDsh()
      autoState.pending.closeRequested = closed
      sendJson(res, 200, { ok: true, action, started: true, pending: autoState.pending, closeRequested: closed })
      return
    }

    throw new Error(t(
      'action 只能是 check / prepare / install-restart / rollback-list / rollback / install-live / restart / apply',
      'action must be check / prepare / install-restart / rollback-list / rollback / install-live / restart / apply',
    ))
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/* ------------------------------------------------------------------------- *
 * 同步内容勾选（scope）
 *
 * 面板「同步内容」卡片的数据落点：<DshHome>\config-sync-scope.json。
 * capture.ps1 / apply.ps1 读的是**同一个文件**，所以面板上的勾选立刻对
 * 「推送」和「拉取」两侧生效。文件不存在 = 全勾（保持老行为）。
 *
 * 语义：未勾选 = 推送不抓、拉取不还原；deleteCloud（默认关闭）打开时才顺带删掉仓库副本。
 * ------------------------------------------------------------------------- */

function scopePath(dshHome) {
  return join(dshHome, 'config-sync-scope.json')
}

function readScope(dshHome) {
  const fallback = { version: 1, deleteCloud: false, groups: {} }
  try {
    const obj = readJson(scopePath(dshHome))
    if (!obj || typeof obj !== 'object') return fallback
    return {
      version: 1,
      deleteCloud: obj.deleteCloud === true,
      groups: (obj.groups && typeof obj.groups === 'object') ? obj.groups : {},
    }
  } catch {
    return fallback
  }
}

function writeScope(dshHome, scope) {
  const file = scopePath(dshHome)
  try { mkdirSync(dirname(file), { recursive: true }) } catch { }
  const payload = JSON.stringify({
    version: 1,
    deleteCloud: scope.deleteCloud === true,
    groups: scope.groups && typeof scope.groups === 'object' ? scope.groups : {},
  }, null, 2) + '\n'
  writeFileSync(file, payload, 'utf8')
  return file
}

// 必需组：不许取消勾选 —— 因为不勾就会报错，而不是"少同步一点"。
// profile 里的 package.json / cordis.patch.yml 是 apply 的前置条件（仓库里缺它们 apply.ps1 直接 Die）。
// host-contract.json 自 0.4.10 起只用于「本机/契约」信息条展示，版本不同不再阻断拉取。
// 0.4.61（issue #6）：必需组的语义是「整组不可关」，不是「组内每项也不可排除」。
// profile 单项继续锁死（package.json / cordis.patch.yml 缺了 apply 直接 Die）；
// workspace / conversations 允许单项排除 —— 被排除的工作区仍写登记表、仍合并会话归属，
// 只是不抓目录内容。组级仍由 scopeGroupEnabled 恒真钉死，「整组必选」的保证不变。
const SCOPE_REQUIRED_GROUPS = ['profile', 'workspace', 'conversations']
const SCOPE_ITEM_LOCKED_GROUPS = ['profile']
function scopeGroupRequired(id) { return SCOPE_REQUIRED_GROUPS.includes(id) }
function scopeItemLocked(id) { return SCOPE_ITEM_LOCKED_GROUPS.includes(id) }

function scopeGroupEnabled(scope, id) {
  if (scopeGroupRequired(id)) return true
  const g = scope && scope.groups ? scope.groups[id] : null
  if (!g || typeof g !== 'object') return true
  return g.enabled !== false
}

function scopeItemEnabled(scope, id, item) {
  if (scopeItemLocked(id)) return true
  if (!scopeGroupEnabled(scope, id)) return false
  const g = scope.groups ? scope.groups[id] : null
  const ex = g && Array.isArray(g.excluded) ? g.excluded : []
  return !ex.includes(item)
}

/** 目录下的子目录名（排序稳定，避免面板每次顺序都在变） */
function listSubDirs(dir) {
  try {
    if (!existsSync(dir)) return []
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

function countEntries(dir) {
  try {
    if (!existsSync(dir)) return 0
    return readdirSync(dir).length
  } catch {
    return 0
  }
}

/** profile 目录：优先 desktop，其次 profiles 下唯一的那一个 */
function resolveProfileDir(dshHome) {
  const desktop = join(dshHome, 'profiles', 'desktop')
  if (existsSync(desktop)) return desktop
  const all = listSubDirs(join(dshHome, 'profiles'))
  return all.length === 1 ? join(dshHome, 'profiles', all[0]) : desktop
}

/** 本机登记的工作区（title 用用户自己起的名，路径只用来判断在不在） */
function listWorkspaceEntries(dshHome) {
  try {
    const reg = readJson(join(dshHome, 'storages', 'workspace.json'))
    // 0.5.02：v3 的路径在 tables.environments 里，统一交给 workspaceEntriesOfRegistry 解析
    return workspaceEntriesOfRegistry(reg).sort((a, b) => a.id.localeCompare(b.id))
  } catch {
    return []
  }
}

/** link: 进 profile 的本地插件目录名（capture 会把它们打包成 local-plugins\*.zip） */
function listLocalPlugins(dshHome) {
  try {
    const pkg = readJson(join(resolveProfileDir(dshHome), 'package.json'))
    const deps = pkg && pkg.dependencies
    if (!deps || typeof deps !== 'object') return []
    const names = []
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string' || !spec.startsWith('link:')) continue
      const target = spec.slice(5).replace(/\//g, '\\').replace(/\\+$/, '')
      const leaf = target.split('\\').filter(Boolean).pop()
      names.push(leaf || name)
    }
    return names.sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

/**
 * 面板要显示的十组内容 + 组内明细项。
 * 明细项一律用「本机实际存在的名字」，因为用户勾的就是自己看得见的那份。
 */
/**
 * 插件数据 / 额外路径（0.3.51 起）的规则文件：<DshHome>\config-sync-extra.json（本机，不进仓库）。
 * 与 runtime\dsh-sync-common.ps1 的默认值必须一致，否则面板说"会同步"、capture 却跳过。
 */
const ROUTE_EXTRA_CONFIG = '/config-sync/extra-config'
const EXTRA_CONFIG_NAME = 'config-sync-extra.json'
/** GitHub 单文件硬上限 100MB，超过必被拒收，所以配置里调多大都按这个封顶。 */
const EXTRA_HARD_MAX_BYTES = 104857600
const EXTRA_DEFAULT_SKIP_DIRS = [
  'backups',
  'sessions',
]
const EXTRA_DEFAULT_EXCLUDE = [
  '*.db', '*.db-*', '*.db3', '*.sqlite', '*.sqlite3', '*.sqlite-*', '*.db-shm', '*.db-wal',
  '*.node', '*.exe', '*.dll', '*.asar', '*.pak', '*.bin', '*.iso', '*.img',
  '*.zip', '*.7z', '*.rar', '*.tar', '*.gz', '*.tgz', '*.mp4', '*.mkv', '*.avi',
  '*.log', '*.log.*', '*.tmp', '*.bak', '*.bak-*', '*.old', '*.orig', '*.swp',
  'api-key', '*.pem', '*.key', '*.p12', '*.pfx', '*.crt',
  '*cache*', '*token*', '*secret*', '*credential*', '*password*', '*vault*',
  'snapshots', 'rewind-snapshots', '*-snapshots', 'checkpoints', 'versions', 'backups',
  'node_modules', '.git', '.cache', '__pycache__', '.venv',
]

// 面板体积统计口径：robocopy /XF /XD 的排除清单，语义与 EXTRA_DEFAULT_EXCLUDE / 同步脚本对齐。
// 目的：显示「实际会同步的体积」，而不是裸磁盘占用（node_modules / toolchain / 密钥 / 大文件不同步）。
const ROBO_EXCLUDE_FILES = [
  '*.exe', '*.dll', '*.node', '*.asar', '*.pak', '*.bin', '*.iso', '*.img',
  '*.zip', '*.7z', '*.rar', '*.tar', '*.gz', '*.tgz', '*.mp4', '*.mkv', '*.avi',
  '*.log', '*.log.*', '*.tmp', '*.bak', '*.bak-*', '*.old', '*.orig', '*.swp',
  '*.db', '*.db-*', '*.db3', '*.sqlite', '*.sqlite3', '*.sqlite-*', '*.db-shm', '*.db-wal',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.crt',
  '*cache*', '*token*', '*secret*', '*credential*', '*password*', '*vault*',
]
const ROBO_EXCLUDE_DIRS = [
  'node_modules', '.git', '.cache', '__pycache__', '.venv',
  'snapshots', 'rewind-snapshots', 'checkpoints', 'versions', 'backups',
  'toolchain', 'site-packages',
]

function extraConfigPath(dshHome) { return join(dshHome, EXTRA_CONFIG_NAME) }

/**
 * 0.4.94：排除名单高级开关（exclude.*）的生效值。schema 缺失（老包/坏包）时退回内置默认，
 * 保证插件仍能工作。返回值与 EXTRA_DEFAULT_* 口径一致，供 readExtraConfig 等使用。
 */
function readExcludeToggleValues(dshHome) {
  const out = {
    conversationsFiles: true,
    repoPaths: [],
    patterns: [...EXTRA_DEFAULT_EXCLUDE],
    skipDirs: [...EXTRA_DEFAULT_SKIP_DIRS],
    maxFileBytes: EXTRA_HARD_MAX_BYTES,
  }
  try {
    const schema = readToggleSchema()
    if (!schema) return out
    const flat = flattenToggleSchema(schema)
    const v = readToggleValues(dshHome, flat)
    if (flat.defs.has('exclude.conversationsFiles')) out.conversationsFiles = v['exclude.conversationsFiles'] === true
    if (flat.defs.has('exclude.repoPaths') && Array.isArray(v['exclude.repoPaths'])) out.repoPaths = v['exclude.repoPaths'].slice()
    if (flat.defs.has('exclude.pluginDataPatterns') && Array.isArray(v['exclude.pluginDataPatterns'])) out.patterns = v['exclude.pluginDataPatterns'].slice()
    if (flat.defs.has('exclude.pluginDataSkipDirs') && Array.isArray(v['exclude.pluginDataSkipDirs'])) out.skipDirs = v['exclude.pluginDataSkipDirs'].slice()
    if (flat.defs.has('exclude.pluginDataMaxFileBytes')) {
      const n = Math.floor(Number(v['exclude.pluginDataMaxFileBytes']))
      if (Number.isFinite(n) && n > 0) out.maxFileBytes = Math.min(n, EXTRA_HARD_MAX_BYTES)
    }
  } catch { }
  return out
}

function readExtraConfig(dshHome) {
  const cfg = {
    version: 1,
    pluginData: {
      enabled: true,
      maxFileBytes: EXTRA_HARD_MAX_BYTES,
      exclude: [...EXTRA_DEFAULT_EXCLUDE],
      skipDirs: [...EXTRA_DEFAULT_SKIP_DIRS],
    },
    extra: { enabled: true, paths: [] },
  }
  // 0.4.94：排除名单与单文件上限以「高级开关 → 排除名单」（exclude.*）为唯一权威源；
  // config-sync-extra.json 里的同名旧字段不再生效（只保留 pluginData.enabled 与 extra.*）。
  const exT = readExcludeToggleValues(dshHome)
  cfg.pluginData.maxFileBytes = exT.maxFileBytes
  cfg.pluginData.exclude = [...exT.patterns]
  cfg.pluginData.skipDirs = [...exT.skipDirs]
  const p = extraConfigPath(dshHome)
  if (!isFile(p)) return cfg
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    const pd = j?.pluginData
    if (pd) {
      if (pd.enabled === false) cfg.pluginData.enabled = false
    }
    const ex = j?.extra
    if (ex) {
      if (ex.enabled === false) cfg.extra.enabled = false
      if (Array.isArray(ex.paths)) {
        cfg.extra.paths = ex.paths
          .filter((x) => x && typeof x.id === 'string' && typeof x.src === 'string' && x.id && x.src)
          .map((x) => ({ id: x.id, src: x.src, label: typeof x.label === 'string' && x.label ? x.label : x.id }))
      }
    }
  } catch { /* 坏了就按默认规则走，不让面板整页读不出来 */ }
  return cfg
}

function saveExtraConfig(dshHome, cfg) {
  const p = extraConfigPath(dshHome)
  const out = {
    version: 1,
    pluginData: {
      enabled: cfg.pluginData.enabled !== false,
    },
    extra: {
      enabled: cfg.extra.enabled !== false,
      paths: (cfg.extra.paths || []).map((x) => ({ id: x.id, src: x.src, label: x.label || x.id })),
    },
  }
  writeFileSync(p, JSON.stringify(out, null, 2) + '\n', 'utf8')
  return p
}

function wildcardToRegex(pat) {
  const esc = String(pat).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${esc}$`, 'i')
}

/** 返回跳过原因（'' = 允许同步），与 runtime 的 Test-SyncExtraSkip 判定一致。 */
function extraSkipReason(relName, size, cfg) {
  const max = Math.min(cfg.pluginData.maxFileBytes || EXTRA_HARD_MAX_BYTES, EXTRA_HARD_MAX_BYTES)
  if (size > max) return 'too-big'
  if (!relName) return ''
  const parts = String(relName).split(/[\\/]+/).filter((x) => x)
  const name = parts.length ? parts[parts.length - 1] : relName
  for (const pat of cfg.pluginData.exclude || []) {
    const re = wildcardToRegex(pat)
    if (re.test(name)) return 'excluded'
    for (const seg of parts) if (re.test(seg)) return 'excluded'
  }
  return ''
}

function dirHasRules(cfg) { return (cfg.pluginData.exclude || []).map(wildcardToRegex) }

/** 插件数据槽：<DshHome> 的一级目录（跳过系统/已覆盖目录与隐藏目录），带文件数与体积。 */
function listPluginDataSlots(dshHome, cfg) {
  const skip = new Set(cfg.pluginData.skipDirs || [])
  let entries = []
  try {
    entries = readdirSync(dshHome, { withFileTypes: true })
  } catch { return [] }
  const out = []
  for (const e of entries) {
    if (!e.isDirectory()) continue
    if (skip.has(e.name)) continue
    if (e.name.startsWith('.')) continue
    let stat = countSlotFiles(join(dshHome, e.name), cfg, 0)
    // 小槽位沿用 countSlotFiles（含排除规则）；超大槽位命中文件数/深度封顶时改用
    // robocopy 精确统计，避免面板出现误导性的「+」。robocopy 实测毫秒级，不会卡死。
    if (stat.capped) {
      const fast = measurePathBytesFast(join(dshHome, e.name))
      stat = { ...stat, files: fast.files, bytes: fast.bytes, capped: fast.capped }
    }
    out.push({ id: e.name, src: join(dshHome, e.name), files: stat.files, bytes: stat.bytes, capped: stat.capped, skipped: stat.skipped })
  }
  return out
}

function countSlotFiles(dir, cfg, depth, limit = 4000) {
  const acc = { files: 0, bytes: 0, skipped: 0, capped: false }
  // 插件数据槽是 ~/.dsh 下的一级小目录；恢复合理封顶，避免异常目录把面板卡死。
  if (depth > 6) { acc.capped = true; return acc }
  const maxFiles = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 4000
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return acc }
  const rules = dirHasRules(cfg)
  for (const e of entries) {
    if (acc.files >= maxFiles) { acc.capped = true; break }
    if (e.isDirectory()) {
      if (rules.some((re) => re.test(e.name))) { acc.skipped++; continue }
      const sub = countSlotFiles(join(dir, e.name), cfg, depth + 1, maxFiles - acc.files)
      acc.files += sub.files; acc.bytes += sub.bytes; acc.skipped += sub.skipped; acc.capped = acc.capped || sub.capped
      continue
    }
    if (!e.isFile()) continue
    let size = 0
    try { size = statSync(join(dir, e.name)).size } catch { continue }
    if (extraSkipReason(e.name, size, cfg)) { acc.skipped++; continue }
    acc.files++; acc.bytes += size
  }
  return acc
}

// 0.4.62 scope-size：面板「同步内容」显示每项实际磁盘大小。
// 模块级缓存：同一个路径 60 秒内重复请求（面板刷新 / POST 的 collectScopeGroups）不重扫。
const scopeBytesCache = new Map()
const SCOPE_BYTES_CACHE_TTL = 60 * 1000
const SCOPE_BYTES_CACHE_MAX = 200

function scopeBytesCacheGet(key) {
  try {
    const hit = scopeBytesCache.get(key)
    if (!hit) return null
    if (Date.now() - hit.t > SCOPE_BYTES_CACHE_TTL) { scopeBytesCache.delete(key); return null }
    // LRU：命中后删掉再插回，让最久未用的沉到队首
    scopeBytesCache.delete(key)
    scopeBytesCache.set(key, hit)
    return hit.r
  } catch { return null }
}

function scopeBytesCacheSet(key, result) {
  try {
    scopeBytesCache.set(key, { t: Date.now(), r: result })
    while (scopeBytesCache.size > SCOPE_BYTES_CACHE_MAX) {
      const oldest = scopeBytesCache.keys().next().value
      if (oldest === undefined) break
      scopeBytesCache.delete(oldest)
    }
  } catch { }
}

/**
 * 量一个路径的真实磁盘占用（Node 递归兜底版）。Windows 上优先用 measurePathBytesFast。
 * 文件直接 stat.size；目录递归累加，跳过 symlink 与 node_modules/.git。
 * 防御性上限：文件数 5000、深度 6、单路径 3 秒，触发即 capped=true，避免病态目录卡死面板。
 * 返回 { bytes, files, capped }。
 */
function measurePathBytes(p, limit = 5000) {
  const empty = { bytes: 0, files: 0, capped: false }
  if (!p || typeof p !== 'string') return empty
  const maxFiles = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 5000
  let st = null
  try { st = statSync(p) } catch { return empty }
  const isDir = st.isDirectory()
  if (!isDir && !st.isFile()) return empty
  // 文件带 mtimeMs+size 做 key（内容变了就重算），目录只按路径缓存
  const key = isDir ? ('dir|' + p) : ('file|' + p + '|' + st.mtimeMs + '|' + st.size)
  const cached = scopeBytesCacheGet(key)
  if (cached) return cached
  const result = { bytes: 0, files: 0, capped: false }
  if (!isDir) {
    result.bytes = st.size
    result.files = 1
  } else {
    const started = Date.now()
    const SKIP_DIRS = new Set(['node_modules', '.git'])
    const walk = (dir, d) => {
      if (result.capped) return
      if (d > 6) { result.capped = true; return }
      let entries = []
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (result.capped) break
        if (result.files >= maxFiles) { result.capped = true; break }
        // 3 秒防御性上限（每 256 个文件查一次时钟）；兜底路径宁可显示估算值也不卡死面板。
        if ((result.files & 255) === 0 && Date.now() - started > 3000) { result.capped = true; break }
        if (e.isSymbolicLink()) continue
        const full = join(dir, e.name)
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) continue
          walk(full, d + 1)
          continue
        }
        if (!e.isFile()) continue
        try { result.bytes += statSync(full).size; result.files++ } catch { }
      }
    }
    walk(p, 0)
  }
  scopeBytesCacheSet(key, result)
  return result
}

/**
 * Windows 原生 robocopy /L 精确统计：robocopy 只列表不复制，汇总行的第二个数字是 Total。
 * 目标目录用固定的不存在路径；/L 不会创建它。robocopy 退出码 0/1 成功，>=8 失败。
 * 解析不到汇总行或 robocopy 不可用时回退到 Node 递归版。
 */
function measurePathBytesFast(p) {
  const empty = { bytes: 0, files: 0, capped: false }
  if (!p || typeof p !== 'string' || process.platform !== 'win32') return measurePathBytes(p)
  try {
    const st = statSync(p)
    if (!st.isDirectory() && !st.isFile()) return empty
    if (st.isFile()) {
      // 单文件也要套同步排除口径：>100MB 或命中 EXTRA_DEFAULT_EXCLUDE 通配 → 实际不会同步，算 0。
      if (st.size > EXTRA_HARD_MAX_BYTES) return empty
      const name = basename(p)
      for (const pat of EXTRA_DEFAULT_EXCLUDE) {
        if (wildcardToRegex(pat).test(name)) return empty
      }
      return { bytes: st.size, files: 1, capped: false }
    }
  } catch { return empty }
  // 口径后缀 |filtr：避免混入上一版「裸体积」的缓存结果。
  const key = 'fast|filtr|' + p
  const cached = scopeBytesCacheGet(key)
  if (cached) return cached
  const args = [
    p, 'C:\\__dsh_size_probe_none__', '/L', '/E', '/BYTES', '/NJH', '/NFL', '/NDL', '/NP', '/XJ', '/R:0', '/W:0',
    '/MAX:' + EXTRA_HARD_MAX_BYTES,
    '/XF', ...ROBO_EXCLUDE_FILES,
    '/XD', ...ROBO_EXCLUDE_DIRS,
  ]
  let r
  try {
    r = spawnSync('robocopy', args, { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, windowsHide: true })
  } catch {
    return measurePathBytes(p)
  }
  let text = ''
  try {
    text = new TextDecoder('gbk').decode(r.stdout || Buffer.alloc(0)) + '\n' + new TextDecoder('gbk').decode(r.stderr || Buffer.alloc(0))
  } catch {
    text = `${(r.stdout || Buffer.alloc(0)).toString('utf8')}\n${(r.stderr || Buffer.alloc(0)).toString('utf8')}`
  }
  const status = typeof r.status === 'number' ? r.status : -1
  // robocopy 汇总行跟随系统区域语言：英文 Bytes/Files，中文 字节/文件；第二个数字是 Total。
  const mBytes = text.match(/^\s*(?:Bytes|字节)\s*:\s+(\d+)\s+(\d+)/m)
  const mFiles = text.match(/^\s*(?:Files|文件)\s*:\s+(\d+)\s+(\d+)/m)
  if (status >= 8 || !mBytes || !mFiles) return measurePathBytes(p)
  const result = { bytes: Number(mBytes[2]) || 0, files: Number(mFiles[2]) || 0, capped: false }
  scopeBytesCacheSet(key, result)
  return result
}

function humanBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/**
 * 与 runtime/capture.ps1 的 Get-SessionDirName 保持一致：把工作区绝对路径编码成 sessions 一级目录名。
 * 规则：前缀 --，':' 丢弃，'\'/'/' -> '-'，ASCII 原样，非 ASCII -> '~'+4 位大写十六进制码点，后缀 --。
 */
function sessionDirName(path) {
  let out = '--'
  for (const ch of String(path)) {
    const c = ch.charCodeAt(0)
    if (c === 58) continue
    if (c === 92 || c === 47) { out += '-'; continue }
    if (c < 128) out += ch
    else out += '~' + c.toString(16).toUpperCase().padStart(4, '0')
  }
  return out + '--'
}

function collectScopeGroups(dshHome, appRoot) {
  const profileDir = resolveProfileDir(dshHome)
  const groups = []

  const profileFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml']
    .filter((f) => existsSync(join(profileDir, f)))
  groups.push({ id: 'profile', titleZh: '本机 profile', titleEn: 'Local profile',
    descZh: 'package.json / lock / cordis 等宿主启动要读的配置', descEn: 'package.json, lockfiles and cordis config the host loads at startup',
    // 这几个文件互相咬合（lock 与 package.json 的 specifier 必须一致），只做整体开关
    required: true,
    items: profileFiles.map((f) => ({ id: f, label: f, excludable: false, _src: join(profileDir, f) })) })

  const promptFiles = ['AGENTS.md', 'prompt-inject.md'].filter((f) => existsSync(join(dshHome, f)))
  groups.push({ id: 'prompt', titleZh: '全局提示', titleEn: 'Global prompts',
    descZh: 'AGENTS.md 与 prompt-inject.md，所有会话共用的提示词', descEn: 'AGENTS.md and prompt-inject.md — prompts shared by every session',
    items: promptFiles.map((f) => ({ id: f, label: f, _src: join(dshHome, f) })) })

  const skills = listSubDirs(join(dshHome, 'skills'))
  groups.push({ id: 'skills', titleZh: 'Skills', titleEn: 'Skills',
    descZh: '整个 skills 目录镜像到云端，另一台机器直接铺回来', descEn: 'The whole skills folder mirrored to the cloud and restored on the other machine',
    items: skills.map((n) => ({ id: n, label: n, _src: join(dshHome, 'skills', n) })) })

  const presets = listSubDirs(join(dshHome, '.agent-presets'))
  groups.push({ id: 'presets', titleZh: 'Agent 预设', titleEn: 'Agent presets',
    descZh: 'Agent 预设目录（新建/编辑过的预设）', descEn: 'Agent preset folders',
    items: presets.map((n) => ({ id: n, label: n, _src: join(dshHome, '.agent-presets', n) })) })

  const ledgerDir = join(dshHome, 'storages', '@montersy123', 'dsh-skill-market', 'data')
  const ledger = [
    { id: 'skill-market-installed.json', src: join(ledgerDir, 'installed.json') },
    { id: 'skill-market-panel.json', src: join(ledgerDir, 'panel.json') },
  ].filter((x) => existsSync(x.src))
  groups.push({ id: 'storages-record', titleZh: '技能市场台账', titleEn: 'Skill market ledger',
    descZh: '技能市场的安装台账与面板状态', descEn: 'Skill-market install ledger and panel state',
    items: ledger.map((f) => ({ id: f.id, label: f.id })).map((it, idx) => ({ ...it, _src: ledger[idx].src })) })

  const settingsFiles = [
    { id: 'our-free-model.json', src: join(dshHome, 'our-free-model', 'settings.json') },
    { id: 'comfyui-workflows.json', src: join(dshHome, 'data', 'dsh-comfyui', 'workflows.json') },
    { id: 'dsh-pet-main-config.jsonc', src: join(dshHome, 'dsh-pet', 'main-config.jsonc') },
    { id: 'dsh-market-state.json', src: join(profileDir, '.dsh-market', 'state.json') },
    // 0.4.24：Windows-MCP 版本状态（active/previous/history/lastCheck）——之前是 .dsh 根散落文件、
    // plugin-data 只扫一级目录、settings 白名单也没有它，跨机一直丢。纳入 settings 组同步。
    { id: 'dsh-windows-mcp.versions.json', src: join(dshHome, 'dsh-windows-mcp.versions.json') },
  ].filter((x) => existsSync(x.src))
  groups.push({ id: 'settings', titleZh: '插件设置与工作流', titleEn: 'Plugin settings & workflows',
    descZh: '免付费模型设置、ComfyUI 工作流库、桌宠配置、插件市场状态', descEn: 'Free-model settings, ComfyUI workflows, desktop-pet config, market state',
    items: settingsFiles.map((x) => ({ id: x.id, label: x.id, _src: x.src })) })

  // MCP 连接器配置
  const mcpConnectorFile = join(dshHome, 'storages', 'mcp_connector.json')
  if (existsSync(mcpConnectorFile)) {
    groups.push({ id: 'mcp-connectors', titleZh: 'MCP 连接器', titleEn: 'MCP Connectors',
      descZh: '已连接的 MCP 连接器配置（含 OAuth 授权、API Key 等）', descEn: 'Connected MCP connector configurations (OAuth grants, API keys, etc.)',
      items: [{ id: 'mcp_connector.json', label: 'mcp_connector.json', excludable: false, _src: mcpConnectorFile }] })
  }

  // 0.4.51 连接器账号凭据：文件存在才显示；含明文 token，只同步到用户自己的私有配置仓库。
  const traeFiles = ['.trae-auth.json', '.trae-auth.cn.json', '.trae-auth.ai.json', '.trae-auth.global.json']
    .filter((n) => existsSync(join(dshHome, n)))
  const workbuddyVault = join(dshHome, 'workbuddy-vault')
  const workbuddyFiles = []
  if (existsSync(workbuddyVault)) {
    const stack = [workbuddyVault]
    while (stack.length) {
      const dir = stack.pop()
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name)
        if (ent.isDirectory()) stack.push(p)
        else if (ent.isFile() && ent.name.endsWith('.json')) workbuddyFiles.push(relative(workbuddyVault, p))
      }
    }
  }
  const connectorAccountItems = [
    ...traeFiles.map((n) => ({ id: n, label: n, excludable: false, _src: join(dshHome, n) })),
    ...workbuddyFiles.map((n) => ({ id: join('workbuddy-vault', n), label: join('workbuddy-vault', n), excludable: false, _src: join(workbuddyVault, n) })),
  ]
  if (connectorAccountItems.length > 0) {
    groups.push({ id: 'connector-accounts', titleZh: '连接器账号', titleEn: 'Connector accounts',
      descZh: 'Trae / WorkBuddy 账号凭据（含明文令牌，同步后目标机可复用账号与模型；请勿提交到公开仓库）',
      descEn: 'Trae / WorkBuddy account credentials (contains plaintext tokens; the target machine can reuse accounts and models after sync — do not commit to a public repo)',
      items: connectorAccountItems })
  }

  const mnemonDir = appRoot ? join(appRoot, 'mnemon') : ''
  const mnemonCount = mnemonDir && existsSync(mnemonDir) ? countEntries(mnemonDir) : 0
  groups.push({ id: 'mnemon', titleZh: '记忆数据', titleEn: 'Memory data',
    descZh: '记忆插件的数据目录（mnemon）。同步时路径按占位符替换，跨机路径会自动换成本机路径，内容不缺。', descEn: 'Memory-plugin data folder (mnemon). Paths are synced by placeholder replacement; cross-machine paths are automatically rewritten to local machine paths, with no missing content.',
    items: mnemonDir && existsSync(mnemonDir) ? [{ id: 'mnemon', label: `mnemon（${mnemonCount} 项）`, excludable: true, _src: mnemonDir }] : [] })

  const localPlugins = listLocalPlugins(dshHome)
  // link: 依赖的目录名 → 本机绝对路径（量大小要用真实目标，不是 zip）
  const localPluginSrc = {}
  try {
    const pkg = readJson(join(resolveProfileDir(dshHome), 'package.json'))
    for (const [name, spec] of Object.entries((pkg && pkg.dependencies) || {})) {
      if (typeof spec !== 'string' || !spec.startsWith('link:')) continue
      const target = spec.slice(5).replace(/\//g, '\\').replace(/\\+$/, '')
      const leaf = target.split('\\').filter(Boolean).pop() || name
      localPluginSrc[leaf] = target
    }
  } catch { }
  groups.push({ id: 'local-plugins', titleZh: '本地源码插件包', titleEn: 'Local plugin packages',
    descZh: 'link 进 profile 的本地插件，打包成 zip 随配置走', descEn: 'link:-mounted local plugins, packaged as zip and carried with the config',
    items: localPlugins.map((n) => ({ id: n, label: n, _src: localPluginSrc[n] || '' })) })

  // 0.3.51 起：插件自己写的配置/数据（<DshHome> 一级目录）与用户自选的额外路径
  // 规则在 config-sync-extra.json 里，默认全勾；已被上面几组覆盖的目录不进这一组（避免仓库出现两份）
  const extraCfg = readExtraConfig(dshHome)
  const pdSlots = listPluginDataSlots(dshHome, extraCfg)
  groups.push({ id: 'plugin-data', titleZh: '插件数据', titleEn: 'Plugin data',
    descZh: '各插件自己目录里的配置与数据（排除缓存、数据库、密钥与大文件）', descEn: 'Config and data plugins keep in their own folders (caches, databases, keys and big files excluded)',
    enabledOff: extraCfg.pluginData.enabled === false,
    items: pdSlots.map((s) => {
      const size = humanBytes(s.bytes)
      const label = s.files === 0
        ? `${s.id} · 0 files`
        : `${s.id} · ${s.files} files · ${size}`
      return { id: s.id, label, files: s.files, bytes: s.bytes, skipped: s.skipped, capped: s.capped === true }
    }) })

  groups.push({ id: 'extra', titleZh: '额外路径', titleEn: 'Extra paths',
    descZh: '你自己指定要跟着配置走的文件或目录（存在 config-sync-extra.json）', descEn: 'Files or folders you add yourself (kept in config-sync-extra.json)',
    enabledOff: extraCfg.extra.enabled === false,
    items: (extraCfg.extra.paths || []).map((p) => ({ id: p.id, label: `${p.label || p.id}  ${p.src}`, _src: p.src })) })

  const workspaces = listWorkspaceEntries(dshHome)
  groups.push({ id: 'workspace', titleZh: '工作区资料', titleEn: 'Workspace files',
    descZh: '登记过的工作区里的资料（>100MB 与模型权重本来就不同步）', descEn: 'Files inside registered workspaces (big files and model weights are never synced)', required: true,
    items: workspaces.map((w) => ({ id: w.id, label: w.title, _src: w.path })) })

  groups.push({ id: 'conversations', titleZh: '会话记录', titleEn: 'Conversations',
    descZh: '每个工作区的对话、附件与缓存（按工作区勾选）', descEn: 'Chats, attachments and caches per workspace', required: true,
    items: workspaces.map((w) => ({ id: w.id, label: w.title, _src: join(dshHome, 'sessions', sessionDirName(w.path)) })) })

  // 统计每个 item / group 的真实磁盘大小。plugin-data 已有 bytes（countSlotFiles 算过），跳过重算。
  for (const g of groups) {
    for (const it of g.items) {
      if (typeof it.bytes === 'number' && it.bytes >= 0) continue
      const m = it._src ? measurePathBytesFast(it._src) : { bytes: 0, files: 0, capped: false }
      it.bytes = m.bytes
      it.files = m.files
      it.capped = m.capped === true
    }
    g.bytes = g.items.reduce((s, it) => s + (it.bytes || 0), 0)
    g.files = g.items.reduce((s, it) => s + (it.files || 0), 0)
    g.capped = g.items.some((it) => it.capped === true)
  }

  const scope = readScope(dshHome)
  for (const g of groups) {
    g.enabled = scopeGroupEnabled(scope, g.id)
    // 组在 config-sync-extra.json 里被关掉时，面板也要显示未勾选（两处判断必须一致）
    if (g.enabledOff === true) g.enabled = false
    for (const it of g.items) it.enabled = scopeItemEnabled(scope, g.id, it.id)
  }
  return { scope, groups, extraCfg }
}

async function handleScope(req, res, config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  try {
    if (req.method === 'GET') {
      const appRoot = resolveAppRoot(config?.appRoot) || ''
      const { scope, groups } = collectScopeGroups(dshHome, appRoot)
      const totalBytes = groups.reduce((s, g) => s + (g.bytes || 0), 0)
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        deleteCloud: scope.deleteCloud === true,
        path: scopePath(dshHome),
        totalBytes,
        groups: groups.map((g) => ({
          id: g.id,
          title: t(g.titleZh, g.titleEn),
          desc: t(g.descZh, g.descEn),
          enabled: g.enabled,
          required: g.required === true,
          bytes: g.bytes || 0,
          files: g.files || 0,
          capped: g.capped === true,
          items: g.items.map((it) => ({ id: it.id, label: it.label, enabled: it.enabled, excludable: it.excludable !== false,
            bytes: it.bytes || 0, files: it.files || 0, capped: it.capped === true })),
        })),
      })
      return
    }
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
    if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const groupsIn = body && typeof body.groups === 'object' && body.groups ? body.groups : {}
    // 排除项只认「本机当前真实存在、且允许单独排除」的条目：
    // 拖着一堆早就不存在的 id 会让用户以后勾不回来（看不见却一直挡着同步）。
    const allowed = {}
    try {
      const cur = collectScopeGroups(dshHome, resolveAppRoot(config?.appRoot) || '')
      for (const g of cur.groups) allowed[g.id] = new Set(g.items.filter((i) => i.excludable !== false).map((i) => i.id))
    } catch { }
    const clean = {}
    // 这两组的整组开关同时写进 config-sync-extra.json：面板显示与 capture 判定都读同一处
    const extraForScope = readExtraConfig(dshHome)
    let extraDirty = false
    for (const [id, key] of [['plugin-data', 'pluginData'], ['extra', 'extra']]) {
      const g = groupsIn[id]
      if (g && typeof g === 'object' && typeof g.enabled === 'boolean') { extraForScope[key].enabled = g.enabled; extraDirty = true }
    }
    for (const [id, g] of Object.entries(groupsIn)) {
      if (!g || typeof g !== 'object') continue
      // 必需组整组开关一律按"开启"处理：关掉它会让另一台 apply 直接报错，不是"少同步一点"。
      // 0.4.61（issue #6）：但组内单项排除要允许落盘（workspace / conversations），
      // 只有 profile 连单项都锁死。
      const requiredGroup = scopeGroupRequired(id)
      const itemLocked = scopeItemLocked(id)
      const entry = {}
      if (!requiredGroup && g.enabled === false) entry.enabled = false
      let ex = itemLocked ? [] : (Array.isArray(g.excluded) ? g.excluded.filter((x) => typeof x === 'string' && x) : [])
      if (allowed[id]) ex = ex.filter((x) => allowed[id].has(x))
      if (ex.length) entry.excluded = ex
      // 全勾的组不落盘：文件里只留"跟默认不一样"的部分，手改起来也清爽
      if (Object.keys(entry).length) clean[id] = entry
    }
    const file = writeScope(dshHome, { deleteCloud: body.deleteCloud === true, groups: clean })
    if (extraDirty) { try { saveExtraConfig(dshHome, extraForScope) } catch { } }
    invalidateStatusCache(); sendJson(res, 200, { ok: true, path: file, deleteCloud: body.deleteCloud === true })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/**
 * 「同步冲突」接口：pull 被本机文件挡住时，sync.ps1 会写 <DshHome>\sync-conflicts.json。
 *   GET                          读清单（两侧预览 + 每项当前选择）
 *   POST {items:[{path,choice}]} 保存选择（choice 只认 '' / 'local' / 'cloud'）
 *   POST {action:'restore',path} 把某一项的本机副本从备份写回工作区
 *   POST {action:'reset'}        放弃这份清单（下次拉取会重新算）
 * 真正按选择落地的是 sync.ps1（下次「立即拉取」读同一份文件），这里只动 JSON 与备份。
 */
function conflictPath(dshHome) { return join(dshHome, 'sync-conflicts.json') }

function readConflicts(dshHome) {
  const p = conflictPath(dshHome)
  if (!isFile(p)) return null
  try {
    const obj = JSON.parse(readFileSync(p, 'utf8'))
    if (!obj || !Array.isArray(obj.items)) return null
    return obj
  } catch { return null }
}

function writeConflicts(dshHome, obj) {
  const p = conflictPath(dshHome)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  return p
}

/**
 * 分叉处理辅助（面板「同步冲突」卡的处理按钮）：只动 git 引用与冲突清单 JSON，
 * 不排队 watcher、不关 DSH。处理前把 HEAD 与 .git 关键引用复制到 <DshHome>\backups\divergence-<stamp>。
 */
function divergenceStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function safeDivergenceBranch(raw) {
  const b = String(raw || '').trim()
  if (!/^[A-Za-z0-9._\/-]+$/.test(b) || b.includes('..') || b.startsWith('/') || b.includes('//')) {
    throw new Error(t('分支名不合法（只允许字母数字与 . _ / -）', 'Invalid branch name (letters, digits, . _ / - only)'))
  }
  return b
}

async function backupDivergenceState(dshHome, repo, branch, env) {
  const dir = join(dshHome, 'backups', `divergence-${divergenceStamp()}`)
  mkdirSync(dir, { recursive: true })
  const head = await runGit(['-C', repo, 'rev-parse', 'HEAD'], env, 10000)
  const headText = head.ok ? head.out.trim() : '(rev-parse HEAD 失败)'
  writeFileSync(join(dir, 'head-before.txt'), headText + '\n', 'utf8')
  writeFileSync(join(dir, '说明.txt'), [
    '分叉处理前的本机 git 状态备份。',
    `仓库：${repo}`,
    `分支：${branch}`,
    `HEAD：${headText}`,
    'head-before.txt 记录处理前的 HEAD；如需回滚，用 git reset --hard <HEAD>。',
    '同目录复制了 .git 的 HEAD / config / packed-refs / refs/heads/<branch>（存在时）。',
  ].join('\n') + '\n', 'utf8')
  const gitDir = join(repo, '.git')
  for (const rel of ['HEAD', 'config', 'packed-refs', join('refs', 'heads', branch)]) {
    const src = join(gitDir, rel)
    try {
      if (isFile(src)) writeFileSync(join(dir, rel.replace(/[\\/]/g, '__')), readFileSync(src))
    } catch { }
  }
  return dir
}

function clearConflictList(dshHome) {
  try { unlinkSync(conflictPath(dshHome)) } catch { }
}

/**
 * 「插件数据 / 额外路径」规则：<DshHome>\config-sync-extra.json。
 * GET 返回当前规则 + 默认名单（面板用来做「恢复默认」）；
 * POST 覆盖保存：排除名单要可改（用户删一条就真不排除），单文件上限卡在 100MB（GitHub 硬限）。
 */
async function handleExtraConfig(req, res, config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  try {
    const cfgPath = extraConfigPath(dshHome)
    if (req.method === 'GET') {
      const cfg = readExtraConfig(dshHome)
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        path: cfgPath,
        exists: isFile(cfgPath),
        hardMaxBytes: EXTRA_HARD_MAX_BYTES,
        defaults: {
          exclude: EXTRA_DEFAULT_EXCLUDE,
          skipDirs: EXTRA_DEFAULT_SKIP_DIRS,
          maxFileBytes: EXTRA_HARD_MAX_BYTES,
        },
        config: cfg,
      })
      return
    }
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
    if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const src = body && typeof body.config === 'object' && body.config ? body.config : (body || {})
    const cur = readExtraConfig(dshHome)
    if (src.pluginData && typeof src.pluginData === 'object') {
      if (typeof src.pluginData.enabled === 'boolean') cur.pluginData.enabled = src.pluginData.enabled
      // 0.4.94：maxFileBytes/exclude/skipDirs 已收编到高级开关 exclude.*，这里不再接收写入
    }
    if (src.extra && typeof src.extra === 'object') {
      if (typeof src.extra.enabled === 'boolean') cur.extra.enabled = src.extra.enabled
      if (Array.isArray(src.extra.paths)) {
        const used = new Set()
        const paths = []
        for (const p of src.extra.paths) {
          if (!p || typeof p.src !== 'string' || !p.src.trim()) continue
          const abs = p.src.trim().replace(/\//g, '\\')
          if (!/^[A-Za-z]:\\/.test(abs) && !abs.startsWith('\\\\')) continue
          const base = (typeof p.label === 'string' && p.label.trim())
            ? p.label.trim()
            : (typeof p.id === 'string' && p.id.trim() ? p.id.trim() : basename(abs))
          let id = String(base).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'extra'
          if (!isAbsolute(abs)) continue
          let n = 2
          const root = id
          while (used.has(id.toLowerCase())) { id = `${root}-${n++}` }
          used.add(id.toLowerCase())
          paths.push({ id, src: abs, label: base })
        }
        cur.extra.paths = paths
      }
    }
    const p = saveExtraConfig(dshHome, cur)
    invalidateStatusCache(); sendJson(res, 200, { ok: true, path: p, config: readExtraConfig(dshHome) })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/**
 * 高级开关（0.4.28）
 * ----------------
 * 定义源是包根的 toggles-schema.json（分类 + 中英文标签/说明/后果 + 默认值 + 是否随同步）。
 * 生效值落 <DshHome>\config-sync-toggles.json（只存与默认不同的项）。
 * sync=true 的项由 capture 导出到 <Repo>\settings\config-sync-toggles.json，apply 反向合并回本机。
 *
 * 为什么要有这一层：0.4.27 里「快筛 / 镜像删除 / 4000 条截断 / 时点回退 / Force」全是硬编码，
 * 用户既看不见也关不掉，而这些正是「两台机器同步后不一致」的来源。
 */
const ROUTE_TOGGLES = '/config-sync/toggles'
const TOGGLES_NAME = 'config-sync-toggles.json'

function togglesPath(dshHome) { return join(dshHome, TOGGLES_NAME) }

/** 读 schema（每次读盘：改 schema 不用重启插件，也避免包被替换后读到旧副本）。 */
function readToggleSchema() {
  const p = join(PLUGIN_ROOT, 'toggles-schema.json')
  if (!isFile(p)) return null
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    if (!j || !Array.isArray(j.categories)) return null
    return j
  } catch { return null }
}

/** schema 展开成 { id: {type,default,min,max,sync,...} }，同时保留分类顺序。 */
function flattenToggleSchema(schema) {
  const defs = new Map()
  const order = []
  for (const cat of schema?.categories || []) {
    for (const it of cat.toggles || []) {
      if (!it || typeof it.id !== 'string' || !it.id) continue
      const type = it.type === 'number' ? 'number' : (it.type === 'list' ? 'list' : 'bool')
      const norm = (raw, fb) => type === 'bool' ? (raw === undefined ? fb === true : raw === true)
        : type === 'number' ? Math.floor(Number(raw === undefined ? fb : raw) || 0)
          : (Array.isArray(raw === undefined ? fb : raw) ? (raw === undefined ? fb : raw).map(String) : [])
      const def = {
        id: it.id,
        type,
        category: cat.id,
        // 默认值就是推荐值（0.4.28）：schema 里不再有单独的 recommend 字段，
        // 想让两机完全一致该取什么值，出厂默认值本身就是答案。
        default: norm(it.default, false),
        min: Number.isFinite(Number(it.min)) ? Math.floor(Number(it.min)) : null,
        max: Number.isFinite(Number(it.max)) ? Math.floor(Number(it.max)) : null,
        sync: it.sync !== false,
        wired: String(it.wired || ''),
        // 0.4.31：plugin-toggle-registry.json 声明的开关（mnemon 4 项）透出来源，
        // 面板据此打「来自插件声明」小标注；普通开关保持空字符串，不影响计数。
        source: it.source === 'plugin-toggle-registry.json' ? it.source : '',
        labelZh: String(it.labelZh || it.id),
        labelEn: String(it.labelEn || it.id),
        descZh: String(it.descZh || ''),
        descEn: String(it.descEn || ''),
        riskZh: String(it.riskZh || ''),
        riskEn: String(it.riskEn || ''),
      }
      defs.set(def.id, def)
      order.push(def.id)
    }
  }
  return { defs, order }
}

/** 读本机生效值：文件里只存差异项，缺的用 schema 默认值补齐并做类型/范围收敛。 */
function readToggleValues(dshHome, flat) {
  const out = {}
  for (const [id, d] of flat.defs) out[id] = Array.isArray(d.default) ? [...d.default] : d.default
  const p = togglesPath(dshHome)
  if (!isFile(p)) return out
  let bag = null
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    bag = j?.values && typeof j.values === 'object' ? j.values : (j?.toggles && typeof j.toggles === 'object' ? j.toggles : null)
  } catch { return out }
  if (!bag) return out
  for (const [id, d] of flat.defs) {
    if (!Object.prototype.hasOwnProperty.call(bag, id)) continue
    const v = bag[id]
    if (d.type === 'bool') { out[id] = v === true; continue }
    if (d.type === 'number') {
      const n = Math.floor(Number(v))
      if (!Number.isFinite(n)) continue
      let x = n
      if (d.min !== null && x < d.min) x = d.min
      if (d.max !== null && x > d.max) x = d.max
      out[id] = x
      continue
    }
    if (Array.isArray(v)) out[id] = v.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    else if (typeof v === 'string' && v.trim()) out[id] = [v.trim()]
  }
  return out
}

/** 只写与默认不同的项（文件保持干净，也能看出用户到底改了什么）。 */
function saveToggleValues(dshHome, flat, values) {
  const diff = {}
  for (const [id, d] of flat.defs) {
    const v = values[id]
    if (d.type === 'list') {
      const a = Array.isArray(v) ? v.map(String) : []
      const b = Array.isArray(d.default) ? d.default.map(String) : []
      if (a.join('\u0000') !== b.join('\u0000')) diff[id] = a
      continue
    }
    if (d.type === 'bool') { if ((v === true) !== (d.default === true)) diff[id] = v === true; continue }
    const n = Math.floor(Number(v))
    const x = Number.isFinite(n) ? n : d.default
    if (x !== d.default) diff[id] = x
  }
  const p = togglesPath(dshHome)
  writeFileSync(p, JSON.stringify({ version: 1, values: diff }, null, 2) + '\n', 'utf8')
  return p
}

async function handleToggles(req, res, config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const schema = readToggleSchema()
  if (!schema) { invalidateStatusCache(); sendJson(res, 200, { ok: false, error: 'toggles-schema.json 缺失或损坏（包不完整）' }); return }
  const flat = flattenToggleSchema(schema)
  try {
    if (req.method === 'GET') {
      const values = readToggleValues(dshHome, flat)
      const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
      const repoFile = repo ? join(repo, 'settings', TOGGLES_NAME) : ''
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        path: togglesPath(dshHome),
        repoPath: repoFile,
        repoExists: repoFile ? isFile(repoFile) : false,
        syncedCount: flat.order.filter((id) => flat.defs.get(id).sync).length,
        localCount: flat.order.filter((id) => !flat.defs.get(id).sync).length,
        categories: (schema.categories || []).map((c) => ({
          id: String(c.id || ''),
          title: t(String(c.titleZh || c.id || ''), String(c.titleEn || c.id || '')),
          desc: t(String(c.descZh || ''), String(c.descEn || '')),
          toggles: (c.toggles || []).map((it) => {
            const d = flat.defs.get(String(it.id || ''))
            if (!d) return null
            return {
              id: d.id,
              type: d.type,
              value: values[d.id],
              default: d.default,
              min: d.min,
              max: d.max,
              sync: d.sync,
              wired: d.wired,
              source: d.source,
              label: t(d.labelZh, d.labelEn),
              desc: t(d.descZh, d.descEn),
              risk: t(d.riskZh, d.riskEn),
            }
          }).filter(Boolean),
        })),
      })
      return
    }
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
    if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const cur = readToggleValues(dshHome, flat)
    const src = body && typeof body.values === 'object' && body.values ? body.values : (body || {})
    let n = 0
    for (const [id, d] of flat.defs) {
      if (!Object.prototype.hasOwnProperty.call(src, id)) continue
      const v = src[id]
      if (d.type === 'bool') { cur[id] = v === true; n++; continue }
      if (d.type === 'number') {
        const x = Math.floor(Number(v))
        if (!Number.isFinite(x)) continue
        let y = x
        if (d.min !== null && y < d.min) y = d.min
        if (d.max !== null && y > d.max) y = d.max
        cur[id] = y
        n++
        continue
      }
      if (Array.isArray(v)) { cur[id] = v.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()); n++ }
    }
    const p = saveToggleValues(dshHome, flat, cur)
    // 保存后立刻把 sync=true 的项写进仓库：面板一保存，另一台机器下次拉取就能拿到同一套策略
    let exported = 0
    const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
    if (repo && isDir(join(repo, '.git'))) {
      try {
        const out = {}
        for (const id of flat.order) { const d = flat.defs.get(id); if (d.sync) out[id] = cur[id] }
        const target = join(repo, 'settings', TOGGLES_NAME)
        // 只比 values，不比整个 payload：payload 里带 syncedAt，每毫秒都不同，
        // 拿它做判据等于「永远不等」——每次保存都重写仓库文件，把仓库弄脏，
        // 下一次同步就为了一个时间戳推一次。
        const canon = (obj) => {
          if (!obj || typeof obj.values !== 'object' || !obj.values) return ''
          return JSON.stringify(obj.values, Object.keys(obj.values).sort())
        }
        let oldCanon = ''
        try { oldCanon = canon(JSON.parse(readFileSync(target, 'utf8'))) } catch { oldCanon = '' }
        if (oldCanon !== canon({ values: out })) {
          const payload = { version: 1, syncedAt: new Date().toISOString(), values: out }
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, JSON.stringify(payload, null, 2) + '\n', 'utf8')
          exported = Object.keys(out).length
        }
      } catch { exported = 0 }
    }
    invalidateStatusCache(); sendJson(res, 200, { ok: true, path: p, saved: n, exported, repoPath: repo ? join(repo, 'settings', TOGGLES_NAME) : '' })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

async function handleConflict(req, res, config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  try {
    if (req.method === 'GET') {
      const obj = readConflicts(dshHome)
      if (!obj) { invalidateStatusCache(); sendJson(res, 200, { ok: true, exists: false, path: conflictPath(dshHome) }); return }
      const items = obj.items.map((it) => ({
        path: String(it.path || ''),
        kind: String(it.kind || ''),
        localSize: Number(it.localSize) || 0,
        remoteSize: Number(it.remoteSize) || 0,
        binary: it.binary === true,
        localPreview: String(it.localPreview || ''),
        remotePreview: String(it.remotePreview || ''),
        // 备份里到底有没有这一份（旧清单 / 备份失败时面板要把对应按钮置灰）
        localSaved: it.localSaved !== false,
        cloudSaved: it.cloudSaved === true,
        choice: String(it.choice || ''),
      }))
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        exists: true,
        path: conflictPath(dshHome),
        at: obj.at || '',
        head: obj.head || '',
        remoteHead: obj.remoteHead || '',
        backupDir: obj.backupDir || '',
        // 0.4.09：本地提交导致分叉时 sync.ps1 在清单写入 divergence（含处理方式），透传给面板
        divergence: obj.divergence ? {
          kind: String(obj.divergence.kind || ''),
          localAhead: Number(obj.divergence.localAhead) || 0,
          remoteAhead: Number(obj.divergence.remoteAhead) || 0,
          base: String(obj.divergence.base || ''),
          branch: String(obj.divergence.branch || ''),
          remoteHead: String(obj.divergence.remoteHead || ''),
          steps: String(obj.divergence.steps || ''),
          repo: String(obj.repo || ''),
          at: String(obj.divergence.at || ''),
        } : null,
        remoteAhead: obj.remoteAhead ? {
          kind: String(obj.remoteAhead.kind || ''),
          behind: Number(obj.remoteAhead.behind) || 0,
          branch: String(obj.remoteAhead.branch || ''),
          remoteHead: String(obj.remoteAhead.remoteHead || ''),
          at: String(obj.remoteAhead.at || ''),
        } : null,
        items,
      })
      return
    }
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
    if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const obj = readConflicts(dshHome)
    if (!obj) {
      throw new Error(t(
        '当前没有待处理的冲突清单（下次拉取被本机文件挡住时会自动生成）',
        'No pending conflict list (one is created automatically when a pull is blocked)',
      ))
    }

    if (body.action === 'reset') {
      try { unlinkSync(conflictPath(dshHome)) } catch { }
      invalidateStatusCache(); sendJson(res, 200, { ok: true, cleared: true })
      return
    }

    if (body.action === 'restore') {
      const rel = String(body.path || '').trim()
      if (!rel) throw new Error(t('没有指定要还原的文件', 'No file was given to restore'))
      const side = body.side === 'cloud' ? 'cloud' : 'local'
      // 还原落到「当时发生冲突的那个仓库」（清单里记着），而不是此刻设置里的路径：
      // 用户之后改过 repoPath 也不会把副本写进另一个仓库。
      const repo = String(obj.repo || '') || resolveRepo(config?.repoPath, dshHome).repo || ''
      if (!repo) throw new Error(t('还没有配置仓库目录', 'Repo directory is not configured'))
      const known = obj.items.find((it) => String(it.path) === rel)
      if (!known) throw new Error(t(`冲突清单里没有这个文件：${rel}`, `Not in the conflict list: ${rel}`))
      const base = String(obj.backupDir || '')
      if (!base) throw new Error(t('这份清单没有记录备份目录', 'The list has no backup directory'))
      // 目录名带中英说明；旧清单（0.3.17 最早那版）是 files / files-cloud，这里兜底
      const sub = side === 'cloud'
        ? (isDir(join(base, '云端-Cloud')) ? '云端-Cloud' : 'files-cloud')
        : (isDir(join(base, '本机-Local')) ? '本机-Local' : 'files')
      const src = join(base, sub, rel)
      if (!isFile(src)) {
        throw new Error(side === 'cloud'
          ? t('备份里没有这一项的云端副本（旧版清单不会存云端），无法还原', 'No cloud copy for this item (older lists did not save one)')
          : t('备份里没有这一项的本机副本，无法还原', 'No local copy for this item in the backup'))
      }
      const dst = join(repo, rel)
      mkdirSync(dirname(dst), { recursive: true })
      writeFileSync(dst, readFileSync(src))
      invalidateStatusCache(); sendJson(res, 200, { ok: true, restored: rel, side })
      return
    }

    const incoming = Array.isArray(body.items) ? body.items : []
    const byPath = new Map(obj.items.map((it) => [String(it.path), it]))
    for (const one of incoming) {
      const p = String((one && one.path) || '')
      const c = String((one && one.choice) || '')
      const target = byPath.get(p)
      if (!target) continue
      target.choice = (c === 'local' || c === 'cloud') ? c : ''
    }
    const saved = writeConflicts(dshHome, obj)
    const pending = obj.items.filter((it) => !it.choice).length
    invalidateStatusCache(); sendJson(res, 200, {
      ok: true,
      path: saved,
      pending,
      total: obj.items.length,
      chosen: obj.items.length - pending,
    })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

// ══ 0.4.69 提速-status ══════════════════════════════════════════════════════
// inspect 只读但每次都跑 5 条 git + 本机目录扫描（稳态 ~1s）。status 数据稳定，
// 给进程级缓存：相同 config 关键字段在 3 秒 TTL 内复用结果；并发请求共享同一个
// in-flight Promise；?force=1 绕过缓存。所有写请求后必须 invalidateStatusCache()
// （见 apply() 里 withLang 的 POST 包装 + 各写 handler 显式调用），否则会读到旧快照。__0469_status_cache__
const STATUS_CACHE_TTL = 3000
const statusCache = new Map()     // key -> { at, data }
const statusInflight = new Map()  // key -> Promise
function statusCacheKey(config) {
  return [config?.repoPath || '', config?.profileName || '', config?.dshHome || '', config?.appRoot || ''].join('\u0000')
}
function invalidateStatusCache() {
  statusCache.clear()
  statusInflight.clear()
  try { if (typeof invalidateFingerprintCache === 'function') invalidateFingerprintCache() } catch { }
}
async function inspectCached(config, force, fast) {
  // 方案A：fast 是部分数据，绝不读写 statusCache / statusInflight ——
  // 否则首帧的 partial 结果会污染 full 缓存，后续 full 请求命中残缺数据就永远补不回来了。
  if (fast) return inspect(config, { fast: true })
  const key = statusCacheKey(config)
  if (!force) {
    const hit = statusCache.get(key)
    if (hit && Date.now() - hit.at < STATUS_CACHE_TTL) return hit.data
    const running = statusInflight.get(key)
    if (running) return running
  }
  const task = Promise.resolve().then(() => inspect(config)).then((data) => {
    try { statusCache.set(key, { at: Date.now(), data }) } catch { }
    return data
  }).finally(() => {
    try { statusInflight.delete(key) } catch { }
  })
  if (!force) statusInflight.set(key, task)
  return task
}
// ④ 后台探测完成后的回推：清掉 status 缓存，让下一次 inspect 读到新鲜 remoteProbeCache。
// 本环境无 SSE/EventSource 通道，即时推送不可行；靠此标志 + 面板 2 分钟 auto-check refresh 兜底（记录为已知滞后）。__0469_emit_refresh__
let remoteProbeRefreshPending = false
function emitStatusRefresh() {
  remoteProbeRefreshPending = true
  try { invalidateStatusCache() } catch { }
}

async function handleStatus(req, res, config) {
  try {
    const force = /[?&]force=1(?:&|$)/.test(String(req && req.url || '')) || (() => {
      try { const b = req && req.body; return b && (b.force === true || String(b.force) === '1') } catch { return false }
    })()
    const fast = /[?&]fast=1(?:&|$)/.test(String(req && req.url || '')) || (() => {
      try { const b = req && req.body; return b && (b.fast === true || String(b.fast) === '1') } catch { return false }
    })()
    sendJson(res, 200, await inspectCached(config, force, fast))
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
  }
}

/**
 * 0.4.47：静态大目录分包主动探测（GET）。前端按钮触发，扫描本机源目录列出可分包槽名。
 * 0.4.48：POST 记录用户决策（走/不走分包），写进 bundle.includeSlots / bundle.excludeSlots
 *         —— 这两个是高级开关里的既有项，写进去后开关面板天然联动；下一次探测自动跳过已决策的槽。
 * body: { key: 'plugin-data:xxx', decision: 'include' | 'exclude' | 'remove' }
 */
// 0.4.54：跨机同步后「会话标记/工作区加载失败：Unexpected end of JSON input」一键诊断/修复。
// 根因是 profile 依赖层未对齐（link 目标缺失 / node_modules 缺失 / 版本脱节 / bundle 不可解析）
// 导致插件 host 未加载、/config-sync/* 及其它插件 API 返回空 body。复用 tools/repair-profile-deps.mjs。
function resolveBundledNode(appRoot) {
  const candidates = []
  if (appRoot) candidates.push(join(appRoot, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'))
  candidates.push(process.execPath)
  for (const c of candidates) { if (c && existsSync(c)) return c }
  return process.execPath
}

function runRepairProfileScript({ nodeExe, script, fix, fixArg = '--fix', dshHome, appRoot }) {
  return new Promise((resolve) => {
    const args = [script]
    if (fix) args.push(fixArg)
    if (dshHome) args.push('--dsh-home=' + dshHome)
    if (appRoot) args.push('--app-root=' + appRoot)
    let child
    try {
      child = spawn(nodeExe, args, {
        cwd: PLUGIN_ROOT,
        windowsHide: true,
        env: { ...process.env, DSH_HOME: dshHome || process.env.DSH_HOME || '', ELECTRON_RUN_AS_NODE: '1' },
      })
    } catch (error) {
      resolve({ code: -1, output: '', error: String((error && error.message) || error) })
      return
    }
    let out = '', err = ''
    const cap = (s) => (s.length > 24000 ? s.slice(0, 24000) + '\n...[输出过长已截断]' : s)
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { err += d.toString() })
    child.on('error', (e) => resolve({ code: -1, output: cap(out), error: String((e && e.message) || e) }))
    child.on('close', (code) => resolve({ code: Number(code) || 0, output: cap(out), error: cap(err) }))
  })
}

async function handleRepairDeps(req, res, config) {
  if (req.method !== 'GET' && req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  let fix = false
  if (req.method === 'POST') {
    try {
      const raw = await readBody(req)
      const body = raw.trim() ? JSON.parse(raw) : {}
      fix = body.fix === true
    } catch { sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return }
  }
  try {
    const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
    const appRoot = config?.appRoot || process.env.DSH_APP_ROOT || ''
    const script = join(PLUGIN_ROOT, 'tools', 'repair-profile-deps.mjs')
    if (!existsSync(script)) { sendJson(res, 500, { ok: false, error: 'repair-profile-deps.mjs 缺失（插件包不完整，请重新安装 0.4.54+）' }); return }
    const nodeExe = resolveBundledNode(appRoot)
    const r = await runRepairProfileScript({ nodeExe, script, fix, dshHome, appRoot })
    // 脚本退出码：0 全好；1 诊断到问题（GET 只读时属正常结果）；2 运行环境不对
    sendJson(res, 200, {
      ok: r.code !== 2 && r.code !== -1,
      code: r.code,
      healthy: r.code === 0,
      fix,
      output: r.output || '',
      error: r.error || '',
      dshHome,
      appRoot,
      nodeExe,
    })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
  }
}

// 0.4.56：会话 ID 跨 segment 重复检测/修复。
// 根因：同一 session id 出现在多个 project 目录时 dsh-workspace 启动失败（duplicate JSONL session id），
// workspaceRegistry 缺失 → dsh-session-manager 等插件 pending → 路由 404 空 body → 前端 Unexpected end of JSON input。
// GET 跑 dry-run（只读）；POST {fix:true} 跑 --apply，把非权威副本移动到 <home>\backups\session-dup-<ts>\（不删除、可回滚）。
async function handleSessionHealth(req, res, config) {
  if (req.method !== 'GET' && req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  let fix = false
  if (req.method === 'POST') {
    try {
      const raw = await readBody(req)
      const body = raw.trim() ? JSON.parse(raw) : {}
      fix = body.fix === true
    } catch { sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' }); return }
  }
  try {
    const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
    const appRoot = config?.appRoot || process.env.DSH_APP_ROOT || ''
    const script = join(PLUGIN_ROOT, 'tools', 'repair-session-duplicates.mjs')
    if (!existsSync(script)) { sendJson(res, 500, { ok: false, error: 'repair-session-duplicates.mjs 缺失（插件包不完整，请重新安装 0.4.56+）' }); return }
    const nodeExe = resolveBundledNode(appRoot)
    const r = await runRepairProfileScript({ nodeExe, script, fix, fixArg: '--apply', dshHome, appRoot })
    let report = null
    try { report = r.output ? JSON.parse(r.output) : null } catch { report = null }
    // 退出码：0 无重复/全部成功；1 dry-run 发现重复或 apply 部分失败（诊断结果，HTTP 仍 200）；2/-1 环境/启动错误
    sendJson(res, 200, {
      ok: r.code !== 2 && r.code !== -1,
      code: r.code,
      fix,
      report,
      output: r.output || '',
      error: r.error || '',
      dshHome,
      appRoot,
      nodeExe,
    })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
  }
}

async function handleBundleProbe(req, res, config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  if (req.method === 'GET') {
    try { sendJson(res, 200, probeBundleCandidates(config)) }
    catch (error) { sendJson(res, 500, { ok: false, error: String((error && error.message) || error) }) }
    return
  }
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const key = String(body.key || '').trim()
    const decision = String(body.decision || '').trim()
    if (!key || !['include', 'exclude', 'remove'].includes(decision)) {
      sendJson(res, 400, { ok: false, error: 'key 与 decision(include/exclude/remove) 必填' }); return
    }
    // 安全：key 来自探测结果（如 plugin-data:xxx），拒绝路径分隔符 / 换行 / 超长，防注入到开关文件
    if (/[\\/\r\n]/.test(key) || key.length > 200) {
      sendJson(res, 400, { ok: false, error: 'key 含非法字符' }); return
    }
    const schema = readToggleSchema()
    if (!schema) { sendJson(res, 500, { ok: false, error: 'toggles-schema.json 缺失或损坏' }); return }
    const flat = flattenToggleSchema(schema)
    const cur = readToggleValues(dshHome, flat)
    let incl = Array.isArray(cur['bundle.includeSlots']) ? cur['bundle.includeSlots'].map(String) : []
    let excl = Array.isArray(cur['bundle.excludeSlots']) ? cur['bundle.excludeSlots'].map(String) : []
    // 先移除该槽的所有等价写法（完整 key / 末段槽名），再加到目标名单；remove 则两边都不留
    const slotLeaf = key.split(':').pop()
    const eq = (x) => x === key || x === slotLeaf
    incl = incl.filter((x) => !eq(x))
    excl = excl.filter((x) => !eq(x))
    if (decision === 'include') incl.push(key)
    else if (decision === 'exclude') excl.push(key)
    cur['bundle.includeSlots'] = incl
    cur['bundle.excludeSlots'] = excl
    saveToggleValues(dshHome, flat, cur)
    // 与 handleToggles 一致：sync=true 的项立刻写进仓库，另一台机器拉取后同策略生效
    let exported = 0
    const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
    if (repo && isDir(join(repo, '.git'))) {
      try {
        const out = {}
        for (const id of flat.order) { const d = flat.defs.get(id); if (d.sync) out[id] = cur[id] }
        const target = join(repo, 'settings', TOGGLES_NAME)
        const canon = (obj) => (!obj || !obj.values || typeof obj.values !== 'object') ? '' : JSON.stringify(obj.values, Object.keys(obj.values).sort())
        let oldCanon = ''
        try { oldCanon = canon(JSON.parse(readFileSync(target, 'utf8'))) } catch { oldCanon = '' }
        if (oldCanon !== canon({ values: out })) {
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, JSON.stringify({ version: 1, syncedAt: new Date().toISOString(), values: out }, null, 2) + '\n', 'utf8')
          exported = Object.keys(out).length
        }
      } catch { exported = 0 }
    }
    const probe = probeBundleCandidates(config)  // 保存后重扫，decided 立即反映，前端可直接替换
    sendJson(res, 200, { ok: true, key, decision, exported, ...probe })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/**
 * 自动同步 / 自动推送的控制口：
 *   {action:'check'}      立刻做一次只读 fetch，返回 ahead/behind
 *   {action:'pull-now'}   排队"退出后拉取"，restart=true 时拉完自动拉起客户端；可选择立刻关闭 DSH
 *   {action:'push-now'}   排队"退出后推送"
 *   {action:'cancel'}     取消已排队的动作
 * 只做只读 fetch 比对（check），真正动手一律交给退出后的 post-exit.ps1。
 */
async function handleAuto(req, res, config) {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const action = String(body.action || '')
    const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
    const settings = readSettings(dshHome)
    const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
    // 还原只动本机快照，仓库没配也能用；推送/拉取才必须以仓库目录为前置
    const isRestore = action === 'restore-now' || action === 'restore-preview'
    if (!repo && !isRestore) throw new Error(t('还没有配置仓库目录，自动同步无从谈起', 'The repo directory is not configured, so auto sync cannot work'))
    const appRoot = resolveAppRoot(config?.appRoot) || ''

    if (action === 'check') {
      // 空白目录/还没建：这是「等首次拉取」的正常状态，不是错误 —— 别拿 git 命令去撞空目录
      const phase = repoPhase(repo)
      if (phase !== 'ok') {
        autoState.checking = false
        autoState.lastCheckAt = Date.now()
        autoState.lastCheckError = ''
        autoState.drift = null
        invalidateStatusCache(); sendJson(res, 200, {
          ok: true, action, drift: null, error: null, pendingPull: true,
          note: t(
            '本机仓库还没内容：云端有内容就点「拉取」；两边都空就点「初始化推送」。比对差异要有仓库内容之后才做',
            'The local repo has no content yet: Pull if the cloud has content, Initialize push if both are empty. Drift needs repo content first.',
          ),
        })
        return
      }
      autoState.checking = true
      autoState.lastCheckError = ''
      const drift = await checkDrift(repo)
      autoState.checking = false
      autoState.lastCheckAt = Date.now()
      if (!drift) {
        autoState.lastCheckError = t(
          '读不到远端（fetch 失败或没有 origin），先确认云端仓库地址与 SSH',
          'Cannot read the remote (fetch failed or there is no origin) — check the cloud repo URL and SSH setup',
        )
      }
      autoState.drift = drift
      invalidateStatusCache(); sendJson(res, 200, { ok: true, action, drift, error: autoState.lastCheckError || null })
      return
    }

    // 0.4.73：前台「待拉取常驻提示」专用 —— 毫秒级、只读、不 fetch。
    // 走 checkDriftFast 读本地 origin/<branch> tracking ref，算不出回退 autoState.drift 缓存。
    // 真正的准校正由前端随后异步发 action:'check'（git fetch）完成；这里只负责秒级快显，
    // 不碰 autoState.checking / lastCheckError / status 缓存，纯读取零副作用。
    if (action === 'check-fast') {
      const drift = await checkDriftFast(repo)
      sendJson(res, 200, { ok: true, action, drift: drift || null })
      return
    }

    if (action === 'cancel') {
      autoState.pending = null
      invalidateStatusCache(); sendJson(res, 200, { ok: true, action, pending: null })
      return
    }

    if (action === 'restore-preview') {
      const snap = resolveSnapshotDir(dshHome, body.backupDir)
      const preview = snap.kind === 'profile'
        ? { ...restorePreview(dshHome, snap.dir, config), kind: 'profile' }
        : restorePreviewForKind(snap, dshHome)
      invalidateStatusCache(); sendJson(res, 200, { ok: true, action, preview })
      return
    }

    if (action === 'restore-now') {
      // 直接排队「退出后还原」：和 pull-now 一条流水线，只是执行体换成 restore.ps1。
      // 面板点它之前会先弹确认框（预览差异），确认之后才走到这里。
      // 类型决定 restore.ps1 走哪条分支：profile（时点回退）/ plugin（插件回滚）/ session（会话还原）。
      const snap = resolveSnapshotDir(dshHome, body.backupDir)
      const restart = body.restart !== false && autoRestartEnabled(dshHome, 'restore', settings)
      const extraArgs = ['-BackupDir', snap.dir]
      if (snap.kind !== 'profile') extraArgs.push('-SnapshotKind', snap.kind)
      if (snap.kind === 'plugin') extraArgs.push('-PluginDir', PLUGIN_ROOT)
      const started = await spawnWatcher({
        mode: 'restore', repo, appRoot, dshHome, restart,
        extraArgs,
      })
      if (!started.ok) throw new Error(started.error)
      autoState.pending = { mode: 'restore', at: Date.now(), restart, watcherPid: started.pid, closeRequested: false, backupDir: snap.dir, snapshotKind: snap.kind }
      let closed = false
      if (body.closeNow !== false) {
        closed = closeDsh()
        autoState.pending.closeRequested = closed
      }
      invalidateStatusCache(); sendJson(res, 200, { ok: true, action, pending: autoState.pending, closeRequested: closed })
      return
    }

    /**
     * 0.4.59-hotfix：分叉处理按钮（面板「同步冲突」卡）。
     * POST /config-sync/auto { action:'divergence-log', repo?, branch? } → { ok:true, log }
     * 直接在仓库跑 git log --graph（只读），不走 watcher、不关 DSH。
     */
    if (action === 'divergence-log') {
      const logRepo = String(body.repo || '').trim() || repo
      if (!logRepo) throw new Error(t('没有可查看的仓库目录', 'No repo directory to inspect'))
      const r = await runGit(['-C', logRepo, 'log', '--oneline', '--graph', '--decorate', '--all', '-20'], gitProbeEnv(settings), 20000)
      if (!r.ok) throw new Error(t(`读取分叉日志失败：${r.out || 'git log 返回非零'}`, `Failed to read divergence log: ${r.out || 'git log returned non-zero'}`))
      invalidateStatusCache(); sendJson(res, 200, { ok: true, action, repo: logRepo, log: r.out })
      return
    }

    /**
     * 0.4.59-hotfix：rebase+push / reset+pull 两个处理按钮。
     * POST /config-sync/auto { action:'resolve-divergence', strategy:'rebase-push'|'reset-pull', repo?, branch? }
     * 成功后清掉 sync-conflicts.json，返回 next:'pull-now'；前端按钮再触发 actNow('pull-now') 排队拉取，
     * 后端不在这里关 DSH。失败（rebase 冲突 / push 被拒）返回 400 + conflict:true（仅 rebase 冲突）。
     */
    if (action === 'resolve-divergence') {
      const strategy = String(body.strategy || '')
      if (strategy !== 'rebase-push' && strategy !== 'reset-pull') {
        throw new Error(t('strategy 只能是 rebase-push / reset-pull', 'strategy must be rebase-push or reset-pull'))
      }
      const targetRepo = String(body.repo || '').trim() || repo
      if (!targetRepo) throw new Error(t('还没有配置仓库目录', 'Repo directory is not configured'))
      const saved = readConflicts(dshHome)
      const branch = safeDivergenceBranch(body.branch || (saved && saved.divergence && saved.divergence.branch) || 'main')
      const env = gitProbeEnv(settings)
      const backupDir = await backupDivergenceState(dshHome, targetRepo, branch, env)

      const fetch = await runGit(['-C', targetRepo, 'fetch', 'origin', '--prune'], env, 30000)
      if (!fetch.ok) throw new Error(t(`git fetch 失败：${fetch.out || '非零退出'}（备份留在 ${backupDir}）`, `git fetch failed: ${fetch.out || 'non-zero exit'} (backup: ${backupDir})`))

      if (strategy === 'rebase-push') {
        const rebase = await runGit(['-C', targetRepo, 'rebase', `origin/${branch}`], env, 30000)
        if (!rebase.ok) {
          await runGit(['-C', targetRepo, 'rebase', '--abort'], env, 10000)
          sendJson(res, 400, {
            ok: false,
            conflict: true,
            error: t(`rebase 有冲突，请手动解决（备份：${backupDir}）。已执行 git rebase --abort，本机未进入 rebase 状态。`, `Rebase conflicts; resolve manually (backup: ${backupDir}). git rebase --abort was run; no rebase is in progress.`),
          })
          return
        }
        const push = await runGit(['-C', targetRepo, 'push', 'origin', branch], env, 30000)
        if (!push.ok) throw new Error(t(`rebase 后推送被拒：${push.out || '非零退出'}（备份：${backupDir}）`, `Push after rebase rejected: ${push.out || 'non-zero exit'} (backup: ${backupDir})`))
      } else {
        const reset = await runGit(['-C', targetRepo, 'reset', '--hard', `origin/${branch}`], env, 30000)
        if (!reset.ok) throw new Error(t(`git reset --hard 失败：${reset.out || '非零退出'}（备份：${backupDir}）`, `git reset --hard failed: ${reset.out || 'non-zero exit'} (backup: ${backupDir})`))
      }

      clearConflictList(dshHome)
      invalidateStatusCache(); sendJson(res, 200, { ok: true, action, strategy, branch, repo: targetRepo, backupDir, conflictsCleared: true, next: 'pull-now' })
      return
    }

    /**
     * 云端领先前置拦截的处理按钮（面板「同步冲突」卡）。
     * POST /config-sync/auto { action:'resolve-behind', strategy:'stop'|'pull-then-push'|'force-push', repo?, branch? }
     * - stop：清清单，不排队任何 watcher（用户选择本次不推送）。
     * - pull-then-push：先 git fetch + merge --ff-only 把云端快进合入（本机领先 0 时才成功），
     *   再清清单，返回 next:'pull-now' 由前端排队"立即拉取"把云端配置落到本机。
     * - force-push：备份后 git push --force 用本机 HEAD 覆盖云端（丢弃云端领先提交），
     *   再清清单，返回 next:'push-now' 由前端排队"立即推送"把本机改动推上去。
     * 处理前一律备份 HEAD 与 .git 关键引用到 divergence-* 目录（复用 backupDivergenceState）。
     */
    if (action === 'resolve-behind') {
      const strategy = String(body.strategy || '')
      if (strategy !== 'stop' && strategy !== 'pull-then-push' && strategy !== 'force-push') {
        throw new Error(t('strategy 只能是 stop / pull-then-push / force-push', 'strategy must be stop / pull-then-push / force-push'))
      }
      const targetRepo = String(body.repo || '').trim() || repo
      if (!targetRepo) throw new Error(t('还没有配置仓库目录', 'Repo directory is not configured'))
      const saved = readConflicts(dshHome)
      const rawBranch = body.branch || (saved && saved.remoteAhead && saved.remoteAhead.branch) ||
        (saved && saved.divergence && saved.divergence.branch) || 'main'
      const branch = safeDivergenceBranch(rawBranch)
      const env = gitProbeEnv(settings)

      let backupDir = ''
      if (strategy !== 'stop') {
        backupDir = await backupDivergenceState(dshHome, targetRepo, branch, env)
        const fetch = await runGit(['-C', targetRepo, 'fetch', 'origin', '--prune'], env, 30000)
        if (!fetch.ok) throw new Error(t(`git fetch 失败：${fetch.out || '非零退出'}（备份留在 ${backupDir}）`, `git fetch failed: ${fetch.out || 'non-zero exit'} (backup: ${backupDir})`))
      }

      if (strategy === 'pull-then-push') {
        const ff = await runGit(['-C', targetRepo, 'merge', '--ff-only', `origin/${branch}`], env, 30000)
        if (!ff.ok) {
          sendJson(res, 400, {
            ok: false,
            conflict: true,
            error: t(`无法快进合并云端（本机可能也有提交）：${ff.out || 'git merge --ff-only 失败'}。本机改动已备份在 ${backupDir}，请改用面板的分叉处理或手动合并。`, `Cannot fast-forward cloud changes (local commits may exist): ${ff.out || 'git merge --ff-only failed'}. Local state backed up at ${backupDir}; use divergence handling or merge manually.`),
          })
          return
        }
      } else if (strategy === 'force-push') {
        const push = await runGit(['-C', targetRepo, 'push', '--force', 'origin', branch], env, 30000)
        if (!push.ok) throw new Error(t(`强制推送失败：${push.out || '非零退出'}（备份留在 ${backupDir}）`, `Force push failed: ${push.out || 'non-zero exit'} (backup: ${backupDir})`))
      }

      clearConflictList(dshHome)
      const next = strategy === 'pull-then-push' ? 'pull-now' : (strategy === 'force-push' ? 'push-now' : null)
      invalidateStatusCache(); sendJson(res, 200, { ok: true, action, strategy, branch, repo: targetRepo, backupDir, conflictsCleared: true, next })
      return
    }

    if (action === 'pull-now' || action === 'push-now') {
      const mode = action === 'pull-now' ? 'pull' : 'push'
      // 推送的门禁：真仓库直接推；本机还是空的，只有「云端确实没有文件」才能推 —— 那次推送就是初始化推送。
      // 云端已有文件时拒绝，让用户先拉取（否则本机状态会被写进一份已经在用的历史里）。
      // 注意判据是「树里有文件」而不是「有分支」：远端可能只剩一个空分支，那也是空仓库，可以初始化推送。
      if (mode === 'push' && repoPhase(repo) !== 'ok') {
        const url = (await git(repo, ['remote', 'get-url', 'origin'])) || settings.remoteUrl || ''
        const probe = await probeRemote(url, settings)
        if (!probe || probe.files === null) {
          throw new Error(t(
            `连不上云端、或还没有云端仓库地址（${url || '未配置'}）：初始化推送要先确认云端是空仓库`,
            `Cannot reach the cloud or no remote URL is set (${url || 'not set'}): initialize push needs to confirm the cloud repo is still empty.`,
          ))
        }
        if (probe.files > 0) {
          throw new Error(t(
            `云端仓库已经有内容（${probe.files} 个文件）：本机还是空的，先「拉取」把内容拉下来，再生成推送`,
            `The cloud repo already has content (${probe.files} file(s)): run Pull to fetch it first, then push.`,
          ))
        }
      }
      // 拉取/推送做完是否把客户端拉回来：按「手动拉取/手动推送」各自的开关决定（restart.manualPull / manualPush）
      const restart = body.restart !== false && autoRestartEnabled(dshHome, mode === 'pull' ? 'manualPull' : 'manualPush', settings)
      const started = await spawnWatcher({ mode, repo, appRoot, dshHome, restart })
      if (!started.ok) throw new Error(started.error)
      autoState.pending = { mode, at: Date.now(), restart, watcherPid: started.pid, closeRequested: false }
      // 用户明确要求"现在就同步"：排队后请求客户端退出（不带 /F，走正常关闭，配置能存下来）
      let closed = false
      if (body.closeNow !== false) {
        closed = closeDsh()
        autoState.pending.closeRequested = closed
      }
      invalidateStatusCache(); sendJson(res, 200, { ok: true, action, pending: autoState.pending, closeRequested: closed })
      return
    }

    throw new Error(t('action 只能是 check / pull-now / push-now / restore-preview / restore-now / divergence-log / resolve-divergence / resolve-behind / cancel', 'action must be check / pull-now / push-now / restore-preview / restore-now / divergence-log / resolve-divergence / resolve-behind / cancel'))
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/** 核心判断逻辑：给定配置与仓库，判断是否需要自动拉取/推送，需要则排队 watcher（可选关闭 DSH）。
 * 供 scheduleAutoStart（定时）、triggerAutoSyncOnClose（关闭钩子）、handleSettings（开关即时触发）复用。 */
async function checkAndQueueAutoSync(dshHome, config, settings, repo, appRoot, options = {}) {
  const { skipConfirm = false, isManualTrigger = false, shouldCloseDsh = true, isPeriodic = false, driftOverride = null } = options
  // [local] DSH 更新中（phase=installing，会自动关 DSH）：绝不排自动 pull/push。
  // 手动触发（isManualTrigger）不受影响——用户明确点的同步仍按原逻辑走。
  if (!isManualTrigger && isDshUpdating(config)) {
    logLaunch(dshHome, '自动同步跳过：DSH 更新中（installing），不排 pull/push')
    return { queued: false, reason: 'dsh_updating' }
  }
  // 已经排队等退出了就别重复拉起 watcher；但 watcher 已死（超时退出）时允许重排
  if (autoState.pending && isProcessAlive(autoState.pending.watcherPid)) return { queued: false, reason: 'already_pending' }
  if (!repo || !isDir(join(repo, '.git'))) {
    return { queued: false, reason: 'no_repo' }
  }
  // 定时复查已在同一次 run 里 checkDrift 过（结果写进 autoState.drift），经 driftOverride 复用，
  // 避免几毫秒内对同一仓库重复 git fetch。未传时行为与原来完全一致（自行 fetch）。
  const drift = driftOverride || await checkDrift(repo)
  if (!drift) {
    return { queued: false, reason: 'drift_failed' }
  }
  autoState.drift = drift

  // autoPull：云端领先，且开启了自动拉取
  if (settings.autoPull && drift.behind > 0) {
    // 定时复查是无人值守，不弹确认框；用户显式动作（关闭/手动）才可能弹。
    if (!skipConfirm && !isManualTrigger && !isPeriodic) {
      const yes = await askConfirm(
        t('云端有更新，要同步到本机吗？', 'The cloud has new commits — sync them to this machine?'),
        t(
          `云端比本机多 ${drift.behind} 个提交。\n`
          + '同步需要先完全退出 DSH：确认后客户端会自动关闭，拉取完成后按设置自动重新打开。\n'
          + `（本机领先 ${drift.ahead} 个提交，拉取不会动它们）`,
          `The cloud is ${drift.behind} commit(s) ahead of this machine.\n`
          + 'Syncing requires DSH to fully exit first: after you confirm, the client closes itself and reopens according to your settings once the pull finishes.\n'
          + `(This machine is ${drift.ahead} commit(s) ahead — pulling leaves those alone.)`,
        ),
      )
      if (!yes) return { queued: false, reason: 'user_cancelled_pull' }
    }
    const restart = autoRestartEnabled(dshHome, 'autoPull', settings)
    const started = await spawnWatcher({ mode: 'pull', repo, appRoot, dshHome, restart })
    if (started.ok) {
      autoState.pending = { mode: 'pull', at: Date.now(), restart, watcherPid: started.pid, closeRequested: true }
      if (shouldCloseDsh) closeDsh()
      return { queued: true, mode: 'pull', reason: `behind ${drift.behind}` }
    } else {
      return { queued: false, reason: 'spawn_failed', error: started.error }
    }
  }

  // autoPush：三个来源判据（领先提交 / 未提交改动 / 本机资料比上次同步新）
  if (settings.autoPush) {
    let dirty = 0
    const raw = await git(repo, ['status', '--porcelain'])
    if (raw) dirty = raw.split('\n').filter((l) => l.trim()).length
    const syncState = readSyncState(dshHome)
    const lp = localPending(dshHome, syncState.lastSyncAt, config?.profileName, { repo, appRoot }, syncState.capturedAt || syncState.lastSyncAt)
    const reasonZh = drift.ahead > 0 ? `领先 ${drift.ahead} 个提交`
      : dirty > 0 ? `未提交 ${dirty} 项`
        : (lp.known && lp.pending > 0) ? `本机 ${lp.pending} 个文件比上次同步新` : ''
    const reasonEn = drift.ahead > 0 ? `${drift.ahead} commit(s) ahead`
      : dirty > 0 ? `${dirty} uncommitted change(s)`
        : (lp.known && lp.pending > 0) ? `${lp.pending} file(s) newer than the last sync` : ''
    if (reasonZh) {
      const restart = autoRestartEnabled(dshHome, 'autoPush', settings)
      const started = await spawnWatcher({ mode: 'push', repo, appRoot, dshHome, restart })
      if (started.ok) {
        // reason=旧版兜底文案，reasonZh/reasonEn=双语文案（前端按语言优先读双语、reason 兜底），三者是不同键，勿合并
        autoState.pending = { mode: 'push', at: Date.now(), reason: reasonZh, reasonZh, reasonEn, restart, watcherPid: started.pid, closeRequested: false }
        if (shouldCloseDsh) closeDsh()
        return { queued: true, mode: 'push', reason: reasonZh }
      } else {
        return { queued: false, reason: 'spawn_failed', error: started.error }
      }
    }
  }
  return { queued: false, reason: 'no_action_needed' }
}

/** 启动后的自动检查：延迟跑，避免和客户端自身的启动流程抢 IO；失败只记进状态，不打扰用户。
 * 只做 drift 检查与状态更新，不自动关闭 DSH；关闭只在用户显式动作（× 关闭、手动按钮）触发。 */
function scheduleAutoStart(config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  if (autoState.timer) return
  const run = async () => {
    try {
      // 每次复查都重新读开关：用户中途改了 autoPull/autoPush，下一次复查就要按新值走
      const settings = readSettings(dshHome)
      if (!settings.autoPull && !settings.autoPush) return
      if (autoState.pending && isProcessAlive(autoState.pending.watcherPid)) return
      const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
      if (!repo || !isDir(join(repo, '.git'))) {
        autoState.lastCheckError = (repo && repoPhase(repo) === 'empty') ? '' : '仓库未就位'
        autoState.lastCheckAt = Date.now()
        return
      }
      autoState.checking = true
      const drift = await checkDrift(repo)
      autoState.checking = false
      autoState.lastCheckAt = Date.now()
      if (!drift) {
        autoState.lastCheckError = '读不到远端'
        return
      }
      autoState.drift = drift
      // 0.4.05：不再只更新状态。前端卸载信标（pagehide→sendBeacon）实测在 DSH 退出时
      // 请求送不到后端，导致点 × 后虽然有待推送却没排 watcher。改为由这条可靠的后端
      // 定时复查直接排队：有待拉取/推送就排一个 watcher 进 wait 态，但不关闭 DSH
      // （shouldCloseDsh:false）。用户点 × 关闭 DSH 后，预排的 watcher 自动进入 run 执行。
      // 前端信标仍保留作双保险：它若送达、发现已排队会直接复用，不会重复。
      const appRoot = resolveAppRoot(config?.appRoot) || ''
      // 复用本次复查刚 fetch 的 drift，避免 checkAndQueueAutoSync 内二次 fetch（同一仓库、同一时刻）
      await checkAndQueueAutoSync(dshHome, config, settings, repo, appRoot, { shouldCloseDsh: false, isPeriodic: true, driftOverride: drift })
    } catch (error) {
      autoState.checking = false
      autoState.lastCheckAt = Date.now()
      autoState.lastCheckError = String((error && error.message) || error)
    }
  }
  autoState.timer = setTimeout(run, 8 * 1000)
  try { autoState.timer.unref?.() } catch { }
  try {
    autoState.interval = setInterval(run, 2 * 60 * 1000)
    autoState.interval.unref?.()
  } catch { }
}

/**
 * 用户点右上角 × 关闭 DSH 时，立即判一次自动拉取/推送并排好 watcher（0.3.93）。
 *
 * 为什么要单独做：原来开关只在 scheduleAutoStart 的 8 秒首检 + 每 2 分钟复查里判，
 * 用户勾了开关、做了改动，没等到下一次复查就点 × 关掉 —— 那一刻没有任何 watcher 在排队，
 * 退出后自然什么都不执行，看着就像"勾了没用"。现在把「判一次并排队」接到关闭钩子上：
 * 点 × → 这里同步判一次 → 拉起独立 watcher → app.quit()，watcher 在 DSH 退出后照常执行，
 * 语义和手动「立即拉取/推送」完全一致。
 *
 * 关闭场景窗口都在关了，不弹确认框；autoPull 仍只在云端确实领先（或本机仓库还没内容）时才排队，
 * 免得没更新也白拉一次还把客户端重启回来。和 scheduleAutoStart 一样「拉取优先，二者只排一个」。
 */
async function triggerAutoSyncOnClose(config, options = {}) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  try {
    // [local] DSH 更新中：退出由更新流程接管，此刻排 watcher 会在更新重启后跑出半截同步。
    if (isDshUpdating(config)) {
      logLaunch(dshHome, '退出自动同步跳过：DSH 更新中（installing）')
      return { queued: false, reason: 'dsh_updating' }
    }
    const settings = readSettings(dshHome)
    if (!settings.autoPull && !settings.autoPush) return { queued: false }
    // 已经排过队（2 分钟复查 / 手动按钮）就别重复拉起 watcher：spawnWatcher 的锁也会挡，这里先省一次开销。
    // 注意：这里只信 autoState.pending（本进程内、一定带当前 DSH pid 的新 watcher）。跨重启的旧锁
    // 不带 autoState.pending，仍会往下走；由 spawnWatcher 里的僵死判定负责清理，绝不在这一步复用。
    if (autoState.pending && isProcessAlive(autoState.pending.watcherPid)) {
      return { queued: false, reused: true, mode: autoState.pending.mode }
    }
    const repo = resolveRepo(config?.repoPath, dshHome).repo || ''
    if (!repo) return { queued: false }
    const appRoot = resolveAppRoot(config?.appRoot) || ''
    const phase = repoPhase(repo)

    // 本机仓库还没内容：autoPull 可以直接排队（sync.ps1 首次 clone），autoPush 不行（要先确认云端为空）
    // 注：关闭走的 fast 路径不探测 remoteFiles，这里沿用原 phase === 'empty' 判据；
    // inspect() 面板门禁已收敛到 canPull()（见文件上方），口径一致但此路径不额外 fetch，行为保持不变。
    if (phase !== 'ok') {
      if (settings.autoPull && phase === 'empty') {
        const restart = autoRestartEnabled(dshHome, 'emptyPull', settings)
        const started = await spawnWatcher({ mode: 'pull', repo, appRoot, dshHome, restart })
        if (!started.ok) return { queued: false, error: started.error }
        autoState.pending = { mode: 'pull', at: Date.now(), reasonZh: '本机仓库为空，拉取初始化', reasonEn: 'Empty local repo — pull to initialize', restart, watcherPid: started.pid }
        return { queued: true, mode: 'pull' }
      }
      return { queued: false }
    }

    // 0.3.96：页面卸载信标走 fast 模式——只读本地 tracking ref，毫秒级返回，绝不 git fetch。
    // 原来的 Electron 关窗钩子（慢模式）仍可走 checkDrift，两条路共用后续判据。
    const drift = options.fast ? await checkDriftFast(repo) : await checkDrift(repo)
    if (!drift) return { queued: false }

    // 拉取优先，和 scheduleAutoStart 一致；关闭时不再弹确认框，云端领先就排
    if (settings.autoPull && drift.behind > 0) {
      const restart = autoRestartEnabled(dshHome, 'autoPull', settings)
      const started = await spawnWatcher({ mode: 'pull', repo, appRoot, dshHome, restart })
      if (!started.ok) return { queued: false, error: started.error }
      autoState.pending = {
        mode: 'pull', at: Date.now(), restart, watcherPid: started.pid,
        reasonZh: `退出前检查：云端领先 ${drift.behind} 个提交`, reasonEn: `Checked on exit: ${drift.behind} commit(s) behind`,
      }
      return { queued: true, mode: 'pull' }
    }

    if (settings.autoPush) {
      // 判据和 scheduleAutoStart 完全相同：领先提交 / 未提交改动 / 本机资料比上次同步新
      let dirty = 0
      const raw = await git(repo, ['status', '--porcelain'])
      if (raw) dirty = raw.split('\n').filter((l) => l.trim()).length
      const syncState = readSyncState(dshHome)
      const lp = localPending(dshHome, syncState.lastSyncAt, config?.profileName, { repo, appRoot }, syncState.capturedAt || syncState.lastSyncAt)
      const shouldPush = drift.ahead > 0 || dirty > 0 || (lp.known && lp.pending > 0)
      if (shouldPush) {
        const restart = autoRestartEnabled(dshHome, 'autoPush', settings)
        const reasonZh = drift.ahead > 0 ? `领先 ${drift.ahead} 个提交` : dirty > 0 ? `未提交 ${dirty} 项` : `本机 ${lp.pending} 个文件比上次同步新`
        const reasonEn = drift.ahead > 0 ? `${drift.ahead} commit(s) ahead` : dirty > 0 ? `${dirty} uncommitted change(s)` : `${lp.pending} file(s) newer than the last sync`
        const started = await spawnWatcher({ mode: 'push', repo, appRoot, dshHome, restart })
        if (!started.ok) return { queued: false, error: started.error }
        autoState.pending = { mode: 'push', at: Date.now(), reason: reasonZh, reasonZh, reasonEn, restart, watcherPid: started.pid }
        return { queued: true, mode: 'push' }
      }
    }
    return { queued: false }
  } catch (error) {
    logLaunch(dshHome, `退出前自动同步排队失败：${(error && error.message) || error}`)
    return { queued: false }
  }
}

/**
 * 0.3.96：页面卸载信标专用接口。
 * 前端 pagehide → navigator.sendBeacon('/config-sync/auto-exit')，绕开失效的 Electron closed 钩子
 * （插件跑在 host 子进程拿不到 app，且 browser-window-created 事件在插件 apply 时早错过了）。
 * sendBeacon 是 fire-and-forget，页面卸载后浏览器会取消在途请求，所以这里必须毫秒级返回：
 * 走 triggerAutoSyncOnClose 的 fast 模式（只读本地 tracking ref，不 git fetch）。
 * 只排队 watcher，真正的 pull/push 由独立的 post-exit.ps1 在 DSH 进程全消失后执行。
 */
async function handleAutoExit(req, res, config) {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    // [local] 更新中即使信标送达也不排 watcher（后端兜底，前端 installExitBeacon 也会跳过发送）
    if (isDshUpdating(config)) {
      try { await readBody(req) } catch { }
      sendJson(res, 200, { ok: true, queued: false, reason: 'dsh_updating' })
      return
    }
    // sendBeacon 的 body 可能是空 / text/plain / application/json，读不读都不影响排队；容错读一下即可。
    try { await readBody(req) } catch { }
    const result = await triggerAutoSyncOnClose(config, { fast: true })
    // 0.3.97：检测到待拉取/待推送并排好 watcher 后，主动强制退出 DSH 进程族，
    // watcher 立刻从 wait 进入 run；不再干等用户关干净（残留进程会让同步卡到 30 分钟超时）。
    // 必须在独立进程里做——强杀会带走插件自己（插件跑在 DSH 的 host 子进程）。
    if (result && result.queued) forceCloseDshDetached(config)
    sendJson(res, 200, { ok: true, ...result })
  } catch (error) {
    logLaunch(config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'),
      `auto-exit 信标处理失败：${(error && error.message) || error}`)
    sendJson(res, 200, { ok: true, queued: false })
  }
}

/**
 * [local] DSH 更新中抑制自动同步标志：前端 subscribe(updates).phase 变化时 POST 上来。
 * GET 只读当前状态；POST {installing:true} 置位（带时间戳），{installing:false} 清除。
 * 只在 Host 本机 + 同源请求放行，避免任意网页乱写这个标志。
 */
async function handleUpdateGuard(req, res, config) {
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  if (req.method === 'GET') {
    sendJson(res, 200, { ok: true, updating: isDshUpdating(config) })
    return
  }
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
  let body = {}
  try { body = JSON.parse((await readBody(req)) || '{}') } catch { body = {} }
  const installing = body.installing === true
  const wrote = setDshUpdating(config, installing)
  // 写失败要明确报出来：否则前端以为置位成功，实际标志没落盘，guard 静默失效
  sendJson(res, wrote ? 200 : 500, { ok: wrote, updating: isDshUpdating(config) })
}

/**
 * 跨机路径根：仓库里的配置存的是 {{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}} / {{ROOT:<key>}}，
 * 换一台机器落地时，这几个根都不一样。所以每台机器在这里确认一次自己的根，记进
 * <dshHome>\config-sync-roots.json（本机私有，不进仓库），apply 再按这份值展开。
 * 确认过的不再问：文件里有值就直接用，面板只在缺值时列出来。
 */
function rootsPathOf(dshHome) { return join(dshHome, 'config-sync-roots.json') }
function pendingPathOf(dshHome) { return join(dshHome, 'config-sync-pending-paths.json') }
function overwritePathOf(dshHome) { return join(dshHome, 'config-sync-overwrite.json') }

/**
 * 本机机器名：和 capture.ps1 写报告时用的 $env:COMPUTERNAME 对得上。
 * 报告里带着 machine，面板据此判断「这份配置是别的机器写的」——只有那种情况才该提示跨机路径。
 */
function localMachineName() {
  try { return String(hostname() || '') } catch { return '' }
}
function sameMachine(a, b) {
  const x = String(a || '').trim().toLowerCase()
  const y = String(b || '').trim().toLowerCase()
  return Boolean(x) && Boolean(y) && x === y
}

/** 路径比较用：统一斜杠、折叠重复斜杠、去尾斜杠、转小写（Windows 不区分大小写） */
function pathKeyOf(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
}

/**
 * 给仓库里一条根外绝对路径，算「这台机器上应该在哪个目录」。
 * 两种依据，从准到糙：
 *   1) root  —— 报告里记着对方那台机器的根值，前缀命中就换成本机的同名根（精确映射）
 *   2) namesake —— 没有根可换，就按最后一级目录名在本机常见位置找同名目录（启发式）
 * 都不中就返回 kind='none'，面板只说「本机没有等价目录」，不乱指地方。
 */
function suggestLocalPathFor(remotePath, report, ctx) {
  const rp = String(remotePath || '')
  if (!rp) return { path: '', kind: 'none', note: '', remoteRoot: '', rest: '' }
  // 分段保留原大小写（Windows 路径不敏感，但推荐结果要写成 D:\DSH\SquadLink 这种原样，
  // 不能因为比较时转小写就把 SquadLink 推荐成 squadlink）
  const segOrig = rp.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').split('/').filter(Boolean)
  const remoteRoots = (report && report.roots && typeof report.roots === 'object') ? report.roots : {}
  const pairs = []
  const addPair = (remoteValue, localValue) => {
    const rk = pathKeyOf(remoteValue)
    if (rk && localValue) pairs.push({ rk: rk.split('/').filter(Boolean), local: String(localValue) })
  }
  addPair(remoteRoots.appRoot, ctx.appRoot)
  addPair(remoteRoots.dshHome, ctx.dshHome)
  addPair(remoteRoots.workspaceHome, ctx.workspaceHome)
  const remoteCustom = (remoteRoots.custom && typeof remoteRoots.custom === 'object') ? remoteRoots.custom : {}
  for (const [k, v] of Object.entries(remoteCustom)) addPair(v, (ctx.custom || {})[k] || '')
  // 最长前缀优先：工作区根比客户端安装目录更具体
  pairs.sort((a, b) => b.rk.length - a.rk.length)
  for (const pair of pairs) {
    if (pair.rk.length > segOrig.length) continue
    if (!pair.rk.every((seg, i) => seg === segOrig[i].toLowerCase())) continue
    const rest = segOrig.slice(pair.rk.length)
    const target = rest.length ? join(pair.local, ...rest) : pair.local
    return {
      path: target,
      kind: 'root',
      remoteRoot: segOrig.slice(0, pair.rk.length).join('/'),
      rest: rest.join('/'),
      note: t('按对方机器的根映射到本机同名根', 'mapped onto this machine\'s same root'),
    }
  }
  const leaf = segOrig[segOrig.length - 1] || ''
  if (leaf && /^[A-Za-z0-9._-]+$/.test(leaf) && leaf.includes('.')) {
    // 最后一段是文件名，不算目录名，不猜
    return { path: '', kind: 'none', note: '', remoteRoot: '', rest: '', leaf }
  }
  if (leaf) {
    for (const base of (ctx.candidates || [])) {
      if (!base) continue
      const cand = join(base, leaf)
      try { if (existsSync(cand)) return { path: cand, kind: 'namesake', leaf, note: t('本机有同名目录', 'a same-named folder exists here'), remoteRoot: '', rest: '' } } catch { }
    }
  }
  return { path: '', kind: 'none', note: '', remoteRoot: '', rest: '', leaf }
}

/** 猜同名目录时本机该去哪儿找：本机的几个根、用户主目录、桌面、各固定盘根、已确认的自选目录 */
function candidateParentDirs(localRoots) {
  const out = []
  const push = (p) => {
    const s = String(p == null ? '' : p).trim()
    if (s && !out.some((x) => pathKeyOf(x) === pathKeyOf(s))) out.push(s)
  }
  const r = localRoots || {}
  push(r.appRoot)
  push(r.workspaceHome)
  try { push(homedir()) } catch { }
  try { push(join(homedir(), 'Desktop')) } catch { }
  for (const letter of ['C', 'D', 'E', 'F', 'G']) {
    const root = `${letter}:\\`
    try { if (existsSync(root)) push(root) } catch { }
  }
  for (const v of Object.values(r.custom || {})) push(v)
  return out
}


/** 工作区根：本机工作区一般建在同一层，取登记表里出现最多的那个父目录 */
function guessWorkspaceHome(dshHome) {
  const list = workspaceRoots(dshHome)
  if (!list.length) return ''
  const parents = list.map((p) => dirname(String(p).replace(/[\\/]+$/, ''))).filter(Boolean)
  let best = ''
  let bestCount = 0
  for (const p of parents) {
    let c = 0
    for (const q of parents) { if (q.toLowerCase() === p.toLowerCase()) c += 1 }
    if (c > bestCount) { bestCount = c; best = p }
  }
  return best
}

function tokenHint(token) {
  const key = String(token || '')
  if (key === '{{APP_ROOT}}') return t('客户端安装目录（DeepSeekHarness 所在的那个目录）', 'Client install root (the folder that contains DeepSeekHarness)')
  if (key === '{{DSH_HOME}}') return t('.dsh 配置目录（一般是 %USERPROFILE%\\.dsh）', '.dsh folder (usually %USERPROFILE%\\.dsh)')
  if (key === '{{WORKSPACE_HOME}}') return t('工作区根目录（本机工作区都建在它下面）', 'Workspace root (all workspaces live under it)')
  const name = key.replace(/^\{\{ROOT:/, '').replace(/\}\}$/, '')
  return t(`自选目录：${name} —— 这台机器上对应的路径由你来定`, `Custom folder "${name}" — pick the matching path on this machine`)
}

/**
 * 数据根：用户可配置，默认是「安装目录的父级\DSH-Workspaces」。
 * 和 runtime\dsh-sync-common.ps1 的 Resolve-DataRoot 同一个口径（这里只做面板展示与校验，
 * 真正落地时以脚本的判定为准，避免两套逻辑打架）。
 * 拒绝：等于/位于安装目录之下、等于/位于 .dsh 之下、盘符根。
 */
function defaultDataRootFor(appRoot) {
  const ar = String(appRoot || '').trim()
  if (!ar) return ''
  try { return join(dirname(ar.replace(/[\\/]+$/, '')), 'DSH-Workspaces') } catch { return '' }
}

function checkDataRoot(value, appRoot, dshHome) {
  const v = String(value || '').trim().replace(/[\\/]+$/, '')
  if (!v) return { ok: false, reason: t('数据根不能为空', 'The data root cannot be empty') }
  if (!isAbsolute(v)) return { ok: false, reason: t('数据根要填绝对路径', 'The data root must be an absolute path') }
  if (/^[A-Za-z]:$/.test(v) || v === '/') return { ok: false, reason: t('数据根不能是盘符根目录', 'The data root cannot be a drive root') }
  const k = pathKeyOf(v)
  const inside = (base) => {
    const b = pathKeyOf(base)
    return Boolean(b) && (k === b || k.startsWith(`${b}/`))
  }
  if (inside(appRoot)) return { ok: false, reason: t('数据根不能放在客户端安装目录里（覆盖升级会整目录替换）', 'The data root cannot live inside the client install folder (an in-place upgrade replaces that whole folder)') }
  if (inside(dshHome)) return { ok: false, reason: t('数据根不能放在 .dsh 目录里', 'The data root cannot live inside the .dsh folder') }
  return { ok: true, reason: '' }
}

/** 面板首屏用的轻量存储信息：不扫目录、不数文件（那是「工作区存储」卡的活） */
function lightStorageInfo(dshHome, appRoot) {
  const saved = readJson(rootsPathOf(dshHome)) || {}
  const dataRoot = String(saved.dataRoot || '').trim() || defaultDataRootFor(appRoot)
  const compat = (saved.compat && typeof saved.compat === 'object') ? saved.compat : {}
  const compatOut = {}
  for (const k of ['roots.v3Adapter', 'roots.dataRootFromPanel', 'roots.mnemonFromConfig', 'roots.autoHealLinks', 'roots.preferLocalPath', 'roots.atomicWrite']) {
    compatOut[k] = Object.prototype.hasOwnProperty.call(compat, k) ? compat[k] !== false : true
  }
  // 记忆目录：环境变量 → 本机 cordis.patch.yml 里 mnemon 的 dataDir → 安装目录\mnemon
  let mnemonDir = String(process.env.MNEMON_DATA_DIR || '').trim()
  let mnemonSource = mnemonDir ? 'env' : ''
  if (!mnemonDir) {
    try {
      const yml = join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
      const text = isFile(yml) ? readFileSync(yml, 'utf8') : ''
      const m = text.match(/^\s*dataDir:\s*['"]?([^'"\r\n#]+)['"]?\s*$/m)
      if (m && m[1] && m[1].trim()) { mnemonDir = m[1].trim().replace(/\//g, '\\'); mnemonSource = 'config' }
    } catch { }
  }
  if (!mnemonDir) { mnemonDir = join(appRoot || dshHome, 'mnemon'); mnemonSource = 'derived' }
  return {
    dataRoot,
    dataRootSource: String(saved.dataRoot ? (saved.dataRootSource || 'roots') : 'derived'),
    defaultDataRoot: defaultDataRootFor(appRoot),
    mnemonDir,
    mnemonSource,
    compat: compatOut,
    defaultWsPolicy: saved.migrateDefaultWorkspace === true ? 'unify' : 'keep',
  }
}

async function handleRoots(req, res, config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  if (req.method === 'GET') {
    try {
      const saved = readJson(rootsPathOf(dshHome)) || {}
      const detected = {
        appRoot: resolveAppRoot(config?.appRoot) || '',
        dshHome,
        workspaceHome: guessWorkspaceHome(dshHome),
      }
      const pending = readJson(pendingPathOf(dshHome)) || {}
      const missing = Array.isArray(pending.missing) ? pending.missing : []
      // 体检报告：拉取时扫出的「被覆盖的本机配置」
      const ovReport = readJson(overwritePathOf(dshHome)) || {}
      const ovItems = Array.isArray(ovReport.items) ? ovReport.items : []
      // 本机这几个根：面板用来展示与编辑路径根
      const localRoots = {
        appRoot: saved.appRoot || detected.appRoot,
        dshHome: saved.dshHome || detected.dshHome,
        workspaceHome: saved.workspaceHome || detected.workspaceHome,
        custom: (() => {
          // 用户主目录能自动探测，不用问人：工作区建在 Documents\deepseek-harness 下时靠它展开
          const c = saved.custom && typeof saved.custom === 'object' ? { ...saved.custom } : {}
          let home = ''
          try { home = homedir() } catch { }
          if (home && !c.userHome) c.userHome = home
          return c
        })(),
      }
      // 0.5.6-test.6：拉取落点报告（apply 写在 $DSH_HOME\sync-landing-report.json）。
      // 面板「本机路径」卡顶部显示一行摘要：本次落了几项、有没有出根、有没有待确认。
      const lr = readJson(join(dshHome, 'sync-landing-report.json')) || {}
      const lrSlots = Array.isArray(lr.slots) ? lr.slots : []
      const landing = {
        at: String(lr.generatedAt || ''),
        kind: String(lr.kind || ''),
        blocked: !!lr.blocked,
        manifestDriven: lr.manifestDriven !== false,
        total: lrSlots.length,
        outside: lrSlots.filter((s) => s && s.ok === false).length,
        missing: lrSlots.reduce((n, s) => n + (Array.isArray(s && s.missingTokens) ? s.missingTokens.length : 0), 0),
        written: Array.isArray(lr.written) ? lr.written.length : 0,
        hard: Array.isArray(lr.hard) ? lr.hard.length : 0,
        soft: Array.isArray(lr.soft) ? lr.soft.length : 0,
        hardText: Array.isArray(lr.hard) ? lr.hard.slice(0, 3).map(String) : [],
        softText: Array.isArray(lr.soft) ? lr.soft.slice(0, 3).map(String) : [],
      }
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        roots: localRoots,
        landing,
        // 0.5.02：数据根 / 记忆目录 / 默认工作区策略 / 兼容开关（面板「路径」卡里一并展示）
        storage: lightStorageInfo(dshHome, localRoots.appRoot),
        confirmed: Array.isArray(saved.confirmed) ? saved.confirmed : [],
        updatedAt: saved.updatedAt || '',
        detected,
        missing: missing.map((m) => ({
          token: String(m.token || ''),
          file: String(m.file || ''),
          label: String(m.label || ''),
          hint: String(m.hint || tokenHint(m.token)),
        })),
        // 上次拉取覆盖了哪些本机配置（含备份路径）：本机有未推送改动时会出现
        overwrite: {
          at: String(ovReport.at || ''),
          total: ovItems.length,
          items: ovItems.slice(0, 20).map((it) => ({
            repo: String(it.repo || ''), label: String(it.label || ''), src: String(it.src || ''), backup: String(it.backup || ''),
          })),
        },
        file: rootsPathOf(dshHome),
      })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
    return
  }
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const input = body.roots && typeof body.roots === 'object' ? body.roots : {}
    const prev = readJson(rootsPathOf(dshHome)) || {}
    const pick = (key, fallback) => {
      const v = Object.prototype.hasOwnProperty.call(input, key) ? input[key] : prev[key]
      return String(v == null ? '' : v).trim() || String(fallback || '').trim()
    }
    const next = {
      // 0.5.02：先把旧文件里不认识的键原样带过来（dataRoot / dataRootSource / migrateDefaultWorkspace /
      // compat ...）。老写法是重建一个 version:1 的新对象，保存一次路径就把数据根和兼容开关全丢了。
      ...prev,
      version: 2,
      appRoot: pick('appRoot', resolveAppRoot(config?.appRoot) || ''),
      dshHome: pick('dshHome', dshHome),
      workspaceHome: pick('workspaceHome', guessWorkspaceHome(dshHome)),
      custom: {},
      confirmed: [],
      updatedAt: new Date().toISOString(),
    }
    const rawCustom = input.custom && typeof input.custom === 'object' ? input.custom : (prev.custom || {})
    for (const [k, v] of Object.entries(rawCustom)) {
      const key = String(k || '').trim()
      const val = String(v == null ? '' : v).trim()
      if (key && val) next.custom[key] = val
    }
    // 校验：三个根都不能空、必须是绝对路径。目录不存在只提示不拒 —— 新机器上目标目录常常还没建。
    const warns = []
    for (const key of ['appRoot', 'dshHome', 'workspaceHome']) {
      if (!next[key]) {
        throw new Error(t(
          `本机路径不能为空：${key}`,
          `A local path cannot be empty: ${key}`,
        ))
      }
      if (!isAbsolute(next[key])) {
        throw new Error(t(
          `要填绝对路径（例如 D:\\DeepSeekHarness）：${next[key]}`,
          `An absolute path is required (e.g. D:\\DeepSeekHarness): ${next[key]}`,
        ))
      }
      if (!existsSync(next[key])) warns.push(t(`目录还不存在：${next[key]}`, `Folder does not exist yet: ${next[key]}`))
    }
    for (const [k, v] of Object.entries(next.custom)) {
      if (!isAbsolute(v)) throw new Error(t(`自选目录要填绝对路径：${k} = ${v}`, `Custom folder must be an absolute path: ${k} = ${v}`))
      if (!existsSync(v)) warns.push(t(`目录还不存在：${v}`, `Folder does not exist yet: ${v}`))
    }
    // 0.5.02：数据根。面板可以改，也可以留空（回落到「安装目录父级\DSH-Workspaces」）。
    // 合法就写进文件并标记来源 panel；不合法直接拒，不静默纠正 —— 用户会以为改动生效了。
    if (Object.prototype.hasOwnProperty.call(input, 'dataRoot')) {
      const want = String(input.dataRoot == null ? '' : input.dataRoot).trim()
      if (!want) {
        delete next.dataRoot
        next.dataRootSource = 'derived'
      } else {
        const chkRoot = checkDataRoot(want, next.appRoot, next.dshHome)
        if (!chkRoot.ok) throw new Error(chkRoot.reason)
        next.dataRoot = want.replace(/[\\/]+$/, '')
        next.dataRootSource = 'panel'
        if (!existsSync(next.dataRoot)) warns.push(t(`数据根还不存在（拉取时会自动创建）：${next.dataRoot}`, `The data root does not exist yet (created on pull): ${next.dataRoot}`))
      }
    }
    // 0.5.02：默认工作区策略 keep|unify（只在这一版面板里出现过就更新，没传就保留原值）
    if (Object.prototype.hasOwnProperty.call(input, 'defaultWsPolicy')) {
      next.migrateDefaultWorkspace = String(input.defaultWsPolicy || '') === 'unify'
    }
    const confirmed = new Set(Array.isArray(prev.confirmed) ? prev.confirmed : [])
    for (const key of ['appRoot', 'dshHome', 'workspaceHome']) confirmed.add(key)
    for (const k of Object.keys(next.custom)) confirmed.add(`ROOT:${k}`)
    next.confirmed = [...confirmed]

    mkdirSync(dirname(rootsPathOf(dshHome)), { recursive: true })
    writeFileSync(rootsPathOf(dshHome), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    // 根都确认了，待确认清单就没意义了：清掉，下次拉取不再拦
    try { if (existsSync(pendingPathOf(dshHome))) unlinkSync(pendingPathOf(dshHome)) } catch { }

    invalidateStatusCache(); sendJson(res, 200, {
      ok: true,
      roots: next,
      storage: lightStorageInfo(dshHome, next.appRoot),
      warns,
      note: t(
        '已保存本机路径。接着点一次「拉取」（或退出后用拉取脚本），配置就会按这台机器的路径重新落地。',
        'Saved. Run Pull once (or the pull script after quitting) so the configs are written with these paths.',
      ),
    })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/**
 * 问题反馈：落成仓库里的 feedback\<时间戳>-<id>.json，再 git add/commit/push 到云端。
 * 为什么用文件而不是 Issue：不依赖 API 令牌，另一台机器拉取后同样能在面板里看到；
 * 推送失败也不回滚本地文件（先把反馈留住，等网络好了下次推送会带上）。
 */
// ---------- 问题反馈：GitHub Issue 是唯一真源（0.3.31） ----------
// 面板里提交 → 直接建 issue（label=feedback，正文附环境块）；列表读 issue（含 open/closed）；
// 点「已解决」就 PATCH 成 closed。网络不通时先进本机待发队列，下次点「补发」再建 issue。

const GH_DEFAULT_REPO = 'QcWyGm/dsh-config-sync-plugin'
const GH_FEEDBACK_LABEL = 'feedback'

/** 当前插件版本（同义包装，统一回到 PLUGIN_VERSION 这一份定义）。 */
function pluginVersion() { return PLUGIN_VERSION }

function ghPathOf(dshHome) { return join(dshHome, 'config-sync-gh.json') }
function outboxPathOf(dshHome) { return join(dshHome, 'config-sync-feedback-outbox.json') }

function readGh(dshHome) {
  const j = readJson(ghPathOf(dshHome)) || {}
  return {
    token: String(j.token || ''),
    repo: String(j.repo || GH_DEFAULT_REPO),
    login: String(j.login || ''),
    updatedAt: String(j.updatedAt || ''),
  }
}

function writeGh(dshHome, o) {
  const f = ghPathOf(dshHome)
  try { mkdirSync(dirname(f), { recursive: true }) } catch { }
  const prev = readGh(dshHome)
  const body = {
    token: String(o.token || ''),
    repo: String(o.repo || GH_DEFAULT_REPO),
    // 令牌没换就沿用之前认出来的账号，免得每轮都调 /user
    login: String(o.login || prev.login || ''),
    updatedAt: new Date().toISOString(),
  }
  writeFileSync(f, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  return f
}

function readOutbox(dshHome) {
  const j = readJson(outboxPathOf(dshHome))
  return Array.isArray(j?.items) ? j.items : []
}

function writeOutbox(dshHome, items) {
  const f = outboxPathOf(dshHome)
  try { mkdirSync(dirname(f), { recursive: true }) } catch { }
  writeFileSync(f, `${JSON.stringify({ items }, null, 2)}\n`, 'utf8')
  return f
}

/** 从本机 git 凭据里取一次 GitHub 令牌：用户平时 push 过，这里就不用再填。 */
function tokenFromGitCredential() {
  return new Promise((resolve) => {
    let p = null
    try {
      p = spawn(resolveGitExe(), ['credential', 'fill'], { windowsHide: true })
    } catch { resolve(''); return }
    let out = ''
    const timer = setTimeout(() => { try { p.kill() } catch { } resolve('') }, 8000)
    p.stdout.on('data', (d) => { out += String(d) })
    p.on('error', () => { clearTimeout(timer); resolve('') })
    p.on('close', () => {
      clearTimeout(timer)
      const m = out.match(/password=([^\r\n]+)/)
      resolve(m ? m[1].trim() : '')
    })
    try { p.stdin.write('protocol=https\nhost=github.com\n\n'); p.stdin.end() } catch { }
  })
}

/** 有存下来的令牌就用它，没有就向 git 凭据要一次并落盘（本机私有、不进仓库）。 */
async function ghToken(config, dshHome) {
  const g = readGh(dshHome)
  if (g.token) return g
  const auto = await tokenFromGitCredential()
  if (!auto) return g
  writeGh(dshHome, { ...g, token: auto })
  return { ...g, token: auto }
}

async function ghApi(pathname, options = {}) {
  const { method = 'GET', token, body } = options
  const url = pathname.startsWith('http') ? pathname : `https://api.github.com${pathname}`
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': PACKAGE_ID,
  }
  // 公开仓库的读接口可以匿名调（60 次/小时/IP），所以 token 允许为空
  if (token) headers.Authorization = `Bearer ${token}`
  const init = { method, headers }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8'
    init.body = JSON.stringify(body)
  }
  const res = await fetch(url, init)
  const raw = await res.text()
  let json = null
  try { json = raw ? JSON.parse(raw) : null } catch { json = null }
  return { ok: res.ok, status: res.status, json, text: raw }
}

function issueToItem(it) {
  const labels = (Array.isArray(it.labels) ? it.labels : []).map((l) => String((l && l.name) || ''))
  return {
    number: Number(it.number || 0),
    title: String(it.title || ''),
    body: String(it.body || ''),
    state: String(it.state || ''),
    url: String(it.html_url || ''),
    createdAt: String(it.created_at || ''),
    updatedAt: String(it.updated_at || ''),
    user: String((it.user && it.user.login) || ''),
    comments: Number(it.comments || 0),
    labels,
    // 来源：插件面板提交的带 feedback 标签，直接在 GitHub 网页开的没有。
    // 0.4.28 之前列表只查带标签的，于是网页直提的 issue 永远不显示（issue #3 就是这样漏掉的）。
    viaPlugin: labels.includes(GH_FEEDBACK_LABEL),
  }
}

/**
 * 读仓库里的 issue。
 *
 * 0.4.28 修掉的坑：原来查询硬编码 `labels=feedback`，所以
 *   ① 面板永远只显示带 feedback 标签的 issue；
 *   ② 任何用户绕过面板、直接在 GitHub 网页开的 issue 都不出现（issue #3 就这么被漏掉的）；
 *   ③ counts.total 跟着少算，看起来像「没人反馈过」。
 *
 * 现在查全部 issue（不带 labels 过滤），面板自己按 viaPlugin 区分来源。
 * state='all' 时一次拿回 open+closed；分页最多 3 页（150 条），够用且不会拖慢面板。
 */
async function listIssues(repo, token, state) {
  const perPage = 50
  const maxPages = 3
  const out = []
  const seen = new Set()
  for (let page = 1; page <= maxPages; page++) {
    const q = `state=${state}&per_page=${perPage}&page=${page}&sort=created&direction=desc`
    const r = await ghApi(`/repos/${repo}/issues?${q}`, { token })
    if (!r.ok) throw new Error(`${r.status} ${String((r.json && r.json.message) || '').slice(0, 200) || '调用 GitHub 失败'}`)
    const arr = Array.isArray(r.json) ? r.json : []
    for (const x of arr) {
      if (x.pull_request) continue
      const n = Number(x.number || 0)
      if (!n || seen.has(n)) continue
      seen.add(n)
      out.push(issueToItem(x))
    }
    if (arr.length < perPage) break
  }
  return out
}

/** 正文末尾附一段环境块：在 GitHub 上看反馈时不用再问"你哪个版本、哪台机器"。 */
function issueBodyOf(text, config) {
  const env = [
    `- 插件版本 / plugin: ${pluginVersion() || '?'}`,
    `- 机器 / machine: ${(() => { try { return hostname() } catch { return '?' } })()}`,
    `- 时间 / at: ${new Date().toISOString()}`,
    `- 平台 / platform: ${process.platform}`,
    `- 安装目录 / appRoot: ${(config && config.appRoot) || '?'}`,
    `- 配置仓库 / repo: ${(config && config.repoPath) || '?'}`,
  ].join('\n')
  return `${String(text || '').trim()}\n\n---\n### 环境 / Environment\n${env}\n`
}

async function createIssue(repo, token, title, text, config) {
  return ghApi(`/repos/${repo}/issues`, {
    method: 'POST',
    token,
    body: { title, body: issueBodyOf(text, config), labels: [GH_FEEDBACK_LABEL] },
  })
}

/** 仓库所有者（第一个 / 前面那段）：判断「谁能关单」就看它。 */
function ownerOf(repo) {
  return String(repo || '').split('/')[0] || ''
}

/** 令牌属于谁（GET /user）。结果缓存在 gh.json 里，不每轮都问。 */
async function ghIdentity(token, dshHome, known) {
  if (known) return known
  const r = await ghApi('/user', { token })
  const login = r.ok && r.json ? String(r.json.login || '') : ''
  if (login) {
    const g = readGh(dshHome)
    writeGh(dshHome, { ...g, login })
  }
  return login
}

/**
 * 无令牌时的提交入口：把标题/正文/环境块塞进 GitHub 的新建 issue 页面。
 * 浏览器里已登录 GitHub 就能直接点 Submit——这条路不需要 token，代价是要人工点一次。
 */
function newIssueUrl(repo, title, text, config) {
  const q = [
    `title=${encodeURIComponent(title)}`,
    `body=${encodeURIComponent(issueBodyOf(text, config))}`,
    `labels=${encodeURIComponent(GH_FEEDBACK_LABEL)}`,
  ].join('&')
  return `https://github.com/${repo}/issues/new?${q}`
}

// ============================ 0.3.76：会话投影缓存守卫 ============================
// 背景：UI 点「新建会话」时会挑一条 summary.blank===true 的会话复用，挑中了 origin=subagent
// 的子会话就会被宿主拒绝（session/agent-busy：is owned by subagent routing）。
// 起因是投影缓存停在 session/created 那一刻（blank=true、seq=-1），而会话日志早就推进过，
// 两边不一致。这里的处理：发现这种「缓存说空、日志有货」的陈旧缓存就把它挪走，让宿主按日志重建。
let loggerRef = null
function ctxLoggerInfo(text) {
  try { loggerRef?.info?.(text) } catch { /* 没有 logger 就算了 */ }
}

/**
 * 0.3.82：拿宿主的 workspaceRegistry 服务（工作区账本的唯一权威）。
 * apply 执行时 registry 可能还没 start，热重载又会换实例，所以每次请求都惰性取一遍。
 */
let ctxRef = null
function workspaceRegistryOf() {
  try {
    const ctx = ctxRef
    if (!ctx) return null
    const reg = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : (ctx.workspaceRegistry || null)
    return reg && typeof reg.archiveSession === 'function' ? reg : null
  } catch {
    return null
  }
}

const cacheGuardState = {
  timer: null,
  interval: null,
  scans: 0,
  lastScanAt: 0,
  lastApplyAt: 0,
  lastStale: 0,
  lastRemoved: [],
  lastError: '',
  lastTrigger: '',
  busyHits: [],
}

function dshHomeOf(config) {
  return config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** 跑一次扫描。apply=false 只报告不动手；apply=true 会把陈旧缓存挪到备份目录。 */
function cacheGuardRun(config, opts = {}) {
  const apply = opts.apply === true
  const dshHome = dshHomeOf(config)
  try {
    const report = runGuard(dshHome, {
      apply,
      source: opts.source || '',
      ids: Array.isArray(opts.ids) && opts.ids.length > 0 ? opts.ids : undefined,
      deep: true,
    })
    cacheGuardState.scans += 1
    cacheGuardState.lastScanAt = Date.now()
    cacheGuardState.lastTrigger = opts.source || ''
    cacheGuardState.lastStale = report.staleCount || 0
    cacheGuardState.lastError = (report.errors || []).join('; ')
    if (apply) {
      cacheGuardState.lastApplyAt = Date.now()
      cacheGuardState.lastRemoved = (report.removed || []).map((x) => ({ id: x.id, to: x.to }))
      if (cacheGuardState.lastRemoved.length > 0) {
        ctxLoggerInfo(`[dsh-config-sync-plugin] 已清理 ${cacheGuardState.lastRemoved.length} 条陈旧会话投影缓存：${cacheGuardState.lastRemoved.map((x) => x.id).join(', ')}`)
      }
    }
    return report
  } catch (error) {
    const message = String((error && error.message) || error)
    cacheGuardState.scans += 1
    cacheGuardState.lastScanAt = Date.now()
    cacheGuardState.lastTrigger = opts.source || ''
    cacheGuardState.lastError = message
    return { ok: false, scanned: 0, blank: 0, staleCount: 0, stale: [], removed: [], errors: [message] }
  }
}

/** 客户端报某条会话撞了 agent-busy：先把它的缓存定点点掉，再全盘扫一遍同类陈旧项。 */
function cacheGuardOnBusy(config, sessionId) {
  const dshHome = dshHomeOf(config)
  const id = String(sessionId || '').trim()
  const out = { ok: true, sessionId: id, cleared: false, report: null }
  if (id) {
    try {
      const res = clearSessionCaches(dshHome, [id], { reason: 'agent-busy' })
      out.cleared = Array.isArray(res.removed) && res.removed.length > 0
      if (out.cleared) {
        appendGuardLog(dshHome, `[agent-busy] 客户端报 session/agent-busy，已清掉 ${id} 的投影缓存`)
        ctxLoggerInfo(`[dsh-config-sync-plugin] agent-busy：已清掉 ${id} 的投影缓存，下次新建会话会按日志重建`)
      }
    } catch (error) {
      out.ok = false
      out.error = String((error && error.message) || error)
    }
  }
  out.report = cacheGuardRun(config, { apply: true, source: 'agent-busy' })
  cacheGuardState.busyHits.unshift({ at: Date.now(), sessionId: id, cleared: out.cleared })
  if (cacheGuardState.busyHits.length > 20) cacheGuardState.busyHits.length = 20
  return out
}

/** 启动后 12 秒首扫一次，之后每 3 分钟一次；设置里关掉就完全不启动。 */
function scheduleCacheGuard(config) {
  try {
    if (cacheGuardState.timer) return
    if (readSettings(dshHomeOf(config)).cacheGuard === false) return
    const run = () => {
      try { cacheGuardRun(config, { apply: true, source: 'timer' }) } catch { /* 定时任务不抛 */ }
    }
    cacheGuardState.timer = setTimeout(run, 12 * 1000)
    try { cacheGuardState.timer.unref?.() } catch { }
    cacheGuardState.interval = setInterval(run, 3 * 60 * 1000)
    try { cacheGuardState.interval.unref?.() } catch { }
  } catch { /* 定时器起不来不影响插件其它功能 */ }
}

// ---------------------------------------------------------------- 0.5.6-test.2 会话自动归位
// 数据根/工作区换位置后，sessions 下的目录名与会话头 cwd 还是旧路径，DSH 就找不到会话。
// 这里在开机后自动跑一次（幂等）：目录归位 + 头部 cwd 修正，跑完把结果落盘并写日志。
const sessionAlignState = {
  timer: null,
  interval: null,
  runs: 0,
  lastAt: 0,
  last: null,
  lastError: '',
}

/** 跑一次归位。apply=false 只体检（dryRun，一个字节都不写）。 */
function sessionAlignRun(config, opts = {}) {
  const apply = opts.apply === true
  const dshHome = dshHomeOf(config)
  try {
    const report = alignSessions(dshHome, {
      apply,
      fixCwd: opts.fixCwd !== false,
      onlyCwd: opts.onlyCwd === true,
      minAgeMs: apply ? (Number.isFinite(Number(opts.minAgeMs)) ? Number(opts.minAgeMs) : 120000) : 0,
    })
    sessionAlignState.runs += 1
    sessionAlignState.lastAt = Date.now()
    sessionAlignState.last = report
    sessionAlignState.lastError = (report.failed || []).map((x) => x.error).join('; ')
    const cwdFixed = (report.cwd && report.cwd.fixed) || 0
    const projFixed = (report.cwd && report.cwd.projFixed) || 0
    const changed = report.renamed.length || report.merged.length || cwdFixed || projFixed
    if (apply && changed) {
      const summary = {
        at: report.at,
        renamed: report.renamed,
        merged: report.merged,
        cwdFixed,
        projFixed,
        needRestart: report.needRestart,
        failed: report.failed,
      }
      try {
        mkdirSync(join(dshHome, 'logs'), { recursive: true })
        writeFileSync(join(dshHome, 'logs', 'session-align.log'), JSON.stringify(summary) + '\n', { encoding: 'utf8', flag: 'a' })
      } catch { }
      try { writeFileSync(join(dshHome, 'session-align-report.json'), JSON.stringify(summary, null, 2), 'utf8') } catch { }
      ctxLoggerInfo(`[dsh-config-sync-plugin] 会话自动归位：改名 ${report.renamed.length}、合并 ${report.merged.length}、修头部 ${cwdFixed}、修缓存 ${projFixed}${report.needRestart ? '（重启 DSH 后生效）' : ''}`)
    }
    return report
  } catch (error) {
    const message = String((error && error.message) || error)
    sessionAlignState.runs += 1
    sessionAlignState.lastAt = Date.now()
    sessionAlignState.lastError = message
    return { ok: false, renamed: [], merged: [], foreign: [], missing: [], failed: [{ step: 'run', error: message }] }
  }
}

/**
 * 开机自动跑一次（默认开，设置里 sessionSelfHeal=false 可关）。
 * 为什么延迟 20 秒：DSH 刚启动时正在建会话控制器/写投影缓存，这时候动文件容易撞车；
 * 20 秒后本轮启动的读写基本收尾，且 minAgeMs=120s 保证「正在写的会话」一律不碰。
 */
function scheduleSessionSelfHeal(config) {
  try {
    if (sessionAlignState.timer) return
    if (readSettings(dshHomeOf(config)).sessionSelfHeal === false) return
    const run = () => {
      try {
        const r = sessionAlignRun(config, { apply: true })
        if (r && (r.renamed.length || r.merged.length) && r.needRestart) {
          ctxLoggerInfo('[dsh-config-sync-plugin] 会话目录已归位，下次启动 DSH 时会话列表才会按新路径加载')
        }
      } catch { /* 自动任务不抛 */ }
    }
    sessionAlignState.timer = setTimeout(run, 20 * 1000)
    try { sessionAlignState.timer.unref?.() } catch { }
    sessionAlignState.interval = setInterval(run, 30 * 60 * 1000)
    try { sessionAlignState.interval.unref?.() } catch { }
  } catch { /* 起不来不影响插件其它功能 */ }
}

async function handleSessionAlign(req, res, config) {
  const dshHome = dshHomeOf(config)
  if (req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      enabled: readSettings(dshHome).sessionSelfHeal !== false,
      runs: sessionAlignState.runs,
      lastAt: sessionAlignState.lastAt,
      lastError: sessionAlignState.lastError,
      last: sessionAlignState.last,
    })
    return
  }
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const action = String(body.action || 'plan')
    if (action === 'plan') {
      sendJson(res, 200, { ok: true, plan: sessionAlignRun(config, { apply: false }) })
      return
    }
    if (action === 'run') {
      const report = sessionAlignRun(config, { apply: true, onlyCwd: body.onlyCwd === true })
      invalidateStatusCache()
      sendJson(res, 200, { ok: report.ok !== false, report })
      return
    }
    if (action === 'toggle') {
      const on = body.enabled !== false
      const file = settingsPath(dshHome)
      const cur = readJson(file) || {}
      cur.sessionSelfHeal = on
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(cur, null, 2), 'utf8')
      sendJson(res, 200, { ok: true, enabled: on })
      return
    }
    sendJson(res, 400, { ok: false, error: `未知 action：${action}` })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

function cacheGuardSnapshot(config) {
  const dshHome = dshHomeOf(config)
  const settings = readSettings(dshHome)
  return {
    enabled: settings.cacheGuard !== false,
    scans: cacheGuardState.scans,
    lastScanAt: cacheGuardState.lastScanAt,
    lastApplyAt: cacheGuardState.lastApplyAt,
    lastStale: cacheGuardState.lastStale,
    lastRemoved: cacheGuardState.lastRemoved,
    lastError: cacheGuardState.lastError,
    lastTrigger: cacheGuardState.lastTrigger,
    busyHits: cacheGuardState.busyHits.slice(0, 5),
    backupDir: join(dshHome, 'logs', 'session-cache-guard-backup'),
    logPath: join(dshHome, 'logs', 'session-cache-guard.log'),
  }
}

async function handleCacheGuard(req, res, config) {
  if (req.method === 'GET') {
    const report = cacheGuardRun(config, { apply: false, source: 'panel' })
    invalidateStatusCache(); sendJson(res, 200, {
      ok: true,
      applied: false,
      state: cacheGuardSnapshot(config),
      scanned: report.scanned,
      blank: report.blank,
      staleCount: report.staleCount,
      stale: report.stale || [],
      removed: [],
      errors: report.errors || [],
    })
    return
  }
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const action = String(body.action || 'scan')
    if (action === 'scan') {
      const report = cacheGuardRun(config, { apply: false, source: 'panel' })
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        applied: false,
        state: cacheGuardSnapshot(config),
        scanned: report.scanned,
        blank: report.blank,
        staleCount: report.staleCount,
        stale: report.stale || [],
        errors: report.errors || [],
      })
      return
    }
    if (action === 'sweep') {
      const report = cacheGuardRun(config, { apply: true, source: 'panel' })
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        applied: true,
        state: cacheGuardSnapshot(config),
        scanned: report.scanned,
        blank: report.blank,
        staleCount: report.staleCount,
        stale: report.stale || [],
        removed: report.removed || [],
        errors: report.errors || [],
      })
      return
    }
    if (action === 'clear') {
      const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x || '').trim()).filter(Boolean) : []
      if (ids.length === 0) throw new Error(t('ids 不能为空', 'ids must not be empty'))
      const out = clearSessionCaches(dshHomeOf(config), ids, { reason: 'panel' })
      invalidateStatusCache(); sendJson(res, 200, { ok: true, applied: true, removed: out.removed || [], errors: out.errors || [], state: cacheGuardSnapshot(config) })
      return
    }
    if (action === 'busy') {
      const out = cacheGuardOnBusy(config, body.sessionId)
      invalidateStatusCache(); sendJson(res, 200, out)
      return
    }
    throw new Error(t('action 只能是 scan / sweep / clear / busy', 'action must be one of scan / sweep / clear / busy'))
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

// 0.3.76：工作区显示状态。自包含读写，不依赖 session-manager API（那个要 owner 凭证）。
// 0.3.82：改成优先走 workspaceRegistry（宿主服务）→ 落盘同时触发 session-list feed，
// 面板上切隐藏/显示即时生效；拿不到 registry 时函数内部退回纯文件写法（live:false）。
// 0.3.83：视图默认多折叠一类「空会话」（创建后没发过消息、也没跑过 turn），
// 以及 Mnemon 空闲审查的父容器（它只有 subagent/catalog，按空会话判定），
// 面板不会再列出一堆空白条目。`?agents=1` / `?blank=1` 分别把两类放回来。
async function handleWorkspaceView(req, res, config) {
  const dshHome = dshHomeOf(config)
  const registry = workspaceRegistryOf()
  const includeAgents = Boolean(req.url && /[?&]agents=1\b/.test(req.url))
  const includeBlank = Boolean(req.url && /[?&]blank=1\b/.test(req.url))
  if (req.method === 'GET') {
    try { sendJson(res, 200, { ok: true, ...readView(dshHome, { includeAgents, includeBlank }) }) }
    catch (error) { sendJson(res, 400, { ok: false, error: String((error && error.message) || error) }) }
    return
  }
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const action = String(body.action || '')
    const withAgents = body.includeAgents === true
    const withBlank = body.includeBlank === true
    if (action === 'workspace') {
      const view = await setWorkspaceStateLive(dshHome, String(body.workspaceId || ''), String(body.state || ''), { registry, includeAgents: withAgents, includeBlank: withBlank })
      sendJson(res, 200, { ok: true, ...view })
      return
    }
    if (action === 'session') {
      const view = await setSessionStateLive(dshHome, String(body.sessionId || ''), body.hidden === true, { registry, includeAgents: withAgents, includeBlank: withBlank })
      sendJson(res, 200, { ok: true, ...view })
      return
    }
    throw new Error(t('action 只能是 workspace / session', 'action must be workspace / session'))
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

/**
 * 工作区存储（0.5.02）。
 *
 * 为什么单独一个接口：数据根、记忆目录、工作区落点这三件事互相关联，体检必须一起看，
 * 否则面板只能给出"路径不在数据根里"这种没法行动的结论。
 * 真正干活的是 runtime\workspace-storage.ps1（inspect / migrate / setpolicy / setcompat），
 * 它在 stdout 只输出一行 JSON，人类可读进度走 stderr，所以这里只看 stdout 的最后一行。
 */
function runWorkspaceStorage(args) {
  const script = join(PLUGIN_DIR, 'runtime', 'workspace-storage.ps1')
  if (!isFile(script)) return Promise.resolve({ ok: false, error: t('插件目录里没有 runtime\\workspace-storage.ps1', 'runtime\\workspace-storage.ps1 is missing from the plugin directory') })
  const ps = powershellExe()
  return new Promise((resolve) => {
    execFile(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
      windowsHide: true,
      timeout: 10 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      const text = String(stdout || '').trim()
      const line = text.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop()
      if (!line) {
        const tail = (String(stderr || '') || String((err && err.message) || '')).trim().slice(-400)
        resolve({ ok: false, error: t('体检脚本没有返回结果：', 'The storage script returned no result: ') + (tail || t('（无输出）', '(no output)')) })
        return
      }
      try {
        const parsed = JSON.parse(line)
        // stderr 是进度：迁移时把最后几行带回去，面板能在失败时说明停在哪一步
        if (stderr) parsed.progress = String(stderr).trim().split(/\r?\n/).slice(-12)
        resolve(parsed)
      } catch {
        resolve({ ok: false, error: t('体检脚本返回的不是合法 JSON', 'The storage script did not return valid JSON') })
      }
    })
  })
}

async function handleWorkspaceStorage(req, res, config) {
  const dshHome = dshHomeOf(config)
  const appRoot = resolveAppRoot(config?.appRoot) || ''
  const base = ['-DshHome', dshHome, '-AppRoot', appRoot, '-ProfileName', String(config?.profileName || 'desktop')]
  if (req.method === 'GET') {
    try {
      const out = await runWorkspaceStorage([...base, '-Action', 'inspect'])
      invalidateStatusCache()
      sendJson(res, 200, out)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
    return
  }
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET/POST only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }
  try {
    const raw = await readBody(req)
    const body = raw.trim() ? JSON.parse(raw) : {}
    const action = String(body.action || '')
    if (action === 'migrate') {
      const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x || '').trim()).filter(Boolean) : []
      if (!ids.length) throw new Error(t('没有选中要迁移的工作区', 'No workspace was selected'))
      const args = [...base, '-Action', 'migrate', '-Ids', ids.join(',')]
      const root = String(body.dataRoot || '').trim()
      if (root) args.push('-DataRoot', root)
      if (body.keepLink === true) args.push('-KeepLink')
      const out = await runWorkspaceStorage(args)
      invalidateStatusCache()
      sendJson(res, 200, out)
      return
    }
    if (action === 'setpolicy') {
      const policy = String(body.policy || '') === 'unify' ? 'unify' : 'keep'
      const out = await runWorkspaceStorage([...base, '-Action', 'setpolicy', '-Policy', policy])
      invalidateStatusCache()
      sendJson(res, 200, out)
      return
    }
    if (action === 'setcompat') {
      const patch = (body.compat && typeof body.compat === 'object') ? body.compat : {}
      const out = await runWorkspaceStorage([...base, '-Action', 'setcompat', '-Compat', JSON.stringify(patch)])
      invalidateStatusCache()
      sendJson(res, 200, out)
      return
    }
    throw new Error(t('action 只能是 migrate / setpolicy / setcompat', 'action must be migrate / setpolicy / setcompat'))
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

async function handleFeedback(req, res, config) {
  const dshHome = config?.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const action = String(url.searchParams.get('action') || '').trim()
  const number = Number(url.searchParams.get('number') || 0)

  if (req.method === 'GET') {
    try {
      const g = await ghToken(config, dshHome)
      const outbox = readOutbox(dshHome)
      const owner = ownerOf(g.repo)
      const login = g.token ? await ghIdentity(g.token, dshHome, g.login) : ''
      const base = {
        ok: true,
        repo: g.repo,
        label: GH_FEEDBACK_LABEL,
        owner,
        login,
        // 有关闭权限 = 令牌属于仓库所有者；别人的令牌也能改 issue 状态，所以在服务端挡住
        canClose: !!(login && owner && login.toLowerCase() === owner.toLowerCase()),
        connected: false,
        readAnon: false,
        tokenSaved: !!g.token,
        items: [],
        outbox: outbox.map((x) => ({ title: String(x.title || ''), createdAt: String(x.createdAt || '') })),
        version: pluginVersion(),
        ghFile: ghPathOf(dshHome),
      }
      // 读：有令牌先带令牌（自己的账号、限额 5000/小时），失败或没令牌就退回匿名（公开仓库 60 次/小时）
      const attempts = g.token ? [g.token, ''] : ['']
      let lastError = ''
      for (const tok of attempts) {
        try {
          const items = await listIssues(g.repo, tok, 'all')
          const counts = {
            open: items.filter((x) => x.state === 'open').length,
            closed: items.filter((x) => x.state === 'closed').length,
            total: items.length,
            // 来源拆分（0.4.28）：插件面板提交的带 feedback 标签，网页直提的没有。
            // 面板据此把「网页上开的 issue」也显示出来，而不是像 0.4.27 那样整条漏掉。
            viaPlugin: items.filter((x) => x.viaPlugin).length,
            viaWeb: items.filter((x) => !x.viaPlugin).length,
          }
          invalidateStatusCache(); sendJson(res, 200, {
            ...base,
            connected: !!tok,
            readAnon: !tok,
            items,
            counts,
            note: !tok
              ? t('匿名读取（公开仓库，不限令牌；上限 60 次/小时），提交和关单需要令牌', 'Anonymous read (public repo, no token needed; 60 requests/hour). Submitting and closing need a token.')
              : '',
          })
          return
        } catch (error) {
          lastError = String((error && error.message) || error)
        }
      }
      invalidateStatusCache(); sendJson(res, 200, { ...base, error: lastError || t('读不到 issue 列表', 'Cannot read the issue list') })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
    return
  }

  if (req.method !== 'POST' && req.method !== 'PATCH') { sendJson(res, 405, { ok: false, error: 'GET / POST / PATCH only' }); return }
  if (!originAllowed(req)) { sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' }); return }

  try {
    const raw = await readBody(req)
    const payload = raw.trim() ? JSON.parse(raw) : {}
    const g = await ghToken(config, dshHome)

    // 1) 存令牌（填一次就够了；顺手用一次只读接口验证）
    if (action === 'token') {
      const token = String(payload.token || '').trim()
      const repo = String(payload.repo || g.repo || GH_DEFAULT_REPO).trim() || GH_DEFAULT_REPO
      if (!token) throw new Error(t('令牌是空的', 'The token is empty'))
      const probe = await ghApi(`/repos/${repo}`, { token })
      if (!probe.ok) throw new Error(`${probe.status} ${String((probe.json && probe.json.message) || '').slice(0, 160) || '令牌或仓库不对'}`)
      const me = await ghIdentity(token, dshHome)
      writeGh(dshHome, { token, repo, login: me })
      const owner = ownerOf(repo)
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        connected: true,
        repo,
        saved: ghPathOf(dshHome),
        login: me,
        owner,
        canClose: !!(me && owner && me.toLowerCase() === owner.toLowerCase()),
      })
      return
    }

    // 2) 补发本机队列里的反馈
    if (action === 'flush') {
      const pending = readOutbox(dshHome)
      if (!g.token) throw new Error(t('没有 GitHub 令牌，补发不了', 'No GitHub token, cannot flush'))
      const sent = []
      const failed = []
      for (const item of pending) {
        const r = await createIssue(g.repo, g.token, String(item.title || ''), String(item.body || ''), config)
        if (r.ok && r.json) sent.push({ number: r.json.number, url: r.json.html_url })
        else failed.push(item)
      }
      writeOutbox(dshHome, failed)
      invalidateStatusCache(); sendJson(res, 200, { ok: true, sent, remaining: failed.length })
      return
    }

    // 3) 把某条 issue 标记成已解决 / 重新打开 —— 只有仓库所有者本人的令牌可以
    if (req.method === 'PATCH' || action === 'state') {
      if (!number) throw new Error(t('缺 issue 编号', 'Missing issue number'))
      if (!g.token) throw new Error(t('没有令牌：改状态需要令牌', 'No token: changing state needs one'))
      const login = await ghIdentity(g.token, dshHome, g.login)
      const owner = ownerOf(g.repo)
      if (!login || login.toLowerCase() !== owner.toLowerCase()) {
        sendJson(res, 403, {
          ok: false,
          error: t(`只有仓库所有者（${owner}）能关单；当前令牌属于 ${login || '未知账号'}`, `Only the repo owner (${owner}) can close issues; this token belongs to ${login || 'unknown'}`),
        })
        return
      }
      const state = String(payload.state || 'closed') === 'closed' ? 'closed' : 'open'
      const r = await ghApi(`/repos/${g.repo}/issues/${number}`, { method: 'PATCH', token: g.token, body: { state } })
      if (!r.ok) throw new Error(`${r.status} ${String((r.json && r.json.message) || '').slice(0, 160)}`)
      invalidateStatusCache(); sendJson(res, 200, { ok: true, number, state })
      return
    }

    // 4) 提交一条新反馈
    const title = String(payload.title || '').trim().slice(0, 200)
    const text = String(payload.body || payload.detail || '').trim().slice(0, 6000)
    if (!title) throw new Error(t('先写个标题，方便以后对上号', 'Give it a title so it can be found later'))

    // 没令牌：不硬失败，给一条浏览器预填链接（浏览器登录了 GitHub 就能点提交）
    if (!g.token) {
      invalidateStatusCache(); sendJson(res, 200, {
        ok: true,
        needToken: true,
        submitted: false,
        fallbackUrl: newIssueUrl(g.repo, title, text, config),
        error: t('没有令牌：可以打开预填好的新建 issue 页面，在浏览器里点一下提交', 'No token: open the prefilled new-issue page and press submit in the browser'),
      })
      return
    }

    const r = await createIssue(g.repo, g.token, title, text, config)
    if (r.ok && r.json) {
      invalidateStatusCache(); sendJson(res, 200, { ok: true, number: r.json.number, url: r.json.html_url, item: issueToItem(r.json) })
      return
    }
    // 建 issue 失败：进本机队列，网络好了点「补发」
    const items = readOutbox(dshHome)
    items.push({ title, body: text, createdAt: new Date().toISOString(), error: `${r.status} ${String((r.json && r.json.message) || '').slice(0, 160)}` })
    writeOutbox(dshHome, items)
    invalidateStatusCache(); sendJson(res, 200, {
      ok: true,
      queued: true,
      remaining: items.length,
      error: `${r.status} ${String((r.json && r.json.message) || '').slice(0, 160)}`,
    })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
  }
}

export function apply(ctx, config) {
  try {
    try { loggerRef = ctx?.logger || null } catch { }
    try { ctxRef = ctx || null } catch { }
    ctx.inject(['webServer'], (scoped) => {
      // 每个请求按 accept-language 决定返回中文还是英文：AsyncLocalStorage 让 t() 在
      // 任何异步后续里都能读到本次请求的语言，不用把语言参数一层层往下传。
      // 0.4.69：所有写请求（POST）响应结束时统一失效 status 缓存，杜绝写后读到旧 inspect 快照。
      // GET（含 handleStatus 自身）不清——否则 status 缓存永远存不上。__0469_withlang_invalidate__
      const withLang = (handler) => (req, res) => langStore.run(pickLang(req), () => {
        try {
          const method = String((req && req.method) || '').toUpperCase()
          if (method === 'POST' && res && typeof res.end === 'function') {
            const origEnd = res.end.bind(res)
            let cleared = false
            res.end = function (...args) {
              if (!cleared) { cleared = true; try { invalidateStatusCache() } catch { } }
              return origEnd(...args)
            }
          }
        } catch { }
        return handler(req, res, config)
      })
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_STATUS,
        handler: withLang(handleStatus),
      }))
      // 0.4.47：静态大目录分包主动探测（前端按钮触发，扫本机源目录列可分包槽名）
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_BUNDLE_PROBE,
        handler: withLang(handleBundleProbe),
      }))
      // 0.4.54：跨机同步后插件 API 空响应（Unexpected end of JSON input）一键诊断/修复
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_REPAIR_DEPS,
        handler: withLang(handleRepairDeps),
      }))
      // 0.4.56：会话 ID 跨 segment 重复检测/备份隔离（GET 只读 / POST 修复）
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_SESSION_HEALTH,
        handler: withLang(handleSessionHealth),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_SETTINGS,
        handler: withLang(handleSettings),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_AUTO,
        handler: withLang(handleAuto),
      }))
      // 0.4.100：配额满自动建新仓续推（建仓 / 查当前生效远端与配额状态）
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_CREATE_REPO,
        handler: withLang(handleCreateRepo),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_REMOTE_STATUS,
        handler: withLang(handleRemoteStatus),
      }))
      // 0.4.101：清理旧仓（预览 / 真删）
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_CLEANUP_REPOS,
        handler: withLang(handleCleanupRepos),
      }))
      // 0.3.96：页面卸载信标（pagehide → sendBeacon），绕开 Electron closed 钩子死结
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_AUTO_EXIT,
        handler: withLang(handleAutoExit),
      }))
      // [local] DSH 更新中抑制自动同步：前端订阅 updates.phase 变化写此标志，后端两条自动链读取
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_UPDATE_GUARD,
        handler: withLang(handleUpdateGuard),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_UPDATE,
        handler: withLang(handleUpdate),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_SCOPE,
        handler: withLang(handleScope),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_EXTRA_CONFIG,
        handler: withLang(handleExtraConfig),
      }))
      // 0.4.28：高级开关（8 类 42 项，schema 驱动；sync=true 的项随同步到另一台机器）
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_TOGGLES,
        handler: withLang(handleToggles),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_CONFLICT,
        handler: withLang(handleConflict),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_ROOTS,
        handler: withLang(handleRoots),
      }))
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_FEEDBACK,
        handler: withLang(handleFeedback),
      }))
      // 0.3.76：会话投影缓存守卫（GET 只读扫描 / POST scan|sweep|clear|busy）
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_CACHE_GUARD,
        handler: withLang(handleCacheGuard),
      }))
      // 0.3.76：工作区显示状态卡片
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_WORKSPACE_VIEW,
        handler: withLang(handleWorkspaceView),
      }))
      // 0.5.02：工作区存储卡（数据根 / 记忆目录 / 落点迁移 / 默认工作区策略 / 兼容开关）
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_WORKSPACE_STORAGE,
        handler: withLang(handleWorkspaceStorage),
      }))
      // 0.5.6-test.2：会话目录自动归位（GET 看上次结果 / POST plan|run|toggle）
      scoped.effect(() => scoped.webServer.register({
        kind: 'exact',
        path: ROUTE_SESSION_ALIGN,
        handler: withLang(handleSessionAlign),
      }))
    })
    // 开关打开才排一次启动检查（默认关 = 什么都不做）
    scheduleAutoStart(config)
    // 0.4.06：后端窗口监视。点 × 这个动作由后端自己看（可见窗口归零），不依赖前端信标。
    startWindowWatcher(config)
    try {
      ctx.effect(() => () => {
        const w = autoState.windowTimer
        try { w && w.stop && w.stop() } catch { }
        autoState.windowTimer = null
      })
    } catch { }
    // 云端探测预热：插件一装上就去探一次（不阻塞、不 await）。这样面板打开时缓存多半已经热了，
    // status 不用再为首屏那 2.5 秒的 ls-remote 埋单。
    typeof setTimeout === 'function' ? setTimeout(() => { try { warmRemoteProbe(config) } catch { } }, 300) : null
    installQuitWhenAllWindowsClosed(ctx, config)
    // 0.3.76：会话投影缓存守卫的定时扫描（默认开，设置里可关）
    scheduleCacheGuard(config)
    // 0.5.6-test.2：会话目录自动归位（默认开，设置里 sessionSelfHeal=false 可关）
    scheduleSessionSelfHeal(config)
  } catch (error) {
    // 不抛：缺 webServer 的 profile 里这个插件静默不激活即可
    try { ctx.logger?.warn?.(`[${PACKAGE_ID}] webServer 不可用，设置页面板不会出现：${error}`) } catch { }
  }
}

/**
 * 用户点窗口右上角的关闭键时，让客户端**真的退出**。
 *
 * 为什么要主动补一刀：宿主自己的 window-all-closed 只在"所有窗口都销毁"时才 quit，
 * 实测点了关闭后主进程又活了 1.5 分钟以上（还有隐藏/后台窗口在），
 * 而「退出后自动推送」的守护进程只认"主进程 pid 消失"——于是永远等不到，推送不执行。
 * 这里在窗口 closed 后查一遍：一个可见窗口都没有了就 app.quit()。
 */
function installQuitWhenAllWindowsClosed(ctx, config) {
  try {
    const el = electronApp()
    if (!el) return
    const flag = '__dshConfigSyncQuitHook'
    if (globalThis[flag]) return
    globalThis[flag] = true
    el.app.on('browser-window-created', (_event, win) => {
      try {
        win.on('closed', () => {
          setTimeout(async () => {
            try {
              const alive = el.BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed())
              const visible = alive.filter((w) => { try { return w.isVisible() } catch { return false } })
              if (visible.length === 0) {
                // 0.3.93：退出前判一次自动拉取/推送并排好 watcher，再 quit。
                // 必须在 app.quit() 之前 await：插件随主进程退出而消失，quit 后再判就来不及排队了。
                // 开关都关 / 没有待同步内容时这个函数很快返回，不影响关闭速度。
                try {
                  const r = await triggerAutoSyncOnClose(config)
                  if (r && r.queued) {
                    try { ctx.logger?.info?.(`[${PACKAGE_ID}] 退出前已排队 ${r.mode}（自动同步）：DSH 退出后立即执行`) } catch { }
                  }
                } catch { }
                try { ctx.logger?.info?.(`[${PACKAGE_ID}] 已无可见窗口，退出客户端（好让退出后同步开始）`) } catch { }
                el.app.quit()
              }
            } catch { }
          }, 600)
        })
      } catch { }
    })
  } catch { }
}

// 0.4.59-badge-fix B：导出内部函数供 tools/selftest.mjs 运行时夹具直接验证语义指纹与
// 时序对齐行为；不改 default 导出，DSH 加载路径不变。
export { sessionSubstantiveFingerprint, contentFingerprint, localPending }
export default { name: PACKAGE_ID, apply }
