# Boucles Rando 3 Jours & Bivouac (Autour de Pertuis)

Planificateur de randonnées en autonomie (3 jours / 2 bivouacs) autour de Pertuis — carte Leaflet 1.9.4, fonds IGN (SCAN 25, Plan IGN v2, Satellite) & OpenTopoMap, routage sentiers réels (trace Géoportail pour la Montagne de Lure, BRouter → IGN BD TOPO + RGE Alti → fallback), profil altimétrique SVG interactif synchronisé, export GPX 1.1 et prévisions météo Open-Meteo (J1 / J2 / J3).

## Structure du projet

```text
hike-planner/
├── scripts/
│   └── build.mjs         # Build statique src/ -> dist/ (in-place, 0755/0644)
├── src/
│   ├── index.html        # Point d'entrée HTML (chemins relatifs ./)
│   └── js/
│       ├── loops.js      # Coordonnées & définition des boucles
│       ├── geo.js        # Géométrie Haversine, stats, profil SVG, GPX 1.1
│       └── app.js        # Carte Leaflet, routage, UI & interactions
├── dist/                 # Sortie statique générée (ignorée par Git)
└── tests/
    ├── unit/             # Tests unitaires Node (node:test)
    └── e2e/              # Tests navigateur headless (CDP)
```

## Prérequis

- **Node.js >= 22.0.0** (aucune dépendance npm requise)
- **Python 3.11+ & Chromium** (pour les tests E2E)

Dans un shell non-interactif où NVM n'est pas chargé :

```bash
export PATH="/home/debian/.nvm/versions/node/v22.17.0/bin:$PATH"
```

## Commandes

```bash
# Construire dist/ depuis src/
npm run build

# Lancer les tests unitaires
npm test
# ou
npm run test:unit

# Prévisualiser localement à la racine
python3 -m http.server 8080 --directory dist

# Lancer les tests E2E (lorsque tests/e2e/ est présent)
npm run test:e2e
```

## Déploiement sous chemin `/hike-planner/`

Tous les imports et ressources utilisent des chemins strictement relatifs (`./`), permettant de servir `dist/` indifféremment à la racine (`/`) ou sous `/hike-planner/` via montage Nginx en lecture seule (`dist/ -> /var/www/hike-planner:ro`).
