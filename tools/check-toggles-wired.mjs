// 校验：toggles-schema.json 里每一项开关的 id 是否真的在代码里被引用（避免「开关写了、代码没接」）
// 用法：node tools/check-toggles-wired.mjs [pluginRoot]
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] || path.resolve(import.meta.dirname, '..');
const schema = JSON.parse(fs.readFileSync(path.join(root, 'toggles-schema.json'), 'utf8'));

const files = [];
for (const f of ['index.js', 'client.js']) {
  const p = path.join(root, f);
  if (fs.existsSync(p)) files.push([f, fs.readFileSync(p, 'utf8')]);
}
for (const d of ['runtime', 'tools']) {
  const dir = path.join(root, d);
  if (!fs.existsSync(dir)) continue;
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    if (fs.statSync(p).isFile() && /\.(ps1|mjs|js)$/.test(n)) files.push([`${d}/${n}`, fs.readFileSync(p, 'utf8')]);
  }
}
const all = files.map((f) => f[1]).join('\n');

let total = 0;
const miss = [];
const hits = [];
for (const c of schema.categories) {
  for (const t of c.toggles) {
    total++;
    const quoted = [`'${t.id}'`, `"${t.id}"`, `\`${t.id}\``];
    if (quoted.some((q) => all.includes(q))) hits.push(t.id);
    else miss.push(`${c.id}/${t.id}`);
  }
}

console.log(`开关总数：${total}　代码中已引用：${hits.length}　未引用：${miss.length}`);
if (miss.length) {
  console.log('未接线：');
  for (const m of miss) console.log(`  [X] ${m}`);
  process.exit(1);
}
console.log('结论：全部开关的 id 在代码中都有引用');
process.exit(0);
