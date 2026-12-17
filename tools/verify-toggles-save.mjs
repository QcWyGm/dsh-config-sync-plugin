/**
 * 功能验证：弹窗里「改值 → 保存」这条链路真的能落盘 + 写进仓库。
 *
 *   node tools/verify-toggles-save.mjs
 *
 * 做法与 preview-toggles.mjs 一样用真路由（假 req/res），但 POST 到临时 DSH_HOME + 临时 git 仓库，
 * 不碰真实配置。断言五件事：
 *   1. 默认值就是「两台机器完全一致」该取的取值：GET 里不再有 recommend 字段，
 *      且 safety.localPendingFullScan 的 default 已经是 true（0.4.28 去掉了单独的推荐值）；
 *   2. POST 后 <DshHome>\config-sync-toggles.json 只含与默认不同的项（填默认值时应为空）；
 *   3. <Repo>\settings\config-sync-toggles.json 只含 sync=true 的项，且不含任何仅本机项；
 *   4. 再 POST 一次相同的值，exported=0（内容没变就不重复写盘）；
 *   5. 改一个同步项后仓库文件跟着变，exported=全部 sync=true 项数。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-toggles-save-'))
const dshHome = join(sandbox, 'home')
const repo = join(sandbox, 'repo')
mkdirSync(dshHome, { recursive: true })
mkdirSync(join(dshHome, 'profiles', 'desktop'), { recursive: true })
mkdirSync(repo, { recursive: true })
writeFileSync(join(dshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', version: '1.0.0', dependencies: {} }))
writeFileSync(join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), 'patch: []\n')
// 临时仓库必须满足 isRepoDir（index.js:344 判 apply.ps1 + profile/package.json 同时存在）：
// 只 git init 的话 repoPhase 会判 unusable，resolveRepo 的 pick() 直接跳过它，
// 于是退回自动探测、命中本机真实的 G:\dsh-config —— 测试就写脏真仓库了（踩过一次）。
writeFileSync(join(repo, 'apply.ps1'), '# sandbox stub\n')
mkdirSync(join(repo, 'profile'), { recursive: true })
writeFileSync(join(repo, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', version: '1.0.0' }))
try { execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' }) } catch { }

let failures = 0
const check = (label, cond, detail = '') => {
  if (cond) console.log(`  [OK] ${label}`)
  else { failures++; console.log(`  [X] ${label}${detail ? ' — ' + detail : ''}`) }
}

const routes = new Map()
process.env.DSH_HOME = dshHome
// 关键：resolveRepo 在显式 repoPath 不可用时会退回 settings → 环境变量 → 自动探测，
// 自动探测会命中本机真实的 G:\dsh-config。这里把环境变量也钉死到临时仓库，
// 并在下面断言「本次用的仓库就是临时仓库」，一旦漏了就明确失败而不是悄悄写脏真仓库。
process.env.DSH_CONFIG_REPO = repo
const { apply } = await import('../index.js')
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('apply() 没有注册任何路由')), 5000)
  try {
    apply({
      inject: (names, cb) => cb({
        effect: (fn) => fn(),
        webServer: { register: (route) => { routes.set(route.path, route.handler); clearTimeout(timer); resolve(true); return () => { } } },
        logger: { warn: () => { } },
      }),
    }, { repoPath: repo, profileName: 'desktop', dshHome })
  } catch (e) { reject(e) }
})

function call(method, path, body) {
  const handler = routes.get(path)
  if (!handler) throw new Error('路由未注册：' + path)
  const res = { statusCode: 200, body: '', setHeader: () => { }, end: (c) => { if (c) res.body += c }, destroy: () => { } }
  const handlers = {}
  const req = {
    method, headers: { host: 'localhost:65059', 'accept-language': 'zh-CN', origin: 'http://localhost:65059' },
    destroy: () => { }, on: (e, fn) => { handlers[e] = fn; return req },
  }
  return new Promise((resolve) => {
    const origEnd = res.end
    res.end = (c) => { origEnd(c); resolve({ status: res.statusCode, json: JSON.parse(res.body || '{}') }) }
    handler(req, res)
    setImmediate(() => { if (body) handlers.data?.(JSON.stringify(body)); handlers.end?.() })
  })
}

console.log('== 默认值即推荐值 + 保存链路 ==')
const got = await call('GET', '/config-sync/toggles')
const schema = JSON.parse(readFileSync(join(root, 'toggles-schema.json'), 'utf8'))
const expectedCategories = (schema.categories || []).length
const expectedToggles = (schema.categories || []).reduce((a, c) => a + (c.toggles || []).length, 0)
const expectedSynced = (schema.categories || []).reduce((a, c) => a + (c.toggles || []).filter((t) => t.sync).length, 0)
check(`GET 返回 ${expectedCategories} 类 ${expectedToggles} 项`,
  (got.json.categories || []).length === expectedCategories
    && (got.json.categories || []).reduce((a, c) => a + c.toggles.length, 0) === expectedToggles,
  `${(got.json.categories || []).length} 类 / ${(got.json.categories || []).reduce((a, c) => a + c.toggles.length, 0)} 项`)

// 0.4.28：不再有单独的 recommend 字段，默认值本身就是两机一致该取的取值
let withRec = 0
let withRecWhy = 0
const defValues = {}
let lpfDefault = null
for (const c of got.json.categories || []) {
  for (const t of c.toggles || []) {
    if ('recommend' in t) withRec++
    if ('recommendWhy' in t) withRecWhy++
    defValues[t.id] = t.type === 'list' ? [...(t.default || [])] : t.default
    if (t.id === 'safety.localPendingFullScan') lpfDefault = t.default
  }
}
check('GET 里不再有 recommend 字段', withRec === 0, `仍有 ${withRec} 项`)
check('GET 里不再有 recommendWhy 字段', withRecWhy === 0, `仍有 ${withRecWhy} 项`)
check('safety.localPendingFullScan 的默认值已经是 true（默认=推荐）', lpfDefault === true, String(lpfDefault))

const saved = await call('POST', '/config-sync/toggles', { values: defValues })
check('POST 保存成功', saved.json.ok === true, JSON.stringify(saved.json).slice(0, 160))
check(`saved 计数 = ${expectedToggles}`, saved.json.saved === expectedToggles, String(saved.json.saved))
// 安全断言：确认写的是临时仓库，而不是本机真实的配置仓库
check('写入目标是临时沙箱仓库（没有碰真实仓库）',
  String(saved.json.repoPath || '').startsWith(sandbox), String(saved.json.repoPath))

// 1) 本机文件：只存与默认不同的项 —— 全填默认值时应为空
const localPath = join(dshHome, 'config-sync-toggles.json')
check('本机 config-sync-toggles.json 已写出', existsSync(localPath), localPath)
const local = JSON.parse(readFileSync(localPath, 'utf8'))
const localKeys = Object.keys(local.values || {})
check('全填默认值时本机文件不存任何项', localKeys.length === 0, JSON.stringify(localKeys))

// 2) 仓库文件：只含 sync=true，且不含任何仅本机项
const repoPath = join(repo, 'settings', 'config-sync-toggles.json')
check('仓库 settings/config-sync-toggles.json 已写出', existsSync(repoPath), repoPath)
const repoJson = JSON.parse(readFileSync(repoPath, 'utf8'))
const repoKeys = Object.keys(repoJson.values || {})
const syncIds = new Set()
const localIds = new Set()
for (const c of got.json.categories || []) {
  for (const t of c.toggles || []) (t.sync ? syncIds : localIds).add(t.id)
}
check(`仓库文件项数 = ${expectedSynced}（只写 sync=true）`, repoKeys.length === expectedSynced, `实际 ${repoKeys.length}`)
const leaked = repoKeys.filter((k) => localIds.has(k))
check('仓库文件不含任何「仅本机」项', leaked.length === 0, leaked.join(', '))
check('仓库文件不含 safety.localPendingFullScan（仅本机项）', !('safety.localPendingFullScan' in (repoJson.values || {})))
check('仓库文件含 syncedAt 时间戳', typeof repoJson.syncedAt === 'string' && repoJson.syncedAt.length > 10)

// 3) 再 POST 相同值：内容没变就不重复写盘
const again = await call('POST', '/config-sync/toggles', { values: defValues })
check('相同值再保存一次 exported=0（不重复写盘）', again.json.exported === 0, String(again.json.exported))

// 4) 改动一个同步项 → 仓库文件跟着变
const changed = { ...defValues, 'notices.maxPerGroup': 12 }
const chg = await call('POST', '/config-sync/toggles', { values: changed })
check(`改一项后 exported=${expectedSynced}（重写仓库全量）`, chg.json.exported === expectedSynced, String(chg.json.exported))
const repoJson2 = JSON.parse(readFileSync(repoPath, 'utf8'))
check('仓库文件里 notices.maxPerGroup=12', repoJson2.values?.['notices.maxPerGroup'] === 12, String(repoJson2.values?.['notices.maxPerGroup']))
const local2 = JSON.parse(readFileSync(localPath, 'utf8'))
check('本机文件里只多出被改的那一项', Object.keys(local2.values || {}).length === 1, JSON.stringify(Object.keys(local2.values || {})))

try { rmSync(sandbox, { recursive: true, force: true }) } catch { }
console.log(failures === 0 ? '\n结论：全部通过' : `\n结论：${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
