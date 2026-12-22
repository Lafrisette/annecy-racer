#!/usr/bin/env node
/* fetch-parkings.js — parkings de la BD TOPO (IGN, équipements de transport)
 *   node tools/fetch-parkings.js [annecy]  →  data/annecy.parkings.json
 *   Licence Ouverte Etalab 2.0. Garde le nom, le type (souterrain ou non) et le contour
 *   (un petit carré « fictif » quand l'IGN ne connaît que l'emplacement). */
'use strict';
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..'), id = process.argv[2] || 'annecy';
const { meta } = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', `${id}.map.json`), 'utf8'));
const [S, W, N, E] = meta.bbox;
(async () => {
  const out = [], PAGE = 5000;
  for (let page = 0; ; page++) {
    const q = new URLSearchParams({
      SERVICE: 'WFS', VERSION: '2.0.0', REQUEST: 'GetFeature', TYPENAMES: 'BDTOPO_V3:equipement_de_transport',
      OUTPUTFORMAT: 'application/json', SRSNAME: 'CRS:84', COUNT: PAGE, STARTINDEX: page * PAGE, SORTBY: 'cleabs',
      PROPERTYNAME: 'nature,nature_detaillee,toponyme,fictif,etat_de_l_objet,geometrie', BBOX: `${S},${W},${N},${E},urn:ogc:def:crs:EPSG::4326`,
    });
    const r = await fetch('https://data.geopf.fr/wfs/ows?' + q, { headers: { 'User-Agent': 'annecy-racer-map-builder/0.1' } });
    const j = await r.json();
    for (const f of j.features) {
      const p = f.properties; if (p.nature !== 'Parking' || (p.etat_de_l_objet && p.etat_de_l_objet !== 'En service')) continue;
      const g = f.geometry, ring = g && (g.type === 'MultiPolygon' ? g.coordinates[0][0] : g.type === 'Polygon' ? g.coordinates[0] : null); if (!ring) continue;
      out.push({ n: p.toponyme || '', ug: /souterrain/i.test(p.nature_detaillee || '') ? 1 : 0, f: p.fictif ? 1 : 0, r: ring.map(c => [+c[0].toFixed(6), +c[1].toFixed(6)]) });
    }
    if (j.features.length < PAGE) break;
  }
  fs.writeFileSync(path.join(ROOT, 'data', `${id}.parkings.json`), JSON.stringify(out));
  console.log(`[parkings] ${out.length} parkings (${out.filter(p => p.ug).length} souterrains, ${out.filter(p => p.n).length} nommés)`);
})();
