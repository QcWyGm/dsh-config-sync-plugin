/**
 * 验证问题反馈列表能读到「网页直提」的 issue（issue #3）。
 * 用真的 index.js 路由处理器 + 假 req/res，不写任何文件。
 */
const { apply } = await import('../index.js')

const routes = new Map()
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('apply() 没有注册任何路由')), 8000)
  const ctx = {
    inject: (names, cb) => {
      const scoped = {
        effect: (fn) => fn(),
        webServer: {
          register: (route) => { routes.set(route.path, route.handler); clearTimeout(timer); resolve(true); return () => {} },
        },
      }
      cb(scoped)
    },
  }
  apply(ctx, {})
})

const handler = routes.get('/config-sync/feedback')
if (!handler) { console.log('[X] 找不到 /config-sync/feedback 路由'); process.exit(1) }

const res = {
  statusCode: 0,
  headers: {},
  setHeader(k, v) { this.headers[k] = v },
  end(body) { this.body = body },
}
const req = { method: 'GET', url: '/config-sync/feedback', headers: { host: '127.0.0.1' } }

const t0 = Date.now()
await handler(req, res)
const ms = Date.now() - t0
let j = null
try { j = JSON.parse(res.body) } catch (e) { console.log('[X] 返回体不是 JSON：' + String(res.body).slice(0, 200)); process.exit(1) }

console.log('HTTP ' + res.statusCode + '  耗时 ' + ms + 'ms')
console.log('repo=' + j.repo + '  connected=' + j.connected + '  readAnon=' + j.readAnon)
console.log('counts=' + JSON.stringify(j.counts))
console.log('items=' + (j.items || []).length)
if (j.error) console.log('error=' + j.error)
for (const it of (j.items || []).slice(0, 12)) {
  console.log('  #' + it.number + '  viaPlugin=' + it.viaPlugin + '  state=' + it.state + '  labels=[' + (it.labels || []).join(',') + ']  ' + String(it.title).slice(0, 60))
}

const list = j.items || []
const has3 = list.some((x) => x.number === 3)
console.log('')
console.log((has3 ? '[OK] ' : '[X] ') + '列表里能看到 issue #3（网页直提、无 feedback 标签）')
console.log((list.length > 0 ? '[OK] ' : '[X] ') + '列表非空：' + list.length + ' 条')
const webItems = list.filter((x) => !x.viaPlugin)
console.log('[INFO] 其中网页直提 ' + webItems.length + ' 条、面板提交 ' + (list.length - webItems.length) + ' 条')
console.log((j.counts && typeof j.counts.viaWeb === 'number' ? '[OK] ' : '[X] ') + 'counts 里带来源拆分 viaWeb=' + (j.counts && j.counts.viaWeb) + ' viaPlugin=' + (j.counts && j.counts.viaPlugin))
