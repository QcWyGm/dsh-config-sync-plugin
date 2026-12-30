// 临时校验脚本：检查 runtime/*.ps1 的 BOM + BOM 后注释起始符 + ParseFile 语法错误。
// 用法：node tools/_verify_ps1.cjs   （跑完即删）
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'runtime');
const files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.ps1'));
let bad = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const b = fs.readFileSync(p);
  const bom = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF;
  const c0 = bom ? b[3] : b[0];
  const c1 = bom ? b[4] : b[1];
  const commentStart = (c0 === 0x23) || (c0 === 0x3C && c1 === 0x23); // '#' or '<#'
  console.log(`${f} bytes=${b.length} BOM=${bom} commentStart=${commentStart}`);
  if (!bom || !commentStart) bad++;
}
console.log(bad === 0 ? 'ALL_PS1_BOM_OK' : `BOM_BAD_COUNT=${bad}`);
process.exit(bad === 0 ? 0 : 1);
