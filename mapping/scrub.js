// Saca del HAR la contraseña (y marca el usuario) que se usaron para entrar, antes de que el HAR salga de la máquina.
// Universal: reemplaza el valor en todas sus formas (texto, JSON escapado, urlencoded), no depende del sitio.
const fs = require('fs');
function forms(v) {
  const out = new Set([v, encodeURIComponent(v), encodeURIComponent(v).replace(/%20/g, '+'), JSON.stringify(v).slice(1, -1)]);
  return [...out].filter(x => x && x.length >= 3);
}
function scrubHar(file, secret = process.env.DADI_PASS, user = process.env.DADI_USER) {
  if (!fs.existsSync(file) || !secret) return 0;
  let txt = fs.readFileSync(file, 'utf8'), n = 0;
  const rep = (val, mark) => { for (const f of forms(val)) { const parts = txt.split(f); n += parts.length - 1; txt = parts.join(mark); } };
  rep(secret, '<secreto>');
  if (user && user.length >= 3) rep(user, '<usuario>');
  fs.writeFileSync(file, txt);
  return n;
}
module.exports = { scrubHar };
