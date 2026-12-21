#!/usr/bin/env node
/* =====================================================================
 * build-map.js — construit les données de carte d'une région
 * ---------------------------------------------------------------------
 * Node >= 18, zéro dépendance.
 *
 *   node tools/build-map.js regions/annecy.json            (tout)
 *   node tools/build-map.js regions/annecy.json elev       (relief seul)
 *   node tools/build-map.js regions/annecy.json osm        (OSM seul)
 *   node tools/build-map.js regions/annecy.json pack       (empaquetage)
 *
 * Sources :
 *   - Relief : tuiles Terrarium (AWS Open Data, Mapzen/Tilezen)
 *   - Routes, bâtiments, sol : OpenStreetMap via Overpass API
 *
 * Sortie : data/<id>.map.json  { meta: {...}, blob: "<base64 gzip>" }
 * Les réponses brutes sont mises en cache dans data/cache/ : on peut
 * relancer "pack" autant qu'on veut sans retélécharger.
 * ===================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, 'data', 'cache');
fs.mkdirSync(CACHE, { recursive: true });

const regionFile = process.argv[2] || 'regions/annecy.json';
const stage = process.argv[3] || 'all';
const R = JSON.parse(fs.readFileSync(path.resolve(ROOT, regionFile), 'utf8'));
const [S, W, N, E] = R.bbox;

/* ---------- Projection locale (mètres, origine coin haut-gauche) ---------- */
const LAT0 = (S + N) / 2;
const KY = 111195;                       // m par degré de latitude
const KX = KY * Math.cos(LAT0 * Math.PI / 180);
const WORLD_W = (E - W) * KX, WORLD_H = (N - S) * KY;
const px = lon => (lon - W) * KX;
const py = lat => (N - lat) * KY;
const log = (...a) => console.log('[build]', ...a);

/* =====================================================================
 * PNG minimal (décodage RGB/RGBA 8 bits, suffisant pour Terrarium)
 * ===================================================================== */
function decodePNG(buf) {
  let p = 8, w, h, ct, idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; if (data[8] !== 8) throw new Error('PNG non 8 bits'); }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : (() => { throw new Error('PNG type ' + ct); })();
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(w * h * bpp), stride = w * bpp;
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y ? out[dst - stride + x] : 0;
      const c = x >= bpp && y ? out[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[dst + x] = v & 255;
    }
  }
  return { w, h, bpp, data: out };
}

/* =====================================================================
 * Téléchargement avec cache disque + nouvelles tentatives
 * ===================================================================== */
async function fetchCached(name, url, opts = {}) {
  const f = path.join(CACHE, name);
  if (fs.existsSync(f)) return fs.readFileSync(f);
  const TRIES = 60;
  for (let i = 0; i < TRIES; i++) {
    try {
      const u = Array.isArray(url) ? url[i % url.length] : url;
      const r = await fetch(u, opts);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const b = Buffer.from(await r.arrayBuffer());
      if (opts.validate && !opts.validate(b)) throw new Error('réponse invalide : ' + b.toString('utf8', 0, 300).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160));
      fs.writeFileSync(f, b);
      return b;
    } catch (e) {
      log('  échec', name, e.message, i < TRIES - 1 ? '→ nouvel essai' : '');
      if (i === TRIES - 1) throw e;
      await new Promise(r => setTimeout(r, Math.min(120000, 10000 * (i + 1))));   // Overpass : on reste poli
    }
  }
}

/* =====================================================================
 * 1) RELIEF — grille régulière en mètres, échantillonnée sur Terrarium
 * ===================================================================== */
async function buildElevation() {
  const Z = R.elevZoom || 13, CELL = R.elevCell || 20;
  const n = 2 ** Z;
  const tx = lon => (lon + 180) / 360 * n;
  const ty = lat => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n; };
  const x0 = Math.floor(tx(W)), x1 = Math.floor(tx(E)), y0 = Math.floor(ty(N)), y1 = Math.floor(ty(S));
  log(`relief : tuiles z${Z} x ${x0}-${x1}, y ${y0}-${y1} (${(x1 - x0 + 1) * (y1 - y0 + 1)} tuiles)`);
  const tiles = {};
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const b = await fetchCached(`terrarium_${Z}_${x}_${y}.png`, `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`);
    tiles[x + '_' + y] = decodePNG(b);
  }
  // altitude en un point "pixel global" (fx, fy) — bilinéaire
  const at = (fx, fy) => {
    const X = Math.floor(fx), Y = Math.floor(fy);
    const g = (gx, gy) => {
      const t = tiles[Math.floor(gx / 256) + '_' + Math.floor(gy / 256)];
      const i = ((gy & 255) * 256 + (gx & 255)) * t.bpp;
      return t.data[i] * 256 + t.data[i + 1] + t.data[i + 2] / 256 - 32768;
    };
    const ax = fx - X, ay = fy - Y;
    return (g(X, Y) * (1 - ax) + g(X + 1, Y) * ax) * (1 - ay) + (g(X, Y + 1) * (1 - ax) + g(X + 1, Y + 1) * ax) * ay;
  };
  const gw = Math.ceil(WORLD_W / CELL) + 1, gh = Math.ceil(WORLD_H / CELL) + 1;
  const hm = new Float32Array(gw * gh);
  let mn = 1e9, mx = -1e9;
  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
    const lon = W + i * CELL / KX, lat = N - j * CELL / KY;
    const v = at(tx(lon) * 256 - 0.5, ty(lat) * 256 - 0.5);
    hm[j * gw + i] = v; if (v < mn) mn = v; if (v > mx) mx = v;
  }
  log(`relief : grille ${gw}×${gh} à ${CELL} m, altitude ${mn.toFixed(0)}–${mx.toFixed(0)} m`);
  fs.writeFileSync(path.join(CACHE, 'elev.json'), JSON.stringify({ gw, gh, cell: CELL, min: mn, max: mx, data: Array.from(hm, v => Math.round(v * 2)) }));
}

/* =====================================================================
 * 2) OSM — requêtes Overpass découpées par thème
 * ===================================================================== */
// plusieurs serveurs publics : on passe au suivant quand l'un est saturé
const OVERPASS = R.overpass || ['https://overpass-api.de/api/interpreter'];   // miroirs (kumi.systems, private.coffee) à remettre quand ils remarcheront
// Une seule requête par tuile (tous thèmes) : quand les serveurs sont saturés,
// chaque requête acceptée doit rapporter un maximum.
const QUERY = [
  'way["highway"]["highway"!~"footway|steps|corridor|elevator|proposed|construction|platform|bus_stop"]',
  'way["building"]', 'relation["building"]["type"="multipolygon"]',
  'way["landuse"]', 'relation["landuse"]', 'way["natural"]', 'relation["natural"]', 'way["leisure"]', 'relation["leisure"]',
  'way["amenity"="parking"]', 'way["man_made"="pier"]',
  'way["waterway"]', 'relation["waterway"]', 'way["water"]', 'relation["water"]',
  'way["railway"]', 'way["aerialway"]', 'node["place"]', 'node["natural"~"peak|saddle"]', 'node["mountain_pass"="yes"]',
].join(';');
// répartition des éléments reçus par thème (fichiers lus par l'empaquetage)
const THEMES = {
  roads: t => !!t.highway,
  buildings: t => !!t.building,
  land: t => !!(t.landuse || t.natural || t.leisure || t.amenity === 'parking' || t.man_made === 'pier'),
  water: t => !!(t.waterway || t.water),
  misc: t => !!(t.railway || t.aerialway || t.place || t.mountain_pass || t.natural === 'peak' || t.natural === 'saddle'),
};
// La zone est découpée en tuiles (T×T), fusionnées ensuite sans doublons.
async function fetchOSM() {
  const T = R.osmTiles || 2;
  const merged = new Map();
  for (let ty = 0; ty < T; ty++) for (let tx = 0; tx < T; tx++) {
    const s = S + (N - S) * ty / T, n = S + (N - S) * (ty + 1) / T;
    const w = W + (E - W) * tx / T, e = W + (E - W) * (tx + 1) / T;
    const body = `[out:json][timeout:600][maxsize:2147483648][bbox:${s},${w},${n},${e}];(${QUERY.split(';').map(x => x + ';').join('')});out geom qt;`;
    const b = await fetchCached(`osm_${R.id}_all${T}_${tx}_${ty}.json`, OVERPASS, {
      method: 'POST', body: 'data=' + encodeURIComponent(body),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'annecy-racer-map-builder/0.1' },
      validate: b => { try { const j = JSON.parse(b.toString('utf8')); return Array.isArray(j.elements) && !j.remark?.includes('error'); } catch (e) { return false; } },
    });
    for (const el of JSON.parse(b.toString('utf8')).elements) {
      const id = el.type + el.id, prev = merged.get(id);
      // une relation coupée par la tuile n'a que ses membres proches : on garde la plus complète
      if (!prev || (el.members && prev.members && el.members.length > prev.members.length)) merged.set(id, el);
      else if (el.members && prev.members) {        // compléter les géométries manquantes
        const have = new Set(prev.members.filter(m => m.geometry).map(m => m.ref));
        for (const m of el.members) if (m.geometry && !have.has(m.ref)) { const pm = prev.members.find(x => x.ref === m.ref && x.type === m.type); if (pm) pm.geometry = m.geometry; }
      }
    }
    log(`OSM tuile ${tx},${ty} : ${(b.length / 1e6).toFixed(1)} Mo`);
  }
  for (const [k, pred] of Object.entries(THEMES)) {
    const els = [...merged.values()].filter(e => e.tags && pred(e.tags));
    fs.writeFileSync(path.join(CACHE, `osm_${R.id}_${k}.json`), JSON.stringify({ elements: els }));
    log(`OSM ${k} : ${els.length} éléments`);
  }
}


/* =====================================================================
 * 2 bis) IGN BD TOPO — alternative à Overpass (Géoplateforme, WFS)
 *   Licence Ouverte Etalab 2.0. Les objets IGN sont traduits en
 *   éléments "façon OSM" (tags highway, building, natural…) : le reste
 *   du pipeline ne voit pas la différence.
 * ===================================================================== */
const IGN_WFS = 'https://data.geopf.fr/wfs/ows';
const IGN_LAYERS = {
  troncon_de_route: 'nature,importance,fictif,position_par_rapport_au_sol,etat_de_l_objet,nombre_de_voies,largeur_de_chaussee,sens_de_circulation,urbain,acces_vehicule_leger,nom_collaboratif_gauche,cpx_numero',
  batiment: 'nature,usage_1,hauteur,nombre_d_etages,etat_de_l_objet,construction_legere',
  zone_de_vegetation: 'nature',
  surface_hydrographique: 'nature,position_par_rapport_au_sol',
  troncon_hydrographique: 'nature,fictif,position_par_rapport_au_sol',
  zone_d_habitation: 'nature,importance,toponyme',
  terrain_de_sport: 'nature',
  cimetiere: 'nature',
  zone_d_activite_ou_d_interet: 'categorie,nature,toponyme',
  construction_surfacique: 'nature',
  troncon_de_voie_ferree: 'nature,position_par_rapport_au_sol,etat_de_l_objet',
  detail_orographique: 'nature,toponyme',
};
async function fetchIGNLayer(layer, props) {
  const PAGE = 5000, feats = [];
  for (let page = 0; ; page++) {
    const q = new URLSearchParams({
      SERVICE: 'WFS', VERSION: '2.0.0', REQUEST: 'GetFeature', TYPENAMES: 'BDTOPO_V3:' + layer,
      OUTPUTFORMAT: 'application/json', SRSNAME: 'CRS:84', COUNT: PAGE, STARTINDEX: page * PAGE, SORTBY: 'cleabs',
      PROPERTYNAME: props + ',geometrie', BBOX: `${S},${W},${N},${E},urn:ogc:def:crs:EPSG::4326`,
    });
    const b = await fetchCached(`ign_${R.id}_${layer}_${page}.json`, IGN_WFS + '?' + q, {
      headers: { 'User-Agent': 'annecy-racer-map-builder/0.1' },
      validate: b => { try { return Array.isArray(JSON.parse(b.toString('utf8')).features); } catch (e) { return false; } },
    });
    const j = JSON.parse(b.toString('utf8'));
    feats.push(...j.features);
    if (j.features.length < PAGE) break;
  }
  log(`IGN ${layer} : ${feats.length} objets`);
  return feats;
}
const ll = c => ({ lon: c[0], lat: c[1] });
const polysOf = g => !g ? [] : g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
function ignRoadTags(p) {
  const n = p.nature, imp = +p.importance;
  if (p.fictif || (p.etat_de_l_objet && p.etat_de_l_objet !== 'En service')) return null;
  let hw = null;
  if (n === 'Type autoroutier') hw = 'motorway';
  else if (n === 'Route empierrée' || n === 'Chemin') hw = 'track';
  else if (n === 'Sentier') hw = 'path';
  else if (n === 'Piste cyclable') hw = 'cycleway';
  else if (/^Route à|^Rond-point|^Bretelle|^Quasi-autoroute/.test(n))
    hw = n === 'Quasi-autoroute' ? 'trunk' : ['', 'trunk', 'primary', 'secondary', 'tertiary', p.urbain ? 'residential' : 'unclassified', 'service'][imp] || 'service';
  if (!hw) return null;
  if (p.acces_vehicule_leger === 'Physiquement impossible' && hw !== 'path') hw = 'path';
  const t = { highway: hw };
  if (n === 'Rond-point') t.junction = 'roundabout';
  if (n === 'Route empierrée') t.surface = 'gravel';
  if (n === 'Chemin') t.surface = 'ground';
  if (p.sens_de_circulation === 'Sens direct' || p.sens_de_circulation === 'Sens inverse') t.oneway = 'yes';
  const pos = parseInt(p.position_par_rapport_au_sol) || 0;
  if (pos > 0) { t.bridge = 'yes'; t.layer = String(pos); }
  if (pos < 0) { t.tunnel = 'yes'; t.layer = String(pos); }
  if (p.nombre_de_voies) t.lanes = String(p.nombre_de_voies);
  if (p.largeur_de_chaussee > 0) t.width = String(p.largeur_de_chaussee);
  const nm = p.nom_collaboratif_gauche || p.cpx_numero;
  if (nm) t.name = nm.toLowerCase().replace(/(^|[\s'-])\S/g, c => c.toUpperCase()).replace(/\b(De|Du|Des|La|Le|Les|Et|D'|L')\b/g, w => w.toLowerCase());
  return t;
}
function ignBuildingTags(p) {
  if (p.etat_de_l_objet && p.etat_de_l_objet !== 'En service') return null;
  const u = p.usage_1 || '', n = p.nature || '';
  let b = 'yes';
  if (u === 'Religieux' || /Eglise|Église|Chapelle/.test(n)) b = 'church';
  else if (/Tour|donjon|Château/.test(n)) b = 'castle';
  else if (n === 'Serre' || n === 'Silo') b = 'shed';
  else if (u === 'Industriel') b = 'industrial';
  else if (u === 'Agricole') b = 'farm';
  else if (u === 'Commercial et services') b = 'commercial';
  else if (u === 'Annexe' || p.construction_legere) b = 'shed';
  else if (u === 'Résidentiel' && (p.hauteur > 11 || p.nombre_d_etages > 3)) b = 'apartments';
  else if (u === 'Résidentiel') b = 'house';
  const t = { building: b };
  if (p.hauteur > 0) t.height = String(p.hauteur);
  else if (p.nombre_d_etages > 0) t['building:levels'] = String(p.nombre_d_etages);
  return t;
}
const VEG = {
  'Bois': { natural: 'wood', leaf_type: 'mixed' }, 'Forêt fermée de feuillus': { natural: 'wood', leaf_type: 'broadleaved' },
  'Forêt fermée de conifères': { natural: 'wood', leaf_type: 'needleleaved' }, 'Forêt fermée mixte': { natural: 'wood', leaf_type: 'mixed' },
  'Forêt ouverte': { natural: 'wood', leaf_type: 'mixed' }, 'Peupleraie': { natural: 'wood', leaf_type: 'broadleaved' },
  'Haie': { natural: 'scrub' }, 'Lande ligneuse': { natural: 'heath' }, 'Verger': { landuse: 'orchard' }, 'Vigne': { landuse: 'vineyard' },
};
async function fetchIGN() {
  const L = {};
  for (const [layer, props] of Object.entries(IGN_LAYERS)) L[layer] = await fetchIGNLayer(layer, props);
  let id = 0;
  const els = [];
  const addArea = (tags, g) => {
    for (const poly of polysOf(g)) {
      if (!poly[0] || poly[0].length < 4) continue;
      if (poly.length === 1) els.push({ type: 'way', id: ++id, tags, geometry: poly[0].map(ll) });
      else els.push({ type: 'relation', id: ++id, tags: { ...tags, type: 'multipolygon' }, members: poly.map((r, i) => ({ type: 'way', ref: ++id, role: i ? 'inner' : 'outer', geometry: r.map(ll) })) });
    }
  };
  const addLine = (tags, g) => {
    const lines = !g ? [] : g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const c of lines) if (c.length >= 2) els.push({ type: 'way', id: ++id, tags, geometry: (tags._rev ? c.slice().reverse() : c).map(ll) });
  };
  const addNode = (tags, c) => els.push({ type: 'node', id: ++id, tags, lon: c[0], lat: c[1] });
  for (const f of L.troncon_de_route) { const t = ignRoadTags(f.properties); if (t) { if (f.properties.sens_de_circulation === 'Sens inverse') t._rev = 1; addLine(t, f.geometry); delete t._rev; } }
  for (const f of L.batiment) { const t = ignBuildingTags(f.properties); if (t) for (const poly of polysOf(f.geometry)) els.push({ type: 'way', id: ++id, tags: t, geometry: poly[0].map(ll) }); }
  for (const f of L.zone_de_vegetation) { const t = VEG[f.properties.nature]; if (t) addArea(t, f.geometry); }
  for (const f of L.surface_hydrographique) if ((parseInt(f.properties.position_par_rapport_au_sol) || 0) >= 0) addArea({ natural: 'water' }, f.geometry);
  for (const f of L.troncon_hydrographique) { const p = f.properties; if (!p.fictif && (parseInt(p.position_par_rapport_au_sol) || 0) >= 0) addLine({ waterway: 'stream' }, f.geometry); }
  for (const f of L.zone_d_habitation) {
    const p = f.properties; if (/^Commune/.test(p.toponyme || '')) continue;
    if (p.nature === 'Lieu-dit habité' || p.nature === 'Quartier') addArea({ landuse: 'residential' }, f.geometry);
    const ring = polysOf(f.geometry)[0]?.[0]; if (!ring || !p.toponyme) continue;
    const c = [ring.reduce((a, q) => a + q[0], 0) / ring.length, ring.reduce((a, q) => a + q[1], 0) / ring.length];
    const imp = +p.importance;
    const place = p.nature === 'Quartier' ? (imp <= 3 ? 'suburb' : 'neighbourhood') : imp <= 1 ? 'town' : imp === 2 ? 'village' : 'hamlet';
    if (p.nature === 'Lieu-dit habité' || p.nature === 'Quartier') addNode({ place, name: p.toponyme }, c);
  }
  for (const f of L.terrain_de_sport) addArea({ leisure: 'pitch' }, f.geometry);
  for (const f of L.cimetiere) addArea({ landuse: 'cemetery' }, f.geometry);
  for (const f of L.zone_d_activite_ou_d_interet) {
    const n = f.properties.nature || '';
    const t = /Parc|Jardin|Espace public|Square/.test(n) ? { leisure: 'park' } : /Golf/.test(n) ? { leisure: 'golf_course' } : /Camping/.test(n) ? { landuse: 'grass' } : /Plage|Baignade/.test(n) ? { natural: 'beach' } : null;
    if (t) addArea(t, f.geometry);
  }
  for (const f of L.construction_surfacique) if (/Ponton|Débarcadère/.test(f.properties.nature || '')) addArea({ man_made: 'pier' }, f.geometry);
  for (const f of L.troncon_de_voie_ferree) { const p = f.properties; if ((!p.etat_de_l_objet || p.etat_de_l_objet === 'En service') && (parseInt(p.position_par_rapport_au_sol) || 0) >= 0) addLine({ railway: 'rail' }, f.geometry); }
  for (const f of L.detail_orographique) {
    const p = f.properties, g = f.geometry; if (!g || !p.toponyme) continue;
    const c = g.type === 'Point' ? g.coordinates : g.type === 'MultiPoint' ? g.coordinates[0] : null; if (!c) continue;
    if (p.nature === 'Sommet') addNode({ natural: 'peak', name: p.toponyme, ele: c[2] ? String(Math.round(c[2])) : undefined }, c);
    if (p.nature === 'Col') addNode({ mountain_pass: 'yes', name: p.toponyme, ele: c[2] ? String(Math.round(c[2])) : undefined }, c);
  }
  for (const [k, pred] of Object.entries(THEMES)) {
    const sel = els.filter(e => e.tags && pred(e.tags));
    fs.writeFileSync(path.join(CACHE, `osm_${R.id}_${k}.json`), JSON.stringify({ elements: sel }));
    log(`IGN → ${k} : ${sel.length} éléments`);
  }
}

/* =====================================================================
 * 3) EMPAQUETAGE — géométrie simplifiée, quantifiée, binaire gzip
 * ===================================================================== */

// --- Classes de sol (ordre = priorité de dessin, la dernière couvre) ---
const LAND = ['meadow', 'farm', 'urban', 'industrial', 'park', 'scrub', 'grass', 'orchard', 'wetland',
  'forest_broad', 'forest_needle', 'forest_mixed', 'rock', 'scree', 'beach', 'pitch', 'parking', 'water', 'pier'];
const L = Object.fromEntries(LAND.map((n, i) => [n, i]));
function landClass(t) {
  if (t.natural === 'water' || t.water || t.waterway === 'riverbank' || t.landuse === 'reservoir' || t.landuse === 'basin') return t.natural === 'water' || t.water || t.waterway === 'riverbank' ? L.water : L.water;
  if (t.man_made === 'pier') return L.pier;
  if (t.natural === 'wood' || t.landuse === 'forest') {
    const lt = t.leaf_type;
    return lt === 'needleleaved' ? L.forest_needle : lt === 'broadleaved' ? L.forest_broad : L.forest_mixed;
  }
  if (t.natural === 'bare_rock' || t.natural === 'cliff') return L.rock;
  if (t.natural === 'scree' || t.natural === 'shingle') return L.scree;
  if (t.natural === 'beach' || t.natural === 'sand' || t.leisure === 'beach_resort') return L.beach;
  if (t.natural === 'scrub' || t.natural === 'heath') return L.scrub;
  if (t.natural === 'wetland') return L.wetland;
  if (t.natural === 'grassland') return L.meadow;
  if (t.amenity === 'parking') return L.parking;
  if (t.leisure === 'pitch' || t.leisure === 'track' || t.leisure === 'golf_course') return L.pitch;
  if (t.leisure === 'park' || t.leisure === 'garden' || t.landuse === 'recreation_ground' || t.landuse === 'cemetery') return L.park;
  switch (t.landuse) {
    case 'residential': case 'commercial': case 'retail': case 'construction': case 'railway': return L.urban;
    case 'industrial': case 'quarry': case 'garages': return L.industrial;
    case 'farmland': case 'farmyard': return L.farm;
    case 'meadow': case 'village_green': return L.meadow;
    case 'grass': case 'greenfield': return L.grass;
    case 'orchard': case 'vineyard': case 'plant_nursery': case 'allotments': return L.orchard;
  }
  return -1;
}

// --- Types de routes ---
const ROAD = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential',
  'service', 'living_street', 'pedestrian', 'track', 'path', 'cycleway', 'rail'];
const RT = Object.fromEntries(ROAD.map((n, i) => [n, i]));
function roadType(t) {
  let h = t.highway;
  if (!h) return t.railway === 'rail' || t.railway === 'narrow_gauge' ? RT.rail : -1;
  h = h.replace('_link', '');
  if (RT[h] !== undefined) return RT[h];
  if (h === 'footway' || h === 'steps' || h === 'bridleway') return RT.path;
  return -1;
}
const UNPAVED = /^(unpaved|gravel|fine_gravel|dirt|ground|earth|grass|compacted|sand|mud|pebblestone|rock)$/;

// --- Bâtiments ---
const BKIND = ['house', 'apartments', 'commercial', 'industrial', 'church', 'chalet', 'farm', 'civic', 'castle', 'shed'];
function buildingKind(t) {
  const b = t.building;
  if (b === 'church' || b === 'chapel' || b === 'cathedral' || t.amenity === 'place_of_worship') return 4; // church
  if (t.historic === 'castle' || b === 'castle') return 8;
  if (b === 'apartments' || b === 'residential' || b === 'dormitory' || b === 'hotel') return 1;
  if (b === 'commercial' || b === 'retail' || b === 'office' || b === 'supermarket') return 2;
  if (b === 'industrial' || b === 'warehouse' || b === 'hangar') return 3;
  if (b === 'farm' || b === 'barn' || b === 'farm_auxiliary' || b === 'stable' || b === 'cowshed') return 6;
  if (b === 'shed' || b === 'garage' || b === 'garages' || b === 'carport' || b === 'roof' || b === 'hut') return 9;
  if (b === 'school' || b === 'public' || b === 'civic' || b === 'government' || b === 'university' || b === 'hospital' || b === 'train_station') return 7;
  if (b === 'chalet' || b === 'cabin') return 5;
  return 0;
}
function buildingHeight(t, kind) {
  const h = parseFloat(t.height); if (h > 0) return Math.min(h, 60);
  const lv = parseFloat(t['building:levels']); if (lv > 0) return Math.min(lv * 3 + 1.5, 60);
  return [6, 13, 8, 8, 14, 7, 7, 10, 12, 3][kind];
}

// --- Géométrie ---
function simplify(pts, tol) {               // Douglas-Peucker, pts = [[x,y],...]
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]], t2 = tol * tol;
  while (st.length) {
    const [a, b] = st.pop(); let md = 0, mi = -1;
    const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      const [x, y] = pts[i];
      let u = L2 ? ((x - ax) * dx + (y - ay) * dy) / L2 : 0; u = Math.max(0, Math.min(1, u));
      const ex = ax + u * dx - x, ey = ay + u * dy - y, d = ex * ex + ey * ey;
      if (d > md) { md = d; mi = i; }
    }
    if (md > t2) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
const proj = g => g.map(p => [px(p.lon), py(p.lat)]);
const ringArea = r => { let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]); return a / 2; };

// Assemble les membres d'une relation multipolygone en anneaux fermés
function assembleRings(members, role) {
  const segs = members.filter(m => m.type === 'way' && m.geometry && (m.role || 'outer') === role).map(m => m.geometry.filter(Boolean));
  const rings = [];
  const key = p => p.lat.toFixed(7) + ',' + p.lon.toFixed(7);
  while (segs.length) {
    let ring = segs.pop().slice();
    let guard = 0;
    while (key(ring[0]) !== key(ring[ring.length - 1]) && guard++ < 10000) {
      const end = key(ring[ring.length - 1]);
      const i = segs.findIndex(s => key(s[0]) === end || key(s[s.length - 1]) === end);
      if (i < 0) break;
      let s = segs.splice(i, 1)[0];
      if (key(s[0]) !== end) s = s.slice().reverse();
      ring = ring.concat(s.slice(1));
    }
    if (ring.length >= 4) rings.push(ring);
  }
  return rings;
}

// --- Écriture binaire : varints zigzag, coordonnées en demi-mètres ---
class Writer {
  constructor() { this.buf = Buffer.alloc(1 << 20); this.p = 0; }
  grow(n) { if (this.p + n > this.buf.length) { const b = Buffer.alloc(Math.max(this.buf.length * 2, this.p + n)); this.buf.copy(b); this.buf = b; } }
  u8(v) { this.grow(1); this.buf[this.p++] = v; }
  uv(v) { this.grow(10); while (v >= 128) { this.buf[this.p++] = (v & 127) | 128; v = Math.floor(v / 128); } this.buf[this.p++] = v; }
  sv(v) { this.uv(v < 0 ? -2 * v - 1 : 2 * v); }
  pts(pts) {                      // anneau ou ligne : n, puis deltas
    this.uv(pts.length); let lx = 0, ly = 0;
    for (const [x, y] of pts) { const qx = Math.round(x * 2), qy = Math.round(y * 2); this.sv(qx - lx); this.sv(qy - ly); lx = qx; ly = qy; }
  }
  done() { return this.buf.subarray(0, this.p); }
}

function readOSM(k) {
  const f = path.join(CACHE, `osm_${R.id}_${k}.json`);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')).elements;
  // téléchargement incomplet : on fusionne les tuiles déjà reçues (aperçu partiel)
  const parts = fs.readdirSync(CACHE).filter(n => /^osm_.*_all\d_\d+_\d+\.json$/.test(n) && n.startsWith(`osm_${R.id}_`));
  if (!parts.length) { log(`  (pas de cache OSM "${k}" — couche vide)`); return []; }
  log(`  OSM "${k}" partiel : ${parts.length} tuile(s)`);
  const m = new Map();
  for (const n of parts) for (const el of JSON.parse(fs.readFileSync(path.join(CACHE, n), 'utf8')).elements) if (el.tags && THEMES[k](el.tags)) m.set(el.type + el.id, el);
  return [...m.values()];
}
const inWorld = pts => pts.some(([x, y]) => x > -50 && y > -50 && x < WORLD_W + 50 && y < WORLD_H + 50);

function pack() {
  const elev = JSON.parse(fs.readFileSync(path.join(CACHE, 'elev.json'), 'utf8'));
  const w = new Writer();
  const stats = {};

  // -- relief : deltas ligne par ligne, unité 0,5 m
  w.uv(elev.gw); w.uv(elev.gh); w.uv(elev.cell);
  for (let j = 0; j < elev.gh; j++) { let last = 0; for (let i = 0; i < elev.gw; i++) { const v = elev.data[j * elev.gw + i]; w.sv(v - last); last = v; } }

  // -- sol (polygones avec trous)
  const polys = [];
  const addPoly = (cls, outers, inners) => {
    for (const o of outers) {
      let ring = simplify(proj(o), 2);
      if (ring.length < 4 || !inWorld(ring)) continue;
      const area = Math.abs(ringArea(ring));
      if (area < 60) continue;
      polys.push({ cls, area, rings: [ring, ...inners.map(r => simplify(proj(r), 2)).filter(r => r.length >= 4)] });
    }
  };
  const seenLand = new Set();
  for (const e of [...readOSM('land'), ...readOSM('water')]) {
    if (seenLand.has(e.type + e.id)) continue; seenLand.add(e.type + e.id);
    const t = e.tags || {}, c = landClass(t);
    if (c < 0) continue;
    if (e.type === 'way' && e.geometry && e.geometry.length > 3) {
      const g = e.geometry; if (g[0].lat !== g[g.length - 1].lat || g[0].lon !== g[g.length - 1].lon) continue;
      addPoly(c, [g], []);
    } else if (e.type === 'relation' && e.members) {
      const outers = assembleRings(e.members, 'outer'), inners = assembleRings(e.members, 'inner');
      // les trous sont associés à tous les extérieurs : le remplissage evenodd fait le tri
      addPoly(c, outers, outers.length === 1 ? inners : []);
      if (outers.length > 1) for (const r of inners) { /* rare, on les ignore */ }
    }
  }
  // ordre : priorité de classe, puis grandes surfaces d'abord
  polys.sort((a, b) => a.cls - b.cls || b.area - a.area);
  w.uv(polys.length);
  for (const p of polys) { w.u8(p.cls); w.uv(p.rings.length); for (const r of p.rings) w.pts(r); }
  stats.land = polys.length;

  // -- cours d'eau linéaires
  const WW = { river: 14, canal: 8, stream: 3, ditch: 1.5, drain: 1.5 };
  const lines = [];
  for (const e of readOSM('water')) {
    const t = e.tags || {};
    if (e.type !== 'way' || !WW[t.waterway] || !e.geometry || t.tunnel === 'culvert' || t.tunnel === 'yes') continue;
    const pts = simplify(proj(e.geometry), 1.5); if (pts.length < 2 || !inWorld(pts)) continue;
    lines.push({ wd: parseFloat(t.width) || WW[t.waterway], pts });
  }
  w.uv(lines.length);
  for (const l of lines) { w.u8(Math.min(255, Math.round(l.wd * 4))); w.pts(l.pts); }
  stats.waterways = lines.length;

  // -- routes (+ voies ferrées) ; noms dans une table séparée
  const names = [''], nameIdx = { '': 0 };
  const roads = [];
  for (const e of [...readOSM('roads'), ...readOSM('misc')]) {
    if (e.type !== 'way' || !e.geometry) continue;
    const t = e.tags || {}, rt = roadType(t);
    if (rt < 0 || t.area === 'yes' || t.disused || t.abandoned || t.railway === 'abandoned') continue;
    const pts = simplify(proj(e.geometry), 0.8); if (pts.length < 2 || !inWorld(pts)) continue;
    const nm = t.name || t.ref || '';
    if (nameIdx[nm] === undefined) { nameIdx[nm] = names.length; names.push(nm); }
    let flags = 0;
    if (t.oneway === 'yes' || t.junction === 'roundabout' || t.highway === 'motorway') flags |= 1;
    if (t.bridge && t.bridge !== 'no') flags |= 2;
    if (t.tunnel && t.tunnel !== 'no') flags |= 4;
    if ((t.surface && UNPAVED.test(t.surface)) || (rt === RT.track && !t.surface)) flags |= 8;
    if (t.junction === 'roundabout') flags |= 16;
    if (t.surface === 'sett' || t.surface === 'cobblestone' || t.surface === 'paving_stones') flags |= 32;
    const lanes = Math.min(8, parseInt(t.lanes) || 0);
    const layer = Math.max(-3, Math.min(3, parseInt(t.layer) || 0)) + 3;
    roads.push({ rt, flags, lanes, layer, name: nameIdx[nm], maxspeed: parseInt(t.maxspeed) || 0, width: parseFloat(t.width) || 0, pts });
  }
  roads.sort((a, b) => a.layer - b.layer || b.rt - a.rt);
  w.uv(roads.length);
  for (const r of roads) { w.u8(r.rt); w.u8(r.flags); w.u8(r.lanes | (r.layer << 4)); w.uv(r.name); w.u8(Math.min(255, r.maxspeed)); w.u8(Math.min(255, Math.round(r.width * 8))); w.pts(r.pts); }
  stats.roads = roads.length;

  // -- bâtiments (anneau extérieur seulement)
  const blds = [];
  for (const e of readOSM('buildings')) {
    const t = e.tags || {}; if (!t.building || t.building === 'no') continue;
    let g = e.type === 'way' ? e.geometry : (e.members ? (assembleRings(e.members, 'outer')[0]) : null);
    if (!g || g.length < 4) continue;
    let ring = simplify(proj(g), 0.4); ring.pop();
    if (ring.length < 3 || !inWorld(ring)) continue;
    if (ringArea(ring) < 0) ring.reverse();          // orientation homogène
    const area = Math.abs(ringArea(ring)); if (area < 8) continue;
    const kind = buildingKind(t);
    blds.push({ kind, h: buildingHeight(t, kind), ring, roof: t['roof:shape'] === 'flat' ? 1 : 0 });
  }
  w.uv(blds.length);
  for (const b of blds) { w.u8(b.kind | (b.roof << 7)); w.u8(Math.round(b.h * 4)); w.pts(b.ring); }
  stats.buildings = blds.length;

  // -- points d'intérêt (méta JSON, petit)
  const pois = [];
  for (const e of readOSM('misc')) {
    if (e.type !== 'node' || !e.tags) continue;
    const t = e.tags, x = px(e.lon), y = py(e.lat);
    if (x < 0 || y < 0 || x > WORLD_W || y > WORLD_H) continue;
    let kind = null;
    if (t.mountain_pass === 'yes' || t.natural === 'saddle') kind = 'pass';
    else if (t.natural === 'peak') kind = 'peak';
    else if (t.place && /^(city|town|village|suburb|hamlet|quarter|neighbourhood)$/.test(t.place)) kind = t.place;
    if (kind && t.name) pois.push({ k: kind, n: t.name, x: Math.round(x), y: Math.round(y), e: parseInt(t.ele) || undefined });
  }
  stats.pois = pois.length;

  const raw = w.done();
  const gz = zlib.gzipSync(raw, { level: 9 });
  const meta = {
    id: R.id, name: R.name, bbox: R.bbox, lat0: LAT0, kx: KX, ky: KY,
    width: Math.round(WORLD_W), height: Math.round(WORLD_H), elev: { min: elev.min, max: elev.max },
    land: LAND, roads: ROAD, buildings: BKIND, names, pois,
    spawn: { x: Math.round(px(R.spawn.lon)), y: Math.round(py(R.spawn.lat)) },
    checkpoints: Object.fromEntries(Object.entries(R.checkpoints || {}).map(([n, [la, lo]]) => [n, { x: Math.round(px(lo)), y: Math.round(py(la)) }])),
    attribution: ((R.source || 'osm') === 'ign' ? 'Données © IGN BD TOPO (Licence Ouverte Etalab)' : '© OpenStreetMap contributors') + ' · Relief : Mapzen/Tilezen (AWS Open Data)',
  };
  const out = path.join(ROOT, 'data', `${R.id}.map.json`);
  fs.writeFileSync(out, JSON.stringify({ meta, blob: gz.toString('base64') }));
  log('pack :', JSON.stringify(stats));
  log(`pack : binaire ${(raw.length / 1e6).toFixed(2)} Mo → gzip ${(gz.length / 1e6).toFixed(2)} Mo → ${out}`);
}

/* ---------------------------------------------------------------------- */
(async () => {
  log(`région ${R.name} : ${(WORLD_W / 1000).toFixed(1)} × ${(WORLD_H / 1000).toFixed(1)} km`);
  if (stage === 'all' || stage === 'elev') await buildElevation();
  const SRC = R.source || 'osm';
  if ((stage === 'all' && SRC === 'osm') || stage === 'osm') await fetchOSM();
  if ((stage === 'all' && SRC === 'ign') || stage === 'ign') await fetchIGN();
  if (stage === 'all' || stage === 'pack') pack();
})().catch(e => { console.error(e); process.exit(1); });
