// =========================================================================
// DÉFINITION DES BOUCLES DE RANDONNÉE (WAYPOINTS SUR SENTIERS RÉELS)
// =========================================================================

export const PERTUIS_COORDS = [43.6945, 5.5030];

export const LURE_GEOPORTAIL_J1 = [
  [44.13735,5.95602,494],[44.13761,5.95426,498],[44.13787,5.95250,508],[44.13813,5.95074,530],
  [44.13803,5.94899,556],[44.13768,5.94725,586],[44.13732,5.94550,616],[44.13711,5.94435,630],
  [44.13835,5.94307,656],[44.13830,5.94131,675],[44.13821,5.93953,698],[44.13813,5.93775,725],
  [44.13804,5.93598,758],[44.13795,5.93420,787],[44.13801,5.93242,814],[44.13808,5.93065,855],
  [44.13816,5.92887,885],[44.13823,5.92709,925],[44.13831,5.92531,972],[44.13838,5.92353,1019],
  [44.13845,5.92176,1058],[44.13837,5.92080,1079],[44.13736,5.92141,1110],[44.13583,5.92234,1140],
  [44.13431,5.92326,1151],[44.13281,5.92252,1169],[44.13131,5.92156,1180],[44.12981,5.92061,1183],
  [44.12831,5.91965,1196],[44.12778,5.91939,1197],[44.12609,5.91884,1174],[44.12456,5.91800,1150],
  [44.12412,5.91760,1135],[44.12281,5.91641,1207],[44.12193,5.91561,1258],[44.12113,5.91403,1251],
  [44.12034,5.91243,1277],[44.11956,5.91083,1289],[44.11877,5.90924,1309],[44.11820,5.90756,1328],
  [44.11768,5.90585,1329],[44.11717,5.90415,1319],[44.11666,5.90245,1348],[44.11614,5.90074,1347],
  [44.11563,5.89904,1345],[44.11519,5.89732,1365],[44.11487,5.89557,1396],[44.11455,5.89382,1405],
  [44.11422,5.89207,1401],[44.11390,5.89032,1411],[44.11358,5.88857,1418],[44.11326,5.88682,1431],
  [44.11296,5.88507,1430],[44.11276,5.88330,1432],[44.11257,5.88153,1452],[44.11237,5.87976,1476],
  [44.11218,5.87799,1503],[44.11210,5.87622,1526],[44.11204,5.87444,1530],[44.11199,5.87266,1535],
  [44.11193,5.87088,1535],[44.11190,5.86910,1536],[44.11195,5.86732,1539],[44.11199,5.86555,1514],
  [44.11194,5.86377,1494],[44.11176,5.86200,1518],[44.11165,5.86023,1548],[44.11186,5.85846,1572],
  [44.11207,5.85670,1583],[44.11228,5.85493,1569]
];

export const LURE_GEOPORTAIL_J2 = [
  [44.11250,5.85449,1566],[44.11310,5.85128,1578],[44.11334,5.84805,1595],[44.11310,5.84480,1624],
  [44.11366,5.84158,1644],[44.11385,5.84051,1649],[44.11423,5.83837,1639],[44.11479,5.83515,1606],
  [44.11517,5.83301,1596],[44.11610,5.82989,1617],[44.11709,5.82678,1634],[44.11813,5.82368,1660],
  [44.11920,5.82060,1689],[44.12028,5.81752,1712],[44.12143,5.81446,1744],[44.12257,5.81141,1738],
  [44.12310,5.80819,1773],[44.12311,5.80498,1797],[44.12273,5.80286,1821],[44.12356,5.79970,1799],
  [44.12378,5.79646,1794],[44.12371,5.79321,1744],[44.12338,5.79105,1702],[44.12306,5.78890,1744],
  [44.12281,5.78674,1698],[44.12293,5.78352,1701],[44.12358,5.78032,1650],[44.12428,5.77713,1607],
  [44.12424,5.77388,1682],[44.12419,5.77279,1696],[44.12430,5.76954,1671],[44.12464,5.76631,1695],
  [44.12606,5.76337,1647],[44.12745,5.76041,1632],[44.12880,5.75744,1584],[44.12922,5.75644,1570],
  [44.12995,5.75326,1620],[44.13188,5.75072,1635],[44.13115,5.74764,1596],[44.13022,5.74451,1521],
  [44.12973,5.74128,1414],[44.12941,5.73913,1361],[44.13080,5.73969,1313],[44.13350,5.74151,1259],
  [44.13637,5.74306,1206],[44.13772,5.74470,1182],[44.13958,5.74739,1140],[44.14061,5.75046,1105],
  [44.14150,5.75360,1060],[44.14138,5.75669,1056],[44.14018,5.75973,1048],[44.13898,5.76276,1022],
  [44.13864,5.76599,1006],[44.13837,5.76924,1013],[44.13742,5.77237,974],[44.13619,5.77536,858],
  [44.13467,5.77681,882],[44.13323,5.77927,930],[44.13297,5.78252,974],[44.13563,5.78418,1010],
  [44.13736,5.78490,1089],[44.13710,5.78815,1088],[44.13675,5.79139,1105],[44.13608,5.79459,1082],
  [44.13688,5.79752,1080],[44.13607,5.80068,1077],[44.13571,5.80392,1088],[44.13538,5.80717,1093],
  [44.13552,5.81037,1105],[44.13428,5.81339,1116],[44.13420,5.81640,1133],[44.13504,5.81840,1163],
  [44.13492,5.82046,1156],[44.13431,5.82255,1147]
];

export const LURE_GEOPORTAIL_J3 = [
  [44.13380,5.82344,1145],[44.13351,5.82412,1147],[44.13277,5.82618,1130],[44.13307,5.82838,1128],
  [44.13337,5.83059,1124],[44.13459,5.83210,1111],[44.13615,5.83353,1104],[44.13728,5.83544,1104],
  [44.13840,5.83736,1053],[44.13866,5.83943,1058],[44.14021,5.84103,1023],[44.14222,5.84159,998],
  [44.14436,5.84189,935],[44.14605,5.84334,907],[44.14770,5.84483,884],[44.14929,5.84638,857],
  [44.15003,5.84844,826],[44.15049,5.85060,818],[44.15058,5.85283,819],[44.15068,5.85505,792],
  [44.15078,5.85727,755],[44.15090,5.85949,715],[44.15133,5.86167,690],[44.15175,5.86385,635],
  [44.15203,5.86531,604],[44.15126,5.86736,633],[44.15037,5.86940,594],[44.14977,5.87154,598],
  [44.14949,5.87368,591],[44.15016,5.87580,545],[44.14939,5.87780,547],[44.14838,5.87979,555],
  [44.14755,5.88184,565],[44.14695,5.88398,584],[44.14635,5.88612,580],[44.14681,5.88824,572],
  [44.14641,5.89043,576],[44.14604,5.89262,589],[44.14625,5.89481,604],[44.14663,5.89700,617],
  [44.14701,5.89919,635],[44.14739,5.90138,654],[44.14728,5.90360,656],[44.14709,5.90581,660],
  [44.14699,5.90802,680],[44.14774,5.91011,706],[44.14785,5.91226,724],[44.14781,5.91442,760],
  [44.14867,5.91647,802],[44.14954,5.91852,867],[44.15001,5.92059,933],[44.14944,5.92274,990],
  [44.14885,5.92489,1034],[44.14862,5.92559,1036],[44.14792,5.92770,992],[44.14778,5.92987,947],
  [44.14803,5.93208,922],[44.14828,5.93429,886],[44.14854,5.93650,845],[44.14825,5.93869,810],
  [44.14784,5.94088,775],[44.14707,5.94293,727],[44.14595,5.94485,674],[44.14483,5.94677,672],
  [44.14368,5.94867,630],[44.14252,5.95057,586],[44.14122,5.95234,564],[44.13945,5.95368,518],
  [44.13767,5.95502,495]
];

export const LOOPS = [
  {
    id: 'lure',
    shortName: 'Montagne de Lure',
    title: 'Montagne de Lure (Nouvelle boucle 3j)',
    subtitle: 'Vallée → Crête & Signal de Lure → Versant nord (40,9 km)',
    driveTime: '~1h00 de Pertuis',
    coldBadge: { text: 'Grand froid / Neige > 1500m', cls: 'bg-sky-100 text-sky-800 border-sky-200' },
    globalColor: '#0284c7',
    useStaticGeojson: true,
    tips: 'Massif calcaire sec : emporter 2,5 à 3 L d’eau au départ (494 m). Fin décembre : -5°C à -9°C au Bivouac 1 (1 567 m) et neige dès 1 500 m. Le Jour 2 (18,3 km) est long en hiver : partir tôt (8h00) pour profiter du regel.',
    start: { name: 'Vallée (Départ / Arrivée)', coords: [44.1375, 5.9555, 494], desc: 'Départ et retour de la boucle à 494 m. Faire le plein d’eau avant la montée.' },
    summit: { name: 'Signal de Lure', coords: [44.1227, 5.8029, 1821], desc: 'Point culminant (1 821 m), exposé au vent et au givre.' },
    bivouacs: [
      { num: 1, name: 'Bivouac 1 — Crête (fin J1)', coords: [44.1124, 5.8547, 1567], color: '#2563eb', desc: 'Jonction J1/J2 à 1 567 m. Chercher un repli abrité côté sud sous les arbres avant la crête.' },
      { num: 2, name: 'Bivouac 2 — Versant nord (fin J2)', coords: [44.1341, 5.8230, 1146], color: '#16a34a', desc: 'Jonction J2/J3 à 1 146 m dans les bois du versant nord, plus doux et abrité.' }
    ],
    stagesDef: [
      {
        day: 1, color: '#2563eb', title: 'Jour 1 — Montée vallée → Crête',
        durationDry: '4h30 – 5h00', durationWinter: '5h30 – 6h30',
        staticPoints: LURE_GEOPORTAIL_J1, waypoints: [[44.13735,5.95602],[44.11228,5.85493]]
      },
      {
        day: 2, color: '#ea580c', title: 'Jour 2 — Crête & Signal de Lure → Versant nord',
        durationDry: '6h30 – 7h30', durationWinter: '8h00 – 9h30 (neige)',
        staticPoints: LURE_GEOPORTAIL_J2, waypoints: [[44.11250,5.85449],[44.12273,5.80286],[44.13431,5.82255]]
      },
      {
        day: 3, color: '#16a34a', title: 'Jour 3 — Traversée nord → Retour vallée',
        durationDry: '4h30 – 5h00', durationWinter: '5h15 – 6h00',
        staticPoints: LURE_GEOPORTAIL_J3, waypoints: [[44.13380,5.82344],[44.13767,5.95502]]
      }
    ]
  },
  {
    id: 'mourre_negre',
    shortName: 'Mourre Nègre',
    title: 'Mourre Nègre (Grand Luberon)',
    subtitle: 'Crêtes panoramiques à 30 min de Pertuis',
    driveTime: '~30 min de Pertuis',
    coldBadge: { text: 'Frais / Venté en crête', cls: 'bg-amber-100 text-amber-800 border-amber-200' },
    globalColor: '#dc2626',
    tips: 'Zéro logistique route. Crêtes très lumineuses mais exposées au mistral : bivouacs placés en contrebas à l’abri. Prévoir l’eau sur la crête.',
    start: { name: 'Cabrières-d’Aigues / Cucuron', coords: [43.7840, 5.4720, 390], desc: 'Départ tout proche de Pertuis au pied du Grand Luberon.' },
    summit: { name: 'Sommet du Mourre Nègre', coords: [43.8225, 5.4925, 1125], desc: 'Point culminant du Luberon (1 125 m), vue sur les Alpes enneigées.' },
    bivouacs: [
      { num: 1, name: 'Bivouac 1 — Sous crête (Auribeau / Castellet)', coords: [43.8350, 5.4680, 720], color: '#2563eb', desc: 'Replat abrité sous la crête côté nord-ouest vers Auribeau.' },
      { num: 2, name: 'Bivouac 2 — Bois versant nord / Vitrolles', coords: [43.8120, 5.5850, 620], color: '#16a34a', desc: 'Sous-bois calme sur le versant nord vers Vitrolles-en-Luberon.' }
    ],
    stagesDef: [
      { day: 1, color: '#2563eb', title: 'Jour 1 — Cabrières → Mourre Nègre → Auribeau', waypoints: [[43.7840,5.4720],[43.8225,5.4925],[43.8350,5.4680]] },
      { day: 2, color: '#ea580c', title: 'Jour 2 — Castellet / Saignon → Vitrolles', waypoints: [[43.8350,5.4680],[43.8480,5.4780],[43.8120,5.5850]] },
      { day: 3, color: '#16a34a', title: 'Jour 3 — Contreforts sud → Cabrières', waypoints: [[43.8120,5.5850],[43.7920,5.5350],[43.7840,5.4720]] }
    ]
  },
  {
    id: 'digne',
    shortName: 'Préalpes de Digne',
    title: 'Préalpes de Digne (Cousson – Les Dourbes)',
    subtitle: 'Ambiance montagnarde sauvage & peu fréquentée',
    driveTime: '~1h25 de Pertuis',
    coldBadge: { text: 'Froid / Neige possible', cls: 'bg-sky-100 text-sky-800 border-sky-200' },
    globalColor: '#2563eb',
    tips: 'Micro-crampons légers conseillés si neige/givre au-dessus de 1 200 m. Fontaines parfois coupées en hiver à Entrages et aux Dourbes.',
    start: { name: 'Digne-les-Bains', coords: [44.0920, 6.2360, 608], desc: 'Départ facile depuis la ville sur sentiers balisés.' },
    summit: { name: 'Sommet du Cousson', coords: [44.0510, 6.2380, 1512], desc: 'Point culminant (1 512 m) et chapelle Saint-Michel de Cousson.' },
    bivouacs: [
      { num: 1, name: 'Bivouac 1 — Hautes Bâties (sous crête)', coords: [44.0545, 6.2510, 1310], color: '#2563eb', desc: 'Sous la crête du Cousson, abrité du vent.' },
      { num: 2, name: 'Bivouac 2 — Bois des Dourbes', coords: [44.0725, 6.2980, 1080], color: '#16a34a', desc: 'Replats forestiers calmes au-dessus des Dourbes.' }
    ],
    stagesDef: [
      { day: 1, color: '#2563eb', title: 'Jour 1 — Digne → Entrages → Cousson', waypoints: [[44.0920,6.2360],[44.0455,6.2660],[44.0510,6.2380],[44.0545,6.2510]] },
      { day: 2, color: '#ea580c', title: 'Jour 2 — Vallon d’Entrages → Les Dourbes', waypoints: [[44.0545,6.2510],[44.0630,6.3065],[44.0725,6.2980]] },
      { day: 3, color: '#16a34a', title: 'Jour 3 — Crêtes boisées → Digne-les-Bains', waypoints: [[44.0725,6.2980],[44.0920,6.2360]] }
    ]
  },
  {
    id: 'baronnies',
    shortName: 'Baronnies',
    title: 'Baronnies Provençales (De la Nible au Gravas)',
    subtitle: 'Boucle officielle GRP • Ensoleillée & sèche',
    driveTime: '~1h30 de Pertuis',
    coldBadge: { text: 'Froid sec / Ensoleillé', cls: 'bg-amber-100 text-amber-800 border-amber-200' },
    globalColor: '#d97706',
    tips: 'Massif sec et très lumineux en hiver. Bivouac autorisé de 19h à 9h sans feu. Points d’eau à Brantes et devant l’église du Poët-en-Percip.',
    start: { name: 'Buis-les-Baronnies', coords: [44.2755, 5.2745, 375], desc: 'Départ face au rocher du Saint-Julien sur le GRP.' },
    summit: { name: 'Crêtes / Col de l’Aiguillon', coords: [44.2290, 5.3890, 1245], desc: 'Crêtes calcaires panoramiques entre Brantes et Le Poët-en-Percip.' },
    bivouacs: [
      { num: 1, name: 'Bivouac 1 — Sous-bois au-dessus de Brantes', coords: [44.1970, 5.3440, 680], color: '#2563eb', desc: 'Sous-bois secs à l’écart du village perché de Brantes.' },
      { num: 2, name: 'Bivouac 2 — Replats Poët-en-Percip', coords: [44.2610, 5.3790, 1020], color: '#16a34a', desc: 'Replats boisés abrités du vent du nord près du Poët-en-Percip.' }
    ],
    stagesDef: [
      { day: 1, color: '#2563eb', title: 'Jour 1 — Buis → Plaisians → Brantes', waypoints: [[44.2755,5.2745],[44.2305,5.3175],[44.1935,5.3330],[44.1970,5.3440]] },
      { day: 2, color: '#ea580c', title: 'Jour 2 — Col de l’Aiguillon → Poët-en-Percip', waypoints: [[44.1970,5.3440],[44.2545,5.3905],[44.2610,5.3790]] },
      { day: 3, color: '#16a34a', title: 'Jour 3 — La Roche-sur-le-Buis → Buis', waypoints: [[44.2610,5.3790],[44.2770,5.3125],[44.2755,5.2745]] }
    ]
  },
  {
    id: 'maures',
    shortName: 'Massif des Maures',
    title: 'Massif des Maures (Collobrières – ND des Anges)',
    subtitle: 'Climat le plus doux • Châtaigneraies & chênes-lièges',
    driveTime: '~1h30 de Pertuis',
    coldBadge: { text: 'Doux / Hors neige', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
    globalColor: '#059669',
    tips: 'Option la plus douce thermiquement (nuits souvent positives). Rester visible sur les sentiers en période de chasse. Feu interdit.',
    start: { name: 'Collobrières', coords: [43.2375, 6.3095, 145], desc: 'Départ au cœur des châtaigneraies des Maures.' },
    summit: { name: 'Notre-Dame des Anges', coords: [43.2615, 6.3295, 768], desc: 'Sanctuaire à 768 m avec vue jusqu’à la Méditerranée.' },
    bivouacs: [
      { num: 1, name: 'Bivouac 1 — Clairières près de La Verne', coords: [43.2460, 6.3740, 440], color: '#2563eb', desc: 'Clairières de chênes-lièges à distance respectueuse de la Chartreuse.' },
      { num: 2, name: 'Bivouac 2 — Sous la crête (ND des Anges)', coords: [43.2660, 6.3110, 620], color: '#16a34a', desc: 'Versant abrité sous les pins et châtaigniers.' }
    ],
    stagesDef: [
      { day: 1, color: '#2563eb', title: 'Jour 1 — Collobrières → Plateau Lambert → La Verne', waypoints: [[43.2375,6.3095],[43.2265,6.3510],[43.2355,6.3820],[43.2460,6.3740]] },
      { day: 2, color: '#ea580c', title: 'Jour 2 — GR90 → Notre-Dame des Anges', waypoints: [[43.2460,6.3740],[43.2615,6.3295],[43.2660,6.3110]] },
      { day: 3, color: '#16a34a', title: 'Jour 3 — Vallons boisés → Collobrières', waypoints: [[43.2660,6.3110],[43.2375,6.3095]] }
    ]
  },
  {
    id: 'nesque',
    shortName: 'Gorges de la Nesque',
    title: 'Gorges de la Nesque (Monieux – Méthamis)',
    subtitle: 'Canyon sauvage, Mur de la Peste & plateaux',
    driveTime: '~1h15 de Pertuis',
    coldBadge: { text: 'Frais / Humide en canyon', cls: 'bg-indigo-100 text-indigo-800 border-indigo-200' },
    globalColor: '#7c3aed',
    tips: 'Privilégier les plateaux boisés en hauteur pour bivouaquer (le fond du canyon est froid et humide la nuit). Eau à Monieux, Méthamis et Villes-sur-Auzon.',
    start: { name: 'Monieux', coords: [44.0675, 5.3595, 645], desc: 'Départ du plan d’eau de Monieux vers le GR9.' },
    summit: { name: 'Plateaux & Balcons de la Nesque', coords: [44.0315, 5.2910, 880], desc: 'Plateaux forestiers et balcons face au Ventoux.' },
    bivouacs: [
      { num: 1, name: 'Bivouac 1 — Plateaux boisés Saint-Hubert', coords: [44.0315, 5.2910, 880], color: '#2563eb', desc: 'Replats forestiers calmes au-dessus du canyon.' },
      { num: 2, name: 'Bivouac 2 — Bois au-dessus de Villes-sur-Auzon', coords: [44.0410, 5.2495, 580], color: '#16a34a', desc: 'Sous-bois abrité avant la remontée par les hauteurs.' }
    ],
    stagesDef: [
      { day: 1, color: '#2563eb', title: 'Jour 1 — Monieux → Gorges → Saint-Hubert', waypoints: [[44.0675,5.3595],[44.0510,5.3150],[44.0315,5.2910]] },
      { day: 2, color: '#ea580c', title: 'Jour 2 — Mur de la Peste → Méthamis → Villes', waypoints: [[44.0315,5.2910],[44.0165,5.2270],[44.0410,5.2495]] },
      { day: 3, color: '#16a34a', title: 'Jour 3 — Balcons des Gorges → Monieux', waypoints: [[44.0410,5.2495],[44.0675,5.3595]] }
    ]
  }
];

export function getLoopById(id) {
  return LOOPS.find(l => l.id === id) ?? null;
}
