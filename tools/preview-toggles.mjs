/**
 * 页面效果预览生成器：把真实的 client.js 组件渲染成静态 HTML。
 *
 *   node tools/preview-toggles.mjs [--modal] [--changed] [outPath] [repoPath]
 *
 * 为什么要有它：改完 UI 要给人看效果，但真实面板只在 DSH 客户端里、且需要重启宿主。
 * 这里做三件事，保证预览不是「另画一张图」：
 *   1. 用真的 index.js 路由处理器（假 req/res）拿到真的 /config-sync/toggles 与 /status JSON；
 *   2. 用一个极小的 react 替身（createElement / useState / useEffect / useCallback / useMemo / useRef）
 *      真跑 client.js 里的组件函数，异步 fetch 会真的 await 后重渲染；
 *   3. 把 vdom 序列化成 HTML，套上 client.js 自己的 THEME_CSS。
 *
 * 因此预览里出现的每一个标签、每一句说明、每一个默认值都来自 schema 与组件本身。
 *
 * 三种预览：
 *   默认           页头（右上角固定「高级开关」入口），弹窗关闭
 *   --modal        弹窗打开，显示当前值
 *   --changed      弹窗打开，并模拟改了两项（展示「已改」标记与保存按钮上的计数）
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const cliArgs = process.argv.slice(2)
const wantChanged = cliArgs.includes('--changed')
// --rollback：把「插件更新」卡里的版本回退区展开态渲染出来。
// 回退区在页面里（不在高级开关弹窗里），所以这个模式**不**打开弹窗。
const wantRollback = cliArgs.includes('--rollback')
const wantModal = cliArgs.includes('--modal') || wantChanged
const outArg = cliArgs.find((a) => !a.startsWith('--') && !/^[A-Za-z]:/.test(a))
const outPath = outArg || join(root,
  wantChanged ? '_preview-toggles-changed.html'
    : wantRollback ? '_preview-rollback.html'
      : wantModal ? '_preview-toggles-modal.html'
        : '_preview-toggles.html')
const repoForPreview = cliArgs.find((a) => /^[A-Za-z]:/.test(a)) || 'G:\\dsh-config'

// ── 1. 真路由：拉起 index.js 的 apply()，拿真的 JSON ──────────────────────────
const routes = new Map()
const { apply } = await import('../index.js')
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('apply() 没有注册任何路由')), 5000)
  const ctx = {
    inject: (names, cb) => {
      const scoped = {
        effect: (fn) => fn(),
        webServer: {
          register: (route) => { routes.set(route.path, route.handler); clearTimeout(timer); resolve(true); return () => { } },
        },
        logger: { warn: () => { } },
      }
      cb(scoped)
    },
  }
  try { apply(ctx, { repoPath: repoForPreview, profileName: 'desktop' }) } catch (e) { reject(e) }
})

function fakeRes() {
  const res = {
    statusCode: 200, headers: {}, body: '',
    setHeader: (k, v) => { res.headers[k] = v },
    end: (chunk) => { if (chunk) res.body += chunk },
    destroy: () => { },
  }
  return res
}
function fakeReq({ method = 'GET', headers = {}, body = '' } = {}) {
  const handlers = {}
  const req = { method, headers, destroy: () => { }, on: (e, fn) => { handlers[e] = fn; return req } }
  setImmediate(() => { if (body) handlers.data?.(body); handlers.end?.() })
  return req
}
async function callRoute(path, payload) {
  const handler = routes.get(path)
  if (!handler) throw new Error('路由未注册：' + path)
  const res = fakeRes()
  const req = fakeReq({
    method: payload ? 'POST' : 'GET',
    headers: { host: 'localhost:65059', 'accept-language': 'zh-CN', 'content-type': 'application/json' },
    body: payload ? JSON.stringify(payload) : '',
  })
  await new Promise((resolve) => {
    const origEnd = res.end
    res.end = (chunk) => { origEnd(chunk); resolve() }
    handler(req, res)
  })
  return { status: res.statusCode, json: JSON.parse(res.body || '{}') }
}

const realData = {}
// /config-sync/feedback 也真取：0.4.28 起列表会读到网页直提的 issue（issue #3），
// 预览里能看到「GitHub 网页」徽标与真实条数，而不是占位 {ok:true} 造成的「共 0」。
// /config-sync/update 也真取：版本回退区要显示当前版本与「已下载待安装」，占位数据会让它空着。
for (const p of ['/config-sync/toggles', '/config-sync/status', '/config-sync/scope', '/config-sync/extra-config', '/config-sync/feedback', '/config-sync/update']) {
  try { realData[p] = (await callRoute(p)).json } catch (e) { realData[p] = { ok: false, error: String(e && e.message) } }
}
// 回退版本列表要真读 npm（rollback-list 是 POST），预览里塞进 realData 供 fetch 替身返回。
// 失败不致命：预览仍能渲染出「读不到版本清单」的真实错误态。
if (wantRollback) {
  try {
    realData['/config-sync/update#rollback-list'] = (await callRoute('/config-sync/update', { action: 'rollback-list' })).json
  } catch (e) {
    realData['/config-sync/update#rollback-list'] = { ok: false, error: String(e && e.message) }
  }
}

// ── 2. 极小 react 替身：真跑组件，异步 setState 后重渲染 ─────────────────────
const clientSrcRaw = readFileSync(join(root, 'client.js'), 'utf8')

/**
 * 打开弹窗：静态 HTML 没有交互，点不了右上角的按钮。
 * 只把 MainPanel 里 showToggles 的初值改成 true —— 这是组件真实的开关量，
 * 改成 true 就等价于「用户点了一下」，渲染路径完全一样（未打开时弹窗根本不挂载）。
 */
function patchModal(src) {
  const needle = 'const [showToggles, setShowToggles] = react.useState(false)'
  if (!src.includes(needle)) throw new Error('client.js 里找不到 showToggles 初值，预览无法打开弹窗')
  return src.replace(needle, 'const [showToggles, setShowToggles] = react.useState(true)')
}

/**
 * 在 toDraft 建好草稿后覆盖一部分值，用来展示「用户改了两项」的形态。
 * 只改预览产物里的初值，不动 client.js、不写任何文件。
 */
function patchDraft(src, overrides) {
  const needle = 'const toDraft = (d) => {'
  const at = src.indexOf(needle)
  if (at < 0) throw new Error('client.js 里找不到 toDraft')
  const inject = `${needle}
        // —— 预览专用：模拟表单里已有的值 ——
        const __previewOverride = ${JSON.stringify(overrides)}`
  let out = src.slice(0, at) + inject + src.slice(at + needle.length)
  const tailNeedle = `for (const c of d.categories || []) for (const t of c.toggles || []) v[t.id] = t.type === 'list' ? [...t.value] : t.value
        return v`
  if (!out.includes(tailNeedle)) throw new Error('toDraft 结构变了，预览 patch 需要跟着改')
  out = out.replace(tailNeedle, `for (const c of d.categories || []) for (const t of c.toggles || []) v[t.id] = t.type === 'list' ? [...t.value] : t.value
        for (const [k, val] of Object.entries(__previewOverride)) if (k in v) v[k] = val
        return v`)
  return out
}

let clientSrc = clientSrcRaw
if (wantModal) clientSrc = patchModal(clientSrc)
if (wantChanged) clientSrc = patchDraft(clientSrc, { 'mirror.workspace': true, 'notices.maxPerGroup': 12 })

/**
 * 展开「版本回退」区：静态 HTML 点不了按钮，只能把三个初值改成「已经点开且已读到清单」的形态。
 * 这与真实路径等价 —— 真实点击后 toggleRollback 会 setRbOpen(true) 并 loadRollback() 填 rbList/rbPick，
 * 最终渲染用的就是这三个 state，所以预览里看到的分支和用户点开时完全一样。
 */
function patchRollback(src) {
  const openNeedle = 'const [rbOpen, setRbOpen] = react.useState(false)'
  const listNeedle = 'const [rbList, setRbList] = react.useState(null)'
  const pickNeedle = 'const [rbPick, setRbPick] = react.useState(\'\')'
  for (const [needle, name] of [[openNeedle, 'rbOpen'], [listNeedle, 'rbList'], [pickNeedle, 'rbPick']]) {
    if (!src.includes(needle)) throw new Error(`client.js 里找不到 ${name} 初值，预览无法展开版本回退区`)
  }
  const list = realData['/config-sync/update#rollback-list'] || { ok: false, versions: [] }
  const first = (list.versions && list.versions[0] && list.versions[0].version) || ''
  let out = src.replace(openNeedle, 'const [rbOpen, setRbOpen] = react.useState(true)')
  // rbList 的初值直接给真清单（JSON.stringify 里不会有函数，可以安全内联）
  out = out.replace(listNeedle, `const [rbList, setRbList] = react.useState(${JSON.stringify(list)})`)
  out = out.replace(pickNeedle, `const [rbPick, setRbPick] = react.useState(${JSON.stringify(first)})`)
  return out
}
if (wantRollback) clientSrc = patchRollback(clientSrc)

// THEME_CSS 在 factory 作用域里，源码抠出来自己求值（预览必须用组件真实的样式）
function extractThemeCss() {
  const start = clientSrc.indexOf('const THEME_CSS')
  const end = clientSrc.indexOf('].join(', start)
  const arrSrc = clientSrc.slice(start + 'const THEME_CSS ='.length, end + 1)
  return new Function(`return (${arrSrc}).join('\\n')`)()
}

let hookCursor = 0
const hookState = new Map()   // path -> array of slots
const effectState = new Map() // path -> array of { deps, ran }
const pendingEffects = []     // 本轮要执行的 effect
let currentPath = ''
let dirty = false
const setDirty = () => { dirty = true }

const depsEqual = (a, b) => {
  if (!a || !b || a.length !== b.length) return false
  return a.every((v, i) => Object.is(v, b[i]))
}

const react = {
  Fragment: 'Fragment',
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => {
    // 关键：把 path 与 index 在这里闭包住。effect 执行时 currentPath 已被还原成父组件的，
    // 直接用模块级 currentPath 会把 setState 写到父组件的槽位里去（表现为「永远停在读取中」）。
    const atPath = currentPath
    const slots = hookState.get(atPath) || []
    const i = hookCursor++
    if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
    hookState.set(atPath, slots)
    const set = (v) => {
      const cur = hookState.get(atPath)
      const next = typeof v === 'function' ? v(cur[i]) : v
      if (Object.is(next, cur[i])) return
      cur[i] = next
      setDirty()
    }
    return [slots[i], set]
  },
  // deps 语义按 React 来：给了 deps 就只在变化时跑；没给 deps 只跑一次（真实 React 是每轮都跑，
  // 但预览里那样会让「加载中 → 有数据」的翻转永远不稳定，一次足够渲染出最终形态）
  useEffect: (fn, deps) => {
    const i = hookCursor++
    const recs = effectState.get(currentPath) || []
    const rec = recs[i]
    if (!rec) { recs[i] = { deps, ran: true }; effectState.set(currentPath, recs); pendingEffects.push(fn) }
    else if (deps && !depsEqual(rec.deps, deps)) { rec.deps = deps; pendingEffects.push(fn) }
  },
  useCallback: (fn) => { hookCursor++; return fn },
  useMemo: (fn) => { hookCursor++; return fn() },
  useRef: (v) => { hookCursor++; return { current: v } },
}

function renderNode(node, path, out) {
  if (node === null || node === undefined || node === false || node === true) return
  if (Array.isArray(node)) { node.forEach((n, i) => renderNode(n, path + '.' + i, out)); return }
  if (typeof node === 'string' || typeof node === 'number') { out.push(esc(String(node))); return }
  if (typeof node.type === 'function') {
    const prevPath = currentPath
    const prevCursor = hookCursor
    currentPath = path
    hookCursor = 0
    let child
    try { child = node.type({ ...node.props, children: node.children }) } catch (e) {
      out.push(`<div style="color:#b00">[组件异常] ${esc(String(e && e.message))}</div>`)
      currentPath = prevPath; hookCursor = prevCursor
      return
    }
    renderNode(child, path + '/' + (node.type.name || 'c'), out)
    currentPath = prevPath
    hookCursor = prevCursor
    return
  }
  const t = node.type
  const p = node.props || {}
  const attrs = []
  const style = p.style && typeof p.style === 'object'
    ? Object.entries(p.style).map(([k, v]) => `${camelToKebab(k)}:${v}`).join(';')
    : ''
  if (style) attrs.push(`style="${esc(style)}"`)
  if (p.className) attrs.push(`class="${esc(p.className)}"`)
  for (const [k, v] of Object.entries(p)) {
    if (k === 'style' || k === 'className' || k === 'children' || k === 'key') continue
    if (k.startsWith('on') || typeof v === 'function' || typeof v === 'object') continue
    if (v === true) attrs.push(k)
    else if (v === false || v === undefined || v === null) continue
    else attrs.push(`${k}="${esc(String(v))}"`)
  }
  const voidTags = new Set(['input', 'br', 'hr', 'img', 'meta', 'link'])
  if (voidTags.has(t)) { out.push(`<${t} ${attrs.join(' ')}>`); return }
  out.push(`<${t} ${attrs.join(' ')}>`)
  renderNode(node.children, path, out)
  out.push(`</${t}>`)
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const camelToKebab = (k) => k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())

// fetch 替身：把面板发出的请求接到真路由上。
// POST 请求会带上 body —— 版本回退的 rollback-list 就是 POST，必须按 body 区分，
// 否则同一条 URL 会被当成「读更新状态」而返回错的那份 JSON。
const fetchLog = []
const fetchStub = async (url, init) => {
  const clean = String(url).split('?')[0]
  let action = ''
  try {
    const b = init && init.body ? String(init.body) : ''
    if (b) action = String(JSON.parse(b).action || '')
  } catch { action = '' }
  fetchLog.push(action ? `${clean}#${action}` : clean)
  const data = (action ? realData[`${clean}#${action}`] : null) ?? realData[clean] ?? { ok: true }
  return { ok: true, status: 200, text: async () => JSON.stringify(data) }
}

// 载入 client.js
let clientExports
const windowStub = { __ModuleLoader__: { load: (entry) => { clientExports = entry.factory((id) => { if (id === 'react') return react; throw new Error('未知模块 ' + id) }) } } }
new Function('window', 'fetch', 'document', 'navigator', clientSrc)(windowStub, fetchStub, undefined, undefined)

// 找主面板组件
const regs = []
clientExports.apply({ slots: { inject: (slot, cb) => { cb(); return () => { } }, register: (meta, comp) => { regs.push({ meta, comp }); return () => { } } } })
const mainPanel = regs.find((r) => r.meta.name === 'main')

// 渲染 + 冲刷 effect + 等异步 setState 稳定
// 面板里有会自己翻转的展示态（云端「检查中」徽标、加载中的占位文案），逐字节比对永远不会收敛；
// 所以判据是「连续两轮输出相同」或「取最长的那一轮」——最长即所有异步卡片都填满数据的形态。
async function renderStable() {
  let last = ''
  let best = ''
  for (let round = 0; round < 14; round++) {
    dirty = false
    pendingEffects.length = 0
    currentPath = 'root'
    hookCursor = 0
    const out = []
    renderNode(react.createElement(mainPanel.comp, {}), 'root', out)
    const html = out.join('')
    const batch = pendingEffects.splice(0)
    for (const fn of batch) { try { await fn() } catch (e) { console.error('[effect] ' + (e && e.message)) } }
    await new Promise((r) => setTimeout(r, 45))
    if (html === last && batch.length === 0) return html
    if (html.length >= best.length) best = html
    last = html
  }
  return best
}

const bodyHtml = await renderStable()
const css = extractThemeCss()

// 组件只写 --dsw-alias-* 宿主 token（这是纪律：深浅色跟随宿主）。Node 里没有宿主，
// 这里给一套浅色 fallback，只为让预览可读 —— 真实面板里这些值由 DSH 提供。
const HOST_TOKEN_FALLBACK = `
:root {
  --dsw-alias-bg-base: #ffffff;
  --dsw-alias-bg-secondary: #f2f2f4;
  --dsw-alias-bg-tertiary: #e9e9ec;
  --dsw-alias-fill-l1: #f0f0f2;
  --dsw-alias-fill-l2: #e6e6e9;
  --dsw-alias-label-primary: #1c1c1e;
  --dsw-alias-label-secondary: #55555c;
  --dsw-alias-label-tertiary: #7a7a83;
  --dsw-alias-label-quaternary: #9a9aa3;
  --dsw-alias-label-primary-foreground: #ffffff;
  --dsw-alias-border-l1: #e4e4e8;
  --dsw-alias-border-l2: #d5d5da;
  --dsw-alias-border-secondary: #ececee;
  --dsw-alias-settings-card-fill: #ffffff;
  --dsw-alias-button-primary-fill: hsl(222 88% 52%);
  --dsw-alias-state-warn-primary: #b45309;
  --dsw-alias-state-warn-tertiary: #fef3c7;
  --dsw-alias-state-warning-primary: #bf8700;
  --dsw-alias-state-error-primary: #c0392b;
  --dsw-alias-state-error-tertiary: #fde8e6;
  --dsw-alias-state-success-primary: #15803d;
  --dsw-alias-state-success-tertiary: #dcfce7;
  --dsw-alias-brand-primary: hsl(222 88% 52%);
}
`

const modeLabel = wantChanged ? '改了两项'
  : wantRollback ? '版本回退'
    : wantModal ? '弹窗打开' : '页头入口'

const note = wantModal
  ? `<div class="preview-note">
  <b>弹窗形态（${modeLabel}）：</b>下面这一整页由 <code>client.js</code> 的真实组件在 Node 里跑出来，
  数据来自 <code>index.js</code> 的真实路由处理器，样式是 <code>client.js</code> 自己的 <code>THEME_CSS</code>。
  真实面板里点页头右上角「高级开关」就是这个弹窗；Esc、点遮罩、点「关闭」都能收起。
</div>`
  : wantRollback
    ? `<div class="preview-note">
  <b>版本回退（展开态）：</b>「插件更新」卡里点「版本回退」后展开的形态。版本清单是真的——
  由 <code>index.js</code> 的 <code>rollback-list</code> 现读 npm packument 得到，只列比当前旧的版本，
  每项都带 <code>integrity</code>。点「回退到 x.y.z」会先下载+校验，再排队退出后降级安装并自动重启。
</div>`
    : `<div class="preview-note">
  <b>页头形态：</b>右上角多了「<b>高级开关</b>」按钮，页头在滚动区之外，所以滚动时它始终停在右上角。
  页面里不再有「高级开关」分区——42 项铺在页面里会把整页拉长三倍。点这个按钮就是上面那个弹窗。
</div>`

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>dsh-config-sync 0.4.28 · 高级开关预览（${modeLabel}）</title>
<style>
${HOST_TOKEN_FALLBACK}
${css}
body { margin: 0; padding: 28px 32px 80px; background: #fbfbfc; color: #1c1c1e;
  font-family: "IBM Plex Sans", "Segoe UI Variable Text", "PingFang SC", "Microsoft YaHei", sans-serif; }
.preview-note { max-width: 1440px; margin: 0 auto 18px; padding: 12px 16px; border-radius: 10px;
  background: #fff8e6; border: 1px solid #f0d9a0; font-size: 12px; line-height: 19px; color: #6b4e00; }
.preview-note b { color: #4a3500; }
.preview-wrap { max-width: 1440px; margin: 0 auto; height: 820px; }
/* 面板根节点写的是 height:100%（跟随宿主视口）；预览里给它一个确定高度的父级，
   否则百分比高度退化成内容高度，页头与弹窗的位置就和真实面板不一致。 */
</style></head>
<body>
${note}
<div class="preview-wrap">
${bodyHtml}
</div>
</body></html>`

writeFileSync(outPath, html, 'utf8')
const toggles = realData['/config-sync/toggles']
const total = (toggles.categories || []).reduce((a, c) => a + c.toggles.length, 0)
console.log(`预览已写出：${outPath}（${modeLabel}）`)
console.log(`  数据源：/config-sync/toggles 返回 ${(toggles.categories || []).length} 类 ${total} 项（synced ${toggles.syncedCount} / local ${toggles.localCount}）`)
console.log(`  渲染：主面板组件 ${mainPanel ? '已找到' : '缺失'}，HTML ${html.length} 字节`)
console.log(`  fetch 调用：${[...new Set(fetchLog)].join(', ')}`)
process.exit(0)
