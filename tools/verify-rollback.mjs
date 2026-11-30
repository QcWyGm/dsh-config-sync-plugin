/**
 * 版本回退链路验证（0.4.29）：用真路由 + 假 req/res，跑 rollback-list 与 rollback 的边界。
 *
 *   node tools/verify-rollback.mjs
 *
 * 为什么单独一个脚本：selftest 是「源码字符串断言」，跑不到真实网络与真实比较逻辑；
 * 这里真的去读 npm 版本清单、真的走 compareVersion，能把「列出来的是不是都比当前旧」
 * 「选一个比当前新的会不会被拒」这两件事测实。
 *
 * 只读：不写插件目录、不排队 watcher（rollback 的负例都在参数校验阶段就被拒掉）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const results = []
const ok = (name, extra) => results.push({ ok: true, name, extra })
const bad = (name, extra) => results.push({ ok: false, name, extra })

// 临时 DSH_HOME：与 selftest-env.mjs 同一条理由 —— 必须在 import index.js 之前改，
// ESM 提升静态 import，晚一步 index.js 顶层就把真实 .dsh 读进去了。
const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-rb-home-'))
const realHome = process.env.DSH_HOME || ''
process.env.DSH_HOME = tmpHome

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
      }
      cb(scoped)
    },
    logger: { info: () => { }, warn: () => { } },
  }
  try {
    const r = apply(ctx, { dshHome: tmpHome })
    if (r && typeof r.then === 'function') r.catch(reject)
  } catch (e) { reject(e) }
})

const handler = routes.get('/config-sync/update')
if (!handler) { bad('路由 /config-sync/update 已注册'); finish() }
else ok('路由 /config-sync/update 已注册')

function call(payload, method = 'POST') {
  return new Promise((resolve) => {
    const req = {
      method,
      headers: { host: '127.0.0.1:51741', origin: 'http://127.0.0.1:51741' },
      on: (ev, cb) => {
        if (ev === 'data') cb(Buffer.from(method === 'GET' ? '' : JSON.stringify(payload || {})))
        if (ev === 'end') cb()
      },
    }
    const res = {
      statusCode: 0,
      setHeader: () => { },
      end: (text) => {
        let json = null
        try { json = JSON.parse(text) } catch { }
        resolve({ status: res.statusCode, json, text })
      },
    }
    try { handler(req, res, { dshHome: tmpHome }) } catch (e) { resolve({ status: 0, json: null, text: String(e) }) }
  })
}

function finish() {
  let fail = 0
  for (const r of results) {
    if (!r.ok) fail++
    console.log(`  ${r.ok ? '[OK]' : '[X]'} ${r.name}${r.extra ? ` — ${r.extra}` : ''}`)
  }
  console.log('')
  console.log(fail === 0 ? '结论：全部通过' : `结论：${fail} 条不通过`)
  try { rmSync(tmpHome, { recursive: true, force: true }) } catch { }
  process.exit(fail === 0 ? 0 : 1)
}

// ---- 1. rollback-list：真的去读 npm 版本清单 ----
const t0 = Date.now()
const list = await call({ action: 'rollback-list' })
const ms = Date.now() - t0
if (list.status === 200 && list.json && list.json.ok === true) ok('rollback-list 返回 ok', `${ms}ms`)
else bad('rollback-list 返回 ok', `status=${list.status} err=${(list.json && list.json.error) || list.text.slice(0, 160)}`)

const cur = (list.json && list.json.local && list.json.local.version) || ''
const vers = (list.json && Array.isArray(list.json.versions)) ? list.json.versions : []
if (cur) ok('返回里带当前版本', cur); else bad('返回里带当前版本', JSON.stringify(list.json && list.json.local))
if (vers.length > 0) ok('至少列出一个可回退版本', `${vers.length} 个，最新可选 ${vers[0].version}`)
else bad('至少列出一个可回退版本', '列表为空（npm 上应当有几十个历史版本）')

// 每一条都必须严格旧于当前版本
const notOlder = vers.filter((v) => {
  const a = String(v.version).replace(/^v/i, '').split(/[.\-+]/).map((x) => Number(String(x).replace(/[^0-9]/g, '')) || 0)
  const b = String(cur).replace(/^v/i, '').split(/[.\-+]/).map((x) => Number(String(x).replace(/[^0-9]/g, '')) || 0)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0
    const y = b[i] || 0
    if (x !== y) return x > y
  }
  return true // 相等也不算"旧"
})
if (notOlder.length === 0) ok('列出的版本全部严格旧于当前版本')
else bad('列出的版本全部严格旧于当前版本', notOlder.map((v) => v.version).join(', '))

// 顺序必须新→旧
const desc = vers.every((v, i) => i === 0 || (() => {
  const p = (s) => String(s).replace(/^v/i, '').split(/[.\-+]/).map((x) => Number(String(x).replace(/[^0-9]/g, '')) || 0)
  const a = p(vers[i - 1].version), b = p(v.version)
  for (let k = 0; k < Math.max(a.length, b.length); k++) {
    const x = a[k] || 0, y = b[k] || 0
    if (x !== y) return x > y
  }
  return false
})())
if (desc) ok('列表按版本号从新到旧排列'); else bad('列表按版本号从新到旧排列', vers.slice(0, 5).map((v) => v.version).join(' → '))

// 每一条都必须带 tarball + integrity（缺一不可，否则等于装不校验的包）
const noHash = vers.filter((v) => !v.tarball || !v.integrity)
if (noHash.length === 0) ok('每一项都带 tarball 与 integrity');
else bad('每一项都带 tarball 与 integrity', noHash.map((v) => v.version).join(', '))

const integOk = vers.every((v) => /^sha(512|256|1)-[A-Za-z0-9+/=]+$/.test(String(v.integrity)))
if (integOk) ok('integrity 形如 sha<algo>-<base64>');
else bad('integrity 形如 sha<algo>-<base64>', vers.slice(0, 3).map((v) => v.integrity).join(' | '))

// ---- 2. rollback 的负例：参数校验必须在动手之前拒掉 ----
// 注意：这里**只跑负例**。正例（rollback 一个真实旧版本）会真的排队 watcher 并关闭 DSH，
// 不是这个脚本该干的事 —— 下载+校验这一步用 rollback-prepare 单独测（它不排队、不关 DSH）。
const sameVer = await call({ action: 'rollback', version: cur })
if (sameVer.status === 400 && sameVer.json && /不比当前版本|not older/.test(String(sameVer.json.error))) {
  ok('回退到当前版本被拒', String(sameVer.json.error).slice(0, 60))
} else bad('回退到当前版本被拒', `status=${sameVer.status} body=${sameVer.text.slice(0, 160)}`)

const newerVer = await call({ action: 'rollback', version: '99.0.0' })
if (newerVer.status === 400 && newerVer.json && /不比当前版本|not older/.test(String(newerVer.json.error))) {
  ok('回退到更高版本被拒（不会被当成升级通道）')
} else bad('回退到更高版本被拒（不会被当成升级通道）', `status=${newerVer.status} body=${newerVer.text.slice(0, 160)}`)

const emptyVer = await call({ action: 'rollback', version: '' })
if (emptyVer.status === 400 && emptyVer.json && /没有指定|No target/.test(String(emptyVer.json.error))) {
  ok('不给版本号被拒')
} else bad('不给版本号被拒', `status=${emptyVer.status} body=${emptyVer.text.slice(0, 160)}`)

// 一个格式合法但 npm 上不存在的旧版本：必须被「清单里没有」挡住，而不是去下载
const ghost = await call({ action: 'rollback', version: '0.0.1' })
if (ghost.status === 400 && ghost.json && /清单里没有|not in the version list/.test(String(ghost.json.error))) {
  ok('不存在的旧版本被拒', String(ghost.json.error).slice(0, 60))
} else bad('不存在的旧版本被拒', `status=${ghost.status} body=${ghost.text.slice(0, 160)}`)

// 负例都不应该排队 watcher
const pend = await call({ action: 'check' })
const pendingMode = pend.json && pend.json.pending && pend.json.pending.mode
if (!pendingMode || pendingMode === 'undefined') ok('负例没有排队任何 watcher');
else bad('负例没有排队任何 watcher', `pending.mode=${pendingMode}`)

// ---- 3. rollback-prepare：真下载 + 真按 integrity 校验，但**不排队、不关 DSH** ----
// 这是回退链路里唯一能安全跑完的一段：它只往临时 DSH_HOME 的 update-staging 落一个 tgz。
// 正例的 rollback（会 spawnWatcher + closeDsh）不在这里跑 —— 那会真的退出客户端。
const target = (vers[0] && vers[0].version) || ''
if (!target) {
  bad('rollback-prepare 有可测目标版本', '列表为空，跳过')
} else {
  const t1 = Date.now()
  const prep = await call({ action: 'rollback-prepare', version: target })
  const prepMs = Date.now() - t1
  const p = prep.json && prep.json.prepared
  if (prep.status === 200 && p && p.version === target) ok('rollback-prepare 返回 ok', `${target} · ${prepMs}ms`)
  else bad('rollback-prepare 返回 ok', `status=${prep.status} err=${(prep.json && prep.json.error) || ''}`)
  if (p && p.file && existsSync(p.file)) {
    const size = statSync(p.file).size
    ok('安装包已落到 update-staging', `${size} 字节`)
    // 文件名必须带 rollback- 前缀，免得和「下载更新」下到同一个位置互相覆盖
    if (/rollback-/.test(p.file)) ok('回退包文件名带 rollback- 前缀（不覆盖更新包）')
    else bad('回退包文件名带 rollback- 前缀（不覆盖更新包）', p.file)
    // 校验真的算过：用同一种算法重算一遍比对返回的 sha256
    const buf = readFileSync(p.file)
    const sha = createHash('sha256').update(buf).digest('hex')
    if (sha === p.sha256) ok('落盘文件的 sha256 与返回一致', sha.slice(0, 16) + '…')
    else bad('落盘文件的 sha256 与返回一致', `${sha} ≠ ${p.sha256}`)
    // 包内版本必须就是目标版本（不是下错了包）
    try {
      const { execFileSync } = await import('node:child_process')
      const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      const out = execFileSync(existsSync(tar) ? tar : 'tar', ['-xzOf', p.file, 'package/package.json'], { encoding: 'utf8', timeout: 30000 })
      const inner = JSON.parse(out.replace(/^\uFEFF/, ''))
      if (inner.version === target) ok('包内 package.json 的 version 就是目标版本', inner.version)
      else bad('包内 package.json 的 version 就是目标版本', `包内 ${inner.version} ≠ ${target}`)
    } catch (e) {
      bad('包内 package.json 的 version 就是目标版本', String((e && e.message) || e).slice(0, 120))
    }
  } else {
    bad('安装包已落到 update-staging', (prep.json && prep.json.error) || '没有 prepared.file')
  }
  // prepared 必须能被 status 读到（面板刷新一次不该丢信息）
  const st = await call({}, 'GET')
  const rb = st.json && st.json.rollback
  if (rb && rb.version === target && rb.ready === true) ok('updatePayload 暴露 rollback 且 ready=true')
  else bad('updatePayload 暴露 rollback 且 ready=true', JSON.stringify(rb))
}

// ---- 4. 源码接线：action 文案里必须真的列出新 action ----
const idx = readFileSync(join(root, 'index.js'), 'utf8')
if (/rollback-list \/ rollback/.test(idx)) ok('错误文案已列出 rollback-list / rollback')
else bad('错误文案已列出 rollback-list / rollback', 'index.js 里的 action 清单没更新')

// 恢复环境变量，避免影响同进程后续（脚本随即退出）
if (realHome) process.env.DSH_HOME = realHome

finish()
