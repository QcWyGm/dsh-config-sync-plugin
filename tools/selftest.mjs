/**
 * 无 UI 环境下的宿主半身自检：
 *   node tools/selftest.mjs [repoPath]
 *
 * 用一个假 ctx 拉起 index.js 的 apply()，验证两件事：
 *   1. 两个路由都注册上了；
 *   2. GET /config-sync/status 返回合法 JSON（结构字段齐全）；
 * 不碰 DSH、不写 profile。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import zlib from 'node:zlib'
// 必须排在 ../index.js 之前：这个模块负责读 selftest.isolatedHome 并设好 DSH_HOME。
// ESM 的 import 是按源码顺序求值的，写到 index.js 后面就白设了（index.js 顶层已经把
// 真实 .dsh 读进去了，它里面 20 多处 `config?.dshHome || process.env.DSH_HOME || ...`）。
import { cleanupIsolatedHome, isolatedHomeInfo, realDshHome, tempDshHome } from './selftest-env.mjs'
import { runEndToEnd } from './selftest-e2e.mjs'
import { apply, sessionSubstantiveFingerprint, contentFingerprint, localPending, planCleanup } from '../index.js'

/**
 * 极早读开关：detectRepo 在模块顶层就要用，那时 envInfo/readToggleBool 都还没定义，
 * 所以单独一份不依赖任何模块状态的读法（同样要去 BOM）。
 */
function toggleBoolEarly(id, dflt) {
  try {
    // 读 realDshHome 而不是 process.env.DSH_HOME：selftest-env.mjs 已经把它改成了隔离临时目录，
    // 从那里读开关永远是默认值（0.4.28 实测：repoAutoDetect=false 不生效）。
    const raw = readFileSync(join(realDshHome, 'config-sync-toggles.json'), 'utf8').replace(/^\uFEFF/, '')
    const j = JSON.parse(raw)
    const bag = j.values || j.toggles || {}
    return id in bag ? bag[id] === true : dflt
  } catch { return dflt }
}

/**
 * selftest.repoAutoDetect：不传参时自动找「配置仓库」。
 * 旧版默认值写死 D:\dsh-config，本机仓库其实在 G:\dsh-config —— 默认值不存在，
 * 「执行体副本一致性」那段唯一的真内容比对就整段退化成 SKIP，而自检照样报全绿。
 *
 * 注意要区分两种仓库（0.4.28 踩过）：
 *   · 发布仓库  G:\dsh-config-sync —— 有 runtime\ 与 index.js，但根目录**没有** apply.ps1 副本
 *   · 配置仓库  G:\dsh-config      —— 根目录摆着 6 个执行体副本（apply/capture/…），这才是要比的
 * 判据加上「根目录有 apply.ps1」，否则会选中发布仓库，6 条逐字节断言全部误报「配置仓库没有 apply.ps1」。
 */
function detectRepo(arg) {
  if (arg) return { path: arg, from: 'argv' }
  if (process.env.DSH_CONFIG_SYNC_REPO) return { path: process.env.DSH_CONFIG_SYNC_REPO, from: 'env' }
  // 开关关掉时退回旧行为（写死 D:\dsh-config），让用户能复现「默认值不存在 → 逐字节那段 SKIP」
  if (!toggleBoolEarly('selftest.repoAutoDetect', true)) return { path: 'D:\\dsh-config', from: 'fallback' }
  const here = dirname(fileURLToPath(import.meta.url))
  // 配置仓库的判据只看「根目录摆着执行体副本」——它**没有** runtime\（runtime\ 是发布仓库的东西）
  const isConfigRepo = (c) => existsSync(join(c, '.git'))
    && existsSync(join(c, 'apply.ps1')) && existsSync(join(c, 'capture.ps1'))
    && existsSync(join(c, 'dsh-sync-common.ps1'))
  const candidates = [
    join(here, '..'),          // 插件自身就在配置仓库里时（tools\ 的上一级）
    join(here, '..', '..'),
  ]
  for (const c of candidates) if (isConfigRepo(c)) return { path: c, from: 'auto' }
  for (const drive of ['G', 'C', 'D', 'E', 'F']) {
    const c = `${drive}:\\dsh-config`
    if (isConfigRepo(c)) return { path: c, from: 'auto' }
  }
  // 都找不到：退回「发布仓库」，让逐字节那段自己 SKIP，而不是骗成 OK
  for (const c of candidates) {
    if (existsSync(join(c, '.git')) && existsSync(join(c, 'runtime'))) return { path: c, from: 'fallback' }
  }
  return { path: 'D:\\dsh-config', from: 'fallback' }
}
const repoPick = detectRepo(process.argv[2])
const repoArg = repoPick.path
const routes = new Map()
const envInfo = isolatedHomeInfo()
const hereSelf2 = () => dirname(fileURLToPath(import.meta.url))

/**
 * 读开关。始终读**真实** DSH_HOME 的 config-sync-toggles.json（realDshHome），
 * 不读隔离出来的临时 home —— 隔离只隔离被自检写的配置，用户的开关设置本身要照读，
 * 否则一隔离所有开关就都回到默认值，面板里关掉也不生效。
 */
function readToggleBool(id, dflt) {
  try {
    const raw = readFileSync(join(realDshHome, 'config-sync-toggles.json'), 'utf8').replace(/^\uFEFF/, '')
    const j = JSON.parse(raw)
    const bag = j.values || j.toggles || {}
    if (!(id in bag)) return dflt
    return bag[id] === true
  } catch { return dflt }
}


const registered = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('apply() 没有注册任何路由（webServer 未被 inject？）')), 5000)
  const ctx = {
    inject: (names, cb) => {
      const scoped = {
        effect: (fn) => fn(),
        webServer: {
          register: (route) => {
            routes.set(route.path, route.handler)
            clearTimeout(timer)
            resolve(true)
            return () => { }
          },
        },
        logger: { warn: () => { } },
      }
      cb(scoped)
    },
  }
  try { apply(ctx, { repoPath: repoArg, profileName: 'desktop' }) } catch (e) { reject(e) }
})

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader: (k, v) => { res.headers[k] = v },
    end: (chunk) => { if (chunk) res.body += chunk },
    destroy: () => { },
  }
  return res
}

function fakeReq({ method = 'GET', headers = {}, body = '', url = '' } = {}) {
  const handlers = {}
  const req = {
    method,
    headers,
    // 方案A：handleStatus 靠 req.url 里的 ?fast=1 / ?force=1 分支，自检要能造出带 query 的请求。
    url,
    destroy: () => { },
    on: (event, fn) => { handlers[event] = fn; return req },
  }
  setImmediate(() => {
    if (body) handlers.data?.(body)
    handlers.end?.()
  })
  return req
}

function call(path, init) {
  // 路由表按不带 query 的路径注册；把 query 留给 req.url，让 handler 自己解析（?force=1 / ?fast=1）。
  const qIdx = path.indexOf('?')
  const routePath = qIdx === -1 ? path : path.slice(0, qIdx)
  const url = qIdx === -1 ? path : path
  const handler = routes.get(routePath)
  if (!handler) throw new Error(`路由未注册：${path}`)
  const res = fakeRes()
  const req = fakeReq({ ...(init || {}), url: (init && init.url) || url })
  return new Promise((resolve) => {
    const done = () => resolve(res)
    const origEnd = res.end
    res.end = (chunk) => { origEnd(chunk); done() }
    handler(req, res)
  })
}

let failures = 0
function check(label, cond, detail = '') {
  if (cond) console.log(`  [OK] ${label}`)
  else { failures++; console.log(`  [X] ${label}${detail ? ' — ' + detail : ''}`) }
}
// 环境守卫：远端地址未配置时（本机 dsh-config-sync.json 的 remoteUrl 为空），依赖远端配置的
// prepare/分流断言无法成立——这是环境状态而非代码回归，按 SKIP 记（0.4.20 起）。
// remoteConfigured 在 body 取到后赋值（见 status 调用之后）。

console.log('== dsh-config-sync-plugin 宿主半身自检 ==')
// --- 自检环境：仓库自动探测 + 隔离 DSH_HOME（两项都能在面板页头「高级开关」弹窗里关） ---
check('自检：仓库路径已解析', existsSync(repoArg), `${repoArg}（来源 ${repoPick.from}）`)
if (repoPick.from === 'fallback') {
  console.log(`  [SKIP] 仓库自动探测 — 没找到带 .git 的 dsh-config 目录，退回默认 ${repoArg}；`)
  console.log(`         这意味着「执行体副本一致性」那段会整段 SKIP（那是唯一真比内容的一段）。传参或设 DSH_CONFIG_SYNC_REPO 可避免。`)
}
if (envInfo.isolated) {
  check('自检：DSH_HOME 已隔离（不写真实配置）',
    process.env.DSH_HOME === envInfo.tempHome && envInfo.tempHome !== envInfo.realHome,
    `${envInfo.tempHome}`)
} else {
  // 关掉隔离时不能报「已隔离」——那是在骗人。改成明确的 SKIP + 后果说明。
  console.log(`  [SKIP] 自检：DSH_HOME 隔离 — selftest.isolatedHome 关着，本套自检直接操作 ${envInfo.realHome}`)
  console.log(`         会真写 settings / scope / conflict / backups，跑完靠 finally 还原，中途被杀会留下改动。`)
}
check('apply() 注册了路由', routes.size === 22 && routes.has('/config-sync/repair-deps') && routes.has('/config-sync/session-health') && routes.has('/config-sync/session-align') && routes.has('/config-sync/auto-exit') && routes.has('/config-sync/update-guard') && routes.has('/config-sync/update') && routes.has('/config-sync/scope') && routes.has('/config-sync/extra-config') && routes.has('/config-sync/toggles') && routes.has('/config-sync/conflict') && routes.has('/config-sync/roots') && routes.has('/config-sync/feedback') && routes.has('/config-sync/cache-guard') && routes.has('/config-sync/workspace-view') && routes.has('/config-sync/workspace-storage') && routes.has('/config-sync/bundle-probe') && routes.has('/config-sync/create-repo') && routes.has('/config-sync/remote-status') && routes.has('/config-sync/cleanup-repos'), `实际 ${routes.size} 条：${[...routes.keys()].join(', ')}`)

// --- 0.4.101：planCleanup 纯函数断言（不碰网络、不碰真实配置） ---
{
  const mk = (name, created_at) => ({
    name, full_name: `you/${name}`, html_url: `https://gitee.com/you/${name}`,
    ssh_url: `git@gitee.com:you/${name}.git`, created_at,
  })
  const repos = [
    mk('config', '2026-01-01T00:00:00Z'),
    mk('config-2', '2026-01-02T00:00:00Z'),
    mk('config-3', '2026-01-03T00:00:00Z'),
    mk('config-4', '2026-01-04T00:00:00Z'),
    mk('config-5', '2026-01-05T00:00:00Z'),
    mk('dsh-mnemon', '2026-01-06T00:00:00Z'),
  ]
  const s = { repoNamePrefix: 'config', keepRepoCount: 2 }
  const namesOf = (arr) => arr.map((r) => r.name).join(',')
  const p0 = planCleanup(repos, s, '')
  check('planCleanup: 保留序号最大的 2 个', namesOf(p0.keep) === 'config-4,config-5', namesOf(p0.keep))
  check('planCleanup: 删最老 3 个', namesOf(p0.remove) === 'config,config-2,config-3', namesOf(p0.remove))
  check('planCleanup: 忽略无关仓', !p0.keep.concat(p0.remove, p0.protected).some((r) => r.name === 'dsh-mnemon'))
  check('planCleanup: 数组元素是原 repo 对象引用', p0.keep[0] === repos[3] && p0.remove[0] === repos[0])
  const p1 = planCleanup(repos, s, 'git@gitee.com:you/config-2.git')
  check('planCleanup: 活跃仓在待删区受保护', namesOf(p1.protected) === 'config-2' && !p1.remove.some((r) => r.name === 'config-2') && namesOf(p1.remove) === 'config,config-3', `${namesOf(p1.protected)} / ${namesOf(p1.remove)}`)
  check('planCleanup: keepRepoCount=0 clamp 到 1', planCleanup(repos, { repoNamePrefix: 'config', keepRepoCount: 0 }, '').keep.length === 1)
  check('planCleanup: keepRepoCount 缺省 → 2', planCleanup(repos, { repoNamePrefix: 'config' }, '').keep.length === 2)
  check('planCleanup: keepRepoCount 非法 → 2', planCleanup(repos, { repoNamePrefix: 'config', keepRepoCount: 'x' }, '').keep.length === 2)
  const tie = [mk('config', '2026-02-01T00:00:00Z'), mk('config-0', '2026-01-01T00:00:00Z')]
  check('planCleanup: 同序号按 created_at 升序', namesOf(planCleanup(tie, { repoNamePrefix: 'config', keepRepoCount: 1 }, '').remove) === 'config-0')
}

// [local] DSH 更新中抑制自动同步：update-guard 路由真置位/清除/回读（隔离 DSH_HOME，不碰真实配置）
{
  const g0 = JSON.parse((await call('/config-sync/update-guard', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('[local] update-guard GET 初始 updating=false', g0.ok === true && g0.updating === false, JSON.stringify(g0))
  const g1 = JSON.parse((await call('/config-sync/update-guard', {
    method: 'POST', headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ installing: true }),
  })).body || '{}')
  check('[local] update-guard POST installing=true 后回读 updating=true', g1.ok === true && g1.updating === true, JSON.stringify(g1))
  const g2 = JSON.parse((await call('/config-sync/update-guard', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('[local] update-guard 两次读取一致（标志落盘）', g2.updating === true, JSON.stringify(g2))
  const g3 = JSON.parse((await call('/config-sync/update-guard', {
    method: 'POST', headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ installing: false }),
  })).body || '{}')
  check('[local] update-guard POST installing=false 后回读 updating=false', g3.ok === true && g3.updating === false, JSON.stringify(g3))
  // 边界：时钟倒退/手写坏 at（未来时间）必须忽略，否则标志永久生效掐死自动同步
  // 只在隔离 home 里写真标志文件，isolatedHome=false 时绝不碰真实 ~/.dsh
  const guardFile = tempDshHome ? join(tempDshHome, 'config-sync-dsh-updating.json') : ''
  if (guardFile) {
    writeFileSync(guardFile, JSON.stringify({ installing: true, at: Date.now() + 10 * 60 * 1000 }) + '\n', 'utf8')
    const gFuture = JSON.parse((await call('/config-sync/update-guard', { headers: { host: 'localhost:3080' } })).body || '{}')
    check('[local] update-guard 未来时间戳标志被忽略（时钟倒退防护）', gFuture.updating === false, JSON.stringify(gFuture))
    writeFileSync(guardFile, JSON.stringify({ installing: true, at: Date.now() - 60 * 60 * 1000 }) + '\n', 'utf8')
    const gStale = JSON.parse((await call('/config-sync/update-guard', { headers: { host: 'localhost:3080' } })).body || '{}')
    check('[local] update-guard 过期时间戳标志被忽略（TTL）', gStale.updating === false, JSON.stringify(gStale))
    try { unlinkSync(guardFile) } catch { }
  }
}

const status = await call('/config-sync/status', { headers: { host: 'localhost:3080' } })
const body = JSON.parse(status.body || '{}')
const remoteConfigured = Boolean(body.remote && body.remote.configured === true)
check('status 返回 200', status.statusCode === 200, String(status.statusCode))
check('status.ok === true', body.ok === true, status.body.slice(0, 160))
check('含 repo / version / bundles / deps / advice',
  Boolean(body.repo && body.version && body.bundles && body.deps && Array.isArray(body.advice)))
// 仓库可能正处在「本机还没有内容」的合法状态（0.3.35 起：等拉取 / 等初始化推送）。
// 这类状态下依赖仓库内容的断言没有验证意义，明确标 SKIP，别把环境状态当成代码失败。
const repoReady = Boolean(body.repo?.exists)
if (repoReady) check('repo 探测到仓库', true)
else console.log(`  [SKIP] repo 探测到仓库 — 本机仓库还没有内容（${body.repo?.path || '?'}，mode=${body.repo?.mode || '?'}）`)
check('版本契约两个字段都读到',
  typeof body.version?.local === 'string' && typeof body.version?.contract === 'string',
  `${body.version?.local} / ${body.version?.contract}`)
// 0.4.103：version.prerelease 必为 boolean（面板据此渲染测试版徽章），缺失或类型错都应暴露。
check('version.prerelease 是 boolean（测试版徽章契约）',
  typeof body.version?.prerelease === 'boolean',
  String(body.version?.prerelease))
check('bundle 数量与解析结果都在',
  typeof body.bundles?.total === 'number' && Array.isArray(body.bundles?.unresolved))
check('依赖缺失是数组', Array.isArray(body.deps?.missing))
check('status 带回备份快照地址', Boolean(body.backup && body.backup.latest), body.backup && body.backup.latest)
check('备份快照目录在本机真实存在', Boolean(body.backup && body.backup.latest && existsSync(body.backup.latest)), body.backup && body.backup.root)
console.log('  建议：' + (body.advice || []).join(' | '))

// --- 方案A：?fast=1 分阶段渲染（快数据先返回，本机全盘扫描留给 full） ---
// 断言重点是「fast 是安全的残缺」：partial 标记必须为 true，且除 local 之外的字段要和 full 一样齐全，
// 否则前端拿快数据先渲染时会缺块或误判。
const fastStatus = await call('/config-sync/status?fast=1', { headers: { host: 'localhost:3080' } })
const fastBody = JSON.parse(fastStatus.body || '{}')
check('fast status 返回 200', fastStatus.statusCode === 200, String(fastStatus.statusCode))
check('fast status.ok === true', fastBody.ok === true, fastStatus.body.slice(0, 160))
check('fast 结果带 partial === true 标记', fastBody.partial === true, String(fastBody.partial))
check('full 结果 partial === false', body.partial === false, String(body.partial))
check('fast 仍含 repo / version / bundles / deps / advice / remote',
  Boolean(fastBody.repo && fastBody.version && fastBody.bundles && fastBody.deps && Array.isArray(fastBody.advice) && fastBody.remote))
check('fast 的 local 是安全占位（pending=0、groups 空、known 由 lastSyncAt 决定）',
  fastBody.local && fastBody.local.pending === 0 && Array.isArray(fastBody.local.groups) && fastBody.local.groups.length === 0
  && fastBody.local.known === Boolean(fastBody.local.lastSyncAt),
  JSON.stringify(fastBody.local))
check('fast 的 local 保留上次同步时间（面板据此显示真实时间）',
  typeof fastBody.local.lastSyncAt === 'string')
check('fast 与 full 的版本/仓库路径一致（快数据不是另一份状态）',
  fastBody.version.local === body.version.local && fastBody.repo.path === body.repo.path)
// 缓存隔离：fast 不得污染 full 缓存——先 fast 再 full，full 仍要带完整扫描结果。
check('fast 不写 full 缓存：随后 full 仍是完整数据',
  body.partial === false && Array.isArray(body.local.groups))



// --- 云端仓库设置：展示字段 + 保存校验（只写本机设置文件，不动 git remote） ---
check('status 带回远端地址与私钥字段',
  Boolean(body.remote && typeof body.remote.url === 'string' && typeof body.remote.sshKey === 'string' && body.remote.settingsPath),
  JSON.stringify(body.remote && { url: body.remote.url, key: body.remote.sshKey, from: body.remote.sshKeyFrom }))
check('status 说得出云端仓库是否已配置', Boolean(body.remote) && typeof body.remote.configured === 'boolean', String(body.remote && body.remote.configured))
check('status 的私钥来源可解释', Boolean(body.remote && ['settings', 'default', 'none'].includes(body.remote.sshKeyFrom)), body.remote && body.remote.sshKeyFrom)

const settingsFile = body.remote.settingsPath
const prevSettings = existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8') : null
const putSettings = (payload) => call('/config-sync/settings', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})

// 非法地址
const badUrl = await putSettings({ remoteUrl: 'ftp://x/y', sshKey: body.remote.sshKey })
check('非法远端地址被拒（400）', badUrl.statusCode === 400, String(badUrl.statusCode))

// 不存在的私钥
const badKey = await putSettings({ remoteUrl: body.remote.url, sshKey: 'C:\\nope\\no.key' })
check('不存在的私钥被拒（400）', badKey.statusCode === 400, String(badKey.statusCode))

// 合法保存：沿用当前地址，所以不会触发 git remote set-url（自检不该改用户仓库）
const okSave = await putSettings({ remoteUrl: body.remote.url, sshKey: body.remote.sshKey })
const okPayload = JSON.parse(okSave.body || '{}')
if (!remoteConfigured) {
  console.log('  [SKIP] 合法设置保存成功 — 远端地址未配置（环境状态，非代码回归）')
  console.log('  [SKIP] 保存后不回写非当前地址（gitRemoteSet=false，自检不动仓库） — 远端地址未配置')
} else {
  check('合法设置保存成功', okSave.statusCode === 200 && okPayload.ok === true, okSave.body.slice(0, 160))
  check('保存后不回写非当前地址（gitRemoteSet=false，自检不动仓库）', okPayload.gitRemoteSet === false, String(okPayload.gitRemoteSet))
}
// 「落盘」两条只在保存真的成功时才断言：远端地址未配置时 PUT 会被 400 拒（设计如此），
// 文件当然不会写——那不是回归。0.4.28 实测：把 selftest.repoAutoDetect 关掉、仓库退回
// 不存在的 D:\dsh-config 后没有 git remote，remoteUrl 为空，这里就会误报两条 [X]。
if (okSave.statusCode === 200) {
  check('保存后设置文件落盘', existsSync(settingsFile), settingsFile)
  check('设置文件含 remoteUrl 字段', existsSync(settingsFile) && readFileSync(settingsFile, 'utf8').includes('remoteUrl'))
} else {
  console.log(`  [SKIP] 保存后设置文件落盘 — 保存被拒（HTTP ${okSave.statusCode}：${(JSON.parse(okSave.body || '{}').error) || '无远端地址'}），没有可断言的落盘`)
  console.log('  [SKIP] 设置文件含 remoteUrl 字段 — 同上')
}


// 设置里留着一条已失效的路径（目录被移走）时：必须报 exists=false 且不静默回退到自动探测
{
  const dead = mkdtempSync(join(tmpdir(), 'cfg-sync-dead-'))
  const currentRaw = existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8') : null
  let prev = {}
  try { prev = currentRaw ? JSON.parse(currentRaw) : {} } catch { prev = {} }
  writeFileSync(settingsFile, JSON.stringify({ ...prev, repoPath: dead }, null, 2), 'utf8')
  const st = JSON.parse((await call('/config-sync/status', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('失效路径下 exists=false（不假装仓库在）', st.repo && st.repo.exists === false, JSON.stringify(st.repo && { path: st.repo.path, exists: st.repo.exists, source: st.repo.source }))
  check('失效路径不会被静默换成自动探测的仓库', st.repo && st.repo.source === 'settings', String(st.repo && st.repo.source))
  if (currentRaw === null) { try { unlinkSync(settingsFile) } catch { } } else writeFileSync(settingsFile, currentRaw, 'utf8')
  rmSync(dead, { recursive: true, force: true })
}

// 还原设置文件（保存动作会覆盖它，用户可能本来就有内容）
if (prevSettings === null) { try { unlinkSync(settingsFile) } catch { } }
else writeFileSync(settingsFile, prevSettings, 'utf8')

// --- 仓库路径：可配置、默认只读、非法路径要拦、没配就生成不了 ---
check('status 带回仓库路径来源', Boolean(body.repo && ['settings', 'config', 'env', 'auto', 'none'].includes(body.repo.source)), body.repo && body.repo.source)
check('status 说得出仓库是否已配置', Boolean(body.repo) && typeof body.repo.configured === 'boolean', String(body.repo && body.repo.configured))

const badRepo = await putSettings({ repoPath: 'C:\\nope\\not-a-repo' })
// 新机器上仓库还没克隆时，这个路径本来就不存在 —— 允许保存（等着首次拉取去克隆），不再当错误拦。
check('不存在的仓库路径可以保存（待克隆目标）', badRepo.statusCode === 200, String(badRepo.statusCode))

// 「像仓库的子目录」（有内容但不是仓库）必须被拒；仓库为空时那个子目录可能压根不存在，
// 不存在的路径按设计允许保存（等首次拉取去建），这时只做 SKIP，不当失败。
const notRepoDir = body.repo.path ? body.repo.path + '\\profile' : 'C:\\Windows'
const notRepo = await putSettings({ repoPath: notRepoDir })
if (existsSync(notRepoDir)) {
  check('不像仓库的目录被拒（400）', notRepo.statusCode === 400, String(notRepo.statusCode))
} else {
  console.log(`  [SKIP] 不像仓库的目录被拒 — ${notRepoDir} 不存在（非空目录才该被拒）`)
}

const okRepo = await putSettings({ repoPath: body.repo.path })
const okRepoPayload = JSON.parse(okRepo.body || '{}')
check('合法仓库路径保存成功', okRepo.statusCode === 200 && okRepoPayload.ok === true, okRepo.body.slice(0, 160))
check('保存后设置文件里出现 repoPath', existsSync(settingsFile) && readFileSync(settingsFile, 'utf8').includes('repoPath'))

// 还原设置文件（保存动作会覆盖它，用户可能本来就有内容）
if (prevSettings === null) { try { unlinkSync(settingsFile) } catch { } }
else writeFileSync(settingsFile, prevSettings, 'utf8')

// --- 同步内容勾选（scope）：默认全勾；勾选落盘到本机 config-sync-scope.json（不进仓库） ---
// 这里会真的写用户的 scope 文件，所以先备份、断言完原样还原（和上面设置文件同一套做法）。
const dshHomeDir = dirname(settingsFile)
const scopeFile = join(dshHomeDir, 'config-sync-scope.json')
const prevScope = existsSync(scopeFile) ? readFileSync(scopeFile, 'utf8') : null
const scopeGet = await call('/config-sync/scope', { headers: { host: 'localhost:3080' } })
const scopeBody = JSON.parse(scopeGet.body || '{}')
check('scope 返回 200', scopeGet.statusCode === 200, String(scopeGet.statusCode))
check('scope 列出十二组以上同步内容（含 mcp-connectors）', Array.isArray(scopeBody.groups) && scopeBody.groups.length >= 12, `${(scopeBody.groups || []).length} 组`)
check('scope 源定义含 connector-accounts 组（凭据文件存在才显示）', (() => {
  const idxSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8')
  return idxSrc.includes("id: 'connector-accounts'")
    && idxSrc.includes("titleZh: '连接器账号'")
    && idxSrc.includes('.trae-auth.cn.json')
    && idxSrc.includes('workbuddy-vault')
})(), 'index.js')
check('scope 每组都带标题 / 说明 / 明细项',
  (scopeBody.groups || []).every((g) => g && typeof g.title === 'string' && typeof g.desc === 'string' && Array.isArray(g.items)),
  (scopeBody.groups || []).map((g) => g.id).join(', '))
check('没配过时默认全勾（组与明细都参与同步）', (scopeBody.groups || []).every((g) => g.enabled === true))
check('deleteCloud 默认关闭（取消勾选不删云端副本）', scopeBody.deleteCloud === false)
check('scope 带回本机文件路径（面板要显示出来）', Boolean(scopeBody.path && scopeBody.path.endsWith('config-sync-scope.json')), scopeBody.path || '(空)')

// 挑一个「本机真实存在、且允许单独排除」的明细项来测组内排除（不能用编出来的名字：
// 服务端会把不存在的排除项清掉，否则以后勾不回来——那反而会被判失败）
const exTarget = (scopeBody.groups || [])
  .filter((g) => g.id !== 'skills')
  .map((g) => ({ group: g.id, item: (g.items || []).find((i) => i.excludable !== false) }))
  .find((x) => Boolean(x.item)) || null
const groupsPayload = { skills: { enabled: false, excluded: [] } }
if (exTarget) groupsPayload[exTarget.group] = { enabled: true, excluded: [exTarget.item.id] }
const scopePost = await call('/config-sync/scope', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ deleteCloud: true, groups: groupsPayload }),
})
const scopePostBody = JSON.parse(scopePost.body || '{}')
check('scope 保存返回 ok', scopePost.statusCode === 200 && scopePostBody.ok === true, scopePost.body.slice(0, 160))
check('scope 落盘到本机 config-sync-scope.json', existsSync(scopeFile), scopeFile)
check('落盘记住取消的组、组内排除项与 deleteCloud',
  existsSync(scopeFile) && (() => {
    try {
      const o = JSON.parse(readFileSync(scopeFile, 'utf8'))
      const okGroup = o.deleteCloud === true && o.groups?.skills?.enabled === false
      const okItem = !exTarget || (Array.isArray(o.groups?.[exTarget.group]?.excluded) && o.groups[exTarget.group].excluded.includes(exTarget.item.id))
      return okGroup && okItem
    } catch { return false }
  })(), scopeFile)
check('全勾的组不写进文件（默认就是全勾，文件只留差异）',
  existsSync(scopeFile) && !readFileSync(scopeFile, 'utf8').includes('"storages-record"'), scopeFile)
check('不存在的排除项会被清掉（免得以后看不见却一直挡着同步）',
  existsSync(scopeFile) && (() => {
    try {
      const o = JSON.parse(readFileSync(scopeFile, 'utf8'))
      const ids = []
      for (const [id, g] of Object.entries(o.groups || {})) for (const x of (g.excluded || [])) ids.push(`${id}:${x}`)
      const real = new Set()
      for (const g of (scopeBody.groups || [])) for (const i of (g.items || [])) real.add(`${g.id}:${i.id}`)
      return ids.every((x) => real.has(x))
    } catch { return false }
  })(), scopeFile)
const scopeAfter = JSON.parse((await call('/config-sync/scope', { headers: { host: 'localhost:3080' } })).body || '{}')
check('读回来的状态与保存的一致',
  (scopeAfter.groups || []).some((g) => g.id === 'skills' && g.enabled === false)
  && (!exTarget || (scopeAfter.groups || []).some((g) => g.id === exTarget.group && g.items.some((i) => i.id === exTarget.item.id && i.enabled === false))),
  (scopeAfter.groups || []).map((g) => `${g.id}:${g.enabled}`).join(', '))
if (prevScope === null) { try { unlinkSync(scopeFile) } catch { } } else writeFileSync(scopeFile, prevScope, 'utf8')

// --- 同步冲突清单：pull 被本机文件挡住时，脚本写清单、面板读清单、用户逐项选 ---
const conflictFile = join(dshHomeDir, 'sync-conflicts.json')
const prevConflict = existsSync(conflictFile) ? readFileSync(conflictFile, 'utf8') : null
// 真机上可能正躺着一份待处理的清单（那是用户的数据）：先挪开再测，finally 原样放回
if (prevConflict !== null) { try { unlinkSync(conflictFile) } catch { } }
try {
  const confEmpty = JSON.parse((await call('/config-sync/conflict', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('冲突接口：没有清单时 exists=false，不报错', confEmpty.ok === true && confEmpty.exists === false,
    `exists=${confEmpty.exists}`)

  // 备份目录：本机 / 云端两份副本分目录存，同一相对路径一一对应
  const backupRoot = join(dshHomeDir, 'backups', 'conflict-selftest-拉取冲突-Pull-conflict')
  mkdirSync(join(backupRoot, '本机-Local', 'mnemon'), { recursive: true })
  mkdirSync(join(backupRoot, '云端-Cloud', 'mnemon'), { recursive: true })
  mkdirSync(join(backupRoot, '本机-Local', '__selftest-probe__'), { recursive: true })
  mkdirSync(join(backupRoot, '云端-Cloud', '__selftest-probe__'), { recursive: true })
  writeFileSync(join(backupRoot, '本机-Local', 'mnemon', 'a.json'), 'LOCAL-COPY')
  writeFileSync(join(backupRoot, '云端-Cloud', 'mnemon', 'a.json'), 'CLOUD-COPY')
  writeFileSync(join(backupRoot, '本机-Local', '__selftest-probe__', 'probe.txt'), 'FROM-LOCAL')
  writeFileSync(join(backupRoot, '云端-Cloud', '__selftest-probe__', 'probe.txt'), 'FROM-CLOUD')
  writeFileSync(join(backupRoot, '说明-README.txt'), 'DSH 配置同步 —— 拉取冲突备份\r\n', 'utf8')
  const probeDst = join(repoArg, '__selftest-probe__', 'probe.txt')

  writeFileSync(conflictFile, JSON.stringify({
    at: '2026-11-12 20:05:00',
    repo: repoArg,
    head: 'aaaaaaa',
    remoteHead: 'bbbbbbb',
    backupDir: backupRoot,
    items: [
      { path: 'mnemon/data/a.json', kind: 'untracked', localSize: 12, remoteSize: 20, binary: false, localPreview: 'L1', remotePreview: 'R1', localSaved: true, cloudSaved: true, choice: '' },
      { path: '__selftest-probe__/probe.txt', kind: 'modified', localSize: 10, remoteSize: 10, binary: false, localPreview: 'LP', remotePreview: 'RP', localSaved: true, cloudSaved: true, choice: '' },
    ],
  }, null, 2), 'utf8')

  const confGet = JSON.parse((await call('/config-sync/conflict', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('冲突清单：GET 带回条目、两侧预览、备份目录与两份副本标记',
    confGet.ok === true && confGet.exists === true && (confGet.items || []).length === 2
    && confGet.items[0].localPreview === 'L1' && confGet.items[0].remotePreview === 'R1'
    && confGet.items[0].localSaved === true && confGet.items[0].cloudSaved === true
    && String(confGet.backupDir || '').endsWith('拉取冲突-Pull-conflict'),
    `${(confGet.items || []).length} 项`)

  const confPost = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ path: 'mnemon/data/a.json', choice: 'cloud' }] }),
  })).body || '{}')
  check('冲突清单：POST 保存选择（只覆盖传进来的项）',
    confPost.ok === true && confPost.total === 2 && confPost.chosen === 1 && confPost.pending === 1,
    `total=${confPost.total} chosen=${confPost.chosen} pending=${confPost.pending}`)
  const confOnDisk = JSON.parse(readFileSync(conflictFile, 'utf8'))
  check('冲突清单：选择落盘，未传的项保持原值',
    confOnDisk.items[0].choice === 'cloud' && confOnDisk.items[1].choice === '')

  const confUnknown = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ path: 'not/in/list.txt', choice: 'cloud' }] }),
  })).body || '{}')
  check('冲突清单：清单外的 path 被忽略（不让面板往 JSON 里塞任意路径）',
    confUnknown.ok === true && confOnDisk.items.every((it) => it.path !== 'not/in/list.txt')
    && JSON.parse(readFileSync(conflictFile, 'utf8')).items.length === 2)

  // 两份副本都能单独还原：写回的是同一相对路径，来源按 side 选
  const restoreLocal = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore', path: '__selftest-probe__/probe.txt', side: 'local' }),
  })).body || '{}')
  check('冲突清单：还原本机副本（side=local，写回工作区）',
    restoreLocal.ok === true && restoreLocal.side === 'local'
    && existsSync(probeDst) && readFileSync(probeDst, 'utf8') === 'FROM-LOCAL',
    restoreLocal.error || '')

  const restoreCloud = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore', path: '__selftest-probe__/probe.txt', side: 'cloud' }),
  })).body || '{}')
  check('冲突清单：还原云端副本（side=cloud，写回工作区）',
    restoreCloud.ok === true && restoreCloud.side === 'cloud'
    && existsSync(probeDst) && readFileSync(probeDst, 'utf8') === 'FROM-CLOUD',
    restoreCloud.error || '')

  const restoreMissing = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore', path: 'mnemon/data/a.json', side: 'cloud' }),
  })).body || '{}')
  check('冲突清单：备份里缺某一侧副本时明确报错，不假装成功',
    restoreMissing.ok === false && /云端副本/.test(String(restoreMissing.error || '')))

  const confReset = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'reset' }),
  })).body || '{}')
  check('冲突清单：放弃清单会删掉文件', confReset.ok === true && confReset.cleared === true && !existsSync(conflictFile))

  const statusConf = JSON.parse((await call('/config-sync/status', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('status 带回冲突概要（面板据此决定是否显示这张卡）',
    statusConf.conflicts && statusConf.conflicts.exists === false && typeof statusConf.conflicts.total === 'number',
    JSON.stringify(statusConf.conflicts || null))

  // 0.4.92：云端领先前置拦截写的清单（remoteAhead 段），面板要能 GET 到并渲染三种处理方式。
  // 复用同一份清单文件，写入一个带 remoteAhead 的副本，验证透传后再恢复。
  writeFileSync(conflictFile, JSON.stringify({
    at: '2026-12-18 15:00:00', repo: repoArg, head: 'aaaaaaa',
    remote: 'origin/main', remoteHead: 'bbbbbbb', backupDir: '',
    items: [],
    remoteAhead: { kind: 'remote-ahead', behind: 8, branch: 'main', remoteHead: 'bbbbbbb', at: '2026-12-18 15:00:00' },
  }, null, 2), 'utf8')
  const confBehind = JSON.parse((await call('/config-sync/conflict', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('冲突接口：云端领先清单 GET 透传 remoteAhead 段（behind/branch/kind）',
    confBehind.ok === true && confBehind.exists === true && confBehind.remoteAhead
    && confBehind.remoteAhead.kind === 'remote-ahead' && confBehind.remoteAhead.behind === 8
    && confBehind.remoteAhead.branch === 'main' && confBehind.remoteAhead.remoteHead === 'bbbbbbb',
    JSON.stringify(confBehind.remoteAhead || null))
  check('冲突接口：无分叉时 divergence=null（不与云端领先段混淆）',
    confBehind.divergence === null, JSON.stringify(confBehind.divergence))
  // resolve-behind 三策略：stop 清清单、非法 strategy 被拒（不改仓库，安全可测）。
  const behindStop = JSON.parse((await call('/config-sync/auto', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'resolve-behind', strategy: 'stop', repo: repoArg }),
  })).body || '{}')
  check('resolve-behind stop：清清单且不排队 watcher（next=null）',
    behindStop.ok === true && behindStop.strategy === 'stop' && behindStop.conflictsCleared === true
    && behindStop.next === null && !existsSync(conflictFile),
    JSON.stringify(behindStop))
  const behindBad = JSON.parse((await call('/config-sync/auto', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'resolve-behind', strategy: 'evil', repo: repoArg }),
  })).body || '{}')
  check('resolve-behind：非法 strategy 被拒（400，不执行任何 git 操作）',
    behindBad.ok === false && /strategy/.test(String(behindBad.error || '')),
    JSON.stringify(behindBad))
} finally {
  if (prevConflict === null) { try { unlinkSync(conflictFile) } catch { } } else writeFileSync(conflictFile, prevConflict, 'utf8')
  try { rmSync(join(repoArg, '__selftest-probe__'), { recursive: true, force: true }) } catch { }
  try { rmSync(backupRoot, { recursive: true, force: true }) } catch { }
}
// --- 必需组：profile 是 apply 的前置条件（缺了直接 Die），所以不许取消勾选 ---
const reqPost = await call('/config-sync/scope', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ deleteCloud: false, groups: { profile: { enabled: false, excluded: ['package.json'] } } }),
})
check('必需组不能取消：POST 关掉 profile 也不落盘',
  reqPost.statusCode === 200
  && (!existsSync(scopeFile) || !readFileSync(scopeFile, 'utf8').includes('"profile"')),
  existsSync(scopeFile) ? readFileSync(scopeFile, 'utf8').slice(0, 120) : '(文件不存在)')
const reqAfter = JSON.parse((await call('/config-sync/scope', { headers: { host: 'localhost:3080' } })).body || '{}')
const profileGroup = (reqAfter.groups || []).find((g) => g.id === 'profile') || {}
check('回读里 profile 仍是勾选、并标了 required',
  profileGroup.enabled === true && profileGroup.required === true,
  `enabled=${profileGroup.enabled} required=${profileGroup.required}`)
check('必需组含 profile/workspace/conversations 三项（拉取会落地工作区/会话）',
  ['profile', 'workspace', 'conversations'].every((id) => (reqAfter.groups || []).some((g) => g.id === id && g.required === true)))
if (prevScope === null) { try { unlinkSync(scopeFile) } catch { } } else writeFileSync(scopeFile, prevScope, 'utf8')
// D:\dsh-config，所以这里退一步做静态断言——宿主源码里确实有这道守卫，且提示指向面板。
{
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, '..', 'index.js'), 'utf8')
  check('宿主在没仓库时拒绝生成（有守卫）', src.includes('还没有配置仓库目录'), 'index.js')
  check('守卫提示指向面板「本机仓库」卡，而不是让人去改 cordis.patch.yml',
    /还没有配置仓库目录[\s\S]{0,160}本机仓库/.test(src), 'index.js')
  check('云端仓库没配时也拒绝生成推送/拉取（有守卫）', src.includes('还没有配置云端仓库地址'), 'index.js')
  check('仓库没有 origin 时会 remote add（而不是 set-url 失败）', /'remote', 'add', 'origin'/.test(src), 'index.js')
  // 同一份 selftest 会跑在两种布局里：发布仓库（<root>\tools\ + <root>\runtime\）
  // 和配置仓库里的 plugin\dsh-config-sync\tools\（<root>\sync.ps1 + <root>\tools\）。
  // 所以这里按实际文件探测，而不是写死向下几层。
  const pluginRoot = existsSync(join(here, '..', 'package.json')) ? join(here, '..') : join(here, '..', '..')
  const repoRoot = join(here, '..', '..', '..')
  const packScript = [join(pluginRoot, 'tools', 'pack-plugin.ps1'), join(repoRoot, 'tools', 'pack-plugin.ps1')].find((p) => existsSync(p)) || ''
  check('打包脚本会把 ps1 打进 runtime', Boolean(packScript), packScript || 'tools/pack-plugin.ps1')
  const syncScript = [join(pluginRoot, 'runtime', 'sync.ps1'), join(pluginRoot, 'sync.ps1'), join(repoRoot, 'runtime', 'sync.ps1')].find((p) => existsSync(p)) || ''
  check('sync.ps1 支持首次自动初始化仓库', Boolean(syncScript) && readFileSync(syncScript, 'utf8').includes('Initialize-RepoIfNeeded'), syncScript || 'sync.ps1')
  // 冲突备份要「两份副本 + 中英文说明」，面板才能对哪一份都执行还原
  const syncSrc = syncScript ? readFileSync(syncScript, 'utf8') : ''
  check('冲突备份：本机/云端两份副本分目录（目录名带中英文）',
    syncSrc.includes('本机-Local') && syncSrc.includes('云端-Cloud'), syncScript || 'sync.ps1')
  check('冲突备份：云端副本按字节落盘（cat-file blob + cmd 重定向，不过 PowerShell 转码）',
    syncSrc.includes('Save-BlobToFile') && /cat-file blob/.test(syncSrc), 'sync.ps1')
  check('冲突备份：目录名写明用途（拉取冲突 / Pull conflict）',
    syncSrc.includes('拉取冲突-Pull-conflict'), 'sync.ps1')
  check('冲突备份：附中英双语说明文件与清单快照',
    syncSrc.includes('说明-README.txt') && syncSrc.includes('清单-Conflicts.json'), 'sync.ps1')
  check('冲突备份：每项都记录两份副本是否备份成功（面板据此置灰按钮）',
    syncSrc.includes('localSaved') && syncSrc.includes('cloudSaved'), 'sync.ps1')
  // 0.4.92：云端领先前置拦截要写结构化清单（remoteAhead 段），面板才能显示三种处理方式。
  check('sync.ps1 前置拦截写 cloud-ahead 清单（remoteAhead 段 + kind=remote-ahead）',
    /remoteAhead\s*=\s*\[ordered\]@\{/.test(syncSrc) && syncSrc.includes("'remote-ahead'")
    && /Get-ConflictPath/.test(syncSrc), 'sync.ps1')
  check('sync.ps1 前置拦截提示指向面板「同步冲突」卡（不再只说加 -Force）',
    /Die[^\n]*面板「同步冲突」卡选处理方式/.test(syncSrc), 'sync.ps1')
  // 0.3.42：初始化推送的两个拦路虎（都是实测撞出来的，不能让它们再回来）
  check('初始化推送不会被自己刚写进去的内容挡住（认识同步仓库的标志文件）',
    syncSrc.includes('$isSyncRepo') && syncSrc.includes("Join-Path $RepoRoot 'dsh-sync-common.ps1'"),
    'sync.ps1 的 stray 判据又只认空目录了')
  // 重启客户端必须脱离进度窗口的控制台/作业，否则手动关窗口会把刚重启的客户端一起带走。
  const postExit = [join(pluginRoot, 'runtime', 'post-exit.ps1'), join(pluginRoot, 'post-exit.ps1'), join(repoRoot, 'post-exit.ps1')].find((p) => existsSync(p)) || ''
  const postExitSrc = postExit ? readFileSync(postExit, 'utf8') : ''
  check('重启客户端走 explorer 代启（不被进度窗口连坐）',
    postExitSrc.includes('function Start-Detached') && /explorer\.exe/.test(postExitSrc) && postExitSrc.includes('Start-Detached $exe'),
    postExit || 'post-exit.ps1')

  // 进度窗口的收尾：推送/拉取完成后窗口留着等用户自己关（不自动消失），
  // 且客户端是在这之前由 explorer 拉起来的 —— 所以点 × 关掉窗口不会把客户端带走。
  // 0.3.64 起改成「展示 6 分钟后自动关窗」：远程桌面/无焦点时 ReadKey 会一直卡住，
  // 用户要的是别让窗口永远挡在前面。所以断言改成盯 Start-Sleep 而不是 ReadKey。
  check('推送/拉取完成后进度窗口保留一段时间再自动关闭（不再卡在 ReadKey）',
    postExitSrc.includes("if ($Mode -eq 'pull' -or $Mode -eq 'push'") && /Start-Sleep -Seconds 360/.test(postExitSrc) && !postExitSrc.includes('RawUI.ReadKey'),
    postExit || 'post-exit.ps1')
  check('插件更新完成后窗口同样留着（不与同步窗口两套行为）',
    /-eq 'pull'.*?-eq 'push'.*?-eq 'update'/.test(postExitSrc) && postExitSrc.includes('插件更新已完成'),
    postExit || 'post-exit.ps1')
  check('客户端在窗口开始等待之前就已拉起（关窗口不影响它）',
    (() => {
      // 0.4.76：所有 RestartClient 调用都带 -SkipWatermark 参数，断言放宽到任意参数形态。
      const calls = [...postExitSrc.matchAll(/if \(\$Restart\) \{ RestartClient[^}]*\}/g)].map((m) => m.index)
      return calls.length >= 3 && calls.every((i) => i < postExitSrc.lastIndexOf('Finish 0'))
    })(),
    postExit || 'post-exit.ps1')

  // 执行体优先级：仓库里那份 sync.ps1 是随配置仓库同步来的副本，插件升级后可能还是旧版；
  // 旧版没有冲突清单/exit 6，会把 pull 退回「直接 git pull + 失败回滚」——
  // 真实故障：面板 18 项全选「用云端」，清单读都没读就被旧执行体覆盖回滚。
  check('执行体选择：插件 runtime 优先、仓库副本兜底',
    postExitSrc.includes('function Find-PluginScript')
      && postExitSrc.indexOf('function Find-PluginScript') < postExitSrc.indexOf("$sync = Find-PluginScript 'sync.ps1'"),
    postExit || 'post-exit.ps1')
  check('仓库 sync.ps1 只作兜底（不得排在插件前面）',
    postExitSrc.indexOf("$sync = Find-PluginScript 'sync.ps1'") > 0
      && postExitSrc.indexOf("$sync = Find-PluginScript 'sync.ps1'") < postExitSrc.indexOf('if (-not $sync -and $RepoRoot)'),
    postExit || 'post-exit.ps1')

  // 更新源自检：raw.githubusercontent.com 在部分网络下直连不通，而 Node 的 fetch 不读系统代理，
  // 超时一到就 abort（面板上那句 "This operation was aborted"）。所以内置候选必须带实时反代排在前面。
  // 不要用 jsDelivr 兜清单：它对 @main 这类分支别名缓存很久，发版后仍返回上一版清单（实测 + purge 也没立刻刷新）。
  const indexSrc = readFileSync(join(pluginRoot, 'index.js'), 'utf8')
  // 0.4.92：resolve-behind 三策略落点（stop / pull-then-push / force-push）。
  check('index.js 有 resolve-behind action 与三策略（stop/pull-then-push/force-push）',
    indexSrc.includes("action === 'resolve-behind'")
    && indexSrc.includes("'pull-then-push'") && indexSrc.includes("'force-push'")
    && indexSrc.includes("strategy !== 'stop'"), 'index.js')
  check('index.js pull-then-push 用 merge --ff-only、force-push 用 push --force',
    /'merge', '--ff-only'/.test(indexSrc) && /'push', '--force'/.test(indexSrc), 'index.js')
  check('index.js handleConflict GET 透传 remoteAhead 段',
    /remoteAhead:\s*obj\.remoteAhead\s*\?/.test(indexSrc), 'index.js')
  check('index.js resolve-behind 处理前先备份 HEAD（backupDivergenceState）',
    /resolve-behind[\s\S]{0,1600}backupDivergenceState/.test(indexSrc), 'index.js')
  check('更新清单带实时反代候选（gh-proxy 排在最前，raw 兜底）',
    indexSrc.includes('gh-proxy.com') && indexSrc.includes('ghfast.top') &&
    indexSrc.includes('UPDATE_MANIFEST_MIRRORS') && !indexSrc.includes('cdn.jsdelivr.net/gh/QcWyGm'),
    'index.js')
  check('清单按候选依次尝试并汇总失败原因', indexSrc.includes('async function fetchManifestAuto'), 'index.js')
  check('清单超时放宽到 30 秒（raw 慢链路 10 秒会假失败）',
    indexSrc.includes('UPDATE_FETCH_TIMEOUT = 30 * 1000'), 'index.js')
  // 0.3.7：更新拆成「只下载」和「退出后安装」两段。
  // 为什么：DSH 开着的时候覆盖插件目录，宿主会重新同步插件树、把「配置同步」面板卸载掉 ——
  // 用户看到的就是"更新到一半页面自己跳走，还得点回来才能按重启"。所以覆盖必须留到退出之后。
  check('宿主有「只下载」动作（prepare → update-staging，不碰插件目录）',
    indexSrc.includes("action === 'prepare'") && indexSrc.includes('async function downloadPackage') &&
    indexSrc.includes('update-staging'), 'index.js')
  check('只下载会按候选地址逐个试并校验 sha256',
    /function downloadPackage[\s\S]{0,2000}createHash\('sha256'\)/.test(indexSrc), 'index.js')
  check('宿主有「装并重启」动作（install-restart，把本地包交给退出后的脚本）',
    indexSrc.includes("action === 'install-restart'") &&
    /action === 'install-restart'[\s\S]{0,900}-UpdateTgz/.test(indexSrc), 'index.js')
  check('退出后的安装直接吃已下好的本地包（不重复下载）',
    postExitSrc.includes('Test-Path -LiteralPath $UpdateTgz -PathType Leaf'),
    postExit || 'post-exit.ps1')
  check('运行中静默安装仍保留给 CLI/兼容（界面不用它）',
    indexSrc.includes("action === 'install-live'") && indexSrc.includes('function runInstallPlugin'), 'index.js')
  check('只重启走 relaunch（不碰仓库也不装插件）',
    indexSrc.includes("mode: 'relaunch'") && postExitSrc.includes("'relaunch'"), postExit || 'post-exit.ps1')
  const installer = [join(pluginRoot, 'runtime', 'install-plugin.ps1'), join(pluginRoot, 'install-plugin.ps1')].find((p) => existsSync(p)) || ''
  const installerSrc = installer ? readFileSync(installer, 'utf8') : ''
  check('安装器存在并自报结果（RESULT: 行）', Boolean(installer) && installerSrc.includes('RESULT:'), installer || 'runtime/install-plugin.ps1')
  check('安装器覆盖前先备份、写坏能回滚',
    installerSrc.includes('function Restore-Backup') && installerSrc.includes('plugin-{0}-{1}'),
    installer || 'runtime/install-plugin.ps1')
  check('安装器按候选地址逐个下载', installerSrc.includes("-split '\\|'"), installer || 'runtime/install-plugin.ps1')
  const clientSrc = readFileSync(join(pluginRoot, 'client.js'), 'utf8')
  // 0.4.92：冲突卡识别 remoteAhead 段并显示三种处理方式按钮。
  check('client.js 冲突卡识别 state.remoteAhead 并渲染三种处理方式',
    clientSrc.includes('state.remoteAhead')
    && clientSrc.includes("resolveBehind('pull-then-push')")
    && clientSrc.includes("resolveBehind('force-push')")
    && clientSrc.includes("resolveBehind('stop')"), 'client.js')
  check('client.js resolveBehind 调 resolve-behind 并按 next 排队 pull/push',
    clientSrc.includes("action: 'resolve-behind'")
    && /r\.next === 'pull-now' \|\| r\.next === 'push-now'/.test(clientSrc), 'client.js')
  check('面板按钮走「下载更新 → 重启并安装」，不再运行中安装',
    clientSrc.includes("action: 'prepare'") && clientSrc.includes("action: 'install-restart'") &&
    !clientSrc.includes("action: 'install-live'") &&
    clientSrc.includes('重启并安装') && clientSrc.includes('Restart & install'), 'client.js')
  check('面板会展示「已下载，待安装」这一态',
    clientSrc.includes('preparedReady') && clientSrc.includes('已下载，待安装'), 'client.js')

  // 0.4.29：插件版本回退。三条硬约束，任何一条松掉都会让「降级」变成不设防的通道。
  check('版本回退从 npm packument 读版本清单（version.json 只有最新一版，market-index 没有哈希）',
    indexSrc.includes('function npmPackumentUrls') && indexSrc.includes('registry.npmmirror.com/dsh-config-sync-plugin')
    && indexSrc.includes('registry.npmjs.org/dsh-config-sync-plugin') && indexSrc.includes('async function fetchPackument'), 'index.js')
  check('版本回退只列「严格旧于当前 + 带 tarball 与 integrity」的版本',
    /function listRollbackVersions[\s\S]{0,1200}dist\.tarball[\s\S]{0,200}dist\.integrity[\s\S]{0,400}compareVersion\(version, currentVersion\) >= 0/.test(indexSrc),
    'index.js 的筛选条件被放松了')
  check('版本回退按 integrity 校验（sha512-… base64），不是「旧版就免检」',
    /wantIntegrity[\s\S]{0,600}createHash\(algo\)\.update\(buf\)\.digest\('base64'\)/.test(indexSrc), 'index.js')
  check('版本回退下载与安装分两步（rollback-prepare 只下载，rollback 才排队退出）',
    indexSrc.includes("action === 'rollback-prepare'") && indexSrc.includes("action === 'rollback'")
    && /rollback-prepare[\s\S]{0,3000}action === 'rollback'/.test(indexSrc), 'index.js')
  check('回退到当前或更高版本会被拒（回退不是升级的旁路）',
    /function pickRollbackVersion[\s\S]{0,900}compareVersion\(version, PLUGIN_VERSION\) >= 0/.test(indexSrc), 'index.js')
  check('回退包单独命名，不与「下载更新」的包互相覆盖',
    indexSrc.includes('dsh-config-sync-plugin-rollback-'), 'index.js')
  check('面板的版本回退直接展示、打开弹窗即加载清单',
    clientSrc.includes('cs-tb-rb-grid') && clientSrc.includes('if (!rbList) loadRollback()'), 'client.js')
  check('面板把「回退前先备份当前插件」写在界面上',
    clientSrc.includes('回退前整份备份当前插件'), 'client.js')

  // 0.3.8：同步内容勾选 —— 面板写 <DshHome>\config-sync-scope.json，capture/apply 读同一个文件。
  // 关键契约：默认全勾、未勾选一律跳过、deleteCloud 默认关（关着时绝不删云端副本）。
  const pickRuntime = (name) => [join(pluginRoot, 'runtime', name), join(pluginRoot, name)].find((p) => existsSync(p)) || ''
  const commonSrc = pickRuntime('dsh-sync-common.ps1') ? readFileSync(pickRuntime('dsh-sync-common.ps1'), 'utf8') : ''
  const captureSrc = pickRuntime('capture.ps1') ? readFileSync(pickRuntime('capture.ps1'), 'utf8') : ''
  const applySrc = pickRuntime('apply.ps1') ? readFileSync(pickRuntime('apply.ps1'), 'utf8') : ''
  const bundleSrc = pickRuntime('dsh-bundle.ps1') ? readFileSync(pickRuntime('dsh-bundle.ps1'), 'utf8') : ''
  // 0.4.109：包内 tools\ 为权威版本；runtime\tools 下的旧残留（如 17576B 的
  // session-log-guard.mjs，缺 frame0HasBody）会劫持首帧污染防护，必须排后。
  const pickTool = (name) => [join(pluginRoot, 'tools', name), join(pluginRoot, 'runtime', 'tools', name)].find((p) => existsSync(p)) || ''
  const helperSrc = pickTool('fix-session-cwd.mjs') ? readFileSync(pickTool('fix-session-cwd.mjs'), 'utf8') : ''
  // 执行体没跑起来时 PowerShell 只喷红字、$LASTEXITCODE 还是上一条命令残留的 0，
  // 整次同步就被当成成功（写 ok:true + 刷分水岭），本机改动静默滞留。三道锁缺一不可。
  check('调用执行体前压哨兵值，且终止错误被捕获后一律判失败',
    postExitSrc.includes('$LASTEXITCODE = -1')
      && postExitSrc.includes('$invokeOk = $false')
      && /catch \{[\s\S]{0,400}执行体调用异常/.test(postExitSrc)
      && /if \(-not \$invokeOk\)[\s\S]{0,260}\$code = 1/.test(postExitSrc),
    'post-exit.ps1')
  check('调用执行体前确认文件仍存在（安装覆盖到一半也能拦住）',
    /\$sync = Find-PluginScript 'sync\.ps1'[\s\S]{0,1200}Test-Path -LiteralPath \$sync/.test(postExitSrc),
    'post-exit.ps1')
  check('同步失败时不刷新同步分水岭（免得失败变成静默漏推）',
    postExitSrc.includes('RestartClient -SkipWatermark:$failed')
      && postExitSrc.includes('function RestartClient([switch]$SkipWatermark)')
      && /if \(-not \$SkipWatermark\)/.test(postExitSrc),
    'post-exit.ps1')
  // 0.4.76：插件更新后重启、纯重启都没有执行 capture/apply，若刷新分水岭会把本地实时日志
  // 错误登记成「已同步」，面板随即显示一致，真实待推送内容被掩盖（0.4.75 取证）。
  check('插件更新/纯重启后重启不刷新同步分水岭（本地实时日志仍需在首检中提示待推送）',
    (postExitSrc.match(/RestartClient -SkipWatermark \}/g) || []).length === 2
      && /if \(\$Mode -eq 'update'\)[\s\S]{0,20000}RestartClient -SkipWatermark \}/.test(postExitSrc)
      && /if \(\$Mode -eq 'relaunch'\)[\s\S]{0,300}RestartClient -SkipWatermark \}/.test(postExitSrc),
    'post-exit.ps1')

  const SCOPE_GROUPS = ['profile', 'prompt', 'skills', 'presets', 'storages-record', 'settings', 'mnemon', 'local-plugins', 'plugin-data', 'extra', 'workspace', 'conversations']
  check('公共脚本提供 scope 读取与判断函数',
    ['Get-SyncScope', 'Test-SyncGroupEnabled', 'Test-SyncItemEnabled', 'Test-SyncDeleteCloud', 'Skip-SyncGroup', 'Skip-SyncItem']
      .every((n) => commonSrc.includes(`function ${n}`)), 'dsh-sync-common.ps1')
  check('scope 文件不存在时按全勾处理（老机器行为不变）',
    commonSrc.includes('config-sync-scope.json') && /function Get-SyncScope[\s\S]{0,700}Test-Path/.test(commonSrc),
    'dsh-sync-common.ps1')
  check('capture 十组都按勾选判断',
    SCOPE_GROUPS.every((g) => captureSrc.includes(`Test-SyncGroupEnabled $Scope '${g}'`)),
    SCOPE_GROUPS.filter((g) => !captureSrc.includes(`Test-SyncGroupEnabled $Scope '${g}'`)).join(', ') || 'capture.ps1')
  const EXCLUDABLE = ['skills', 'presets', 'settings', 'local-plugins', 'prompt', 'storages-record', 'plugin-data', 'extra', 'workspace', 'conversations']
  check('capture 组内还能单独排除（skills / presets / settings / local-plugins / prompt / 台账 / 插件数据 / 额外路径 / 工作区 / 会话）',
    EXCLUDABLE.every((g) => captureSrc.includes(`Test-SyncItemEnabled $Scope '${g}'`)),
    EXCLUDABLE.filter((g) => !captureSrc.includes(`Test-SyncItemEnabled $Scope '${g}'`)).join(', ') || 'capture.ps1')
  check('apply 十组都按勾选跳过（未勾选的不还原）',
    SCOPE_GROUPS.every((g) => applySrc.includes(`Test-SyncGroupEnabled $Scope '${g}'`)),
    SCOPE_GROUPS.filter((g) => !applySrc.includes(`Test-SyncGroupEnabled $Scope '${g}'`)).join(', ') || 'apply.ps1')
  check('deleteCloud 默认关：关着时跳过就只是跳过，不删云端副本',
    /function Skip-SyncGroup[\s\S]{0,400}Test-SyncDeleteCloud/.test(commonSrc)
    && commonSrc.includes('if (-not (Test-SyncDeleteCloud $Scope)) { return }'), 'dsh-sync-common.ps1')
  check('apply 的 -PruneSkills 不会删掉被排除的本机 Skill',
    applySrc.includes("(Test-SyncItemEnabled $Scope 'skills' $_.Name)"), 'apply.ps1')
  check('会话按工作区过滤，且未勾选的会话不会被铺回本机',
    captureSrc.includes('$skipSessDirs') && applySrc.includes('$skipConvDirs'), 'capture/apply')

  // 0.3.51：插件数据（自动枚举）与额外路径（用户自选），规则落在 config-sync-extra.json
  check('两组 id 进了公共脚本、capture、apply 与面板',
    commonSrc.includes("'plugin-data', 'extra'")
    && captureSrc.includes("Test-SyncGroupEnabled $Scope 'plugin-data'")
    && applySrc.includes("Test-SyncGroupEnabled $Scope 'plugin-data'")
    && indexSrc.includes("id: 'plugin-data'") && indexSrc.includes("id: 'extra'"), 'all')
  check('0.4.94 排除名单以高级开关为权威源（旧 config-sync-extra.json 只留 enabled/extra）',
    commonSrc.includes('config-sync-extra.json')
    && commonSrc.includes("Get-SyncToggleList $T 'exclude.pluginDataPatterns'")
    && commonSrc.includes("Get-SyncToggleList $T 'exclude.pluginDataSkipDirs'")
    && !commonSrc.includes("if ($j.pluginData.PSObject.Properties['exclude']) { $pd.exclude = @("), 'dsh-sync-common.ps1')
  check('单文件上限卡在 GitHub 硬限 100MB（配置调大也压回来）',
    commonSrc.includes('$SyncExtraHardMaxBytes = 104857600') && commonSrc.includes('[Math]::Min($v, [int64]$SyncExtraHardMaxBytes)'), 'dsh-sync-common.ps1')
  check('插件数据按 dav 目录枚举',
    commonSrc.includes('function Get-PluginDataSlots'), 'dsh-sync-common.ps1')
  check('插件数据一级跳过默认含 backups+sessions，schema/PS/index 一致',
    /\$SyncExtraDefaultSkipDirs\s*=\s*@\(\s*'backups',\s*'sessions'\s*\)/.test(commonSrc)
    && /const EXTRA_DEFAULT_SKIP_DIRS = \[\s*'backups',\s*'sessions',?\s*\]/.test(indexSrc)
    && (() => {
      const s = JSON.parse(readFileSync(join(pluginRoot, 'toggles-schema.json'), 'utf8'))
      const c = (s.categories || []).find((x) => x.id === 'exclude')
      const t = c && (c.toggles || []).find((x) => x.id === 'exclude.pluginDataSkipDirs')
      return JSON.stringify(t && t.default) === JSON.stringify(['backups', 'sessions'])
    })(),
    'common/index/schema')
  check('插件数据默认排除名单保留历史快照目录（exclude）',
    commonSrc.includes("'snapshots', 'rewind-snapshots', '*-snapshots', 'checkpoints', 'versions', 'backups'")
    && indexSrc.includes("'snapshots', 'rewind-snapshots', '*-snapshots', 'checkpoints', 'versions', 'backups'"),
    'common/index')
  // 0.4.91：备份槽（sessions.bak-* / attachments.bak-*）不得入仓——槽名这一层 exclude 覆盖不到，
  // 必须在 Get-PluginDataSlots 枚举时挡掉；apply 还原端同步挡一道防历史脏 manifest 铺回。
  check('插件数据槽排除备份目录（sessions.bak-* 不入仓，apply 亦不还原）',
    commonSrc.includes("if ($name -like '*.bak-*' -or $name -like '*.bak') { continue }")
    && /\.bak\(\-\|\$\)\/i\.test\(name\)/.test(indexSrc)
    && applySrc.includes("[string]$slot.id -like '*.bak-*'"), 'common/index/apply')
  check('抓取写 manifest（路径占位符化，方便另一台展开）',
    captureSrc.includes("Join-Path $pdDst 'manifest.json'") && /src\s*=\s*\(ConvertTo-TokenText \$slot\.src \$pdRoots\)/.test(captureSrc), 'capture.ps1')
  check('写回先展开占位符、再逐文件合并并留底',
    /Copy-TreeInto \$slotSrc \$dst \$bk/.test(applySrc) && applySrc.includes('$miss = @(Get-MissingTokens $expanded)'), 'apply.ps1')
  check('面板有 /config-sync/extra-config 接口与规则卡',
    indexSrc.includes("const ROUTE_EXTRA_CONFIG = '/config-sync/extra-config'")
    && indexSrc.includes('async function handleExtraConfig')
    && clientSrc.includes("fetch('/config-sync/extra-config'") && clientSrc.includes('function ExtraCard'), 'index/client')
  check('凭据文件默认不进仓库：*vault* 在名单里，且抓取前按内容嗅探再拦一道',
    commonSrc.includes("'*vault*'") && indexSrc.includes("'*vault*'")
    && commonSrc.includes('function Test-SyncExtraSecret') && commonSrc.includes('$SyncExtraSecretMarkers')
    && captureSrc.includes('Get-SyncExtraSecretSkips'), 'common/index/capture')
  check('符号链接/junction 不跟进（插件目录常把外部数据链进来）',
    commonSrc.includes('[IO.FileAttributes]::ReparsePoint'), 'dsh-sync-common.ps1')
  check('0.4.01：项目级技能 .dsh/skills/ 在工作区同步里放行（其余 .dsh 仍跳过）',
    commonSrc.includes("$isProjectSkill = ($parts.Count -ge 3") && commonSrc.includes("$parts[1] -eq 'skills'")
    && commonSrc.includes('if ($isProjectSkill -and ($seg -eq \'.dsh\' -or $seg -eq \'skills\')) { continue }'), 'dsh-sync-common.ps1 项目技能例外')
  check('「插件数据与额外路径」卡先只读，点「修改」才能改、点「保存」才落盘',
    clientSrc.includes('disabled: !editing')
    && clientSrc.includes("M('只读：点右上「修改」才能改规则、加路径'")
    && /const \[editing, setEditing\] = react\.useState\(false\)[\s\S]{0,1200}setEditing\(false\)/.test(clientSrc)
    && clientSrc.includes('M(\'取消\', \'Cancel\')'), 'client.js')
  const rmIdx = clientSrc.indexOf('() => removePath')
  const rmBefore = rmIdx >= 0 ? clientSrc.slice(rmIdx - 180, rmIdx) : ''
  check('额外路径的「移除」按钮只在编辑态出现（只读时整行只剩名字和路径）',
    rmBefore.includes("editing ? h('button'") && !rmBefore.includes('disabled: !editing'), 'client.js')
  // 0.4.61（issue #6）：必需组 = 整组不可关，不再等于「组内每项都不可排除」。
  // 被排除的工作区必须继续写进 workspace-registry.json、继续合并会话归属，只跳过目录内容。
  check('必需组只锁 profile 单项；workspace/conversations 允许单项排除（条目仍保留）',
    commonSrc.includes("if ($Group -eq 'profile') { return $true }")
    && captureSrc.includes('$skipWsIds')
    && !captureSrc.includes("$entries = @($entries | Where-Object { Test-SyncItemEnabled $Scope 'workspace' $_.Id })")
    && applySrc.includes('$filesPlan = @($plan | Where-Object { Test-SyncItemEnabled $Scope \'workspace\' $_.Id })')
    && !applySrc.includes("$plan = @($plan | Where-Object { Test-SyncItemEnabled $Scope 'workspace' $_.Id })"),
    'common/capture/apply')
  check('被排除的工作区仍在登记表里（工作区条目与会话归属不丢）',
    captureSrc.includes('$skipWsIds.ContainsKey($e.Id)')
    && applySrc.includes('foreach ($e in $plan) { $mfIdSet[$e.Id] = $true }'),
    'capture/apply')
  check('宿主把 workspace/conversations 的单项排除落盘（只有 profile 连单项都锁死）',
    indexSrc.includes("const SCOPE_ITEM_LOCKED_GROUPS = ['profile']")
    && indexSrc.includes('const itemLocked = scopeItemLocked(id)')
    && !/for \(const \[id, g\] of Object\.entries\(groupsIn\)\)[\s\S]{0,300}scopeGroupRequired\(id\)\) continue/.test(indexSrc),
    'index.js')
  check('面板单项禁用看 item.excludable，不看整组 required',
    clientSrc.includes("it0.excludable === false") && clientSrc.includes('disabled: busy || !editing || i.excludable === false'),
    'client.js')

  // 0.4.61（issue #4）：tar 在 Windows 必往 stderr 写提示（"Removing leading drive letter…"），
  // $ErrorActionPreference='Stop' + `2>&1` 会把它提升成终止错误，整次 push 崩掉还留半截包。
  check('bundle 打包：tar 段临时 Continue + 失败删半截包 + 单文件占用降级（issue #4）',
    bundleSrc.includes("$ErrorActionPreference = 'Continue'")
    && bundleSrc.includes('if (Test-Path -LiteralPath $pkg) { Remove-Item -LiteralPath $pkg -Force')
    && bundleSrc.includes('Add-SyncNotice -Kind \'skipped\' -Path $it.Full')
    && bundleSrc.includes('return $null')
    && !bundleSrc.includes('& $tar -czf $pkg . 2>&1 | Out-Null'),
    'dsh-bundle.ps1')
  // 0.4.62（issue #4 二次复现）：建硬链接不读文件数据，被独占锁住的文件建链照样成功，
  // 0.4.61 的 Copy-Item 降级分支永远进不去，tar 读内容时才 Permission denied 打死整包。
  // 必须在建链之前做可读性探测；并且整组全被占用时不能打空包（空包会被 manifest 当已同步）。
  check('bundle 打包：建链前可读性探测 + 全占用跳过 + Files 只计真正入包数（issue #4 复现）',
    bundleSrc.includes('function Test-BundleFileReadable')
    && bundleSrc.includes('if (-not (Test-BundleFileReadable $it.Full))')
    && bundleSrc.indexOf('Test-BundleFileReadable $it.Full') < bundleSrc.indexOf('New-Item -ItemType HardLink -Path $dst')
    && bundleSrc.includes('if ($staged -eq 0)')
    && bundleSrc.includes('Files = [int]$staged'),
    'dsh-bundle.ps1')
  // 0.4.62（issue #4 第三处）：指纹计算也会撞同一把锁 —— Get-FileHash / ReadAllBytes 在
  // FileShare.None 下会往错误流写 "文件正由另一进程使用"，EAP=Stop 时就是终止错误。
  // 必须先探测可读性并返回固定哨兵，保证「锁住→解锁」必然改变指纹。
  check('bundle 指纹：不可读文件走哨兵值，不触发 Get-FileHash 报错（issue #4 复现）',
    bundleSrc.includes('if (-not (Test-BundleFileReadable $path)) { return \'unreadable\' }')
    && bundleSrc.indexOf("return 'unreadable'") < bundleSrc.indexOf('Get-FileHash -LiteralPath $path -Algorithm SHA256'),
    'dsh-bundle.ps1')

  // apply 的非零退出码等同于「拉取失败」，post-exit 会据此回滚；
  // 所以「没有 pnpm」这种环境差异不能让整次拉取失败 —— 只要 node_modules 在，依赖就是好的。
  check('依赖已就绪时 apply 不因缺少 pnpm 而失败退出',
    applySrc.includes("Join-Path $ProfileDir 'node_modules'")
      && applySrc.includes('$skipBecauseReady'), 'apply.ps1')
  check('node_modules 不存在时仍然明确报错（不静默放过）',
    /if \(Test-Path -LiteralPath \$nodeModules\)[\s\S]{0,300}exit 1/.test(applySrc), 'apply.ps1')

  // 登记表：同一路径撞了两台机器各自建的 ID 时，必须保留当前机器在用的 ID，
  // 否则 defaultWorkspaceId 悬空、整张表校验不过（工作区列表空、会话读不出）。
  check('登记表同路径冲突时保留本机 ID（不是仓库 ID）',
    applySrc.includes('$localIdSet')
      && applySrc.indexOf('Where-Object { $localIdSet.ContainsKey($_) }')
         < applySrc.indexOf('Where-Object { $mfIdSet.ContainsKey($_) }'),
    'apply.ps1')
  check('defaultWorkspaceId 以本机为准（原值还在表里就不动）',
    applySrc.includes('$localDefault')
      && applySrc.includes('$ids -contains $localDefault')
      && applySrc.includes("$localGlobal['defaultWorkspaceId'] = $ids[0]"),
    'apply.ps1')

  // 会话还原的前提：能展开 {{APP_ROOT}} 占位符。做不到就别铺 —— 铺了 DSH 一个都不登记，
  // 用户看到的就是「工作区还在、会话全没了」（真实事故）。
  check('node 探测覆盖常见安装位置（不只有 PATH）',
    commonSrc.includes("nodejs\\node.exe")
      && commonSrc.includes('function Get-HostNodeExe'),
    'dsh-sync-common.ps1')
  check('找不到 Node 时跳过会话还原而不是铺坏文件',
    /if \(\$cwdMap\.Count -gt 0 -or \$projMap\.Count -gt 0\) \{[\s\S]{0,400}跳过会话还原[\s\S]{0,200}return/.test(applySrc),
    'apply.ps1')
  check('会话还原用的是统一探测到的执行器（Node 或客户端 Electron）',
    applySrc.includes('$nodeRunner = Get-HostNodeRunner $AppRoot')
      && applySrc.includes('$nodeRunner.Electron')
      && commonSrc.includes('function Get-HostNodeRunner'),
    'apply.ps1')
  // 客户端 Electron 是 GUI 子系统，stdout 抓不到 —— 结果必须落文件，否则面板/日志永远报失败
  check('会话头部修正的结果写成文件（Electron 跑时 stdout 抓不到）',
    helperSrc.includes('const outPath = process.argv[3]')
      && helperSrc.includes('emit(result)')
      && applySrc.includes('$resultPath'),
    'fix-session-cwd.mjs')
  // 0.4.79：FHD 保留位判帧头；0.4.107：删除 65536 硬阈值，改为精确首帧边界解压 + header.cwd 校验
  check('会话头部修正用 FHD 保留位校验帧头（跨 Node/Electron 一致，不靠解压行为）',
    helperSrc.includes('((b[i + 4] >> 3) & 0x3) === 0'),
    'fix-session-cwd.mjs')
  check('会话头部修正删除 65536 硬阈值，改用精确首帧边界 zstd 解压与 cwd 校验',
    !helperSrc.includes('end > 65536')
      && helperSrc.includes('zstdDecompressSync(buf.subarray(0, end))')
      && helperSrc.includes('typeof boundaryHeader.cwd !== \'string\''),
    'fix-session-cwd.mjs')
  // 0.4.107：二进制字节保真 + Defender 单文件降级 + 落地门禁感知跳过台账
  check('0.4.107 capture 魔数与严格 UTF-8 门控保护无扩展名二进制',
    captureSrc.includes('function Test-TrackedBinaryMagic')
      && captureSrc.includes('function CopyTrackedBytes')
      && captureSrc.includes('CopyTrackedBytes $src $dst $label; return'),
    'capture.ps1')
  check('0.4.107 apply 展开占位符前做二进制字节级门控',
    applySrc.includes('function Expand-TokenTree')
      && applySrc.includes('if (Test-SyncBinaryBytes ([IO.File]::ReadAllBytes($safe))) { continue }')
      && commonSrc.includes('function Test-SyncBinaryBytes'),
    'apply.ps1 / dsh-sync-common.ps1')
  check('0.4.107 Defender 单文件拦截降级并纳入一致性门禁',
    bundleSrc.includes('function Test-BundleDefenderBlock')
      && bundleSrc.includes('0x800700E1 -band 0xFFFFFFFFL')
      && applySrc.includes('defender-skipped:')
      && applySrc.includes('if (-not (Test-BundleDefenderBlock $_)) { throw }'),
    'dsh-bundle.ps1 / apply.ps1')
  // --- 0.4.108：Defender 全链路降级 + 二进制字节保真 + 会话日志首帧硬不变量 ---
  const sll108 = pickTool('session-log-lib.mjs') ? readFileSync(pickTool('session-log-lib.mjs'), 'utf8') : ''
  const slg108 = pickTool('session-log-guard.mjs') ? readFileSync(pickTool('session-log-guard.mjs'), 'utf8') : ''
  const gate108 = pickTool('sync-consistency-gate.mjs') ? readFileSync(pickTool('sync-consistency-gate.mjs'), 'utf8') : ''
  const repair108 = pickTool('repair-session-frame0.mjs') ? readFileSync(pickTool('repair-session-frame0.mjs'), 'utf8') : ''
  const hashFn108 = (bundleSrc.match(/function Get-BundleNormalizedHash[\s\S]*?\r?\n\}/) || [''])[0]
  const binBranch108 = (hashFn108.match(/if \([^\r\n]*(?:binaryExts -contains|Test-SyncBinaryBytes)[^\r\n]*\)\s*\{[\s\S]*?\r?\n\s*\}/) || [''])[0]
  const copyFn108 = (commonSrc.match(/function Copy-FileSafe[\s\S]*?\r?\n\}/) || [''])[0]
  const mergeFn108 = (commonSrc.match(/function CopyMerge[\s\S]*?\r?\n\}/) || [''])[0]
  const verifyFn108 = (applySrc.match(/function Invoke-PullContentVerify[\s\S]*?\r?\n\}/) || [''])[0]
  const capDefs108 = [...captureSrc.matchAll(/function CopyTrackedTokens\([\s\S]*?\r?\n\}/g)].map((m) => m[0])
  const binExts108 = (commonSrc.match(/'compare\.binaryExts'\s*=\s*@\(([^)]*)\)/) || ['', ''])[1]
  const newBinExts108 = ['.pyd', '.msg', '.enc', '.tcl', '.pyi', '.h', '.py']
  check('0.4.108 BundleCodecVersion 标记 binary-faithful 且槽位校验 codecVersion',
    bundleSrc.includes("$script:BundleCodecVersion = '0.4.109-binary-faithful'")
    && (bundleSrc.match(/codecVersion/g) || []).length >= 3
    && /function Test-BundleSlotCaptured[\s\S]*?\r?\n\}/.test(bundleSrc)
    && /function Sync-BundleSlot[\s\S]*?\r?\n\}/.test(bundleSrc), 'dsh-bundle.ps1')
  check('0.4.108 Get-BundleNormalizedHash 二进制分支字节保真（无 UTF8 解码/CRLF 归一）',
    hashFn108.includes('Test-SyncBinaryBytes') && binBranch108.length > 0
    && !/\[Text\.Encoding\]::UTF8\.GetString|`r`n|\\r\\n/.test(binBranch108), 'dsh-bundle.ps1')
  check('0.4.108 Add-BundleApplySkip 按 Rel|Target 去重并保留 Defender HRESULT 判定',
    /function Add-BundleApplySkip[\s\S]*?\r?\n\}/.test(bundleSrc)
    && /function Add-BundleApplySkip[\s\S]*?BundleApplySkipKeys[\s\S]*?\r?\n\}/.test(bundleSrc)
    && /\$dedupeKey/.test(bundleSrc)
    && bundleSrc.includes('0x800700E1 -band 0xFFFFFFFFL')
    && bundleSrc.includes('function Test-BundleDefenderBlock'), 'dsh-bundle.ps1')
  check('0.4.108 Copy-FileSafe try/catch 接 Defender 降级并支持 -BackupRole',
    copyFn108.includes('$BackupRole') && copyFn108.includes('try {') && copyFn108.includes('catch')
    && copyFn108.includes('Test-BundleDefenderBlock') && copyFn108.includes('Add-BundleApplySkip')
    && copyFn108.includes('Get-Command'), 'dsh-sync-common.ps1')
  check('0.4.108 CopyMerge 复用 Copy-FileSafe 逐文件降级',
    mergeFn108.includes('Copy-FileSafe'), 'dsh-sync-common.ps1')
  check('0.4.108 compare.binaryExts 补齐 7 类二进制扩展名',
    newBinExts108.every((e) => binExts108.includes("'" + e + "'")), 'dsh-sync-common.ps1')
  check('0.4.108 capture 快路径要求 codecVersion/Changed 一致且两处 CopyTrackedTokens $bin 补扩展名',
    captureSrc.includes('codecVersion')
    && /Changed[\s\S]{0,400}codecVersion|codecVersion[\s\S]{0,400}Changed/.test(captureSrc)
    && capDefs108.length === 2
    && capDefs108.every((d) => d.includes('$bin') && newBinExts108.every((e) => d.includes("'" + e + "'"))),
    'capture.ps1')
  check('0.4.108 apply Defender 接驳收敛 Add-BundleApplySkip 并导出 defender-skipped.json',
    (applySrc.match(/Add-BundleApplySkip/g) || []).length >= 3
    && applySrc.includes('defender-skipped.json')
    && applySrc.includes('defender-skipped:'), 'apply.ps1')
  check('0.4.108 Invoke-PullContentVerify 抽样字节比对 + conversations 语义/抽样核对',
    verifyFn108.includes('byteSampled') && verifyFn108.includes('byteDiff')
    && /plugin-data/.test(verifyFn108) && /extra/.test(verifyFn108)
    && verifyFn108.includes('conversations'), 'apply.ps1')
  // --- 0.4.109：P0 二进制字节保真 / dead-store / guard 残留 / P1 落地后复核 ---
  const strictUtf8Owners = [['capture.ps1', captureSrc], ['dsh-sync-common.ps1', commonSrc], ['dsh-bundle.ps1', bundleSrc]]
  check('0.4.109 三份 ps1 所有 $strictUtf8 构造一律严格 UTF-8（$false, $true）',
    strictUtf8Owners.every(([, s]) => s.includes('System.Text.UTF8Encoding -ArgumentList $false, $true')
      && !s.includes('System.Text.UTF8Encoding -ArgumentList $false, $false'))
    && (captureSrc.match(/System\.Text\.UTF8Encoding -ArgumentList \$false, \$true/g) || []).length >= 9
    && (commonSrc.match(/System\.Text\.UTF8Encoding -ArgumentList \$false, \$true/g) || []).length === 2
    && (bundleSrc.match(/System\.Text\.UTF8Encoding -ArgumentList \$false, \$true/g) || []).length === 1,
    'capture.ps1 / dsh-sync-common.ps1 / dsh-bundle.ps1')
  check('0.4.109 两处 CopyTrackedTokens 的 $bin 字节保真分支在 NUL/严格 UTF-8 探测之后（无 dead store）',
    capDefs108.length === 2 && capDefs108.every((d) => {
      const byteBranch = d.indexOf('if ($bin) { CopyTrackedBytes $src $dst $label; return }')
      const nulProbe = d.indexOf('[Array]::IndexOf($bytes, [byte]0, 0, $checkLen) -ge 0')
      const utf8Catch = d.indexOf('catch [System.Text.DecoderFallbackException] { $bin = $true }')
      return byteBranch > nulProbe && byteBranch > utf8Catch && nulProbe > 0 && utf8Catch > 0
    }), 'capture.ps1')
  const newBinExts109 = ['.lib', '.emf', '.ppm']
  const bundleExts109 = (bundleSrc.match(/\$script:DshBundleDefaultBinaryExts = @\(([^)]*)\)/) || ['', ''])[1]
  check('0.4.109 二进制扩展名补齐 .lib/.emf/.ppm（capture 两处白名单 + common + bundle）',
    newBinExts109.every((e) => bundleExts109.includes("'" + e + "'"))
    && newBinExts109.every((e) => binExts108.includes("'" + e + "'"))
    && capDefs108.every((d) => newBinExts109.every((e) => d.includes("'" + e + "'")))
    && (captureSrc.match(/'\.lib', '\.emf', '\.ppm'/g) || []).length === 4,
    'capture.ps1 / dsh-sync-common.ps1 / dsh-bundle.ps1')
  check('0.4.109 BundleCodecVersion 升为 0.4.109-binary-faithful 以强制失效旧 bundle',
    bundleSrc.includes("$script:BundleCodecVersion = '0.4.109-binary-faithful'")
    && !bundleSrc.includes("$script:BundleCodecVersion = '0.4.108-binary-faithful'"), 'dsh-bundle.ps1')
  check('0.4.109 Get-SessionLogGuardPath 与 apply.ps1 优先包内权威 guard 并鉴权旧残留',
    commonSrc.includes("Join-Path $scriptRoot '..\\tools\\session-log-guard.mjs'")
    && commonSrc.includes("Contains('frame0HasBody')")
    && commonSrc.includes('Get-SessionLogGuardPath $PSScriptRoot $RepoRoot')
    && applySrc.includes("$guardMjs = Join-Path $PSScriptRoot '..\\tools\\session-log-guard.mjs'")
    && applySrc.includes('Get-SessionLogGuardPath $PSScriptRoot $RepoRoot')
    && slg108.includes('frame0HasBody'), 'dsh-sync-common.ps1 / apply.ps1')
  check('0.4.109 BundleApplyLanded 初始化/追加/清空与 Add-BundleApplySkip TargetFile 记录',
    bundleSrc.includes('$script:BundleApplyLanded = New-Object System.Collections.ArrayList')
    && /Add-BundleApplySkip\(\[string\]\$Rel, \[string\]\$Target, \[string\]\$Why, \[string\]\$TargetFile = ''\)/.test(bundleSrc)
    && bundleSrc.includes('TargetFile = $TargetFile')
    && bundleSrc.includes('Add-BundleApplySkip $rel $TargetDir ([string]$_.Exception.Message) $dst')
    && /\$n\+\+\r?\n\s*\[void\]\$script:BundleApplyLanded\.Add\(\$dst\)/.test(bundleSrc)
    && copyFn108.includes('Add-BundleApplySkip $rel ([string]$dst) $why ([string]$dst)')
    && applySrc.includes('$script:BundleApplyLanded = New-Object System.Collections.ArrayList'),
    'dsh-bundle.ps1 / dsh-sync-common.ps1 / apply.ps1')
  check('0.4.110 落地后存在性复核：PresentAtCheck/StillMissing 与 $sk 变量修复（消除 $_ 恒空）',
    applySrc.includes('function Resolve-BundleApplySkipFile($sk)')
    && applySrc.includes('Get-LongPathSafe $cand')
    && applySrc.includes('Test-Path -LiteralPath $full')
    && applySrc.includes('PresentAtCheck = $present')
    && applySrc.includes('StillMissing = (-not $present)')
    && /foreach \(\$sk in @\(\$landingRecheck \| Where-Object \{ \$_\.StillMissing \}\)\)/.test(applySrc)
    && applySrc.includes("Add-SyncNotice -Kind 'landing' -Path $skRel")
    && !applySrc.includes("'defender-skipped:' + $_.Rel"), 'apply.ps1')
  check('0.4.110 Defender 事后删除复核：defender-post-delete / post-landing-recheck / post-verify-recheck',
    applySrc.includes('foreach ($landed in @($script:BundleApplyLanded))')
    && applySrc.includes("Detected = 'post-landing-recheck'")
    && applySrc.includes("Detected = 'post-verify-recheck'")
    && applySrc.includes("'defender-post-delete:'")
    && applySrc.includes("'post-verify-recheck'")
    && applySrc.includes("if ($_.Detected -eq 'post-landing-recheck' -or $_.Detected -eq 'post-verify-recheck') { $stage = 'post-delete' }"), 'apply.ps1')
  check('0.4.110 两份产物同源且 Defender 跳过单列 defenderMissing/defenderIssues 不混入 missing',
    /\$defenderSkipped = @\(\$landingRecheck \| ForEach-Object/.test(applySrc)
    && applySrc.includes('$verifyStat.checked = [int]$verifyStat.checked + [int]$presentCnt')
    && applySrc.includes('$verifyStat.skipped = [int]$verifyStat.skipped - [int]$presentCnt')
    && applySrc.includes("$verifyStat['defenderMissing'] = [int]$stillCnt")
    && !applySrc.includes('$verifyStat.missing = [int]$verifyStat.missing + [int]$stillCnt')
    && applySrc.includes('defenderIssues     = @($defenderIssues)')
    && applySrc.includes("WriteAllText((Join-Path $DshHome 'pull-landing-check.json')")
    && applySrc.includes("WriteAllText((Join-Path $DshHome 'defender-skipped.json')")
    && applySrc.includes("WriteAllText((Join-Path $DshHome 'defender-recheck.json')")
    && applySrc.includes('lastConfirmedAt')
    && applySrc.includes('recheckCommand'), 'apply.ps1')
  // --- 0.4.111：0.4.110 隔离功能审查报告 P0–P3 修复 ---
  const syncSrc111 = readFileSync(join(hereSelf2(), '..', 'runtime', 'sync.ps1'), 'utf8')
  const restoreSrc111 = readFileSync(join(hereSelf2(), '..', 'runtime', 'restore.ps1'), 'utf8')
  check('0.4.111 P0-1 显式 AppRoot 无效默认终止，回落需 -AllowAppRootFallback',
    commonSrc.includes('function Resolve-DshAppRootPolicy')
    && syncSrc111.includes('[switch]$AllowAppRootFallback')
    && restoreSrc111.includes('[switch]$AllowAppRootFallback')
    && syncSrc111.includes('显式指定的 AppRoot 无效，为避免误改生产机客户端根已终止')
    && syncSrc111.includes('if (-not $AllowAppRootFallback)')
    && syncSrc111.includes('if ($appRootPolicy.explicitFallback)')
    && restoreSrc111.includes('if ($appRootPolicy.explicitFallback -and -not $AllowAppRootFallback)')
    && /function Test-AppRootDir[\s\S]{0,400}catch \{ return \$false \}/.test(commonSrc),
    'dsh-sync-common.ps1 / sync.ps1 / restore.ps1')
  check('0.4.111 P1-1/P1-2 -FromCommit 临时快照导出、写后校验 ArrayList 与 token 归一、退出码 3',
    restoreSrc111.includes('function Export-GitBlobToPath')
    && restoreSrc111.includes("dsh-restore-commit-' + [guid]::NewGuid().ToString('N')")
    && restoreSrc111.includes('mismatch = (New-Object System.Collections.ArrayList)')
    && restoreSrc111.includes('missing = (New-Object System.Collections.ArrayList)')
    && restoreSrc111.includes('Test-SyncTokenNormalizedEqual $src $dst $vRoots')
    && restoreSrc111.includes('仅写后校验发现')
    && restoreSrc111.includes('exit 3')
    && commonSrc.includes('function Test-SyncTokenNormalizedEqual'),
    'restore.ps1 / dsh-sync-common.ps1')
  check('0.4.111 P1-3/P2-1 capture Defender 降级与 .bundle-expand-* 残留治理',
    captureSrc.includes('Test-BundleDefenderBlock $_')
    && captureSrc.includes('$script:DefenderCaptureSkipped')
    && captureSrc.includes('个文件因 Windows Defender 拦截未入库')
    && captureSrc.includes("$blockedRels[$rel] = $true; return $false")
    && commonSrc.includes("$seg -like '.bundle-expand-*'")
    && commonSrc.includes("$seg -like '.dsh-sync-tmp-*'")
    && bundleSrc.includes('function Remove-BundleExpandResiduals')
    && bundleSrc.includes('function Add-BundleExpandResidual')
    && bundleSrc.includes("'bundle-expand-residuals.json'"),
    'capture.ps1 / dsh-sync-common.ps1 / dsh-bundle.ps1')
  check('0.4.111 P2-3/P3-3/P3-4/P3-5 Defender 排除引导、URL 脱敏、.sh LF 与外改时点差',
    applySrc.includes('function Get-DefenderExclusionPlan')
    && applySrc.includes('Add-MpPreference -ExclusionPath')
    && applySrc.includes('exclusionDirs')
    && applySrc.includes('exclusionCommand')
    && captureSrc.includes('function Remove-UrlUserInfoForRepo')
    && captureSrc.includes("if ($extSh -eq '.sh')")
    && applySrc.includes("externalModified"),
    'apply.ps1 / capture.ps1')
  // --- 0.4.109 P2：dsh-runtimes 缺 1061 文件修复（槽级白名单 / secret 收敛 / 引导复核） ---
  check('0.4.109 P2 槽级白名单仅豁免 runtime 槽，通用 *.exe/*.dll/node_modules 规则保留',
    commonSrc.includes("$SyncRuntimeWhitelistSlot = 'dsh-runtimes'")
    && commonSrc.includes('$SyncRuntimeWhitelistPatterns = @(')
    && commonSrc.includes('function Test-SyncRuntimeWhitelistHit')
    && commonSrc.includes("'*.node', '*.exe', '*.dll'")
    && commonSrc.includes("'node_modules', '.git', '.cache', '__pycache__', '.venv'")
    && /function Test-SyncExtraSkip\(\[string\]\$relName, \[long\]\$size, \$cfg, \[string\]\$slotId = '', \[bool\]\$isDir = \$false\)/.test(commonSrc)
    && commonSrc.includes('Test-SyncRuntimeWhitelistHit $relName $slotId $isDir')
    && captureSrc.includes("Get-PluginDataFiles $slot.src $ExtraCfg '' $T $slot.id")
    && commonSrc.includes('if (Test-SyncExtraSkip $rel ([long]$f.Length) $cfg $slotId) { continue }')
    && commonSrc.includes('if (Test-SyncExtraSkip $subRel 0 $cfg $slotId $true)'),
    'dsh-sync-common.ps1 / capture.ps1')
  check('0.4.110 P2 运行时白名单扩展 ** 前缀子树与 Deny 表（*.pyc/.pem/凭据不采集）',
    commonSrc.includes('$SyncRuntimeWhitelistDeny = @(')
    && commonSrc.includes("'dsh-primary-runtime\\dependencies\\python\\Lib\\**'")
    && commonSrc.includes("'dsh-primary-runtime\\dependencies\\pnpm\\dist\\**'")
    && commonSrc.includes('function Test-SyncRuntimeSegPrefix')
    && commonSrc.includes("$prefixOnly = $pat.EndsWith('\\**')"),
    'dsh-sync-common.ps1')
  check('0.4.109 P2 纯文本源码凭据嗅探收敛为高置信度 token，真实凭据 marker 仍保留',
    commonSrc.includes('$SyncExtraSecretSourceExts = @(')
    && commonSrc.includes('$SyncExtraSecretTokenPatterns = @(')
    && commonSrc.includes('api[_-]?key')
    && commonSrc.includes('authorization\\s*:\\s*bearer')
    && commonSrc.includes('$SyncExtraSecretMarkers = @(')
    && commonSrc.includes('foreach ($m in $SyncExtraSecretMarkers)')
    && commonSrc.includes("'*.pyc', '.env', '*.env'"),
    'dsh-sync-common.ps1')
  check('0.4.109 P2 bundle.hardMB 默认 94 且 apply 还原后复核运行时引导三件套',
    commonSrc.includes("'bundle.hardMB'                 = 94")
    && bundleSrc.includes("Get-BundleNum $T 'bundle.hardMB' 94")
    && /"id": "bundle\.hardMB",\s*"type": "number",\s*"default": 94/.test(readFileSync(join(hereSelf2(), '..', 'toggles-schema.json'), 'utf8'))
    && commonSrc.includes('function Test-PrimaryRuntimeBootstrap')
    && commonSrc.includes("'dependencies\\node\\bin\\node.exe'")
    && commonSrc.includes("'dependencies\\python\\python.exe'")
    && commonSrc.includes("'dependencies\\python\\python312.dll'")
    && applySrc.includes('Test-PrimaryRuntimeBootstrap $DshHome')
    && applySrc.includes('$script:PrimaryRuntimeBootstrapState')
    && applySrc.includes('Repair-PrimaryRuntimeLink $AppRoot $DshHome'),
    'dsh-sync-common.ps1 / apply.ps1 / dsh-bundle.ps1 / toggles-schema.json')
  check('0.4.108 session-log-lib 首帧单行硬不变量 frame0HasBody + 重复 seq 检测',
    sll108.includes('frame0HasBody') && /duplicate|重复\s*seq/.test(sll108), 'runtime/tools/session-log-lib.mjs')
  check('0.4.108 session-log-guard 快路径不信任污染首帧',
    slg108.includes('frame0HasBody') && (slg108.includes('readCleanHeader') || slg108.includes('frame0Lines')),
    'runtime/tools/session-log-guard.mjs')
  check('0.4.108 sync-consistency-gate 校验首帧污染',
    gate108.includes('frame0HasBody') && gate108.includes('parseBuf'),
    'runtime/tools/sync-consistency-gate.mjs')
  check('0.4.108 repair-session-frame0.mjs 提供 dry-run / --apply 幂等重建',
    repair108.includes("'dry-run'") && repair108.includes('--apply')
    && repair108.includes('repaired')
    && (repair108.includes('frame0HasBody') || repair108.includes('readCleanHeader')),
    'tools/repair-session-frame0.mjs')
  check('0.4.107 占位符文本归一对比与 issues 截断标注',
    applySrc.includes('function Test-SyncTokenNormalizedEqual')
      && applySrc.includes('issuesTruncated')
      && applySrc.includes('issuesOmitted'),
    'apply.ps1')
  check('面板有「同步内容」卡：逐组勾选 + 展开明细 + deleteCloud 开关',
    clientSrc.includes('function ScopeCard') && clientSrc.includes('callScope(')
    && clientSrc.includes('同步内容') && clientSrc.includes('Sync content')
    && clientSrc.includes('取消勾选时顺手删掉云端副本'), 'client.js')
  // 必需组（profile）三处钉死：脚本侧判断、宿主保存、面板复选框
  check('必需组在脚本侧钉死（手改 JSON 关掉也按开启处理）',
    commonSrc.includes('$SyncRequiredGroups')
    && /function Test-SyncGroupEnabled[\s\S]{0,260}Test-SyncRequiredGroup/.test(commonSrc),
    'dsh-sync-common.ps1')
  check('必需组在宿主侧钉死（保存时拒绝写入关闭状态）',
    indexSrc.includes('SCOPE_REQUIRED_GROUPS')
    && /for \(const \[id, g\] of Object\.entries\(groupsIn\)\)[\s\S]{0,300}const requiredGroup = scopeGroupRequired\(id\)/.test(indexSrc)
    && indexSrc.includes('if (!requiredGroup && g.enabled === false) entry.enabled = false'),
    'index.js')
  check('必需组在面板上不可勾掉（组复选框禁用 + 标注）',
    clientSrc.includes('g.required === true') && clientSrc.includes('必需内容'), 'client.js')
  // 只读优先：不做「勾一下就写盘」，要先点「修改」、再点「保存」
  check('面板默认只读：勾选前必须先点「修改」',
    clientSrc.includes('const [editing, setEditing]')
    && clientSrc.includes("disabled: busy || !editing")
    && clientSrc.includes("M('修改', 'Edit')")
    && /onClick: \(\) => save\(state\)/.test(clientSrc), 'client.js')
  // 展开/收起改成点整行，单独的「明细」按钮要消失
  check('取消「明细」按钮：展开收起靠点当前行',
    !clientSrc.includes("M('明细', 'Details')")
    && clientSrc.includes('onClick: canExpand')
    && clientSrc.includes("expanded ? '▾' : '▸'"), 'client.js')
  check('同步内容卡与问题反馈卡挂在页面最下面（其后不再有别的 Section）', (() => {
    // 顺序：概览 → 同步目标 → 还原备份 → 同步内容 → … → 问题反馈（自动化与插件更新已收进页头工具栏/弹窗）。
    // 0.4.25 起删掉「退出后执行」Section（生成 .cmd 脚本功能已取消，推送/拉取改为「立即」）。
    const order = ["概览", "同步目标", "还原备份", "同步内容", "问题反馈"]
      .map((k) => ({ k, at: clientSrc.indexOf(`Section(M('${k}'`) }))
    if (order.some((p) => p.at < 0)) return false
    if (!order.every((p, i) => (i === 0 ? true : p.at > order[i - 1].at))) return false
    // 问题反馈必须是最后一个 Section
    const tail = clientSrc.slice(order[order.length - 1].at + 1)
    return !/Section\(M\(/.test(tail)
  })(), 'client.js')
  check('云端不一致显示为「有更新」而不是「检查失败」（issue #7）',
    clientSrc.includes("return { kind: 'drift'") && clientSrc.includes("drift: 'var(--dsw-alias-state-warn-tertiary)'")
    && clientSrc.includes("if (kind === 'drift') return M('有更新', 'Update available')")
    && clientSrc.includes("if (auto.lastCheckAt && auto.lastCheckError)"),
    'client.js')

  // 「还原备份」卡：地址可改（留空=默认）、列出快照、点「立即还原」先出确认框再排队
  check('控件：还原备份卡有备份目录、快照列表与立即还原',
    clientSrc.includes('backupRoot') && clientSrc.includes('backup.snapshots')
    && clientSrc.includes("M('立即还原', 'Restore now')") && clientSrc.includes("M('还原备份', 'Restore backup')"), 'client.js')
  check('控件：还原先弹确认（差异预览）再排队，不是点了就动手',
    clientSrc.includes("action: 'restore-preview'") && clientSrc.includes("action: 'restore-now'")
    && clientSrc.includes('askRestore') && clientSrc.includes('doRestore')
    && clientSrc.includes('pvRemovePlugins') && clientSrc.includes('pvRemoveFiles'), 'client.js')
  check('控件：快照行显示相对时间、类型徽章与内容摘要',
    clientSrc.includes('const rel = (at)') && clientSrc.includes('kindBadge') && clientSrc.includes('snapSummary'), 'client.js')
  check('控件：三类备份各有还原入口，认不出类型的给手动还原指引（不留死路）',
    clientSrc.includes("kindOf(s) === 'plugin' ? M('回滚插件'") && clientSrc.includes("M('还原会话', 'Restore sessions')")
    && clientSrc.includes("M('手动还原', 'How to restore')") && clientSrc.includes('manualTargets'), 'client.js')

  // 0.3.25 起「还原」与「立即拉取」共用一条流水线：面板排队 → 客户端退出 → 可见进度窗口执行 → 自动重启
  const restoreScript = [join(pluginRoot, 'runtime', 'restore.ps1'), join(repoRoot, 'restore.ps1')].find((p) => existsSync(p)) || ''
  const restoreSrc = restoreScript ? readFileSync(restoreScript, 'utf8') : ''
  check('post-exit 有 restore 分支：执行体是 restore.ps1，profile 带 -RollbackToPoint、其它类型带 -SnapshotKind',
    postExitSrc.includes("if ($Mode -eq 'restore')")
    && postExitSrc.includes("Find-PluginScript 'restore.ps1'")
    && postExitSrc.includes('RollbackToPoint')
    && postExitSrc.includes("$rargs['SnapshotKind'] = $SnapshotKind"), postExit || 'post-exit.ps1')
  check('post-exit 的 restore 分支沿用同一套返回码判据（哨兵 -1 + 没跑完即失败）',
    /if \(\$Mode -eq 'restore'\)[\s\S]{0,3000}?\$LASTEXITCODE = -1/.test(postExitSrc)
    && /if \(\$Mode -eq 'restore'\)[\s\S]{0,3500}?执行体没有正常跑完/.test(postExitSrc),
    'post-exit.ps1')
  check('post-exit 的 restore 分支有专属收尾文案',
    postExitSrc.includes('完成（已还原）') && postExitSrc.includes('还原失败'), 'post-exit.ps1')
  // 0.4.78：post-exit.ps1 更新链的 sha256 校验直接用 Get-FileHash；PS 5.1 的 PSModulePath 被污染时
  // 该 cmdlet 会"消失"，必须自带兜底（common / dsh-bundle 都有，唯独 post-exit 故意不 dot-source）。
  check('post-exit 自带 Get-FileHash 兜底（PSModulePath 污染时更新链不崩）',
    postExitSrc.includes('if (-not (Get-Command Get-FileHash -ErrorAction SilentlyContinue))')
    && postExitSrc.includes('function Get-FileHash')
    && postExitSrc.includes('[System.Security.Cryptography.HashAlgorithm]::Create($Algorithm)'),
    'post-exit.ps1')
  check('restore.ps1 提供 -RollbackToPoint 时点回退',
    restoreSrc.includes('[switch]$RollbackToPoint') && restoreSrc.includes('3.5 时点回退'), 'restore.ps1')
  check('时点回退：撤走的插件只删 junction 链接（不穿进去删目标）',
    /if \(\$item\.LinkType\)[\s\S]{0,220}\[IO\.Directory\]::Delete/.test(restoreSrc.replace(/\r/g, '')), 'restore.ps1')
  check('时点回退：写 rollback-manifest.json（可再还原，不留糊涂账）',
    restoreSrc.includes('rollback-manifest.json') && restoreSrc.includes('rollback\\files'), 'restore.ps1')
  check('时点回退：相对路径基准先归一成完整路径（避免 8.3 短名算错）',
    restoreSrc.includes('(Get-Item -LiteralPath $ProfileDir -Force).FullName'), 'restore.ps1')
  check('备份列表带插件数（面板要显示 N 个插件）',
    indexSrc.includes('plugins = Object.keys(pkg?.dependencies') && indexSrc.includes('plugins: x.plugins'), 'index.js')
  check('技能市场台账的勾选项 id 用文件名，不是整个 {id,src} 对象（否则落盘成 [object Object]）',
    /items: ledger\.map\(\(f\) => \(\{ id: f\.id, label: f\.id \}\)\)/.test(indexSrc), 'index.js')
  check('restore-now 复用 spawnWatcher，并把快照目录与类型带进执行体',
    /action === 'restore-now'[\s\S]{0,1200}?spawnWatcher\(\{[\s\S]{0,240}?mode: 'restore'/.test(indexSrc)
    && indexSrc.includes("const extraArgs = ['-BackupDir', snap.dir]")
    && indexSrc.includes("extraArgs.push('-SnapshotKind', snap.kind)")
    && indexSrc.includes("extraArgs.push('-PluginDir', PLUGIN_ROOT)"), 'index.js')
  // 0.4.88 / issue #8：面板探测用 gitProbeEnv 读 sshKey，但真正干活的 sync.ps1 进程链
  // （launcher → 等待态 → 运行态 → sync.ps1 → Start-Job）此前不继承 GIT_SSH_COMMAND，
  // 于是「探测通过、推送报 ls-remote 退出码 128」。spawnWatcher 注入同一套解析结果，
  // 整条链靠环境变量继承；规则只有 gitProbeEnv 一份，面板与执行体不会两处漂移。
  check('issue#8：spawnWatcher 把 sshKey 解析出的 GIT_SSH_COMMAND 注入执行体进程链',
    /const syncEnv = gitProbeEnv\(readSettings\(dshHome\)\)/.test(indexSrc)
    && /spawn\(exe, \[[\s\S]{0,180}?env: syncEnv \}\)/.test(indexSrc), 'index.js')
  check('issue#8：GIT_SSH_COMMAND 的拼装仍以 ssh.exe 本体起头、带 -i 指向私钥（规则不漂移）',
    /env\.GIT_SSH_COMMAND = `"\$\{sshExe\}" -i "\$\{key\}" -o BatchMode=yes -o StrictHostKeyChecking=accept-new`/.test(indexSrc)
    && /if \(hasKey && coreSsh\) env\.GIT_SSH_COMMAND = coreSsh/.test(indexSrc), 'index.js')
  check('restore.ps1 支持 -SnapshotKind 三型（profile / plugin / session）',
    restoreSrc.includes("ValidateSet('profile', 'plugin', 'session')")
    && restoreSrc.includes("$SnapshotKind -eq 'plugin'")
    && restoreSrc.includes("$SnapshotKind -eq 'session'")
    && restoreSrc.includes('function Copy-Tree'), 'restore.ps1')
  check('快照分类不能只看 package.json（profile 也带 dsh 字段）',
    indexSrc.includes('function classifySnapshot') && indexSrc.includes('/^dsh-profile-/i.test(pkgName)')
    && indexSrc.includes("pkgName === PACKAGE_ID"), 'index.js')
  check('restore-preview 与 prepare 共用同一套快照校验（口径不漂移）',
    indexSrc.includes('function resolveSnapshotDir')
    && (indexSrc.match(/resolveSnapshotDir\(dshHome, body\.backupDir\)/g) || []).length >= 2, 'index.js')
  check('还原不需要仓库也能排队（只动本机快照）',
    /const isRestore = action === 'restore-now'/.test(indexSrc) && /if \(!repo && !isRestore\) throw/.test(indexSrc), 'index.js')
}



console.log('== selftest.endToEnd：真跑 capture.ps1 → apply.ps1（不再只是 grep 源码）==')
{
  const pluginRootForE2e = existsSync(join(hereSelf2(), '..', 'runtime', 'capture.ps1'))
    ? join(hereSelf2(), '..')
    : join(hereSelf2(), '..', '..')
  const e2eOn = readToggleBool('selftest.endToEnd', true)
  if (!e2eOn) {
    console.log('  [SKIP] 端到端 — selftest.endToEnd 关着（面板页头「高级开关」→ 自检）；')
    console.log('         此时本套自检只剩字符串断言，运行时行为零覆盖。')
  } else {
    runEndToEnd({ pluginRoot: pluginRootForE2e, check, log: (s) => console.log(s) })
  }
}

// == 0.4.56 会话重复检测/备份隔离：repair-session-duplicates.mjs 夹具（不碰真实 ~/.dsh）==
console.log('== selftest.sessionDup：repair 脚本检测 / 权威判定 / 备份移动 / 幂等 ==')
{
  const repairScript = join(hereSelf2(), 'repair-session-duplicates.mjs')
  if (!existsSync(repairScript)) {
    check('0.4.56 repair 脚本存在', false, repairScript)
  } else if (typeof zlib.zstdCompressSync !== 'function') {
    console.log('  [SKIP] 会话重复夹具 — 当前 Node 不支持 zstd 压缩（需 Node 22.15+），跳过运行时夹具')
  } else {
    const fxRoot = mkdtempSync(join(tmpdir(), 'cfg-sync-sessdup-'))
    const home = join(fxRoot, 'dshhome')
    const sessRoot = join(home, 'sessions')
    mkdirSync(sessRoot, { recursive: true })
    const enc = (p) => {
      let s = '--'
      for (const ch of String(p)) {
        const c = ch.codePointAt(0)
        if (c === 58) continue
        if (c === 92 || c === 47) { s += '-'; continue }
        if (c < 128) s += ch
        else s += '~' + c.toString(16).toUpperCase().padStart(4, '0')
      }
      return s + '--'
    }
    const writeSession = (segName, sidDirName, cwd) => {
      const dir = join(sessRoot, segName, sidDirName)
      mkdirSync(dir, { recursive: true })
      const header = JSON.stringify({ cwd, sessionId: sidDirName.replace(/^session-/, ''), seq: 0 }) + '\n'
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(header, 'utf8')))
    }
    const wsPath = join(fxRoot, 'ws', 'default-workspace')
    mkdirSync(wsPath, { recursive: true })
    const oldPath = 'D:\\Backup\\Documents\\deepseek-harness\\default-workspace'
    const p1 = join(fxRoot, 'orphan-a')
    const p2 = join(fxRoot, 'orphan-b')
    mkdirSync(p1, { recursive: true }); mkdirSync(p2, { recursive: true })
    const sidA = 'session-11111111-1111-1111-1111-111111111111'
    const sidB = 'session-22222222-2222-2222-2222-222222222222'
    const sidC = 'session-33333333-3333-3333-3333-333333333333'
    writeSession(enc(wsPath), sidA, wsPath)
    writeSession(enc(oldPath), sidA, oldPath)
    writeSession(enc(p1), sidB, p1)
    writeSession(enc(p2), sidB, p2)
    writeSession(enc(wsPath), sidC, wsPath)
    mkdirSync(join(home, 'storages'), { recursive: true })
    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: 'workspace', version: 2,
      global: { defaultWorkspaceId: 'ws1', workspaceIds: ['ws1'] },
      tables: { workspaces: { ws1: { id: 'ws1', title: 'default-workspace', path: wsPath, sessionIds: [sidA.replace(/^session-/, ''), sidC.replace(/^session-/, '')] } } },
    }, null, 2), 'utf8')
    const run = (args) => {
      const r = spawnSync(process.execPath, [repairScript, '--dsh-home=' + home, ...args], { encoding: 'utf8' })
      let json = null
      try { json = JSON.parse(r.stdout) } catch { /* 非 JSON 输出 */ }
      return { code: r.status, json, stderr: r.stderr }
    }
    const keyA = sidA.replace(/^session-/, '')
    const keyB = sidB.replace(/^session-/, '')
    try {
      const dry1 = run([])
      check('0.4.56 dry-run 发现重复退出码=1', dry1.code === 1, 'code=' + dry1.code + ' ' + dry1.stderr)
      check('0.4.56 dry-run 共 2 组重复', dry1.json && dry1.json.duplicateGroups === 2, JSON.stringify(dry1.json && dry1.json.summary))
      const gA = dry1.json && dry1.json.groups.find((g) => g.sid === keyA)
      const gB = dry1.json && dry1.json.groups.find((g) => g.sid === keyB)
      check('0.4.56 A 组非 ambiguous', gA && gA.ambiguous === false)
      check('0.4.56 A 权威=注册工作区 segment', gA && gA.authority && gA.authority.segment === enc(wsPath), gA && JSON.stringify(gA.authority))
      check('0.4.56 A 冗余=旧备份 segment', gA && gA.redundant.length === 1 && gA.redundant[0].segment === enc(oldPath), gA && JSON.stringify(gA.redundant))
      check('0.4.56 B 组 ambiguous（孤儿不自动判）', gB && gB.ambiguous === true)
      const plan0 = run(['--plan'])
      check('0.4.56 plan 退出码=1（重复仍在）', plan0.code === 1, 'code=' + plan0.code)
      check('0.4.56 plan 权威 map 只含 A（B ambiguous 不进）', plan0.json && plan0.json.authorityBySid && plan0.json.authorityBySid[keyA] && !plan0.json.authorityBySid[keyB], JSON.stringify(plan0.json && plan0.json.authorityBySid))
      const app1 = run(['--apply'])
      check('0.4.56 apply 退出码=0', app1.code === 0, 'code=' + app1.code + ' ' + app1.stderr)
      check('0.4.56 apply 移动 1 份', app1.json && app1.json.movedCount === 1, JSON.stringify(app1.json && app1.json.summary))
      check('0.4.56 apply moved 状态 moved', app1.json && app1.json.moved[0] && app1.json.moved[0].status === 'moved')
      const backupRoot = app1.json && app1.json.backupRoot
      check('0.4.56 备份根在 home/backups 下', backupRoot && backupRoot.startsWith(join(home, 'backups')), backupRoot)
      check('0.4.56 写 RESTORE-README', backupRoot && existsSync(join(backupRoot, 'RESTORE-README.txt')))
      check('0.4.56 旧 segment 副本已移走', !existsSync(join(sessRoot, enc(oldPath), sidA)))
      check('0.4.56 权威副本仍在', existsSync(join(sessRoot, enc(wsPath), sidA)))
      check('0.4.56 ambiguous B 两份都未动', existsSync(join(sessRoot, enc(p1), sidB)) && existsSync(join(sessRoot, enc(p2), sidB)))
      const dry2 = run([])
      check('0.4.56 apply 后 dry-run 只剩 B 组', dry2.json && dry2.json.duplicateGroups === 1 && dry2.json.groups[0].sid === keyB && dry2.json.groups[0].ambiguous === true, JSON.stringify(dry2.json && dry2.json.summary))
      const app2 = run(['--apply'])
      check('0.4.56 幂等：再次 apply 移动 0 份', app2.code === 0 && app2.json && app2.json.movedCount === 0, JSON.stringify(app2.json && app2.json.summary))
      const plan1 = run(['--plan'])
      check('0.4.56 apply 后 plan 权威 map 为空', plan1.json && Object.keys(plan1.json.authorityBySid || {}).length === 0, JSON.stringify(plan1.json && plan1.json.authorityBySid))
    } finally {
      rmSync(fxRoot, { recursive: true, force: true })
    }
  }
}

// == 0.4.57 mnemon 台账 JSON 防护：源码契约 + repair-mnemon-ledger 运行时夹具（不碰真实 ~/.dsh）==
console.log('== selftest.mnemonGuard：坏 JSON 不扩散 / repair 备份恢复 / 开关契约 ==')
{
  const toolsDir = hereSelf2()
  const rootDir = join(toolsDir, '..')
  const readSrc = (rel) => readFileSync(join(rootDir, rel), 'utf8')
  // --- 源码契约：capture/apply/common/schema 必须接上防护与回传通道 ---
  const commonSrc = readSrc('runtime/dsh-sync-common.ps1')
  const capSrc = readSrc('runtime/capture.ps1')
  const applySrc = readSrc('runtime/apply.ps1')
  const schemaSrc = readSrc('toggles-schema.json')
  check('0.4.57 common 提供 Test-JsonFileParseable', commonSrc.includes('function Test-JsonFileParseable'))
  check('0.4.57 common 摘要含 invalid-json 计数', commonSrc.includes('invalid-json'))
  check('0.4.57 capture 采集前校验 mnemon JSON', capSrc.includes('mnemon.validateJson') && capSrc.includes('Test-JsonFileParseable'))
  check('0.4.57 capture 回传 autoHide 隐藏清单', capSrc.includes('sessions.autoHideCapture'))
  check('0.4.57 capture 校验 workspace-archives JSON', capSrc.includes('workspace-archives.json') && capSrc.includes('Test-JsonFileParseable'))
  check('0.4.57 apply 还原前校验 mnemon JSON', applySrc.includes('mnemon.validateJson') && applySrc.includes('Test-JsonFileParseable'))
  check('0.4.57 apply 支持 smArchiveAlign 归档对齐', applySrc.includes('sessions.smArchiveAlign') && applySrc.includes('workspace-archives.v1.json'))
  check('0.4.57 apply 校验 workspace-archives JSON', applySrc.includes('workspace-archives.json') && applySrc.includes('Test-JsonFileParseable'))
  let schema = null
  try { schema = JSON.parse(schemaSrc) } catch (e) { check('0.4.57 toggles-schema.json 合法', false, e.message) }
  if (schema) {
    const findToggle = (node, id) => {
      if (!node || typeof node !== 'object') return null
      if (node.id === id) return node
      for (const k of Object.keys(node)) { const r = findToggle(node[k], id); if (r) return r }
      return null
    }
    const tMn = findToggle(schema, 'mnemon.validateJson')
    const tAh = findToggle(schema, 'sessions.autoHideCapture')
    const tSm = findToggle(schema, 'sessions.smArchiveAlign')
    check('0.4.57 schema mnemon.validateJson 默认开', !!tMn && tMn.default === true, tMn && String(tMn.default))
    check('0.4.57 schema sessions.autoHideCapture 默认开', !!tAh && tAh.default === true, tAh && String(tAh.default))
    check('0.4.57 schema sessions.smArchiveAlign 默认关', !!tSm && tSm.default === false, tSm && String(tSm.default))
    // 0.4.62：清史开关契约——schema 默认开且跨机同步；common 默认值表 $true；sync.ps1 失败分支接入
    const tCl = findToggle(schema, 'safety.cleanupGitHistoryOnPushFailure')
    check('0.4.62 schema 含清史开关且默认开', !!tCl && tCl.default === true, tCl && String(tCl.default))
    check('0.4.62 清史开关 sync=true（随同步到另一台机器）', !!tCl && tCl.sync === true, tCl && String(tCl.sync))
    check('0.4.62 common 默认值表含清史开关且默认开', /'safety\.cleanupGitHistoryOnPushFailure'\s*=\s*\$true/.test(commonSrc))
    const sync62 = readSrc('runtime/sync.ps1')
    check('0.4.62 sync.ps1 含清史函数与开关判据', sync62.includes('Invoke-GitHistoryCleanup') && sync62.includes("Test-SyncToggle $T 'safety.cleanupGitHistoryOnPushFailure'"))
    check('0.4.62 清史仅在推送失败分支触发', sync62.includes('$cleanupWorthTrying') && sync62.indexOf('$cleanupWorthTrying') > sync62.indexOf('if ($pushCode -ne 0)'))
  }

  // --- 运行时夹具：repair-mnemon-ledger.mjs 临时目录 dry-run / apply / restore ---
  const repairScript = join(toolsDir, 'repair-mnemon-ledger.mjs')
  if (!existsSync(repairScript)) {
    check('0.4.57 repair-mnemon-ledger.mjs 存在', false, repairScript)
  } else {
    const fxRoot = mkdtempSync(join(tmpdir(), 'cfg-sync-mnemon-'))
    const mnDir = join(fxRoot, 'mnemon', 'skills')
    mkdirSync(mnDir, { recursive: true })
    const BAD = '{"a": 1 "b": 2}' // 稳定触发 Expected ',' or '}'，带 position/line/column
    const GOOD = JSON.stringify({ version: 1, items: [] })
    const ledgerPath = join(mnDir, 'ledger.json')
    const evalsPath = join(mnDir, 'evals.json')
    const run = (args) => {
      const r = spawnSync(process.execPath, [repairScript, ...args], { encoding: 'utf8' })
      let json = null
      try { json = JSON.parse(r.stdout) } catch { /* 非 JSON 输出 */ }
      return { code: r.status, json, stderr: r.stderr }
    }
    const writeBad = () => writeFileSync(ledgerPath, BAD, 'utf8')
    try {
      // A. dry-run：坏文件退出 1、报告 bad 与行列、合法 evals 不动、原件保留
      writeBad()
      writeFileSync(evalsPath, GOOD, 'utf8')
      const dry = run(['--mnemon-dir=' + mnDir, '--dsh-home=' + join(fxRoot, 'homeA')])
      check('0.4.57 dry-run 坏台账退出码=1', dry.code === 1, 'code=' + dry.code + ' ' + dry.stderr)
      check('0.4.57 dry-run badCount=1', dry.json && dry.json.badCount === 1, JSON.stringify(dry.json && dry.json.badCount))
      const dryLedger = dry.json && dry.json.items.find((i) => i.rel === 'skills/ledger.json')
      check('0.4.57 dry-run ledger status=bad 且有行列', !!dryLedger && dryLedger.status === 'bad' && dryLedger.line >= 1 && dryLedger.column >= 1, JSON.stringify(dryLedger))
      const dryEvals = dry.json && dry.json.items.find((i) => i.rel === 'skills/evals.json')
      check('0.4.57 dry-run 合法 evals status=valid', !!dryEvals && dryEvals.status === 'valid')
      check('0.4.57 dry-run 不写原文件（坏台账仍在）', existsSync(ledgerPath))

      // B. apply（无 restore）：坏文件备份移走、退出 0、evals 保留
      const app = run(['--apply', '--mnemon-dir=' + mnDir, '--dsh-home=' + join(fxRoot, 'homeB')])
      check('0.4.57 apply 备份退出码=0', app.code === 0, 'code=' + app.code + ' ' + app.stderr)
      const appLedger = app.json && app.json.items.find((i) => i.rel === 'skills/ledger.json')
      check('0.4.57 apply ledger status=backed-up', !!appLedger && appLedger.status === 'backed-up', JSON.stringify(appLedger))
      check('0.4.57 apply 备份副本存在', !!appLedger && appLedger.backup && existsSync(appLedger.backup), appLedger && appLedger.backup)
      check('0.4.57 apply 后原坏台账已移走', !existsSync(ledgerPath))
      check('0.4.57 apply 合法 evals 未动', existsSync(evalsPath) && readFileSync(evalsPath, 'utf8') === GOOD)

      // C. apply --restore-last-valid 但无 git/backups：隔离（删除原件 + 保留坏副本）
      writeBad()
      const quar = run(['--apply', '--restore-last-valid', '--mnemon-dir=' + mnDir, '--dsh-home=' + join(fxRoot, 'homeC')])
      check('0.4.57 restore 无合法版退出码=0', quar.code === 0, 'code=' + quar.code + ' ' + quar.stderr)
      const qLedger = quar.json && quar.json.items.find((i) => i.rel === 'skills/ledger.json')
      check('0.4.57 无合法版 status=quarantined', !!qLedger && qLedger.status === 'quarantined', JSON.stringify(qLedger))
      check('0.4.57 隔离后原文件删除（mnemon 懒重建）', !existsSync(ledgerPath))
      check('0.4.57 隔离保留坏文件副本', !!qLedger && qLedger.backup && existsSync(qLedger.backup), qLedger && qLedger.backup)

      // D. git 历史有最后合法版：restore 成功写回且 JSON 合法
      const gitVer = spawnSync('git', ['--version'], { encoding: 'utf8' })
      if (gitVer.status !== 0) {
        console.log('  [SKIP] 0.4.57 git 恢复夹具 — 本机无 git，跳过 run D')
      } else {
        const repoD = join(fxRoot, 'repoD')
        mkdirSync(join(repoD, 'mnemon', 'skills'), { recursive: true })
        spawnSync('git', ['init'], { cwd: repoD, stdio: 'ignore' })
        spawnSync('git', ['config', 'user.email', 't@example.com'], { cwd: repoD, stdio: 'ignore' })
        spawnSync('git', ['config', 'user.name', 't'], { cwd: repoD, stdio: 'ignore' })
        writeFileSync(join(repoD, 'mnemon', 'skills', 'ledger.json'), JSON.stringify({ v: 1, good: true }), 'utf8')
        spawnSync('git', ['add', '.'], { cwd: repoD, stdio: 'ignore' })
        spawnSync('git', ['commit', '-m', 'init'], { cwd: repoD, stdio: 'ignore' })
        writeBad()
        const rest = run(['--apply', '--restore-last-valid', '--repo=' + repoD, '--mnemon-dir=' + mnDir, '--dsh-home=' + join(fxRoot, 'homeD')])
        check('0.4.57 git restore 退出码=0', rest.code === 0, 'code=' + rest.code + ' ' + rest.stderr)
        const rLedger = rest.json && rest.json.items.find((i) => i.rel === 'skills/ledger.json')
        check('0.4.57 git restore status=restored', !!rLedger && rLedger.status === 'restored', JSON.stringify(rLedger))
        check('0.4.57 restore 来源为 git', !!rLedger && /^git:/.test(rLedger.restoredFrom || ''), rLedger && rLedger.restoredFrom)
        let restoredOk = false
        try { restoredOk = JSON.parse(readFileSync(ledgerPath, 'utf8')).good === true } catch { restoredOk = false }
        check('0.4.57 写回台账 JSON 合法且内容正确', restoredOk)
      }
    } finally {
      rmSync(fxRoot, { recursive: true, force: true })
    }
  }
}

// == 0.4.58 跨机进化建议降级：源码契约 + adapt-mnemon-evolution.mjs 运行时夹具（不碰真实 ~/.dsh）==
console.log('== selftest.mnemonCrossMachine：跨机 project-dsh 悬空建议自动降级 / 备份 / 幂等 / 开关契约 ==')
{
  const toolsDir = hereSelf2()
  const rootDir = join(toolsDir, '..')
  const readSrc = (rel) => readFileSync(join(rootDir, rel), 'utf8')
  const commonSrc = readSrc('runtime/dsh-sync-common.ps1')
  const applySrc = readSrc('runtime/apply.ps1')
  const schemaSrc = readSrc('toggles-schema.json')
  const countId = (src, id) => (src.match(new RegExp(id.replace(/\./g, '\\.'), 'g')) || []).length

  // --- 源码契约：apply 接入、common 默认值表+跨机白名单、schema 条目 ---
  check('0.4.58 apply 接入跨机进化降级开关与脚本', applySrc.includes('mnemon.crossMachineEvolution') && applySrc.includes('adapt-mnemon-evolution.mjs'))
  check('0.4.58 common 默认值表+白名单含 mnemon.crossMachineEvolution', countId(commonSrc, 'mnemon.crossMachineEvolution') >= 2)
  check('0.4.58 common 补齐 mnemon.validateJson 默认值/白名单（0.4.57 漂移回归）', countId(commonSrc, 'mnemon.validateJson') >= 2)
  check('0.4.58 common 补齐 sessions.autoHideCapture 默认值/白名单（0.4.57 漂移回归）', countId(commonSrc, 'sessions.autoHideCapture') >= 2)
  check('0.4.58 common 补齐 sessions.smArchiveAlign 默认值/白名单（0.4.57 漂移回归）', countId(commonSrc, 'sessions.smArchiveAlign') >= 2)
  let schema58 = null
  try { schema58 = JSON.parse(schemaSrc) } catch (e) { check('0.4.58 toggles-schema.json 合法', false, e.message) }
  if (schema58) {
    const findToggle = (node, id) => {
      if (!node || typeof node !== 'object') return null
      if (node.id === id) return node
      for (const k of Object.keys(node)) { const r = findToggle(node[k], id); if (r) return r }
      return null
    }
    const t = findToggle(schema58, 'mnemon.crossMachineEvolution')
    check('0.4.58 schema 含 mnemon.crossMachineEvolution', !!t)
    check('0.4.58 新开关默认开且跨机同步', !!t && t.default === true && t.sync === true, t && JSON.stringify({ d: t.default, s: t.sync }))
    check('0.4.58 新开关 wired 到 apply 与 adapt 脚本', !!t && Array.isArray(t.wired) && t.wired.includes('runtime/apply.ps1') && t.wired.includes('tools/adapt-mnemon-evolution.mjs'), t && JSON.stringify(t.wired))
  }
  const adaptScript = join(toolsDir, 'adapt-mnemon-evolution.mjs')
  check('0.4.58 adapt-mnemon-evolution.mjs 存在', existsSync(adaptScript))

  // --- 运行时夹具：临时目录 dry-run / apply / 幂等 / 坏 JSON / include-user / --out ---
  if (existsSync(adaptScript)) {
    const fxRoot = mkdtempSync(join(tmpdir(), 'cfg-sync-mnemon-xm-'))
    const run = (args) => {
      const r = spawnSync(process.execPath, [adaptScript, ...args], { encoding: 'utf8' })
      let json = null
      try { json = JSON.parse(r.stdout) } catch { /* 非 JSON 输出 */ }
      return { code: r.status, json, stderr: r.stderr }
    }
    const ledgerPath = join(fxRoot, 'skills', 'ledger.json')
    mkdirSync(join(fxRoot, 'skills'), { recursive: true })
    mkdirSync(join(fxRoot, 'present'), { recursive: true })
    writeFileSync(join(fxRoot, 'present', 'SKILL.md'), '# present skill', 'utf8')
    const mkLedger = () => ({
      version: 1,
      suggestions: [
        { id: 's1', skillName: 'release', skillKey: 'project-dsh:release', action: 'update', status: 'pending', origin: { path: join(fxRoot, 'missing-source', 'SKILL.md'), workspace: join(fxRoot, 'missing-source') } },
        { id: 's2', skillName: 'present', skillKey: 'project-dsh:present', action: 'update', status: 'pending', origin: { path: join(fxRoot, 'present', 'SKILL.md'), workspace: join(fxRoot, 'present') } },
        { id: 's3', skillName: 'userctx', skillKey: 'user-dsh:userctx', action: 'update', status: 'pending', origin: { path: join(fxRoot, 'missing-user', 'SKILL.md') } },
        { id: 's4', skillName: 'newskill', skillKey: 'project-dsh:newskill', action: 'create', status: 'pending' },
        { id: 's5', skillName: 'adopted', skillKey: 'project-dsh:adopted', action: 'update', status: 'adopted', origin: { path: join(fxRoot, 'missing-adopted', 'SKILL.md') } }
      ],
      drafts: [
        { id: 'd1', suggestionId: 's1', status: 'ready' },
        { id: 'd2', suggestionId: 's1', status: 'adopted' },
        { id: 'd3', suggestionId: 's2', status: 'ready' },
        { id: 'd4', suggestionId: 's3', status: 'ready' }
      ]
    })
    const writeLedger = (obj) => writeFileSync(ledgerPath, JSON.stringify(obj, null, 2), 'utf8')
    const readLedger = () => JSON.parse(readFileSync(ledgerPath, 'utf8'))
    const findS = (L, id) => L.suggestions.find((x) => x.id === id)
    const findD = (L, id) => L.drafts.find((x) => x.id === id)
    try {
      writeLedger(mkLedger())

      // A. dry-run：只报告 s1，不写、不备份、原件不变
      const dry = run(['--ledger=' + ledgerPath, '--backup-dir=' + join(fxRoot, 'bakDry'), '--dry-run'])
      check('0.4.58 dry-run 退出码=0', dry.code === 0, 'code=' + dry.code + ' ' + dry.stderr)
      check('0.4.58 dry-run 仅命中悬空 project 建议 s1', dry.json && dry.json.adaptedCount === 1 && dry.json.adapted[0].id === 's1', JSON.stringify(dry.json && dry.json.adapted))
      check('0.4.58 dry-run 报告将丢弃 d1', dry.json && dry.json.draftDiscardedCount === 1 && dry.json.adapted[0].discardedDraftIds.includes('d1'))
      check('0.4.58 dry-run 不产生备份', dry.json && dry.json.backup === null)
      const dryL = readLedger()
      check('0.4.58 dry-run 不改写台账（s1 仍 pending、d1 仍 ready）', findS(dryL, 's1').status === 'pending' && findD(dryL, 'd1').status === 'ready')

      // B. apply：s1 dismissed + d1 discarded，备份为原始台账，其余不误伤
      const bakApp = join(fxRoot, 'bakApp')
      const app = run(['--ledger=' + ledgerPath, '--backup-dir=' + bakApp])
      check('0.4.58 apply 退出码=0', app.code === 0, 'code=' + app.code + ' ' + app.stderr)
      check('0.4.58 apply adaptedCount=1', app.json && app.json.adaptedCount === 1, JSON.stringify(app.json && app.json.adaptedCount))
      const bakLedger = join(bakApp, 'skills', 'ledger.json')
      check('0.4.58 apply 备份文件存在', existsSync(bakLedger))
      if (existsSync(bakLedger)) {
        const bakL = JSON.parse(readFileSync(bakLedger, 'utf8'))
        check('0.4.58 备份是改写前原始台账（s1 仍 pending）', findS(bakL, 's1').status === 'pending')
      }
      const L1 = readLedger()
      check('0.4.58 apply 后 s1=dismissed 且带 crossMachineAdapted 标记', findS(L1, 's1').status === 'dismissed' && !!findS(L1, 's1').crossMachineAdapted && findS(L1, 's1').crossMachineAdapted.reason === 'origin-path-missing')
      check('0.4.58 apply 后关联 ready 草案 d1=discarded', findD(L1, 'd1').status === 'discarded')
      check('0.4.58 apply 后非 ready 草案 d2 不动', findD(L1, 'd2').status === 'adopted')
      check('0.4.58 apply 后存在源文件的 s2 不动', findS(L1, 's2').status === 'pending')
      check('0.4.58 apply 后 s2 关联草案 d3 不动', findD(L1, 'd3').status === 'ready')
      check('0.4.58 apply 后 user-dsh s3 默认不动', findS(L1, 's3').status === 'pending')
      check('0.4.58 apply 后 s3 关联草案 d4 不动', findD(L1, 'd4').status === 'ready')
      check('0.4.58 apply 后 create 建议 s4 不动', findS(L1, 's4').status === 'pending')
      check('0.4.58 apply 后已采纳 s5 不动', findS(L1, 's5').status === 'adopted')

      // C. 幂等：再次 apply 0 条、不新增备份
      const app2 = run(['--ledger=' + ledgerPath, '--backup-dir=' + join(fxRoot, 'bakApp2')])
      check('0.4.58 幂等再次 apply adaptedCount=0', app2.code === 0 && app2.json && app2.json.adaptedCount === 0, JSON.stringify(app2.json && app2.json.adaptedCount))
      check('0.4.58 幂等不产生新备份', app2.json && app2.json.backup === null)

      // D. 坏 JSON 退出 2 且 ok=false
      const badLedger = join(fxRoot, 'bad', 'ledger.json')
      mkdirSync(join(fxRoot, 'bad'), { recursive: true })
      writeFileSync(badLedger, '{broken json', 'utf8')
      const bad = run(['--ledger=' + badLedger, '--backup-dir=' + join(fxRoot, 'bakBad')])
      check('0.4.58 坏 JSON 退出码=2', bad.code === 2, 'code=' + bad.code)
      check('0.4.58 坏 JSON 返回 ok=false', bad.json && bad.json.ok === false && /JSON/.test(bad.json.error || ''), JSON.stringify(bad.json))

      // E. 缺参数退出 2
      const noArg = run([])
      check('0.4.58 缺 --ledger/--mnemon-dir 退出码=2', noArg.code === 2 && noArg.json && noArg.json.ok === false, 'code=' + noArg.code)

      // F. --include-user：默认不处理 user-dsh，显式开启后降级
      const userLedger = join(fxRoot, 'user-ledger.json')
      writeFileSync(userLedger, JSON.stringify({
        version: 1,
        suggestions: [{ id: 's3', skillName: 'userctx', skillKey: 'user-dsh:userctx', action: 'update', status: 'pending', origin: { path: join(fxRoot, 'missing-user', 'SKILL.md') } }],
        drafts: []
      }, null, 2), 'utf8')
      const uDry = run(['--ledger=' + userLedger, '--dry-run'])
      check('0.4.58 默认不处理 user-dsh（adaptedCount=0）', uDry.code === 0 && uDry.json && uDry.json.adaptedCount === 0, JSON.stringify(uDry.json && uDry.json.adaptedCount))
      const uApp = run(['--ledger=' + userLedger, '--include-user', '--backup-dir=' + join(fxRoot, 'bakUser')])
      check('0.4.58 --include-user 降级 user-dsh 悬空建议', uApp.code === 0 && uApp.json && uApp.json.adaptedCount === 1 && uApp.json.adapted[0].id === 's3', JSON.stringify(uApp.json && uApp.json.adapted))

      // G. --out 结果文件通道（apply.ps1 依赖落文件读取，规避 Electron stdout 抓取）
      const outFile = join(fxRoot, 'out.json')
      const outRun = run(['--ledger=' + ledgerPath, '--dry-run', '--out=' + outFile])
      check('0.4.58 --out 退出码=0 且结果文件存在', outRun.code === 0 && existsSync(outFile))
      if (existsSync(outFile)) {
        const outJson = JSON.parse(readFileSync(outFile, 'utf8'))
        check('0.4.58 --out 文件内容 ok=true 且含 adaptedCount', outJson.ok === true && typeof outJson.adaptedCount === 'number')
      }
    } finally {
      rmSync(fxRoot, { recursive: true, force: true })
    }
  }
}

// == 镜像文件也走内容基线指纹豁免（治本第二步）==
// 回归：index.js localPending 第 2195 行曾写成 `if (!twin && baselineValid && fp && ...)`，
// 镜像文件（有 twin）被 !twin 挡在基线指纹豁免之外，只能靠 mirrorText 比对，
// 占位符归一不完整或仓库副本较旧时会误报 pending。修复后应去掉 !twin 限制。
console.log('== selftest.mirrorFingerprintExempt：镜像文件也走内容基线指纹豁免 ==')
{
  const idxSrc = readFileSync(join(hereSelf2(), '..', 'index.js'), 'utf8')
  check('localPending 基线指纹豁免不再被 !twin 限定',
    idxSrc.includes('if (baselineValid && fp && contentBaseline.files[key] === fp && !baselinePendingKeys.has(key)) continue')
    && !idxSrc.includes('if (!twin && baselineValid && fp && contentBaseline.files[key] === fp'),
    'index.js')
  check('豁免注释说明镜像文件也适用', /mtime[\s\S]{0,300}无论是否镜像文件[\s\S]{0,300}指纹一致[\s\S]{0,300}不计 pending/.test(idxSrc), 'index.js')
  check('镜像文件 mirrorText 快速豁免保持为第一道', idxSrc.includes('if (mirrorText(cur, ctx.appRoot) === mirrorText(twin, ctx.appRoot)) continue'), 'index.js')
}

// == 0.4.59-badge-fix A+B：推送后无新沟通不提示（时序对齐 + 会话语义指纹）==
console.log('== selftest.badgeFixAB：capturedAt 时序对齐 + 会话语义指纹 ==')
{
  const idxSrc = readFileSync(join(hereSelf2(), '..', 'index.js'), 'utf8')
  const psSrc = readFileSync(join(hereSelf2(), '..', 'runtime', 'sync.ps1'), 'utf8')

  // --- A1：函数签名与 since 取值 ---
  check('A1 localPending 第 5 参 capturedAt 已加入签名',
    idxSrc.includes('function localPending(dshHome, lastSyncAt, profileName, ctx = {}, capturedAt = null)'), 'index.js')
  check('A1 since 优先用 capturedAt 并回落 lastSyncAt',
    idxSrc.includes('const since = capturedAt ? Date.parse(capturedAt) : (lastSyncAt ? Date.parse(lastSyncAt) : NaN)'), 'index.js')
  check('A1 readSyncState 读取 capturedAt 字段',
    idxSrc.includes("capturedAt: typeof s.capturedAt === 'string' ? s.capturedAt : ''"), 'index.js')
  check('A1 三处调用点都传 syncState.capturedAt || syncState.lastSyncAt',
    (idxSrc.match(/localPending\(dshHome, syncState\.lastSyncAt, config\?\.profileName, \{ repo, appRoot \}, syncState\.capturedAt \|\| syncState\.lastSyncAt\)/g) || []).length === 3,
    `count=${(idxSrc.match(/localPending\(dshHome, syncState\.lastSyncAt, config\?\.profileName, \{ repo, appRoot \}, syncState\.capturedAt \|\| syncState\.lastSyncAt\)/g) || []).length}`)

  // --- A2：sync.ps1 写 capturedAt ---
  check('A2 sync.ps1 state 含 capturedAt 字段',
    psSrc.includes("capturedAt = $capturedAt"), 'runtime/sync.ps1')
  check('A2 capture 成功后写 $script:CapturedAt',
    psSrc.includes("$script:CapturedAt = (Get-Date).ToString('o')")
    && psSrc.indexOf("$script:CapturedAt = (Get-Date).ToString('o')") > psSrc.indexOf("& (Join-Path $PSScriptRoot 'capture.ps1') @captureArgs"), 'runtime/sync.ps1')
  check('A2 pull（非 push）清空 capturedAt，不污染',
    psSrc.includes("if ($script:SyncMode -eq 'push' -and $script:CapturedAt) { $capturedAt = $script:CapturedAt }")
    && psSrc.includes("$script:SyncMode = $Action"), 'runtime/sync.ps1')

  // --- B1：函数存在 / 白名单 / 会话文件走它 ---
  check('B1 sessionSubstantiveFingerprint 存在且被导出',
    typeof sessionSubstantiveFingerprint === 'function'
    && idxSrc.includes('export { sessionSubstantiveFingerprint, contentFingerprint, localPending }'), 'index.js')
  check('B1 白名单含 user/message 与 assistant/message',
    idxSrc.includes("new Set(['user/message', 'assistant/message'])"), 'index.js')
  check('B1 会话文件走语义 fp，非会话走 contentFingerprint',
    (() => {
      const m = idxSrc.match(/fp = basename\(cur\) === (?:SESSION_LOG_BASENAME|'session\.v4\.jsonl\.zstd')\s*\? sessionSubstantiveFingerprint\(cur, ctx\.appRoot\)\s*: contentFingerprint\(cur, ctx\.appRoot\)/)
      return Boolean(m)
    })(), 'index.js')
  check('B1 解压失败/魔数异常/帧数超限回落 contentFingerprint',
    idxSrc.includes('return contentFingerprint(file, appRoot)')
    && idxSrc.includes('const SESSION_MAX_FRAMES = 20000'), 'index.js')

  // --- B2：多帧运行时夹具（session + session/title + user/message）---
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    console.log('  [SKIP] 会话语义指纹运行时夹具 — 当前 Node 不支持 zstd（需 Node 22.15+）')
  } else {
    const fx = mkdtempSync(join(tmpdir(), 'cfg-sync-badge-fix-'))
    try {
      const frame = (obj) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(obj) + '\n', 'utf8'))
      const evtSession = { type: 'session', version: 4, id: 'sid', createdAt: 1 }
      const evtTitle = { type: 'session/title', seq: 1, time: 2, data: { title: '原始标题' } }
      const evtUser = { type: 'user/message', seq: 2, time: 3, data: { content: [{ type: 'text', text: '你好' }] } }
      const pathA = join(fx, 'a.v4.jsonl.zstd')
      writeFileSync(pathA, Buffer.concat([frame(evtSession), frame(evtTitle), frame(evtUser)]))
      const fpA = sessionSubstantiveFingerprint(pathA, fx)

      // 纯宿主事件变化：标题改写 + 追加 step/start / model/selection / sandbox/mode
      const pathB = join(fx, 'b.v4.jsonl.zstd')
      const hostOnly = [
        frame(evtSession),
        frame({ type: 'session/title', seq: 9, time: 99, data: { title: '被点开后改写的标题' } }),
        frame({ type: 'step/start', seq: 10, time: 100, data: { turn: 2, step: 1 } }),
        frame({ type: 'model/selection', seq: 11, time: 101, data: { model: 'hy' } }),
        frame({ type: 'sandbox/mode', seq: 12, time: 102, data: { mode: 'danger-full-access' } }),
        frame(evtUser),
      ]
      writeFileSync(pathB, Buffer.concat(hostOnly))
      const fpB = sessionSubstantiveFingerprint(pathB, fx)
      check('B2 纯宿主事件变化 → 语义 fp 不变', fpA === fpB, `${fpA.slice(0, 12)} / ${fpB.slice(0, 12)}`)
      check('B2 旧内容指纹在同夹具下确实变化（证明确有 bug）',
        contentFingerprint(pathA, fx) !== contentFingerprint(pathB, fx), 'contentFingerprint')

      // 追加 user/message → fp 必须变
      const pathC = join(fx, 'c.v4.jsonl.zstd')
      writeFileSync(pathC, Buffer.concat([frame(evtSession), frame(evtTitle), frame(evtUser),
        frame({ type: 'user/message', seq: 4, time: 5, data: { content: [{ type: 'text', text: '第二条消息' }] } })]))
      check('B2 追加 user/message → 语义 fp 变化', sessionSubstantiveFingerprint(pathC, fx) !== fpA, 'pathC vs pathA')

      // assistant/message 也算实质事件
      const pathD = join(fx, 'd.v4.jsonl.zstd')
      writeFileSync(pathD, Buffer.concat([frame(evtSession), frame(evtTitle), frame(evtUser),
        frame({ type: 'assistant/message', seq: 5, time: 6, data: { content: [{ type: 'text', text: '回复' }] } })]))
      check('B2 assistant/message 被计入语义 fp', sessionSubstantiveFingerprint(pathD, fx) !== fpA, 'pathD vs pathA')

      // 只有宿主事件 → 等于空 fp（不提示）
      const pathE = join(fx, 'e.v4.jsonl.zstd')
      writeFileSync(pathE, Buffer.concat([frame(evtSession), frame(evtTitle),
        frame({ type: 'job/registered', seq: 2, time: 3, data: {} }),
        frame({ type: 'plugin:translator/ready', seq: 3, time: 4, data: {} })]))
      const emptyFp = createHash('sha256').update('session-substantive-v1:').digest('hex')
      check('B2 纯宿主事件文件 → 空语义 fp（阴性断言）',
        sessionSubstantiveFingerprint(pathE, fx) === emptyFp, 'emptyFp')

      // --- B3：localPending 运行时集成（mtime-only 豁免 + 真改动计入）---
      const home = join(fx, 'home')
      const sessDir = join(home, 'sessions', '--seg--', 'sid-runtime')
      mkdirSync(sessDir, { recursive: true })
      const sessFile = join(sessDir, 'session.v4.jsonl.zstd')
      writeFileSync(sessFile, Buffer.concat([frame(evtSession), frame(evtTitle)]))
      const sinceIso = '2000-01-01T00:00:00.000Z'
      const key = sessFile.replace(/\\/g, '/').replace(/\/+$/, '')
      const basePath = join(home, '.config-sync-content-baseline.json')
      writeFileSync(basePath, JSON.stringify({
        lastSyncAt: sinceIso, complete: true, fpVersion: 2,
        files: { [key]: sessionSubstantiveFingerprint(sessFile, fx) }, pendingKeys: [],
      }, null, 2), 'utf8')
      const r0 = localPending(home, '1999-01-01T00:00:00.000Z', 'desktop', { appRoot: fx }, sinceIso)
      check('B3 回归：mtime-only 且语义 fp 相同 → pending=0',
        r0.known === true && r0.pending === 0,
        JSON.stringify({ known: r0.known, pending: r0.pending, sample: r0.sample }))

      // 追加 user/message（真实沟通）→ pending=1
      writeFileSync(sessFile, Buffer.concat([frame(evtSession), frame(evtTitle), frame(evtUser)]))
      const r1 = localPending(home, '1999-01-01T00:00:00.000Z', 'desktop', { appRoot: fx }, sinceIso)
      check('B3 阳性：追加 user/message → pending=1',
        r1.known === true && r1.pending === 1,
        JSON.stringify({ known: r1.known, pending: r1.pending, sample: r1.sample }))

      // capturedAt 回落：第 5 参为空时用 lastSyncAt
      const r2 = localPending(home, sinceIso, 'desktop', { appRoot: fx }, null)
      check('B3 capturedAt 为空回落 lastSyncAt（兼容旧调用）',
        r2.known === true && typeof r2.pending === 'number',
        JSON.stringify({ known: r2.known, pending: r2.pending }))
    } finally {
      rmSync(fx, { recursive: true, force: true })
    }
  }

  // --- B4：fpVersion:2 基线校验 ---
  check('B4 readContentBaseline 校验 fpVersion===2',
    idxSrc.includes('parsed.fpVersion === 2 && parsed.lastSyncAt === since'), 'index.js')
  check('B4 writeContentBaseline 写入 fpVersion:2',
    idxSrc.includes('complete: true, fpVersion: 2, at: Date.now()'), 'index.js')

  // --- C1：0.4.85 pnpm-lock 一致性正则必须认得 scope 包 ---
  // 旧式 "name@ver[:(]" 不带行首锚定也不认 pnpm v9 给 scope 包套的单引号，
  // 实测对本机 22 个依赖误报 3 个（@liustack/modlens 等），每次 capture 白跑一次
  // pnpm install --lockfile-only（约 14s）并持续刷 WARN。
  const capSrcC = readFileSync(join(hereSelf2(), '..', 'runtime', 'capture.ps1'), 'utf8')
  const commonSrcC = readFileSync(join(hereSelf2(), '..', 'runtime', 'dsh-sync-common.ps1'), 'utf8')
  check('C1 capture 的 lock 正则改为行首锚定 + 可选单引号', capSrcC.includes("(?m)^\\s+''?'"), 'capture.ps1 $rx0454')
  check('C1 lock 正则以冒号/括号收尾', capSrcC.includes("'''?(?:\\s*:|[(])'"), 'capture.ps1 $rx0454')
  check('C1 旧的无锚定正则已移除', !capSrcC.includes("'[:(]'"), 'capture.ps1 仍含旧式 [:(] 结尾')
  {
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const oldRx = (n, s) => new RegExp(esc(n) + '@' + esc(s) + '[:(]')
    const newRx = (n, s) => new RegExp("^\\s+'?" + esc(n) + '@' + esc(s) + "'?(?:\\s*:|[(])", 'm')
    const fakeLock = [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      "      '@liustack/modlens':",
      '        specifier: 3.28.1',
      '        version: 3.28.1',
      '      dsh-config-sync-plugin:',
      '        specifier: 0.4.84',
      '        version: 0.4.84',
      '',
      'packages:',
      '',
      "  '@liustack/modlens@3.28.1':",
      '    resolution: {integrity: sha512-aaa}',
      '',
      '  dsh-config-sync-plugin@0.4.84:',
      '    resolution: {integrity: sha512-bbb}',
      '',
    ].join('\n')
    check('C1 旧正则确实漏掉 scope 包（证明修复必要）',
      oldRx('@liustack/modlens', '3.28.1').test(fakeLock) === false)
    check('C1 新正则命中 scope 包', newRx('@liustack/modlens', '3.28.1').test(fakeLock) === true)
    check('C1 新正则命中普通包', newRx('dsh-config-sync-plugin', '0.4.84').test(fakeLock) === true)
    check('C1 新正则不把 0.4.8 误判成 0.4.84', newRx('dsh-config-sync-plugin', '0.4.8').test(fakeLock) === false)
    check('C1 新正则对真 stale 仍报不一致', newRx('@liustack/modlens', '3.27.0').test(fakeLock) === false)
  }

  // --- C2：0.4.85 bili 压缩状态「未接管」不再逐条误报 missing ---
  const biliTool = join(hereSelf2(), 'bili-state.mjs')
  if (!existsSync(biliTool)) {
    check('C2 bili-state.mjs 存在', false, biliTool)
  } else {
    const biliSrc = readFileSync(biliTool, 'utf8')
    check('C2 导出侧区分 unmanaged 分组', biliSrc.includes('unmanagedSids') && biliSrc.includes('result.unmanaged'))
    check('C2 导出侧回传 unmanagedTotal', biliSrc.includes('unmanagedTotal'))
    check('C2 真异常（sessions 有行/有孤儿块）仍进 missing',
      biliSrc.includes('hasSess.get(sid) || hasOrphan.get(sid)'))
    const fx2 = mkdtempSync(join(tmpdir(), 'cfg-sync-bili-'))
    const bdir = join(fx2, 'bili', 'sessions')
    mkdirSync(bdir, { recursive: true })
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(bdir, 'index.db'))
      db.exec([
        'CREATE TABLE sessions (session_id TEXT PRIMARY KEY, status TEXT DEFAULT \'\', updated_at INTEGER DEFAULT 0, metadata_json TEXT DEFAULT \'{}\')',
        'CREATE TABLE blocks (session_id TEXT, block_id TEXT, ord INTEGER, active INTEGER, summary_hash TEXT, one_hash TEXT)',
        'CREATE TABLE refs (session_id TEXT, ord INTEGER, raw_id TEXT)',
        'CREATE TABLE dead_refs (session_id TEXT, ord INTEGER)',
        'CREATE TABLE ccr_entries (session_id TEXT, ord INTEGER, content_hash TEXT)',
        'CREATE TABLE session_ext (session_id TEXT)',
        'CREATE TABLE checkpoints (cp_id TEXT, session_id TEXT, state_hash TEXT)',
        'CREATE TABLE content (hash TEXT PRIMARY KEY, byte_len INTEGER, refcount INTEGER, algo TEXT, bytes BLOB)',
      ].join(';\n'))
      db.prepare('INSERT INTO sessions (session_id) VALUES (?)').run('real-session-1')
      db.prepare("INSERT INTO blocks (session_id, block_id, ord, active, summary_hash) VALUES ('real-session-1','b1',0,1,'h1')").run()
      db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES ('h1',2,1,'sha256',?)").run(Buffer.from('ok', 'utf8'))
      db.close()
      const specFile = join(fx2, 'spec.json')
      const outFile = join(fx2, 'out.json')
      writeFileSync(specFile, JSON.stringify({
        mode: 'export',
        repoDir: join(fx2, 'repo'),
        biliDir: bdir,
        sessions: ['real-session-1', 'ghost-plain', 'mnemon-task-v1-x', 'mnemon-review-v1-y', 'mnemon-run-v1-z'],
      }), 'utf8')
      const rr = spawnSync(process.execPath, [biliTool, 'sync', specFile, outFile], { encoding: 'utf8' })
      let rep = null
      try { rep = JSON.parse(readFileSync(outFile, 'utf8')) } catch { /* 未产出 */ }
      check('C2 夹具 export 退出码=0', rr.status === 0, (rr.stderr || '').slice(0, 200))
      check('C2 夹具真实会话被导出', !!rep && rep.exported.length === 1 && rep.exported[0].sessionId === 'real-session-1',
        JSON.stringify(rep && rep.exported))
      check('C2 夹具未接管会话不再算 missing', !!rep && rep.missing.length === 0, JSON.stringify(rep && rep.missing))
      check('C2 夹具未接管会话聚合为 4 条', !!rep && rep.unmanagedTotal === 4, JSON.stringify(rep && rep.unmanagedTotal))
      check('C2 夹具分组按前缀归类',
        !!rep && rep.unmanaged.length === 4
        && rep.unmanaged.every((g) => ['other', 'mnemon-task', 'mnemon-review', 'mnemon-run'].includes(g.group)),
        JSON.stringify(rep && rep.unmanaged))
    } finally {
      rmSync(fx2, { recursive: true, force: true })
    }
  }

  // --- C3：报告侧聚合，且真 missing 仍逐条告警 ---
  check('C3 common 报告聚合 unmanaged 计数', commonSrcC.includes('UnmanagedTotal') && commonSrcC.includes('State.Unmanaged'))
  check('C3 common 真 missing 仍逐条 Warn',
    commonSrcC.includes('仓库里没有这个会话的压缩记录'))
  check('C3 common 未接管不发 context-state 通知',
    /未接管[\s\S]{0,900}?foreach \(\$m in \$realMissing\)/.test(commonSrcC))
  // --- C3b：494 条假告警分类失配（老版 bili-state.mjs 被仓库副本选中） ---
  check('C3b 工具解析优先插件自带 tools 副本',
    commonSrcC.includes('(Join-Path (Split-Path -Parent $scriptRoot) \'tools\')')
    && commonSrcC.includes('$Bases += (Join-Path (Split-Path -Parent $here) \'tools\')'.replace('$Bases', '$bases')))
  check('C3b 派生短会话判据与 bili-state.mjs 分组一致',
    /function Test-BiliDerivedSessionId[\s\S]{0,220}?\.StartsWith\('mnemon-'\)/.test(commonSrcC))
  check('C3b Missing 分支按判据过滤且只 Warn 真主会话',
    commonSrcC.includes('$derivedMissing = @($rawMissing | Where-Object')
    && commonSrcC.includes('$realMissing = @($rawMissing | Where-Object')
    && commonSrcC.includes('foreach ($m in $realMissing)'))
  check('C3b 派生短会话走聚合 Say 不逐条告警',
    commonSrcC.includes('个派生短会话无压缩记录（本机 billion-context 从未接管，属正常，无需同步）'))

  // --- R1：0.4.87 同步后重启总开关 restart.master + 分场景独立配置 ---
  {
    const idx86 = readFileSync(join(hereSelf2(), '..', 'index.js'), 'utf8')
    const sc86 = JSON.parse(readFileSync(join(hereSelf2(), '..', 'toggles-schema.json'), 'utf8'))
    const cat86 = (sc86.categories || []).find((c) => c.id === 'restart')
    check('R1 schema 含 restart 分类且 7 项', !!cat86 && (cat86.toggles || []).length === 7, cat86 && String(cat86.toggles.length))
    const defOf86 = (id) => { const t = ((cat86 && cat86.toggles) || []).find((x) => x.id === id); return t && t.default }
    const masterItem = ((cat86 && cat86.toggles) || []).find((x) => x.id === 'restart.master')
    check('R1 restart.master 默认开', defOf86('restart.master') === true, String(defOf86('restart.master')))
    check('R1 restart.master 随同步', !!masterItem && masterItem.sync === true)
    check('R1 restart.autoPush 默认关', defOf86('restart.autoPush') === false, String(defOf86('restart.autoPush')))
    check('R1 其余 5 场景默认开', ['restart.autoPull', 'restart.manualPull', 'restart.manualPush', 'restart.emptyPull', 'restart.restore']
      .every((id) => defOf86(id) === true))
    check('R1 restart 7 项全部随同步', !!cat86 && cat86.toggles.every((t) => t.sync === true))
    check('R1 旧 restart.legacy 已移除', defOf86('restart.legacy') === undefined)
    check('R1 index.js 有 autoRestartEnabled 分场景函数', idx86.includes('function autoRestartEnabled('))
    for (const sc of ['autoPull', 'autoPush', 'manualPull', 'manualPush', 'emptyPull', 'restore']) {
      check('R1 index.js 接线 restart.' + sc, idx86.includes('restart.' + sc), sc)
    }
    check('R1 master 交集逻辑存在且默认开',
      idx86.includes("hostToggle(dshHome, 'restart.master', true)") && idx86.includes('toggle === true && master === true'))
    const fnBody = idx86.slice(idx86.indexOf('function autoRestartEnabled('), idx86.indexOf('function autoRestartEnabled(') + 1200)
    check('R1 重启判据不再读 settings.autoRestart', !/legacyOk|settings\.autoRestart/.test(fnBody))
    const callCount = (idx86.match(/autoRestartEnabled\(dshHome,/g) || []).length
    check('R1 8 处场景判据都改走 autoRestartEnabled', callCount >= 8, String(callCount))
  }

  // --- AUDIT-0.4.90：审查修复生效性（wired 真实读取 + 同步清单 + 镜像门控 + schema 数字/min-max） ---
  // 审查报告发现「schema 声明 vs 真实行为」有一批不符；本块逐项断言代码侧已按审查结论落地，
  // 防止发版后开关在面板上看着能用、实际没接线/没跨机同步。每条都指向真实落地的文本。
  {
    const rootA = hereSelf2()
    const rd = (rel) => readFileSync(join(rootA, '..', rel), 'utf8')
    const cap = rd('runtime/capture.ps1')
    const com = rd('runtime/dsh-sync-common.ps1')
    const app = rd('runtime/apply.ps1')
    const bun = rd('runtime/dsh-bundle.ps1')
    const verifyFn109 = (app.match(/function Invoke-PullContentVerify[\s\S]*?\r?\n\}/) || [''])[0]
    const syn = rd('runtime/sync.ps1')
    const sch = JSON.parse(rd('toggles-schema.json'))
    const reg = JSON.parse(rd('plugin-toggle-registry.json'))
    const idxA = rd('index.js')
    const cliA = rd('client.js')
    const flat = {}
    for (const cat of (sch.categories || [])) for (const t of (cat.toggles || [])) flat[t.id] = t

    // 第一档：镜像删除反向接线（5 组）——旧版少一层 -not，默认关的开关反被当成「允许删除」。
    check('AUDIT mirror 5 组删除统一走 -not Test-SyncMirrorAllowed',
      ['workspace', 'session', 'skills', 'pluginData', 'extra']
        .every((t) => cap.includes(`-not (Test-SyncMirrorAllowed $T 'mirror.${t}'`)),
      'capture.ps1')
    check('AUDIT mirror.skills 用 onDisk 判定（被忽略规则挡掉但本机仍在→保留）',
      /\$onDisk = Test-Path -LiteralPath \(Join-Path \$skillsSrc \$_\.Name\)[\s\S]{0,180}'mirror\.skills' \(\[bool\]\$onDisk\)/.test(cap), 'capture.ps1')
    check('AUDIT plugin-toggle-registry mirror.mnemonSkills 覆盖三个根文件',
      ['ledger', 'preferences', 'auto-adoption-budget']
        .every((n) => (reg.plugins || []).some((p) => (p.partitions || []).some((q) =>
          q.toggleId === 'mirror.mnemonSkills' && (q.match || []).some((m) => m.includes('^' + n + '\\.json$'))))),
      'plugin-toggle-registry.json')

    // 第二档：比较性能开关真实生效。
    check('AUDIT compare.binaryRawHash 已接 Get-NormalizedHash',
      cap.includes("Test-SyncBinaryPath $path $T) -and (Test-SyncToggle $T 'compare.binaryRawHash')"), 'capture.ps1')
    check('AUDIT compare.hybridMode 真实生效（定义不再叠 CmpDeep，判定只用 CmpHybrid）',
      /\$script:CmpHybrid = \(Test-SyncToggle \$T 'compare\.hybridMode'\) -and -not \[bool\]\$DeepVerify/.test(cap)
      && /if \(\$script:CmpHybrid\) \{/.test(cap)
      && !cap.includes('$script:CmpHybrid -and -not $script:CmpDeep'), 'capture.ps1')

    // 第三档：notices.emitSkipped 真拦 skipped；10 个 sync=true 开关进跨机清单 + 默认值表。
    check('AUDIT notices.emitSkipped 关闭时不落 skipped 通知',
      com.includes("if ($Kind -eq 'skipped' -and -not (Test-SyncToggle $T 'notices.emitSkipped')) { return }"), 'dsh-sync-common.ps1')
    {
      const idsBlock = (com.match(/\$SyncToggleSyncIds = @\([\s\S]*?\r?\n\)/) || [''])[0]
      const defsBlock = (com.match(/\$SyncToggleDefaults = \[ordered\]@\{[\s\S]*?\r?\n\}/) || [''])[0]
      const ten = ['restore.verifyMaxFiles', 'notices.backgroundStatusCache', 'safety.cleanupGitHistoryOnPushFailure',
        'restart.master', 'restart.autoPull', 'restart.autoPush', 'restart.manualPull', 'restart.manualPush',
        'restart.emptyPull', 'restart.restore']
      check('AUDIT 10 个 sync=true 开关全进 $SyncToggleSyncIds',
        ten.every((id) => idsBlock.includes(`'${id}'`)), 'dsh-sync-common.ps1')
      check('AUDIT 8 个新开关进默认值表（否则 Export/Import 门槛仍挡）',
        ['notices.backgroundStatusCache', 'restart.master', 'restart.autoPull', 'restart.autoPush',
          'restart.manualPull', 'restart.manualPush', 'restart.emptyPull', 'restart.restore']
          .every((id) => defsBlock.includes(`'${id}'`)), 'dsh-sync-common.ps1')
    }

    // 第四档：bundle 三处接线 + 落地侧门控。
    check('AUDIT bundle.autoDetect 接 Get-BundleCandidates（关时仅显式 includeSlots）',
      bun.includes("$autoDetect = [bool]$T['bundle.autoDetect']")
      && /if \(\$autoDetect\)/.test(bun)
      && bun.includes("if (-not $reason -and -not $autoDetect -and $incl -contains $slot) { $reason = 'included' }"), 'dsh-bundle.ps1')
    check('AUDIT bundle.releaseHistory 接真实清史（push 失败 OR 触发 Invoke-GitHistoryCleanup）',
      syn.includes("(Test-SyncToggle $T 'safety.cleanupGitHistoryOnPushFailure') -or (Test-SyncToggle $T 'bundle.releaseHistory')")
      && syn.includes('Invoke-GitHistoryCleanup $branch'), 'sync.ps1')
    check('AUDIT bundle.repoCapMB 仓库总量闸门（推送前量总字节，超限阻断）',
      syn.includes("Get-SyncToggleNum $T 'bundle.repoCapMB'")
      && syn.includes('$repoBytes -gt $repoCapBytes')
      && syn.includes('仓库总量超限（{0:N1} MB > bundle.repoCapMB=')
      && syn.includes('已阻断推送'), 'sync.ps1')
    // 0.4.91 根治：总量闸门超限先试清史（原实现直接 Die，清史开关在 push 失败分支永远走不到）。
    check('AUDIT 总量闸门超限前置清史重试（两处 Invoke-GitHistoryCleanup、两处开关判据）',
      (syn.match(/Invoke-GitHistoryCleanup \$/g) || []).length >= 2
      && (syn.match(/\(Test-SyncToggle \$T 'safety\.cleanupGitHistoryOnPushFailure'\) -or \(Test-SyncToggle \$T 'bundle\.releaseHistory'\)/g) || []).length >= 2
      && syn.includes('$gateCleanupWanted') && syn.includes('已自动清史并推送'), 'sync.ps1')
    // 0.4.101：总量闸门命中时先自动建仓续推，建仓/推送失败才落回清史兜底。
    // 0.4.102：建仓改执行体直连 Gitee REST（Invoke-GiteeCreateRepo），不再打宿主 HTTP 路由。
    check('AUDIT 总量闸门超限优先自动建仓续推（失败才清史）',
      syn.includes('$gateAutoCreate = [bool]$gateSettings.autoCreateRepoOnQuota')
      && syn.includes("-Reason 'quota' -RepoRoot $RepoRoot -CurrentOrigin $gateOrigin.Trim()")
      && syn.includes('$gateNewUrl = [string]$gateCr.Data.activeRemoteUrl')
      && syn.includes('Invoke-PushHeadToNewRepo $gateBranch')
      && syn.indexOf('$gateCr = Invoke-GiteeCreateRepo') < syn.indexOf('$gateCleanupWanted')
      && syn.includes('仓库总量超限，已自动建新仓并推送快照')
      && syn.includes('下面退回清史兜底'), 'sync.ps1')
    // 0.4.104：P2 三处硬契约——快照逐阶段进度、gc 降级、总量闸门按 push 增量计体积。
    check('AUDIT 0.4.104 建仓快照逐阶段进度 + Stopwatch 耗时',
      syn.includes('function Invoke-PushHeadToNewRepo')
      && syn.includes('$stepSw = [Diagnostics.Stopwatch]::StartNew()')
      && syn.includes('[快照 1/7]') && syn.includes('[快照 7/7]')
      && (syn.match(/\[快照 \d\/7\] 完成/g) || []).length >= 7, 'sync.ps1')
    check('AUDIT 0.4.104 gc --aggressive 降级 gc --prune=now',
      syn.includes("$gcArg = 'gc --prune=now'")
      && !syn.includes("Invoke-GitCapture 'gc --aggressive'"), 'sync.ps1')
    check('AUDIT 0.4.104 总量闸门非首推只量增量',
      syn.includes('function Get-PendingPushBytes')
      && syn.includes("$remoteRef + '..HEAD'")
      && syn.includes('$repoBytes = [long](Get-PendingPushBytes')
      && syn.includes('diff --cached --name-only'), 'sync.ps1')
    // 0.4.102：两处建仓调用都必须是直连，且 common 里确有 Gitee REST 实现（防止回退成宿主路由）。
    check('AUDIT 建仓/清仓直连 Gitee REST（不再依赖宿主进程与 9074 端口）',
      (syn.match(/Invoke-GiteeCreateRepo -DshHome \$DshHome -Reason 'quota'/g) || []).length >= 2
      && !syn.includes('Invoke-ConfigSyncCreateRepo')
      && com.includes('function Invoke-GiteeCreateRepo')
      && com.includes('function Invoke-GiteeCleanupOldRepos')
      && com.includes('function Get-GiteeApiBase')
      && com.includes('function Set-SyncSettingsRemoteUrl')
      && com.includes('function Invoke-GiteeRest')
      && com.includes('/user/repos')
      && com.includes('UserAgent')
      && !com.includes("-Headers @{ 'User-Agent'"), 'sync.ps1 + dsh-sync-common.ps1')
    check('AUDIT 闸门 Die 文案不再引导开启 releaseHistory（改为真实可执行的处理）',
      !/仓库总量超限[\s\S]{0,220}开启 bundle\.releaseHistory/.test(syn)
      && syn.includes('让推送前自动清史'), 'sync.ps1')
    check('AUDIT limits.defaultWorkspaceFiles 落地侧门控（登记条目保留、只跳内容）',
      app.includes("Test-SyncToggle $T 'limits.defaultWorkspaceFiles'")
      && app.includes('limits.defaultWorkspaceFiles=false）：{0}（登记条目仍合并）'), 'apply.ps1')
    check('AUDIT 0.4.109 Invoke-PullContentVerify 默认工作区门控（skipped 递增，不报 missing/degraded）',
      /if \(\$slot -ieq 'default-workspace' -and -not \(Test-SyncToggle \$T 'limits\.defaultWorkspaceFiles'\)\) \{\s*\r?\n\s*\$stat\.skipped \+= \$wsEligible\s*\r?\n\s*continue\s*\r?\n\s*\}/.test(verifyFn109)
      && verifyFn109.indexOf('$stat.skipped += $wsEligible') < verifyFn109.indexOf('$wsDegraded =')
      && (app.match(/limits\.defaultWorkspaceFiles/g) || []).length >= 4, 'apply.ps1')
    check('AUDIT limits.sessionProjcache 落地侧门控（默认关不落地）',
      app.includes("$keepProjcache = Test-SyncToggle $T 'limits.sessionProjcache'")
      && app.includes("if ($b.Repo -eq 'session_projcache' -and -not $keepProjcache)"), 'apply.ps1')
    check('AUDIT apply mnemon 核对点 3 处统一传 $AppRoot $DshHome',
      (app.match(/Test-MnemonRelEnabled \$T[^\n]*\$AppRoot \$DshHome/g) || []).length >= 3, 'apply.ps1')
    // 0.5.6-test.3：默认工作区改为跨机稳定槽 + 空目录登记。
    check('0.5.6-test.3 capture 默认工作区用稳定槽 default-workspace',
      cap.includes("$regDefaultWsId = [string]$reg.global.defaultWorkspaceId")
      && cap.includes("if ($isDefaultWs) { $slot = 'default-workspace' }")
      && cap.includes("if (-not $isDefaultWs -and ($slot -ieq 'default-workspace'))"), 'capture.ps1')
    check('0.5.6-test.3 空目录登记与重建（limits.emptyDirs，默认开）',
      cap.includes("$dirsObj['unit'] = [ordered]@{ name = 'dsh-workspace-dirs'; version = 1 }")
      && cap.includes("$dirsFile = Join-Path $wsDir 'workspace-dirs.json'")
      && cap.includes("if (Test-WorkspaceIgnored ($r + '/.dsh-sync-probe'))")
      && app.includes("$dirsIdx = Join-Path $wsDir 'workspace-dirs.json'")
      && app.includes("if (Test-WorkspaceIgnored ($relDs + '/.dsh-sync-probe'))")
      && app.includes('已按清单补建空目录'), 'capture.ps1 + apply.ps1')
    check('0.5.6-test.3 默认值：默认工作区资料与空目录都默认开',
      /'limits\.defaultWorkspaceFiles'\s*=\s*\$true/.test(com)
      && /'limits\.emptyDirs'\s*=\s*\$true/.test(com), 'dsh-sync-common.ps1')

    // 第五档：schema 描述按真实行为纠正 + 四项 min/max + wired 纠偏 + 徽标。
    check('AUDIT schema 描述按真实行为纠正（8 项）',
      flat['compare.binaryRawHash'].descZh.includes('原始字节哈希')
      && flat['compare.hybridMode'].descZh.includes('替代 deepVerify')
      && flat['bundle.autoDetect'].descZh.includes('关闭时仅用显式指定的槽')
      && flat['bundle.hardMB'].descZh.includes('不拒绝打包')
      && flat['bundle.repoCapMB'].descZh.includes('超限阻断推送')
      && flat['bundle.releaseHistory'].descZh.includes('自动清史')
      && flat['restore.verifyAfterWrite'].descZh.includes('不阻断')
      && flat['landing.countCompare'].descZh.includes('不阻断')
      && flat['landing.contentVerifyWorkspace'].descZh.includes('所有工作区槽'), 'toggles-schema.json')
    check('AUDIT bundle 四项 min/max 补齐且对齐 PS 范围',
      flat['bundle.minFiles'].min === 100 && flat['bundle.minFiles'].max === 100000
      && flat['bundle.targetMB'].min === 10 && flat['bundle.targetMB'].max === 90
      && flat['bundle.hardMB'].min === 20 && flat['bundle.hardMB'].max === 94
      && flat['bundle.repoCapMB'].min === 100 && flat['bundle.repoCapMB'].max === 1024, 'toggles-schema.json')
    check('AUDIT wired 指向真实读取点（deleteCloud / smArchiveAlign / releaseHistory）',
      flat['mirror.deleteCloud'].wired.includes('Skip-SyncGroup')
      && flat['sessions.smArchiveAlign'].wired.includes('apply.ps1')
      && flat['bundle.releaseHistory'].wired.includes('Invoke-GitHistoryCleanup'), 'toggles-schema.json')
    check('AUDIT bundle.enabled 徽标按实际值渲染（默认未启用）',
      idxA.includes('bundleEnabled: (() => {')
      && idxA.includes("['bundle.enabled'] === true } catch { return false }")
      && cliA.includes('const bundleEnabled = props.data && props.data.bundleEnabled === true')
      && cliA.includes("bundleEnabled ? M('已启用', 'Enabled') : M('未启用', 'Disabled')"), 'index/client')
  }

  // --- EXCLUDE-0.4.94：排除名单收编到高级开关 exclude.*（.gitignore/config-sync-extra 规则统一） ---
  {
    const rootE = hereSelf2()
    const rdE = (rel) => readFileSync(join(rootE, '..', rel), 'utf8')
    const comE = rdE('runtime/dsh-sync-common.ps1')
    const synE = rdE('runtime/sync.ps1')
    const bunE = rdE('runtime/dsh-bundle.ps1')
    const idxE = rdE('index.js')
    const cliE = rdE('client.js')
    const capE = rdE('runtime/capture.ps1')
    const schE = JSON.parse(rdE('toggles-schema.json'))
    const catE = (schE.categories || []).find((c) => c.id === 'exclude')
    const flatE = {}
    for (const cat of (schE.categories || [])) for (const t of (cat.toggles || [])) flatE[t.id] = t
    const exclIds = ['exclude.conversationsFiles', 'exclude.repoPaths', 'exclude.pluginDataPatterns', 'exclude.pluginDataSkipDirs', 'exclude.pluginDataMaxFileBytes']
    check('EXCLUDE schema 新增 exclude 分类 5 开关且 sync=true',
      Boolean(catE) && exclIds.every((id) => flatE[id] && flatE[id].sync === true), 'toggles-schema.json')
    const defsE = (comE.match(/\$SyncToggleDefaults = \[ordered\]@\{[\s\S]*?\r?\n\}/) || [''])[0]
    const idsE = (comE.match(/\$SyncToggleSyncIds = @\([\s\S]*?\r?\n\)/) || [''])[0]
    check('EXCLUDE 5 开关进默认值表 + 同步清单 + 范围表',
      exclIds.every((id) => defsE.includes(`'${id}'`) && idsE.includes(`'${id}'`))
      && /'exclude\.pluginDataMaxFileBytes'\s*=\s*@\(/.test(comE), 'dsh-sync-common.ps1')
    {
      const repoDefaults = Array.isArray(flatE['exclude.repoPaths']?.default) ? flatE['exclude.repoPaths'].default : []
      const psRepoMatch = comE.match(/'exclude\.repoPaths'\s*=\s*@\(([\s\S]*?)\)/)
      const psRepoDefaults = psRepoMatch ? [...psRepoMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []
      check('EXCLUDE repoPaths 默认值仅备份相关且 schema/PS 一致',
        repoDefaults.length === 3 && repoDefaults.every((p) => p.includes('backup') || p.includes('.bak-'))
        && JSON.stringify(repoDefaults) === JSON.stringify(psRepoDefaults), 'toggles-schema.json / dsh-sync-common.ps1')
    }
    check('EXCLUDE Write-SyncGitExclude 生成自动段并支持会话开关',
      comE.includes('function Write-SyncGitExclude') && comE.includes('# >>> dsh-config-sync exclude (auto) >>>')
      && comE.includes("Test-SyncToggle $T 'exclude.conversationsFiles'") && comE.includes("Get-SyncToggleList $T 'exclude.repoPaths'"), 'dsh-sync-common.ps1')
    check('EXCLUDE Get-SyncExtraConfig 用开关值（patterns/skipDirs/maxFileBytes）',
      comE.includes("Get-SyncToggleList $T 'exclude.pluginDataPatterns'")
      && comE.includes("Get-SyncToggleList $T 'exclude.pluginDataSkipDirs'")
      && comE.includes("Get-SyncToggleNum $T 'exclude.pluginDataMaxFileBytes'"), 'dsh-sync-common.ps1')
    check('EXCLUDE sync.ps1 在 git add 前调用 Write-SyncGitExclude（push + 清史两处）',
      (synE.match(/Write-SyncGitExclude \$DshHome \$RepoRoot/g) || []).length >= 2, 'sync.ps1')
    check('EXCLUDE bundle 包恢复入库放行（bundle 注释/通配放行 bundle-*.tgz）',
      bunE.includes('bundle-*.tgz'), 'dsh-bundle.ps1')
    check('EXCLUDE index.js 读开关值并作为 readExtraConfig 权威源',
      idxE.includes('function readExcludeToggleValues') && idxE.includes('const exT = readExcludeToggleValues(dshHome)'), 'index.js')
    check('EXCLUDE client ExtraCard 不再编辑 maxMB/exclude（提示指向高级开关）',
      !cliE.includes('excludeText') && cliE.includes('高级开关 → 排除名单'), 'client.js')
    check('CAPTURE 单文件读取异常跳过（不中断同步）',
      (capE.match(/catch \{\s*\r?\n\s*Warn \('跳过无法读取或写入的文件：'/g) || []).length >= 2
      && capE.includes("Add-SyncNotice -Kind 'skipped' -Path $label")
      && capE.includes('文件被占用或无法读取，已跳过（下次同步再试）'), 'capture.ps1')

    // --- ZSTD-0.4.105：两处 CopyTrackedTokens 必须把 zstd 当二进制，并用严格 UTF-8 探测兜底 ---
    const capDefs = [...capE.matchAll(/function CopyTrackedTokens\([\s\S]*?\r?\n\}/g)].map((m) => m[0])
    check('ZSTD 0.4.105 两处 CopyTrackedTokens 定义仍在', capDefs.length === 2, String(capDefs.length))
    check('ZSTD 0.4.105 两处白名单均含 .zstd 与 .zst',
      capDefs.length === 2 && capDefs.every((d) => d.includes("'.zstd', '.zst'")), 'capture.ps1')
    check('ZSTD 0.4.105 两处按 64KB 探测 NUL + 非法 UTF-8 字节序列',
      capDefs.length === 2 && capDefs.every((d) =>
        d.includes('65536')
        && (d.includes('$check -contains 0') || d.includes('[Array]::IndexOf($bytes, [byte]0, 0, $checkLen) -ge 0'))
        && d.includes('System.Text.UTF8Encoding -ArgumentList $false, $true')
        && d.includes('catch [System.Text.DecoderFallbackException]')), 'capture.ps1')
    check('ZSTD 0.4.105 整文件严格 UTF-8 解码失败也走字节保真',
      capDefs.length === 2 && capDefs.every((d) =>
        d.includes('$strictUtf8.GetString($bytes, 0, $bytes.Length)')
        && /catch \[System\.Text\.DecoderFallbackException\][\s\S]{0,200}?CopyTracked \$src \$dst \$label; return/.test(d)), 'capture.ps1')
  }

  // --- 0.4.108 运行时夹具：会话日志首帧污染 + Defender 单文件降级 ---
  const node24Path = 'G:\\DeepSeekHarness\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
  const node24 = existsSync(node24Path) ? node24Path : process.execPath
  if (typeof zlib.zstdCompressSync !== 'function') {
    check('0.4.108 运行时夹具：Node 支持 zstd', false, `当前 ${process.version} 无 zstdCompressSync`)
  } else {
    const fx108 = mkdtempSync(join(tmpdir(), 'cfg-sync-04108-'))
    try {
      const frame108 = (text) => zlib.zstdCompressSync(Buffer.from(text + '\n', 'utf8'))
      const headerLine = JSON.stringify({ type: 'header', cwd: 'G:\\dsh-workspace', ts: 1 })
      const rows108 = Array.from({ length: 5 }, (_, i) =>
        JSON.stringify({ seq: i, type: 'event', role: 'user', text: 'evt-' + i }))
      const rest108 = Buffer.concat(rows108.map((l) => frame108(l)))
      // A：干净多帧（首帧仅 header 一行，后续 5 帧 seq 0..4）
      const cleanA = Buffer.concat([frame108(headerLine), rest108])
      // B：手工污染（首帧压入 header + 全部事件行，再拼回原 rest → 首帧多行 + seq 重复）
      const pollutedB = Buffer.concat([frame108([headerLine, ...rows108].join('\n')), rest108])
      const srcA = join(fx108, 'a.zstd')
      const srcB = join(fx108, 'b.zstd')
      writeFileSync(srcA, cleanA)
      writeFileSync(srcB, pollutedB)
      const lib108Path = join(hereSelf2(), '..', 'runtime', 'tools', 'session-log-lib.mjs')
      const guard108Path = join(hereSelf2(), '..', 'tools', 'session-log-guard.mjs')
      const gate108Path = join(hereSelf2(), '..', 'runtime', 'tools', 'sync-consistency-gate.mjs')
      const repair108Path = join(hereSelf2(), '..', 'tools', 'repair-session-frame0.mjs')
      const lib108 = await import(pathToFileURL(lib108Path).href)
      const guard108 = await import(pathToFileURL(guard108Path).href)
      let decision108 = null
      try { decision108 = guard108.decide(srcA, srcB) } catch (e) { decision108 = { action: 'ERROR:' + e.message } }
      check('0.4.108 guard decide(干净 A, 污染 B) 不返回 keep_dst',
        decision108 && decision108.action !== 'keep_dst', JSON.stringify(decision108))

      // 门禁夹具：最小仓库骨架，确保错误只来自会话日志首帧污染
      const repo108 = join(fx108, 'repo')
      const sess108 = join(repo108, 'conversations', 'sessions', 'seg')
      mkdirSync(sess108, { recursive: true })
      mkdirSync(join(repo108, 'workspace'), { recursive: true })
      writeFileSync(join(repo108, 'conversations', 'session-index.json'), '{}', 'utf8')
      writeFileSync(join(repo108, 'workspace', 'workspace-registry.json'), '{}', 'utf8')
      const log108 = join(sess108, 'session.v4.jsonl.zstd')
      const gateIn108 = join(fx108, 'gate-in.json')
      const gateOut108 = join(fx108, 'gate-out.json')
      writeFileSync(gateIn108, JSON.stringify({
        repoDir: repo108,
        guard: { Ok: true, Failed: 0, Skipped: false, Total: 1, Take: 0, Merge: 0, Keep: 1 },
      }), 'utf8')
      writeFileSync(log108, pollutedB)
      const gateB = spawnSync(node24, [gate108Path, 'capture', gateIn108, gateOut108], { encoding: 'utf8' })
      let gateBReport = {}
      try { gateBReport = JSON.parse(readFileSync(gateOut108, 'utf8')) } catch { }
      check('0.4.108 sync-consistency-gate 对污染 B 报错（EXIT=1）',
        gateB.status === 1 && gateBReport.errors.some((e) => e.includes('会话日志')),
        `${gateB.status} ${(gateBReport.errors || []).slice(0, 2).join(' | ')}`)

      if (!existsSync(repair108Path)) {
        check('0.4.108 tools/repair-session-frame0.mjs 存在', false, repair108Path)
      } else {
        const dry = spawnSync(node24, [repair108Path, repo108, '--json'], { encoding: 'utf8' })
        let dryObj = {}
        try { dryObj = JSON.parse(dry.stdout || '{}') } catch { }
        check('0.4.108 repair-session-frame0 dry-run 只读且识别污染',
          dry.status === 0 && dryObj.mode === 'dry-run' && Number(dryObj.polluted) >= 1
          && readFileSync(log108).equals(pollutedB),
          `${dry.status} ${dry.stdout.trim().slice(0, 180)} ${dry.stderr.trim().slice(0, 120)}`)
        const fix1 = spawnSync(node24, [repair108Path, repo108, '--apply', '--json'], { encoding: 'utf8' })
        let fix1Obj = {}
        try { fix1Obj = JSON.parse(fix1.stdout || '{}') } catch { }
        const after1 = readFileSync(log108)
        const parsedA = lib108.parseBuf(cleanA, 'A')
        const parsed1 = lib108.parseBuf(after1, 'after1')
        check('0.4.108 repair --apply 重建与 A 等价（首帧仅 header + seq 0..4 连续）',
          fix1.status === 0 && Number(fix1Obj.repaired) >= 1 && !parsed1.frame0HasBody
          && JSON.stringify(parsedA.header) === JSON.stringify(parsed1.header)
          && parsedA.rows.map((r) => r.text).join('\n') === parsed1.rows.map((r) => r.text).join('\n'),
          `${fix1.status} ${fix1.stdout.trim().slice(0, 180)} ${fix1.stderr.trim().slice(0, 120)}`)
        const gateA = spawnSync(node24, [gate108Path, 'capture', gateIn108, gateOut108], { encoding: 'utf8' })
        let gateAReport = {}
        try { gateAReport = JSON.parse(readFileSync(gateOut108, 'utf8')) } catch { }
        check('0.4.108 重建后 sync-consistency-gate 通过（EXIT=0）',
          gateA.status === 0, `${gateA.status} ${(gateAReport.errors || []).slice(0, 2).join(' | ')}`)
        const fix2 = spawnSync(node24, [repair108Path, repo108, '--apply', '--json'], { encoding: 'utf8' })
        let fix2Obj = {}
        try { fix2Obj = JSON.parse(fix2.stdout || '{}') } catch { }
        check('0.4.108 repair 二次运行幂等（repaired=0 且字节不变）',
          fix2.status === 0 && Number(fix2Obj.repaired) === 0 && readFileSync(log108).equals(after1),
          `${fix2.status} ${fix2.stdout.trim().slice(0, 180)}`)
      }

      // Defender 夹具：PS5.1 必须用 UTF-8 BOM 落盘，否则中文报错正则按 GBK 读会失配
      const defDir = join(fx108, 'defender')
      mkdirSync(defDir, { recursive: true })
      const defResult = join(defDir, 'result.json')
      const psScript = [
        "$ErrorActionPreference = 'Stop'",
        '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
        ". '__COMMON__'",
        ". '__BUNDLE__'",
        '$script:Notices = New-Object System.Collections.ArrayList',
        "function Warn($m) { [void]$script:Notices.Add('warn:' + $m) }",
        'function Add-SyncNotice {',
        '  param([string]$Kind, [string]$Path, [string]$Reason)',
        "  [void]$script:Notices.Add(($Kind + ':' + $Path + ':' + $Reason))",
        '}',
        'function Copy-Item {',
        '  param(',
        '    [Parameter(Position=0)][string]$Path,',
        '    [Parameter(Position=1)][string]$Destination,',
        '    [string]$LiteralPath,',
        '    [switch]$Force,',
        '    [switch]$Recurse,',
        '    [Parameter(ValueFromRemainingArguments=$true)][object[]]$Rest',
        '  )',
        '  $s = if ($LiteralPath) { $LiteralPath } else { $Path }',
        "  if ($s -like '*__VIRUS__*') { throw (New-Object System.IO.IOException('无法成功完成操作，因为文件包含病毒或潜在的垃圾软件。', -2147024671)) }",
        "  if ($s -like '*__IOERR__*') { throw (New-Object System.IO.IOException('磁盘空间不足。', -2147024882)) }",
        '  if ($s -and (Test-Path -LiteralPath $s -PathType Leaf) -and $Destination) {',
        '    $d = $Destination',
        '    if (Test-Path -LiteralPath $d -PathType Container) { $d = Join-Path $d (Split-Path -Leaf $s) }',
        '    $p = Split-Path -Parent $d',
        '    if ($p -and -not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null }',
        '    [System.IO.File]::Copy($s, $d, $true)',
        '  }',
        '}',
        '$res = [ordered]@{ defenderSkipped = $false; defenderNoticed = $false; ioThrown = $false; mergeGood = $false; backupNoGateItem = $false; skippedCount = 0; readdedPresent = $false; postDeleteDetected = $false; postDeleteIssue = ""; error = "" }',
        'try {',
        "  $fx = '__FXDIR__'",
        '  $srcDir = Join-Path $fx "src"',
        '  $dstDir = Join-Path $fx "dst"',
        '  New-Item -ItemType Directory -Path $srcDir -Force | Out-Null',
        '  New-Item -ItemType Directory -Path $dstDir -Force | Out-Null',
        '  $enc = New-Object System.Text.UTF8Encoding($false)',
        '  $virus = Join-Path $srcDir "__VIRUS__.sh"',
        '  $ioerr = Join-Path $fx "__IOERR__.txt"',
        '  $good  = Join-Path $srcDir "good.txt"',
        '  [System.IO.File]::WriteAllText($virus, "fixture", $enc)',
        '  [System.IO.File]::WriteAllText($ioerr, "fixture", $enc)',
        '  [System.IO.File]::WriteAllText($good, "fixture", $enc)',
        '  $script:BundleApplySkipped = New-Object System.Collections.ArrayList',
        '  Copy-FileSafe $virus (Join-Path $dstDir "__VIRUS__.sh")',
        '  $res.skippedCount = $script:BundleApplySkipped.Count',
        '  $res.defenderSkipped = ($script:BundleApplySkipped.Count -eq 1)',
        "  $res.defenderNoticed = (($script:Notices | Where-Object { $_ -like 'skipped:*' }).Count -ge 1)",
        '  # 场景 A：skip 记录但文件已被补回 → PresentAtCheck=true / StillMissing=false，不计门禁',
        '  $virusDst = Join-Path $dstDir "__VIRUS__.sh"',
        '  [System.IO.File]::WriteAllText($virusDst, "readded", $enc)',
        '  $presentCnt = 0; $stillCnt = 0',
        '  foreach ($sk in @($script:BundleApplySkipped)) {',
        '    $cand = if ($sk.TargetFile) { $sk.TargetFile } else { Join-Path $sk.Target $sk.Rel }',
        '    if (Test-Path -LiteralPath (Get-LongPathSafe $cand)) { $presentCnt++ } else { $stillCnt++ }',
        '  }',
        '  $res.readdedPresent = ($presentCnt -eq 1 -and $stillCnt -eq 0)',
        '  # 场景 B：Copy-Item 成功返回后被 Defender 异步删除 → post-landing-recheck 产出 defender-post-delete',
        '  $postDst = Join-Path $dstDir "post-delete.txt"',
        '  [System.IO.File]::Copy($good, $postDst, $true)',
        '  [void]$script:BundleApplyLanded.Add($postDst)',
        '  [System.IO.File]::Delete($postDst)',
        '  $postDeleteIssues = @()',
        '  foreach ($landed in @($script:BundleApplyLanded)) {',
        '    $full = Get-LongPathSafe ([string]$landed)',
        '    if (-not $full -or (Test-Path -LiteralPath $full)) { continue }',
        '    $relL = Get-RelPath $dstDir ([string]$landed)',
        '    $postDeleteIssues += ("defender-post-delete:" + $relL)',
        '  }',
        '  $res.postDeleteDetected = ($postDeleteIssues.Count -eq 1)',
        '  $res.postDeleteIssue = ($postDeleteIssues -join ",")',
        '  try { Copy-FileSafe $ioerr (Join-Path $dstDir "__IOERR__.txt") } catch { $res.ioThrown = $true }',
        '  $mDst = Join-Path $fx "merged"',
        '  CopyMerge $srcDir $mDst',
        '  $res.mergeGood = (Test-Path -LiteralPath (Join-Path $mDst "good.txt"))',
        '  $before = $script:BundleApplySkipped.Count',
        '  Copy-FileSafe $virus (Join-Path (Join-Path $fx "backup") "__VIRUS__.sh") -BackupRole',
        '  $res.backupNoGateItem = ($script:BundleApplySkipped.Count -eq $before)',
        '} catch { $res.error = $_.Exception.Message }',
        '[System.IO.File]::WriteAllText("__RESULT__", ($res | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))',
      ].join('\n')
        .replace('__COMMON__', join(hereSelf2(), '..', 'runtime', 'dsh-sync-common.ps1'))
        .replace('__BUNDLE__', join(hereSelf2(), '..', 'runtime', 'dsh-bundle.ps1'))
        .replace('__FXDIR__', defDir)
        .replace('__RESULT__', defResult)
      const psFile = join(defDir, 'probe.ps1')
      writeFileSync(psFile, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(psScript, 'utf8')]))
      const ps5 = 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      const defRun = existsSync(ps5)
        ? spawnSync(ps5, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile], { encoding: 'utf8' })
        : { status: -1, stderr: 'PS5.1 not found' }
      let defObj = {}
      try { defObj = JSON.parse(readFileSync(defResult, 'utf8')) } catch { }
      check('0.4.108 Defender 夹具：Copy-FileSafe 降级跳过并记账、非 Defender 错误仍抛出',
        defRun.status === 0 && defObj.defenderSkipped === true && defObj.defenderNoticed === true
        && defObj.ioThrown === true && !defObj.error,
        `${defRun.status} ${JSON.stringify(defObj)} ${(defRun.stderr || '').trim().slice(0, 160)}`)
      check('0.4.108 Defender 夹具：CopyMerge 跳过继续、-BackupRole 不写门禁项',
        defObj.mergeGood === true && defObj.backupNoGateItem === true,
        JSON.stringify(defObj))
      check('0.4.109 Defender 夹具：skip 记录但文件已补回时 PresentAtCheck=true、不计门禁',
        defObj.readdedPresent === true, JSON.stringify(defObj))
      check('0.4.109 Defender 夹具：成功返回后文件被删产生 defender-post-delete',
        defObj.postDeleteDetected === true && String(defObj.postDeleteIssue).includes('post-delete.txt'),
        JSON.stringify(defObj))

      // P2 夹具：38 个最小集（13 exe + 16 dll + 1 .node + 4 .bin shim + 4 误伤 py）
      // 走真实 Test-SyncExtraSkip / Test-SyncExtraSecret / Get-PluginDataFiles /
      // New-BundlePackages / Get-BundleNormalizedHash / Test-PrimaryRuntimeBootstrap。
      const min38Raw = String.raw`dependencies\node\bin\node.exe
dependencies\pnpm\dist\node_modules\.bin\node-gyp
dependencies\pnpm\dist\node_modules\.bin\node-which
dependencies\pnpm\dist\node_modules\.bin\nopt
dependencies\pnpm\dist\node_modules\.bin\semver
dependencies\pnpm\dist\node_modules\@reflink\reflink-win32-x64-msvc\reflink.win32-x64-msvc.node
dependencies\pnpm\dist\vendor\fastlist-0.3.0-x64.exe
dependencies\pnpm\dist\vendor\fastlist-0.3.0-x86.exe
dependencies\python\DLLs\libcrypto-3-x64.dll
dependencies\python\DLLs\libffi-8.dll
dependencies\python\DLLs\libssl-3-x64.dll
dependencies\python\DLLs\sqlite3.dll
dependencies\python\DLLs\tcl86t.dll
dependencies\python\DLLs\tk86t.dll
dependencies\python\Lib\site-packages\numpy.libs\libscipy_openblas64_-9e3e5a4229c1ca39f10dc82bba9e2b2b.dll
dependencies\python\Lib\site-packages\numpy.libs\msvcp140-a4c2229bdc2a2a630acdc095b4d86008.dll
dependencies\python\Lib\site-packages\openpyxl\chartsheet\protection.py
dependencies\python\Lib\site-packages\pandas.libs\msvcp140-a4c2229bdc2a2a630acdc095b4d86008.dll
dependencies\python\Lib\site-packages\pip\_internal\network\auth.py
dependencies\python\Lib\site-packages\pip\_vendor\distlib\t32.exe
dependencies\python\Lib\site-packages\pip\_vendor\distlib\t64.exe
dependencies\python\Lib\site-packages\pip\_vendor\distlib\t64-arm.exe
dependencies\python\Lib\site-packages\pip\_vendor\distlib\w32.exe
dependencies\python\Lib\site-packages\pip\_vendor\distlib\w64.exe
dependencies\python\Lib\site-packages\pip\_vendor\distlib\w64-arm.exe
dependencies\python\Lib\site-packages\pip\_vendor\requests\auth.py
dependencies\python\Lib\site-packages\pip\_vendor\urllib3\contrib\socks.py
dependencies\python\Lib\venv\scripts\nt\python.exe
dependencies\python\Lib\venv\scripts\nt\pythonw.exe
dependencies\python\python.exe
dependencies\python\python3.dll
dependencies\python\python312.dll
dependencies\python\pythonw.exe
dependencies\python\tcl\dde1.4\tcldde14.dll
dependencies\python\tcl\reg1.3\tclreg13.dll
dependencies\python\tcl\tix8.4.3\ix84.dll
dependencies\python\vcruntime140.dll
dependencies\python\vcruntime140_1.dll`
      const min38Lines = min38Raw.split('\n').map((s) => s.trim()).filter(Boolean)
        .map((s, i, a) => "  '" + s + "'" + (i < a.length - 1 ? ',' : '')).join('\n')
      const p2Dir = join(fx108, 'p2')
      mkdirSync(p2Dir, { recursive: true })
      const p2Result = join(p2Dir, 'result.json')
      const p2Script = [
        "$ErrorActionPreference = 'Stop'",
        '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
        ". '__COMMON__'",
        ". '__BUNDLE__'",
        'function Warn($m) { }',
        'function Ok($m) { }',
        'function Say($m) { }',
        'function Add-SyncNotice { param([string]$Kind, [string]$Path, [string]$Reason) }',
        '$res = [ordered]@{ skipOk = $false; negOk = $false; otherOk = $false; secretFpOk = $false; secretTrueOk = $false; captured = 0; packed = 0; restored = 0; hashBinOk = $false; hashTextOk = $false; probeOk = $false; error = "" }',
        'try {',
        "  $cfg = [pscustomobject]@{ pluginData = [pscustomobject]@{ maxFileBytes = [int64]104857600; exclude = @($SyncExtraDefaultExclude); skipDirs = @($SyncExtraDefaultSkipDirs) } }",
        "  $T = Get-SyncToggles ''",
        "  $T['limits.pluginDataMaxDepth'] = 20",
        "  $T['limits.pluginDataMaxFiles'] = 20000",
        '  $min38 = @(',
        '__MIN38__',
        '  )',
        "  $pySrc = @('dependencies\\python\\Lib\\site-packages\\openpyxl\\chartsheet\\protection.py','dependencies\\python\\Lib\\site-packages\\pip\\_internal\\network\\auth.py','dependencies\\python\\Lib\\site-packages\\pip\\_vendor\\requests\\auth.py','dependencies\\python\\Lib\\site-packages\\pip\\_vendor\\urllib3\\contrib\\socks.py')",
        '  $skipBad = @()',
        '  foreach ($rel in $min38) {',
        "    $fullRel = 'dsh-primary-runtime\\' + $rel",
        "    $size = if ($rel -eq 'dependencies\\node\\bin\\node.exe') { 93944648 } else { 4096 }",
        "    if (Test-SyncExtraSkip $fullRel $size $cfg 'dsh-runtimes') { $skipBad += $fullRel }",
        '  }',
        '  $res.skipOk = ($skipBad.Count -eq 0)',
        "  $neg = @('a.pyc','__pycache__\\x.py','state.db','.env','x.env')",
        '  $negBad = @()',
        "  foreach ($n in $neg) { if ((Test-SyncExtraSkip $n 1024 $cfg 'dsh-runtimes') -ne 'excluded') { $negBad += $n } }",
        '  $res.negOk = ($negBad.Count -eq 0)',
        "  $res.otherOk = ((Test-SyncExtraSkip 'dsh-primary-runtime\\dependencies\\node\\bin\\node.exe' 93944648 $cfg 'other-slot') -eq 'excluded') -and ((Test-SyncExtraSkip 'x\\python312.dll' 1024 $cfg 'other-slot') -eq 'excluded')",
        "  $fx = '__FXDIR__'",
        "  $slot = Join-Path $fx 'slot'",
        '  $enc = New-Object System.Text.UTF8Encoding($false)',
        '  $binBytes = [byte[]](0x4D,0x5A,0x00,0x90,0x03,0x00,0x00,0x00,0x00,0x00)',
      '  $pyLines = @(',
      "    'def _basic_auth_str(username: bytes | str, password: bytes | str) -> str:',",
      '    \'    __attrs__ = ("content", "objects", "password", "hashValue")\',',
      '    \'    proxy_url = "socks5h://<username>:<password>@proxy-host"\',',
      "    '    return password'",
      '  )',
        '  $pyText = ($pyLines -join "`n")',
        '  foreach ($rel in $min38) {',
        "    $dst = Join-Path $slot ('dsh-primary-runtime\\' + $rel)",
        '    $d = Split-Path -Parent $dst',
        '    if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }',
        '    if ($pySrc -contains $rel) { [IO.File]::WriteAllText($dst, $pyText, $enc) }',
        '    else { [IO.File]::WriteAllBytes($dst, $binBytes) }',
        '  }',
        '  $fpBad = @()',
        "  foreach ($rel in $pySrc) { if (Test-SyncExtraSecret (Join-Path $slot ('dsh-primary-runtime\\' + $rel))) { $fpBad += $rel } }",
        '  $res.secretFpOk = ($fpBad.Count -eq 0)',
        "  $trueDir = Join-Path $fx 'secrets'",
        '  New-Item -ItemType Directory -Path $trueDir -Force | Out-Null',
        '  $trueCases = @(',
        "    @('api_key.py', 'api_key = \"AKIAIOSFODNN7EXAMPLE12345\"'),",
        "    @('bearer.js', 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnop'),",
        "    @('privkey.pyi', 'private_key = \"-----BEGIN RSA PRIVATE KEY-----\"'),",
        "    @('cred.json', '{\"accessToken\": \"eyJhbGciOiJIUzI1NiJ9.ABCDEF123456\"}')",
        '  )',
        '  $trueBad = @()',
        '  foreach ($tc in $trueCases) {',
        '    $p = Join-Path $trueDir $tc[0]',
        '    [IO.File]::WriteAllText($p, $tc[1], $enc)',
        '    if (-not (Test-SyncExtraSecret $p)) { $trueBad += $tc[0] }',
        '  }',
        '  $res.secretTrueOk = ($trueBad.Count -eq 0)',
        "  $got = @(Get-PluginDataFiles $slot $cfg '' $T 'dsh-runtimes')",
        '  $res.captured = $got.Count',
        "  $repoSlot = Join-Path $fx 'repo\\dsh-runtimes'",
        '  foreach ($g in $got) {',
        '    $dst = Join-Path $repoSlot $g.rel',
        '    $d = Split-Path -Parent $dst',
        '    if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }',
        '    [IO.File]::Copy($g.full, $dst, $true)',
        '  }',
        "  $outDir = Join-Path $fx 'bundles'",
        "  $pkgs = @(New-BundlePackages $repoSlot $outDir 'plugin-data:dsh-runtimes' 'p2fixture000001' 80 94)",
        '  $res.packed = $pkgs.Count',
        "  $restore = Join-Path $fx 'restored'",
        '  New-Item -ItemType Directory -Path $restore -Force | Out-Null',
        "  $tar = 'C:\\Windows\\System32\\tar.exe'",
        '  foreach ($p in $pkgs) {',
        '    & $tar -xzf (Join-Path $outDir ([string]$p.Name)) -C $restore | Out-Null',
        "    if ($LASTEXITCODE -ne 0) { throw ('tar 解压失败：' + $p.Name) }",
        '  }',
        "  $res.restored = @([IO.Directory]::EnumerateFiles($restore, '*', [IO.SearchOption]::AllDirectories) | Where-Object { (Split-Path -Leaf $_) -ne '__bundle_mtimes.json' }).Count",
        "  $binPath = Join-Path $fx 'hash.bin'",
        "  $txtPath = Join-Path $fx 'hash.txt'",
        '  [IO.File]::WriteAllBytes($binPath, $binBytes)',
        '  [IO.File]::WriteAllText($txtPath, "line1`r`nline2`r`n", $enc)',
        "  $res.hashBinOk = ((Get-BundleNormalizedHash $binPath @('.bin')) -eq (Get-FileHash -LiteralPath $binPath -Algorithm SHA256).Hash)",
        "  $res.hashTextOk = ((Get-BundleNormalizedHash $txtPath @('.bin')) -eq (Get-BundleSha256Text (\"line1`nline2`n\")))",
        "  $dshHome = Join-Path $env:USERPROFILE '.dsh'",
        '  $boot = Test-PrimaryRuntimeBootstrap $dshHome',
        "  $probe = Join-Path $dshHome 'dsh-runtimes\\dsh-primary-runtime\\dependencies\\pnpm\\bin\\pnpm.mjs'",
        '  $res.probeOk = ($boot.Ready -and (Test-Path -LiteralPath $probe -PathType Leaf))',
        '} catch { $res.error = $_.Exception.Message }',
        '[System.IO.File]::WriteAllText("__RESULT__", ($res | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))',
      ].join('\n')
        .replace('__COMMON__', join(hereSelf2(), '..', 'runtime', 'dsh-sync-common.ps1'))
        .replace('__BUNDLE__', join(hereSelf2(), '..', 'runtime', 'dsh-bundle.ps1'))
        .replace('__MIN38__', min38Lines)
        .replace('__FXDIR__', p2Dir)
        .replace('__RESULT__', p2Result)
      const p2File = join(p2Dir, 'probe.ps1')
      writeFileSync(p2File, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(p2Script, 'utf8')]))
      const p2Run = existsSync(ps5)
        ? spawnSync(ps5, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', p2File], { encoding: 'utf8' })
        : { status: -1, stderr: 'PS5.1 not found' }
      let p2Obj = {}
      try { p2Obj = JSON.parse(readFileSync(p2Result, 'utf8')) } catch { }
      check('0.4.109 P2 最小 38 夹具 capture→New-BundlePackages→还原：文件数 +38 且 hash 口径正确',
        p2Run.status === 0 && p2Obj.captured === 38 && p2Obj.packed >= 1 && p2Obj.restored === 38
        && p2Obj.hashBinOk === true && p2Obj.hashTextOk === true && !p2Obj.error,
        `${p2Run.status} ${JSON.stringify(p2Obj)} ${(p2Run.stderr || '').trim().slice(0, 240)}`)
      const rtDeps = join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies')
      const nodeBin = join(rtDeps, 'node', 'bin', 'node.exe')
      const pyBin = join(rtDeps, 'python', 'python.exe')
      const nv = existsSync(nodeBin) ? spawnSync(nodeBin, ['-v'], { encoding: 'utf8' }) : { status: -1 }
      const pv = existsSync(pyBin) ? spawnSync(pyBin, ['-V'], { encoding: 'utf8' }) : { status: -1 }
      check('0.4.109 P2 断言：runtime 白名单 / 负样本 / secret 误伤与真凭据 / Repair 探针 / node -v & python -V',
        p2Obj.skipOk === true && p2Obj.negOk === true && p2Obj.otherOk === true
        && p2Obj.secretFpOk === true && p2Obj.secretTrueOk === true && p2Obj.probeOk === true
        && nv.status === 0 && /^v\d+/.test(String(nv.stdout || '').trim())
        && pv.status === 0 && /Python 3\./.test(String((pv.stdout || '') + (pv.stderr || '')).trim()),
        `${JSON.stringify(p2Obj)} node=${nv.status}:${String(nv.stdout || '').trim()} python=${pv.status}:${String((pv.stdout || '') + (pv.stderr || '')).trim()}`)
    } finally { rmSync(fx108, { recursive: true, force: true }) }
  }

  // --- B5：node --check 四项 + clientcheck ---
  const root = hereSelf2()
  const four = ['index.js', 'client.js', 'tools/selftest.mjs', 'tools/clientcheck.mjs']
  for (const rel of four) {
    const r = spawnSync(process.execPath, ['--check', join(root, '..', rel)], { encoding: 'utf8' })
    check(`B5 node --check ${rel}`, r.status === 0, (r.stderr || '').trim().slice(0, 200))
  }
  const cc = spawnSync(process.execPath, [join(root, 'clientcheck.mjs')], { encoding: 'utf8' })
  check('B5 tools/clientcheck.mjs EXIT=0', cc.status === 0,
    `${cc.status} ${(cc.stdout || '').trim().slice(-200)} ${(cc.stderr || '').trim().slice(0, 200)}`)

  // --- 0.5.02：数据根 / v3 工作区登记表 / 记忆目录跟随 / 迁移 ---
  {
    const plugin = join(root, '..')
    const txt = (p) => { try { return readFileSync(join(plugin, p), 'utf8').replace(/^\uFEFF/, '') } catch { return '' } }
    const common = txt('runtime/dsh-sync-common.ps1')
    const cap = txt('runtime/capture.ps1')
    const app = txt('runtime/apply.ps1')
    const ws = txt('runtime/workspace-storage.ps1')
    const idx = txt('index.js')
    const cli = txt('client.js')

    check('0.5.02 common 提供数据根解析（Resolve-DataRoot/Test-DataRootPath/Save-DataRoot）',
      /function Resolve-DataRoot/.test(common) && /function Test-DataRootPath/.test(common) && /function Save-DataRoot/.test(common))
    check('0.5.02 common 优先级：面板 → 本机工作区父目录众数 → 默认派生值',
      /Get-WorkspaceParentMode/.test(common) && common.indexOf('Get-WorkspaceParentMode') < common.indexOf('function Save-DataRoot'))
    check('0.5.02 common 拒绝把数据根放进安装目录 / .dsh / 盘符根',
      /不能放在客户端安装目录/.test(common) || /不能是盘符根/.test(common))
    check('0.5.02 common 提供 v3 登记表读写（Get-WorkspaceStorageProfile/Set-WorkspacePathInTables）',
      /function Get-WorkspaceStorageProfile/.test(common) && /function Set-WorkspacePathInTables/.test(common))
    check('0.5.02 common 提供记忆目录解析与对齐（Get-MnemonDataDirInfo/Set-CordisDataDir）',
      /function Get-MnemonDataDirInfo/.test(common) && /function Set-CordisDataDir/.test(common))
    check('0.5.02 common 提供原子写与迁移（Write-TextAtomic/Move-WorkspaceToDataRoot）',
      /function Write-TextAtomic/.test(common) && /function Move-WorkspaceToDataRoot/.test(common))
    check('0.5.02 common 兼容开关默认 6 项全开',
      ['roots.v3Adapter', 'roots.dataRootFromPanel', 'roots.mnemonFromConfig', 'roots.autoHealLinks', 'roots.preferLocalPath', 'roots.atomicWrite'].every((k) => common.includes(`'${k}'`)))
    check('0.5.02 capture 接入数据根 + v3 路径映射',
      /Resolve-DataRoot/.test(cap) && /Get-WorkspacePathMap/.test(cap) && /Get-MnemonDataDirInfo/.test(cap))
    check('0.5.02 capture 工作区在安装目录内会记 in-app-root 告警',
      /in-app-root/.test(cap))
    check('0.5.02 apply 接入数据根 + 路径决策表（本机优先 / 落点撞车保护）',
      /Resolve-DataRoot/.test(app) && /preferLocal/.test(app) && /localPathById/.test(app))
    check('0.5.02 apply 写 v3 走 environments、写 v2 走 path（不跨结构双写）',
      /Set-WorkspacePathInTables/.test(app) && /wsSchema/.test(app))
    check('0.5.02 apply 落盘用原子写并逐条容错（单文件失败不中断）',
      /Write-TextAtomic/.test(app) && /workspace-unavailable/.test(app))
    check('0.5.02 apply 铺完 profile 后把记忆目录对齐到本机',
      /Set-CordisDataDir/.test(app))
    check('0.5.02 workspace-storage.ps1 存在且四种 action 齐全',
      /Action = 'inspect'/.test(ws) && /'migrate'/.test(ws) && /'setpolicy'/.test(ws) && /'setcompat'/.test(ws))
    check('0.5.02 workspace-storage.ps1 只往 stdout 写一行 JSON',
      /\[Console\]::Out\.Write\(\$json\)/.test(ws) && !/^Write-Output/m.test(ws))
    check('0.5.02 index.js 有 v3 路径解析（workspacePathOfEntry 读 environments）',
      /function workspacePathOfEntry/.test(idx) && /tables\.environments/.test(idx))
    check('0.5.02 index.js 注册了 /config-sync/workspace-storage 路由',
      /ROUTE_WORKSPACE_STORAGE = '\/config-sync\/workspace-storage'/.test(idx))
    check('0.5.02 index.js roots 保存不再丢未知键（...prev）',
      /\.\.\.prev,/.test(idx) && /dataRootSource = 'panel'/.test(idx))
    check('0.5.02 index.js 数据根校验（不能落进安装目录/.dsh/盘符根）',
      /function checkDataRoot/.test(idx) && /cannot live inside the client install folder/.test(idx))
    check('0.5.02 client.js 有工作区存储卡与三个调用动作',
      /function WorkspaceStorageCard/.test(cli) && /callWorkspaceStorage/.test(cli) && /action: 'migrate'/.test(cli) && /action: 'setpolicy'/.test(cli) && /action: 'setcompat'/.test(cli))
    check('0.5.02 client.js 本机路径卡带数据根与记忆目录行',
      /M\('数据根', 'Data root'\)/.test(cli) && /M\('记忆目录', 'Memory folder'\)/.test(cli))
    check('0.5.02 client.js 迁移前要确认，且默认在旧位置留链接',
      /确认迁移/.test(cli) && /useState\(true\)/.test(cli))
  }
}

cleanupIsolatedHome()
process.exit(failures === 0 ? 0 : 1)
