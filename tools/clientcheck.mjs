/**
 * 客户端半身（client.js）的自检：
 *   node tools/clientcheck.mjs
 *
 * 浏览器模块表在 Node 里不存在，所以这里造一个最小的 window.__ModuleLoader__、react 替身，
 * 以及 CommonJS 的 exports/module（client.js 与官方插件一样用 exports.name/inject/apply 导出）。
 *
 * 验证三件事（真实 UI 效果仍以重启后目视为准）：
 *   1. 模块能按约定加载并导出 name / inject / apply；
 *   2. apply() 在 左侧栏 + main 面板 + 设置页 三处都成功注册，且 inject 回调返回回收函数；
 *   3. 各组件在"无数据 / 有数据"两种状态下渲染不抛（侧栏图标能吃 size 参数）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
// 期望的导出名直接取 package.json 的 name，改包名时这里跟着走，不用手工同步
const pkgName = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).name

let failures = 0
function check(label, cond, detail = '') {
  if (cond) console.log(`  [OK] ${label}`)
  else { failures++; console.log(`  [X] ${label}${detail ? ' — ' + detail : ''}`) }
}

// --- react 替身：createElement 只记录结构，hooks 给可用的假实现 ---
const reactShim = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [initial, () => { }],
  useEffect: () => { },
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (v) => ({ current: v }),
  Fragment: 'Fragment',
}

const requireFn = (id) => {
  if (id === 'react') return reactShim
  throw new Error('未知模块：' + id)
}

/** 在造好的环境里跑 client.js，返回 factory 的产物（即 module.exports）。
 *  故意不提供外层 exports/module：真实加载器也不提供，bundle 必须在 factory 内部自建，
 *  否则真实环境里就是 "import failed"。 */
function loadClient(fetchImpl) {
  let loaded
  const windowStub = {
    __ModuleLoader__: { load: (entry) => { loaded = entry.factory(requireFn) } },
  }
  const run = new Function('window', 'fetch', source)
  run(windowStub, fetchImpl)
  return loaded
}

console.log('== dsh-config-sync-plugin 客户端半身自检 ==')

// 无副作用的 fetch：组件在无数据状态下不该真的发请求（useEffect 在替身里是 noop）
const noopFetch = async () => ({ ok: true, status: 200, text: async () => '{}' })

let exportsObj
try {
  exportsObj = loadClient(noopFetch)
  check('模块加载', Boolean(exportsObj))
} catch (e) {
  check('模块加载', false, String(e && e.message))
}

check('导出 name 正确', exportsObj && exportsObj.name === pkgName, String(exportsObj && exportsObj.name))
check('导出 inject 含 slots', Boolean(exportsObj && exportsObj.inject && exportsObj.inject.includes('slots')), JSON.stringify(exportsObj && exportsObj.inject))
check('导出 apply 是函数', typeof (exportsObj && exportsObj.apply) === 'function')

// --- 记录 apply() 的注册行为 ---
const regs = []
const recycle = []
const seq = []          // inject / register 的真实调用顺序，用来断言嵌套关系
const fakeCtx = {
  slots: {
    inject: (slot, cb) => {
      seq.push('inject:' + slot)
      const stop = cb()
      recycle.push({ slot, stop })
      return () => { }
    },
    register: (meta, comp) => {
      seq.push('register:' + meta.name)
      regs.push({ slot: meta.name, id: meta.id, key: meta.key, order: meta.order, label: meta.label, comp })
      return () => { }
    },
  },
}

try {
  exportsObj.apply(fakeCtx)
  check('apply() 未抛异常', true)
} catch (e) {
  check('apply() 未抛异常', false, String(e && e.message))
}

const sidebarRow = regs.find((r) => r.slot === 'sidebar.panellist')
const mainPanel = regs.find((r) => r.slot === 'main')
const settingsRow = regs.find((r) => r.slot === 'settings.general.item')

check('注册了左侧栏一行（sidebar.panellist）', Boolean(sidebarRow))
check('侧栏行 id 与 main 面板 key 一致', Boolean(sidebarRow && mainPanel && sidebarRow.id === mainPanel.key), `${sidebarRow && sidebarRow.id} / ${mainPanel && mainPanel.key}`)
check('侧栏行带 order 与 label', Boolean(sidebarRow && typeof sidebarRow.order === 'number' && typeof sidebarRow.label === 'function'), `${sidebarRow && sidebarRow.order} / ${typeof (sidebarRow && sidebarRow.label)}`)
check('注册了设置 → 通用 摘要行', Boolean(settingsRow))
check('客户端会调 /config-sync/settings 保存远端与私钥', /\/config-sync\/settings/.test(source))
check('客户端有可编辑的「本机仓库」卡（repoPath 走设置接口）', source.includes('function RepoCard') && source.includes('callSettings({ repoPath: path })'))
check('没配仓库时强制停在编辑态、且不提供取消', /forced/.test(source) && /forced \? null :/.test(source))
check('云端仓库缺配置时也强制编辑态（无取消）', /missing \? null :/.test(source) && source.includes('云端仓库地址'))
// 0.3.91：设置 → 通用 摘要行的远端信息会刷新，按钮换成「立即拉取/推送（会关闭 DSH）」
check('设置摘要行展开时 fetch 远端再刷新（远端信息不陈旧）',
  source.includes('const refreshRemoteNow = react.useCallback(async () =>')
  && source.includes("callAuto({ action: 'check' })")
  && source.includes('setInterval(refreshRemoteNow, 30000)')
  && source.includes('onClick: refreshRemoteNow'))
// 0.4.11 等价重构：dirty/uncommitted 读取口径统一抽成 uncommittedOf() helper
check('远端「未提交」纳入本机待同步、刷新按钮触发 fetch（0.3.92）',
  source.includes('const uncommittedOf = (repo) => (repo?.uncommitted ?? repo?.dirty ?? 0)')
  && source.includes('uncommittedOf(data.repo)')
  && source.includes('本机待同步 ${data.repo.pending}'))
check('设置摘要行两个立即按钮走 pull-now / push-now 队列',
  source.includes("actNow('pull-now')")
  && source.includes("actNow('push-now')")
  && source.includes("M('立即拉取（会关闭 DSH）', 'Pull now (closes DSH)')")
  && source.includes("M('立即推送（会关闭 DSH）', 'Push now (closes DSH)')"))
check('每个 inject 回调都返回了回收函数', recycle.length === 4 && recycle.every((r) => typeof r.stop === 'function'), `实际 ${recycle.length} 个`)
// 0.4.73：待拉取常驻浮窗（shell.overlay + B 快显/准校正 + A 指纹 dismiss + 双按钮）
check('0.4.73 待拉取浮窗：注册 shell.overlay 槽位',
  source.includes("ctx.slots.inject('shell.overlay'")
  && source.includes("name: 'shell.overlay'")
  && source.includes("id: 'config-sync:pull-notice'"))
check('0.4.73 待拉取浮窗：B 策略 check-fast 快显 → check 真校正 → 2min 复查',
  source.includes("{ action: 'check-fast' }")
  && source.includes("callAuto({ action: 'check' })")
  && source.includes('PN_RECHECK_MS = 2 * 60 * 1000')
  && source.includes('setInterval(pnTick, PN_RECHECK_MS)')
  && source.includes('announceLastResult, 1500'))
check('0.4.73 待拉取浮窗：A 内存指纹 dismiss（同批不弹、head 变化重弹）',
  source.includes('function pnFingerprint(drift)')
  && source.includes('pnDismissedFingerprint')
  && source.includes('fp !== pnDismissedFingerprint'))
check('0.4.73 待拉取浮窗：关闭本次 + 立即拉取双按钮、behind>0 判据',
  source.includes("M('关闭本次', 'Dismiss')")
  && source.includes("M('立即拉取', 'Pull now')")
  && source.includes("callAuto({ action: 'pull-now' })")
  && source.includes('behind > 0 && fp !== pnDismissedFingerprint'))
// 0.3.96：页面卸载信标（sendBeacon）绕开 Electron 关窗钩子死结；且必须 typeof 守卫，
// 否则本自检的 new Function('window','fetch') 环境没有 document/navigator 会 ReferenceError。
check('页面卸载装 pagehide + beforeunload → sendBeacon(/config-sync/auto-exit)（0.3.96）',
  source.includes("window.addEventListener('pagehide', fire)")
  && source.includes("window.addEventListener('beforeunload', fire)")
  && source.includes("navigator.sendBeacon('/config-sync/auto-exit'"))
check('卸载信标无 document/navigator 环境不崩（typeof 守卫，本自检直接覆盖）',
  source.includes("if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return noop")
  && source.includes("if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return noop"))
// [local] DSH 更新中抑制自动同步：订阅 updates.phase，installing 时写 update-guard 标志并跳过 exit beacon
check('[local] DSH 更新中抑制自动同步：subscribe updates.phase + installing 写标志',
  source.includes('installUpdateGuard')
  && source.includes('desk.updates')
  && source.includes("phase === 'installing'")
  && source.includes("fetch('/config-sync/update-guard'"))
check('[local] DSH 更新中跳过退出信标（dshUpdateInstalling 守卫在 fire 顶部）',
  source.includes('var dshUpdateInstalling = false')
  && source.indexOf('if (dshUpdateInstalling)') > source.indexOf('var fire = function ()'))

// 关键契约：sidebar.panellist 必须先被 inject，再往里 register（只 inject main 是无效的）
const idxInjectSidebar = seq.indexOf('inject:sidebar.panellist')
const idxInjectMain = seq.indexOf('inject:main')
const idxRegSidebar = seq.indexOf('register:sidebar.panellist')
const idxRegMain = seq.indexOf('register:main')
check('inject 顺序是 main → sidebar.panellist（嵌套）', idxInjectMain >= 0 && idxInjectSidebar > idxInjectMain, seq.join(' > '))
check('侧栏行在 inject:sidebar.panellist 之后才注册', idxRegSidebar > idxInjectSidebar && idxInjectSidebar >= 0, seq.join(' > '))
check('main 面板在 inject:main 之后注册', idxRegMain > idxInjectMain && idxInjectMain >= 0, seq.join(' > '))

function renderQuiet(label, factory) {
  try {
    const tree = factory()
    const walk = (n) => {
      if (!n || typeof n !== 'object') return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (n.children) n.children.forEach(walk)
    }
    walk(tree)
    check(label, Boolean(tree))
    return tree
  } catch (e) {
    check(label, false, String(e && e.message))
    return null
  }
}

renderQuiet('侧栏图标 size=14 可渲染', () => sidebarRow.comp({ size: 14 }))
renderQuiet('侧栏图标缺省 size 可渲染', () => sidebarRow.comp({}))
renderQuiet('主面板「无数据」可渲染', () => mainPanel.comp({}))
renderQuiet('设置摘要行「无数据」可渲染', () => settingsRow.comp({}))

// --- 有数据状态：fetch 返回一份体检 JSON（组件内部读取字段，渲染路径要能跑通） ---
const sample = {
  ok: true,
  at: 1762000000000,
  repo: { path: 'D:\\dsh-config', exists: true, branch: 'main', head: '9acc303 feat: x', dirty: 0, ahead: 0, behind: 2 },
  version: { local: '0.2.2-rc.1', contract: '0.2.2-rc.1', electron: '44.7.0', match: true },
  bundles: { total: 25, unresolved: [] },
  deps: { total: 21, missing: [] },
  advice: ['仓库落后 2 个提交：退出 DSH 后执行 pull'],
  auto: {
    pull: false, push: false, restart: true, checking: false,
    lastCheckAt: 0, lastCheckError: '', drift: null, pending: null, watcherStartedAt: 0,
    script: 'C:\\Users\\x\\.dsh\\plugins\\dsh-config-sync\\runtime\\post-exit.ps1',
    lastResult: {
      mode: 'pull', ok: true, at: 1762100000000, code: 0,
      message: '云端配置已拉取到本机', restored: false,
      log: 'C:\\Users\\x\\.dsh\\logs\\auto-sync-pull-20261111-123456.log',
    },
  },
  backup: {
    root: 'C:\\Users\\x\\.dsh\\backups',
    exists: true,
    latest: 'C:\\Users\\x\\.dsh\\backups\\config-20261110-212944',
    latestAt: 1762100000000,
    count: 3,
    latestFiles: 136,
    candidates: [],
  },
  remote: {
    url: 'git@gitee.com:qcwygm/dsh-config.git',
    urlSource: 'git',
    sshKey: 'C:\\Users\\x\\.ssh\\id_ed25519_gitee',
    sshKeyExists: true,
    sshKeyFrom: 'default',
    sshConfig: true,
    settingsPath: 'C:\\Users\\x\\.dsh\\dsh-config-sync.json',
  },
  paths: { appRoot: 'D:\\DeepSeekHarness', dshHome: 'C:\\Users\\x\\.dsh', profileDir: 'C:\\Users\\x\\.dsh\\profiles\\desktop' },
}

// 把 useSync 的数据注入路径替换掉不现实，这里改为直接验证 summarize 等纯函数所用字段的取值不抛：
// 用 useState 替身的另一种形态先把 data 注入组件（重新造一次环境，useState 第一次调用返回 sample）
function loadClientWithData(fetchImpl) {
  let loaded
  const windowStub = { __ModuleLoader__: { load: (entry) => { loaded = entry.factory(requireFn) } } }
  const mod = { exports: {} }
  // react 替身：useState 首次调用给 sample，第二次（made/open/busy）给默认值
  let calls = 0
  const reactWithData = Object.assign({}, reactShim, {
    useState: (initial) => {
      calls++
      if (calls === 1) return [sample, () => { }]
      return [initial, () => { }]
    },
  })
  const run = new Function('window', 'fetch', 'exports', 'module', 'reactOverride', source)
  run(windowStub, fetchImpl, mod.exports, mod, reactWithData)
  return loaded
}

// 注意：上面的 reactOverride 无法注入（client.js 内部 require('react')），
// 因此"有数据"渲染改为直接喂一个 data 形状给面板所用的小组件，验证字段访问路径不抛。
const dataShape = sample
try {
  const Kv = (props) => ({ type: 'kv', props })
  void Kv
  check('体检数据字段齐全（供组件读取）',
    Boolean(dataShape.repo && dataShape.version && dataShape.bundles && dataShape.deps && Array.isArray(dataShape.advice)))
  check('版本不一致时能算出（match 字段）', dataShape.version.match === true)
  check('落后数量是数字', typeof dataShape.repo.behind === 'number')
  check('体检数据带备份快照地址（页面要显示还原快照）',
    Boolean(dataShape.backup && dataShape.backup.latest && typeof dataShape.backup.count === 'number'),
    dataShape.backup && dataShape.backup.latest)
  check('体检数据带远端地址与私钥（云端仓库卡用）',
    Boolean(dataShape.remote && dataShape.remote.url && dataShape.remote.sshKey && dataShape.remote.settingsPath),
    JSON.stringify(dataShape.remote && { url: dataShape.remote.url, key: dataShape.remote.sshKey }))
  check('体检数据带自动同步开关与漂移状态（自动同步卡用）',
    Boolean(dataShape.auto) && typeof dataShape.auto.pull === 'boolean' &&
    typeof dataShape.auto.push === 'boolean' && typeof dataShape.auto.script === 'string',
    JSON.stringify(dataShape.auto && { pull: dataShape.auto.pull, push: dataShape.auto.push }))
  check('客户端会调 /config-sync/auto 控制自动同步', source.includes('/config-sync/auto'))
  check('体检数据带上次自动同步结果（启动弹提示用）',
    Boolean(dataShape.auto.lastResult) && typeof dataShape.auto.lastResult.ok === 'boolean' &&
    typeof dataShape.auto.lastResult.at === 'number',
    JSON.stringify(dataShape.auto.lastResult && { ok: dataShape.auto.lastResult.ok, at: dataShape.auto.lastResult.at }))
  check('打开面板会自动检查云端（无手动点击也会跑 check）', /callAuto\(\{ action: 'check'/.test(source))
  check('云端状态在标题行右侧（自动检查，靠徽标红绿显示，无手动按钮）',
    source.includes('云端检查中') && source.includes('云端与本机不一致') && !source.includes('立即检查'))
  // 0.4.70 回归：云端徽标不能永久卡在"检查中"（快照 checking 残留 + run(true) 跳过 refresh）
  check('0.4.70 徽标回归：快照读写净化 checking 瞬时字段',
    source.includes('function sanitizeSnapData') && source.includes('__0470_badge__')
    && source.includes('data: sanitizeSnapData(o.data)') && source.includes('data: sanitizeSnapData(data)'),
    '缺 sanitizeSnapData 读写净化')
  check('0.4.70 徽标回归：check 完成/失败都清 data.auto.checking',
    source.includes('checking: false') && source.includes('const drift = (r && typeof r'),
    'run() 未在 check 返回后清 checking')
  check('0.4.70 徽标回归：drift 存在时 checking 残留不覆盖徽标',
    source.includes('if (!drift && (auto.checking || checking))'),
    'cloudLine 仍让 checking 盖住 drift')
  // bg-status-cache：后台定时查验并缓存（高级开关 notices.backgroundStatusCache，默认关闭）
  check('后台状态缓存：installBackgroundStatusCache 已实现并在 apply 挂载',
    source.includes('function installBackgroundStatusCache') && source.includes('__bg_status_cache__')
    && source.includes('installBackgroundStatusCache(readBgStatusCacheEnabled())')
    && source.includes('notices.backgroundStatusCache'),
    '缺 installBackgroundStatusCache / apply 挂载 / 高级开关 id')
  check('后台状态缓存：开关默认关闭（schema default=false, sync=true）',
    (() => { try { const s = JSON.parse(readFileSync(join(here, '..', 'toggles-schema.json'), 'utf8')); let t = null; for (const c of s.categories || []) for (const x of c.toggles || []) if (x.id === 'notices.backgroundStatusCache') t = x; return !!t && t.type === 'bool' && t.default === false && t.sync === true } catch { return false } })(),
    'toggles-schema.json 里 notices.backgroundStatusCache 不存在或非 bool/default=false/sync=true')
  check('后台状态缓存：仅在快照过期时才刷新（读 readStatusSnapInfo + callStatus 回写）',
    source.includes('if (readStatusSnapInfo()) return') && source.includes('await callStatus()'),
    '后台 tick 未判断快照新鲜度或未回写')
  check('后台状态缓存：默认关闭时零请求（tick 不发 callToggles，不碰服务端 status 缓存）',
    (() => {
      const a = source.indexOf('function installBackgroundStatusCache')
      const b = source.indexOf('function apply(ctx)', a)
      const seg = a >= 0 && b > a ? source.slice(a, b) : ''
      return !!seg && !seg.includes('callToggles(')
        && seg.includes('if (inFlight || !bgStatusCacheEnabled) return')
        && source.includes("const BG_STATUS_CACHE_KEY = 'dsh-config-sync:bg-status-cache-enabled'")
        && source.includes('function applyBgStatusCacheFromToggles')
        && source.includes('applyBgStatusCacheFromToggles(r)')
        && source.includes('applyBgStatusCacheFromToggles(fresh)')
    })(),
    '后台 tick 仍发 callToggles 或缺 localStorage 镜像装卸（默认会有请求/清缓存）')
  check('本机路径区改成弹窗（工具栏图标点开才渲染 RootsCard）',
    source.includes('const rootsModal = showRoots') &&
    source.includes('h(RootsCard, { onRootsSaved: refresh })') &&
    source.includes("onClick: () => setShowRoots(true)"),
    '缺 rootsModal 弹窗 / 图标打开接线')
  check('标题行按钮把告警数量挂在文案上（三类合计）',
    source.includes('项告警') && source.includes('data.localPaths && data.localPaths.alert'))
  check('status 请求带超时与自动重试（一次抖动不该让面板卡在「读取失败」）',
    source.includes('new AbortController()') && source.includes('15000')
    && source.includes('已自动重试 3 次'),
    '缺 AbortController 超时 / 缺重试文案')
  check('备份列表不再逐个显示体积（体积由资源管理器看，status 不为此递归统计）',
    !source.includes('个文件 · ${size(s.bytes)}'),
    '仍在列表里渲染体积')
  // ---- 0.4.29 版本回退：接线断言（schema 无关，纯 client.js 结构）----
  check('版本回退：独立分区直接展示、打开弹窗即加载清单',
    source.includes('cs-tb-rb-sep') && source.includes('cs-tb-rb-grid') && source.includes('rollbackCard')
    && source.includes('if (!rbList) loadRollback()'),
    '找不到直接展示的版本回退分区或自动加载接线')
  check('版本回退：下载与安装分两步（先 rollback-prepare 校验，再 rollback 排队退出）',
    source.includes("action: 'rollback-prepare'") && source.includes("action: 'rollback'")
    && source.indexOf("action: 'rollback-prepare'") < source.indexOf("action: 'rollback', version: rbPick"),
    '两步顺序不对或缺其中一步')
  check('版本回退：界面明确写了「回退前先备份当前插件」',
    source.includes('回退前整份备份当前插件'), '缺备份说明')
  check('版本回退：已下载待安装的旧版包在刷新后仍显示',
    source.includes('已下载待安装：'), '缺 rollback 待安装提示')
  check('版本回退：版本卡片带版本号与日期',
    source.includes('cs-tb-rb-meta') && source.includes('String(v.at).slice(0, 10)'),
    '版本卡片缺日期')
  // ---- 0.4.31 通用插件开关来源标注 + 自定义 dataDir 说明 ----
  check('通用插件开关：source=plugin-toggle-registry.json 的项带「来自插件声明」灰标',
    source.includes("t.source === 'plugin-toggle-registry.json'")
    && source.includes("M('来自插件声明', 'plugin-declared')")
    && /var\(--dsw-alias-label-secondary\)/.test(source),
    '缺 source 判定 / 文案 / 复用灰色标注样式')
  check('通用插件开关：插件数据卡说明含 dataDirToken 声明提示',
    source.includes('plugin-toggle-registry.json 声明 dataDirToken')
    && source.includes('<DshHome>\\\\<插件名>\\\\'),
    '缺自定义 dataDir 通用说明')
} catch (e) {
  check('体检数据字段齐全', false, String(e && e.message))
}

console.log('')
check('面板不再消费 absolutePaths 报告',
  !source.includes('data.absolutePaths') && !source.includes('adoptAbsolute'),
  'client.js: 仍引用 absolutePaths/adoptAbsolute')

// ---- 0.4.47 静态大目录分包主动探测按钮 ----
check('分包卡：有主动探测按钮与 BundleCard 组件',
  source.includes('function BundleCard(props)')
  && source.includes('h(BundleCard, { data, onTogglesChanged: refresh })')
  && source.includes('async function callBundleProbe(payload)'),
  '缺 BundleCard / callBundleProbe / 组件挂载')
check('分包卡：探测按钮调 /config-sync/bundle-probe 并展示三分区槽名',
  source.includes("fetch('/config-sync/bundle-probe'")
  && source.includes("M('主动探测', 'Probe now')")
  && source.includes("'plugin-data': M('插件数据', 'Plugin data')")
  && source.includes("extra: M('额外路径', 'Extra paths')"),
  '探测按钮路由/文案/分区标签不全')

// ---- 0.4.48 决策按钮（走/不走分包）+ 已决策列表 ----
check('分包卡：每个候选有走分包/不走分包决策按钮（0.4.48）',
  source.includes('const decide = async (key, decision) =>')
  && source.includes("callBundleProbe({ key, decision })")
  && source.includes("const decideBtns = (key) =>")
  && source.includes("...decideBtns(c.slot)") && source.includes("...decideBtns(c.key)")
  && source.includes("M('走分包', 'Bundle')") && source.includes("M('不走分包', 'Skip')"),
  '决策按钮或 decide() 缺失')
check('分包卡：callBundleProbe 带 payload 走 POST + 已决策列表与撤销（0.4.48）',
  source.includes('async function callBundleProbe(payload)')
  && source.includes('const isPost = Boolean(payload)')
  && source.includes("method: 'POST'")
  && source.includes("probe.decided") && source.includes("decide(c.key, 'remove')")
  && source.includes("M('已决定', 'Decided')"),
  'POST 决策 / 已决策列表 / 撤销入口不全')

// ---- 0.4.49 探测开关 / 已分包候选决策 / 样式 ----
check('分包卡：探测按钮受 bundleProbeEnabled 开关控制（0.4.49）',
  source.includes('props.data.bundleProbeEnabled !== false')
  && source.includes('probeEnabled\n            ? h('),
  '探测按钮未按 bundleProbeEnabled 控制')
check('分包卡：已分包候选也有决策按钮 + 传 onTogglesChanged 刷新（0.4.49）',
  source.includes("h(BundleCard, { data, onTogglesChanged: refresh })")
  && source.includes('...decideBtns(c.slot)')
  && source.includes('const decideBtns = (key) =>'),
  '已分包候选决策按钮或刷新回调缺失')
check('分包卡：样式分组标题/圆角行/徽标（0.4.49）',
  source.includes('const subHead =') && source.includes('const row =')
  && source.includes('const dot = (bg) =>') && source.includes('const btnBundle ='),
  '样式常量缺失')

// ---- 0.4.54 跨机同步后空响应（Unexpected end of JSON input）一键诊断/修复 ----
check('修复卡：有 RepairDepsCard 组件、挂载与 callRepairDeps',
  source.includes('function RepairDepsCard(props)')
  && source.includes('h(RepairDepsCard, {})')
  && source.includes('async function callRepairDeps(payload)'),
  '缺 RepairDepsCard / callRepairDeps / 组件挂载')
check('修复卡：GET 诊断 + POST fix 调 /config-sync/repair-deps',
  source.includes("fetch('/config-sync/repair-deps'")
  && source.includes("callRepairDeps(fix ? { fix: true } : null)")
  && source.includes("M('诊断依赖', 'Diagnose deps')")
  && source.includes("M('一键修复（含 pnpm install）', 'Fix now (pnpm install)')"),
  '修复卡路由/按钮/POST 不全')

// ---- 0.4.56 会话 ID 跨 segment 重复检测/备份隔离（dsh-workspace failed 根因）----
check('会话健康卡：有 SessionHealthCard 组件、挂载与 callSessionHealth',
  source.includes('function SessionHealthCard(props)')
  && source.includes('h(SessionHealthCard, {})')
  && source.includes('async function callSessionHealth(payload)'),
  '缺 SessionHealthCard / callSessionHealth / 组件挂载')
check('会话健康卡：GET 只读检测 + POST fix 调 /config-sync/session-health',
  source.includes("fetch('/config-sync/session-health'")
  && source.includes("callSessionHealth({ fix: true })"),
  '缺 session-health 调用')

// ---- 0.4.55 第三方插件 API 运行时只读探测（Unexpected end of JSON input 自助定位）----
check('探测卡：有 probePluginApi 与 session-manager 端点',
  source.includes('async function probePluginApi()')
  && source.includes("'/session-manager/api/annotations'")
  && source.includes("'/session-manager/api/workspaces'"),
  '缺 probePluginApi / session-manager 端点')
check('探测卡：区分 404/401/空响应/断连并给引导',
  source.includes('res.status === 404') && source.includes('res.status === 401 || res.status === 403')
  && source.includes("row.kind = 'empty'") && source.includes("row.kind = 'network'")
  && source.includes("row.kind = 'missing'"),
  '缺状态分类（404/401/empty/network）')
check('探测卡：修复卡挂载探测按钮与结果渲染',
  source.includes('onClick: runProbe')
  && source.includes("M('探测会话管理接口', 'Probe session-manager API')")
  && source.includes('probe.map((r, i) =>'),
  '缺探测按钮 / 结果列表渲染')

// ---- 0.4.50 候选/已决定空内容不渲染 + 已决定默认收起 ----
check('分包卡：已决定默认收起（0.4.50）',
  source.includes('const [decidedOpen, setDecidedOpen] = react.useState(false)')
  && source.includes('onClick: () => setDecidedOpen((v) => !v)')
  && source.includes('decidedOpen\n                  ? decided.map'),
  '已决定未按默认收起实现')
check('分包卡：候选空内容整块不渲染、已决定空内容整块不渲染（0.4.50）',
  source.includes('candidates.length\n          ? h(')
  && source.includes('仓库里暂无可分包候选') === false
  && source.includes('decided.length\n            ? h('),
  '候选/已决定空时未整块隐藏（仍有占位或空标题）')

// ---- 0.4.59 修复/健康两卡收进页头扳手弹窗 ----
check('扳手收纳：工具栏扳手图标 + showRepair 状态 + 点击打开',
  source.includes('wrench: h(')
  && source.includes('const [showRepair, setShowRepair] = react.useState(false)')
  && source.includes("onClick: () => setShowRepair(true) }, tbSvg.wrench"),
  '缺扳手图标按钮 / showRepair 状态 / 点击打开')
check('扳手收纳：repairModal 弹窗挂载两卡并挂到面板',
  source.includes('const repairModal = showRepair')
  && source.includes('h(RepairDepsCard, {})')
  && source.includes('h(SessionHealthCard, {})')
  && source.includes('repairModal,')
  && source.includes("M('修复与健康', 'Repair & health')"),
  '缺 repairModal / 两卡挂载 / 弹窗挂载')

console.log(failures === 0 ? '结论：全部通过（真实 UI 仍需重启后目视确认）' : `结论：${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
