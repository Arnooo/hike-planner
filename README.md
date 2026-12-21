# Hike Planner — randonnées itinérantes, bivouacs & météo sur le tracé

Outil générique de planification de randonnées multi-jours, servi sous
`https://arnaud.joubel.ovh/hike-planner/` :

- **Rechercher** : choisir un lieu (géocodage IGN, position GPS ou clic sur la carte) et trouver
  des randonnées accessibles en **X minutes de voiture** (isochrone IGN réel), selon des critères :
  **nombre de jours, km max / jour, D+ max / jour**, et une **courte description** de ce que l'on
  cherche (« boucle sauvage avec sommets et un lac, bivouac près d'une source »…).
  **Critères cochables** (sommets, lacs, sources, cascades, gorges, forêt, boucle de préférence,
  traversée acceptée, GR, sauvage, facile, sportif, eau près des bivouacs) : ils s'ajoutent à la
  description et favorisent sans exclure. **Souplesse** des limites (stricte / normale ±15 % /
  large ±35 %, sur km/jour, D+/jour, longueur et temps de route), **jours flexibles** (±1 jour
  selon la longueur réelle) et **D+ facultatif**. Seule la case « Boucles uniquement » filtre ;
  « boucle » dans la description ou cochée = préférence. Les choix sont mémorisés.
- **Recherche assistée par IA (Gemini)**, pour les utilisateurs connectés (case « 🤖 Affiner avec
  l'IA ») : le modèle **comprend la description** (envies, choses à éviter, noms réels de sommets /
  lacs / massifs à portée) pour orienter la recherche, puis **compare les itinéraires réels**
  trouvés (données IGN / OSM / BRouter : il ne dessine jamais de tracé) et donne une note /100, un
  verdict, points forts / faibles et un conseil général. Si l'IA est lente ou indisponible, la
  recherche continue par mots-clés et classement par règles (message affiché).
- **Mes randos** : comptes utilisateurs ; chaque randonnée intéressante s'enregistre dans le
  **profil** de l'utilisateur (persistance côté serveur, SQLite).
- **Catalogue** : les 6 boucles de 3 jours autour de Pertuis (aussi importées dans le profil Arnaud).
- **Météogramme de la rando** : heure par heure sur tout le séjour (nuits comprises), à la
  position et à l'altitude du randonneur (en marche, au bivouac) : jours nommés, créneaux de
  marche J1…JN, pictos d'après le code temps WMO (jour / nuit), barbules de vent (nœuds),
  **coupe verticale des nuages** (14 niveaux de pression, axe d'altitude non linéaire, 5 niveaux
  de gris), relief sous le randonneur, **isotherme 0 °C**, précipitations pluie / averses / neige
  (0-5 mm/h) avec symboles ✱ neige, × neige roulée, ⚡ orage, température lissée et ressenti,
  minimum de la nuit au bivouac, ligne « maintenant » ; survol = météo exacte et marqueur carte.
- **Modifier le tracé au doigt** (« ✏️ Modifier le tracé », pensé pour l'écran tactile) : glisser
  un point de contrôle re-route les deux tronçons voisins sur les sentiers (BRouter → IGN piéton →
  ligne droite en orange avec altitudes IGN) ; toucher le tracé ajoute un point de passage ; toucher
  un point ouvre un menu « Bivouac ici » (+1 jour, 14 max) / « Simple point de passage » /
  « Supprimer » ; annuler / rétablir, stats en direct. « Terminer » met à jour étapes, bivouacs,
  profil, météogramme (un seul appel météo) et GPX ; une rando du profil se met à jour sur place
  (ou « Enregistrer une copie »), une rando du catalogue / d'une recherche devient une nouvelle rando
  du profil. Les points de contrôle sont enregistrés (`controlPoints`) pour les éditions suivantes ;
  quitter sans enregistrer demande confirmation.
- **Calques météo** : radar des précipitations en direct (RainViewer, animation 2 h) et
  prévision des précipitations Open-Meteo à l'heure choisie (◀ ▶, lecture sur les heures de la rando).

Carte Leaflet 1.9.4, fonds IGN (SCAN 25, Plan IGN v2, Satellite) & OpenTopoMap, profil
altimétrique SVG interactif, export GPX 1.1.

## Architecture

```text
hike-planner/
├── src/                      # Frontend statique (ES modules, sans build tool)
│   ├── index.html
│   └── js/
│       ├── app.js            # Carte, vues (recherche, profil, catalogue, détail), UI
│       ├── api.js            # Client de l'API (./api/), géocodage IGN
│       ├── hikes.js          # Modèle « randonnée » N jours (document ⇄ vue)
│       ├── loops.js          # Catalogue intégré (6 boucles autour de Pertuis)
│       ├── routing.js        # Routage BRouter → IGN BD TOPO + RGE Alti, tronçon routeBetween (sans DOM)
│       ├── trackedit.js      # Modèle d'édition du tracé : points de contrôle, tronçons, annuler/rétablir
│       ├── editor.js         # Éditeur tactile Leaflet (glisser, toucher le tracé, menu d'un point)
│       ├── geo.js            # Géométrie, stats, profil SVG, GPX 1.1
│       ├── dates.js          # Dates J1..JN (Europe/Paris, horizon 16 jours)
│       ├── weather.js        # Open-Meteo : parsing et fenêtre de prévision (16 jours)
│       ├── timing.js         # Horaires de marche (DIN 33466, heure de départ, rythme)
│       ├── trackweather.js   # Météo le long du tracé, série horaire du séjour (marche + bivouacs)
│       ├── solar.js          # Hauteur du soleil (jour / nuit)
│       ├── meteogram.js      # Météogramme SVG (pictos WMO, barbules, précip., température, iso 0 °C)
│       ├── clouds.js         # Coupe verticale des nuages (champ temps × altitude, lissage, paliers)
│       └── weathermap.js     # Calques carte : radar RainViewer, prévision des précipitations
├── server/                   # Backend Python 3.11, bibliothèque standard uniquement
│   ├── hike_server/
│   │   ├── app.py            # API HTTP : comptes, randonnées par utilisateur, recherches
│   │   ├── db.py             # SQLite (users, sessions, hikes), PBKDF2, validation
│   │   ├── search.py         # Moteur de recherche (isochrone, OSM, BRouter, IGN)
│   │   ├── prefs.py          # Interprétation de la description libre (FR/EN) + fusion IA
│   │   ├── llm.py            # Gemini : compréhension de la demande, classement des itinéraires
│   │   └── geo.py            # Géométrie (Haversine, Mercator, polygones)
│   ├── seed/catalogue-hikes.json   # Catalogue routé, importable dans un profil
│   └── tests/                # unittest (hors ligne)
├── scripts/                  # build.mjs, export-catalogue.mjs
├── deploy/hike-planner-api.service
└── tests/                    # unit (node:test) + e2e (Chromium CDP, backend embarqué)
```

### Moteur de recherche (`server/hike_server/search.py`)

1. **Isochrone voiture** IGN Géoplateforme (Valhalla) autour du lieu — repli sur un rayon approché.
2. **Itinéraires balisés OSM** (GR, GRP, PR) dans la zone via l'API Waymarked Trails (par tuiles).
3. **Candidats** : boucles entières, sections de GR calibrées sur les critères, sections refermées
   en boucle par d'autres sentiers (BRouter) si l'on veut une boucle, boucles générées autour des
   sommets (IGN BD TOPO) avec BRouter.
4. **Altitude** IGN RGE Alti, **découpage en N jours** à effort égal (km + D+/100), contrôle des
   maxima km/jour et D+/jour.
5. **Enrichissement** IGN BD TOPO (sommets, lacs, points d'eau près des bivouacs), **temps de route
   réel** (itinéraire IGN), commune de départ, **score** (critères + description) et classement.

### API (`/hike-planner/api/`)

| Méthode | Chemin | Rôle |
|---|---|---|
| GET | `me` | utilisateur connecté, inscriptions ouvertes ? |
| POST | `auth/login`, `auth/register`, `auth/logout`, `auth/password` | comptes (cookie de session HttpOnly, SameSite=Lax, Secure) |
| GET / POST | `hikes` | lister / enregistrer les randonnées de l'utilisateur |
| GET / PUT / DELETE | `hikes/{id}` | détail / modifier / retirer |
| POST | `search` | lancer une recherche (tâche asynchrone) |
| GET | `search/{job}` | progression et résultats |

Les requêtes modifiantes exigent l'en-tête `X-Requested-With: hike-planner` (anti-CSRF).
Connexions et inscriptions sont limitées par IP.

## Prérequis

- **Node.js >= 22** (aucune dépendance npm) — dans un shell sans NVM :
  `export PATH="/home/debian/.nvm/versions/node/v22.17.0/bin:$PATH"`
- **Python 3.11+** (bibliothèque standard) & **Chromium** (tests E2E)

## Commandes

```bash
npm run build          # src/ -> dist/
npm test               # tests unitaires JS + backend
npm run test:e2e       # 73 tests navigateur (Tiers 1-6), backend embarqué
npm run serve          # API + dist/ en local sur http://127.0.0.1:8790/hike-planner/

# Comptes et randonnées (mot de passe lu sur stdin)
cd server
python3 -m hike_server --db ../data/hike_planner.db create-user alice --display-name Alice < pw.txt
python3 -m hike_server --db ../data/hike_planner.db set-password arnaud < pw.txt
python3 -m hike_server --db ../data/hike_planner.db import-hikes arnaud seed/catalogue-hikes.json --replace-titles
python3 -m hike_server --db ../data/hike_planner.db list-hikes arnaud
```

## Déploiement (VPS)

- Frontend : `dist/` monté en lecture seule dans `nginx-proxy` (`/var/www/hike-planner`).
- API : `deploy/hike-planner-api.service` (systemd), écoute `192.168.32.1:8790`, base
  `data/hike_planner.db` ; nginx proxifie `location ^~ /hike-planner/api/`.
- Inscriptions : `HIKE_ALLOW_SIGNUP=1` (200 comptes max) ; `0` pour les fermer.
- IA (optionnelle) : clé API Gemini dans `~/.config/hike-planner/gemini.key` (droits `600`,
  jamais dans le dépôt ; autre chemin : `HIKE_GEMINI_KEY_FILE`). Modèles : `HIKE_GEMINI_MODEL`
  (compréhension, défaut `gemini-flash-latest`, raisonnement « low », 20 s max puis repli) et
  `HIKE_GEMINI_FAST_MODEL` (classement, défaut `gemini-flash-lite-latest`). Garde-fous : IA
  réservée aux comptes connectés, 12 recherches IA / heure / compte, 400 appels / jour au total.
  Seuls la description, le nom du lieu de départ et les faits publics des itinéraires sont
  envoyés à Google. `--no-ai` la désactive. Sans clé, la recherche fonctionne sans IA.

Tous les chemins frontend sont relatifs (`./`) : l'app fonctionne à la racine comme sous
`/hike-planner/`. Sans API (hébergement purement statique), le catalogue reste utilisable.
