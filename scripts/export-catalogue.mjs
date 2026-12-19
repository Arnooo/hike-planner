// Route every catalogue loop (src/js/loops.js) on real trails and write them as hike
// documents, ready to be imported into a user profile:
//   node scripts/export-catalogue.mjs [out.json]
//   python3 -m hike_server import-hikes arnaud server/seed/catalogue-hikes.json --replace-titles
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LOOPS } from '../src/js/loops.js';
import { finalizeRoutedLoop } from '../src/js/geo.js';
import { routeSegmentBRouter, routeSegmentIGN } from '../src/js/routing.js';
import { loopToHikeDoc } from '../src/js/hikes.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outFile = path.resolve(process.argv[2] || path.join(rootDir, 'server/seed/catalogue-hikes.json'));

async function routeLoop(loop) {
  if (loop.useStaticGeojson) {
    const stages = loop.stagesDef.map(s => ({
      day: s.day,
      color: s.color,
      title: s.title,
      durationDry: s.durationDry || null,
      durationWinter: s.durationWinter || null,
      points: s.staticPoints
    }));
    return finalizeRoutedLoop(loop, stages, 'Trace Géoportail', 'bg-sky-100 text-sky-800 border-sky-200');
  }
  let label = 'Sentiers réels BRouter';
  let cls = 'bg-emerald-100 text-emerald-800 border-emerald-200';
  const stages = [];
  for (const s of loop.stagesDef) {
    let pts;
    try {
      pts = await routeSegmentBRouter(s.waypoints);
    } catch (errBRouter) {
      console.warn(`  BRouter failed for ${loop.id} J${s.day}: ${errBRouter.message} -> IGN`);
      pts = await routeSegmentIGN(s.waypoints);
      label = 'IGN BD TOPO Piéton';
      cls = 'bg-blue-100 text-blue-800 border-blue-200';
    }
    stages.push({ day: s.day, color: s.color, title: s.title, points: pts });
    await new Promise(r => setTimeout(r, 800)); // stay polite with the public BRouter
  }
  return finalizeRoutedLoop(loop, stages, label, cls);
}

const docs = [];
for (const loop of LOOPS) {
  process.stdout.write(`Routing ${loop.id}… `);
  const routed = await routeLoop(loop);
  const doc = loopToHikeDoc(loop, routed, {
    origin: { name: 'Pertuis', lat: 43.6945, lon: 5.503 }
  });
  docs.push(doc);
  console.log(`${doc.stats.distanceKm} km, +${doc.stats.dPlus} m (${routed.sourceLabel})`);
}

mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(docs, null, 1) + '\n');
console.log(`Wrote ${docs.length} hikes to ${path.relative(rootDir, outFile)}`);
