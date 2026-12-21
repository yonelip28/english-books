// tools/closure.js — which top-level declarations of app.jsx does a function really need? (used to build the server-side
// backup writer from the app's own code). usage: node tools/closure.js entryName [excludeName ...]
const ts = require('/home/claude/.npm-global/lib/node_modules/typescript');
const fs = require('fs');
const src = fs.readFileSync(new URL('../src/app.jsx', 'file://' + __dirname + '/').pathname, 'utf8');
const sf = ts.createSourceFile('app.jsx', src, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JSX);
const decls = new Map();
for (const st of sf.statements) {
  const names = [];
  if (ts.isFunctionDeclaration(st) && st.name) names.push(st.name.text);
  else if (ts.isVariableStatement(st)) st.declarationList.declarations.forEach((d) => ts.isIdentifier(d.name) && names.push(d.name.text));
  else continue;
  for (const n of names) decls.set(n, st);
}
function idsOf(node) {
  const out = new Set();
  (function walk(n) { if (ts.isIdentifier(n)) out.add(n.text); ts.forEachChild(n, walk); })(node);
  return out;
}
function closure(entry, exclude) {
  const seen = new Set(), order = [];
  (function visit(name) {
    if (seen.has(name) || exclude.has(name) || !decls.has(name)) return;
    seen.add(name);
    for (const id of idsOf(decls.get(name))) if (id !== name) visit(id);
    order.push(name);
  })(entry);
  return order;
}
module.exports = { decls, closure, src, sf, ts };
if (require.main === module) {
  const [entry, ...ex] = process.argv.slice(2);
  const order = closure(entry, new Set(ex));
  console.log(order.map((n) => `${n}(${decls.get(n).getText().length})`).join(' '));
  console.log('total chars', order.reduce((s, n) => s + decls.get(n).getText().length, 0));
}
