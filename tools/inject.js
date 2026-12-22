#!/usr/bin/env node
/* inject.js — insère les données de carte dans le gabarit HTML
 *   node tools/inject.js [annecy]  →  dist/annecy-racer.html (un seul fichier autonome) */
'use strict';
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..'), id = process.argv[2] || 'annecy';
const tpl = fs.readFileSync(path.join(ROOT, 'game', 'template.html'), 'utf8');
// garde-fou : le script du jeu doit être syntaxiquement valide
{ const a = tpl.indexOf("<script>\n'use strict'"), b = tpl.indexOf('</script>', a);
  try { new Function(tpl.slice(a + 8, b)); } catch (e) { console.error('[inject] erreur de syntaxe dans game/template.html :', e.message); process.exit(1); } }
const { meta, blob } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', `${id}.map.json`), 'utf8'));
// "</" est neutralisé pour ne pas fermer la balise <script> par accident
const pkf = path.join(ROOT, 'data', `${id}.parkings.json`), parkings = fs.existsSync(pkf) ? fs.readFileSync(pkf, 'utf8') : '[]';
const html = tpl.replace('/*MAPMETA*/', () => JSON.stringify(meta).replace(/<\//g, '<\\/')).replace('/*MAPBLOB*/', () => blob)
  .replace('/*PARKINGS*/', () => parkings.replace(/<\//g, '<\\/'));
fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
const out = path.join(ROOT, 'dist', `${id}-racer.html`);
fs.writeFileSync(out, html);
console.log(`[inject] ${out} — ${(html.length / 1e6).toFixed(2)} Mo`);
