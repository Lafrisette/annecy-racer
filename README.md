# Annecy Racer

Jeu de course arcade en monde ouvert sur la vraie carte d'Annecy, du lac et des cols
(Forclaz, Semnoz, Leschaux, Bluffy). Vue de dessus inclinée, pixel art, un seul fichier HTML.

**Jouer :** ouvre `dist/annecy-racer.html` dans un navigateur récent.
**Mettre à jour (Windows) :** double-clic sur `maj.cmd`.

![Vieille ville](docs/apercu-vieille-ville.png)

## Commandes (AZERTY)

| Conduite | |
|---|---|
| Z / ↑ | accélérer |
| S / ↓ | freiner, reculer |
| Q D / ← → | tourner |
| Espace | frein à main (dérive) |
| Maj | boost (se recharge, plus vite en dérive) |
| R | revenir sur la route |
| C | caméra serrée (colle à l'arrière de la voiture) |
| Molette / + − / PgUp PgDn | zoom par paliers entiers (net, jusqu'à 3× plus large) |
| M | carte (vue d'ensemble nord en haut) |
| 1–9 | aller à un lieu |
| T | réglages de conduite en direct (sauvegardés) |
| V | vue libre (ZQSD, molette, A/E pour tourner, R nord en haut) |

Manette : gâchettes = gaz/frein, stick gauche = direction, X/RB = frein à main, B/LB = boost.

## Reconstruire la carte

Node 18+, aucune dépendance. `build.cmd` (Windows) ou :

```
node tools/build-map.js regions/annecy.json ign    # données IGN BD TOPO (~40 s)
node tools/build-map.js regions/annecy.json pack   # empaquetage binaire
node tools/inject.js                               # → dist/annecy-racer.html
```

Variante OpenStreetMap : `node tools/build-map.js regions/annecy.json osm` (Overpass, souvent saturé).

| Fichier | Rôle |
|---|---|
| `tools/build-map.js` | télécharge relief + données, produit `data/annecy.map.json` |
| `tools/inject.js` | insère la carte dans le gabarit, vérifie la syntaxe |
| `game/template.html` | le moteur (rendu, conduite), sections commentées |
| `regions/annecy.json` | emprise, point de départ, lieux |

## Données

Données © IGN BD TOPO (Licence Ouverte Etalab 2.0) · Relief : Mapzen/Tilezen (AWS Open Data).
Variante OSM : © OpenStreetMap contributors (ODbL).
