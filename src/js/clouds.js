// =========================================================================
// COUPE VERTICALE DES NUAGES (fonctions pures) : axe d'altitude non linéaire,
// champ temps × altitude interpolé, lissage, quantification en 5 niveaux de gris.
// =========================================================================

export const ALT_AXIS_MAX_KM = 12;
const ALT_AXIS_K = 1.5;
/** Seuils de nébulosité (%) et gris associés (du plus clair au plus sombre). */
export const CLOUD_STEPS = Object.freeze([
  { pct: 10, rgb: [226, 232, 240] },
  { pct: 25, rgb: [203, 213, 225] },
  { pct: 50, rgb: [148, 163, 184] },
  { pct: 75, rgb: [100, 116, 139] },
  { pct: 90, rgb: [71, 85, 105] }
]);
export const ALT_TICKS_KM = Object.freeze([0.5, 1.5, 3.5, 6, 9, 12]);

/** Altitude (km) -> fraction de hauteur [0, 1], resserrée en bas (nuages bas lisibles). */
export function altFrac(km) {
  const a = Math.max(0, Math.min(ALT_AXIS_MAX_KM, km));
  return Math.log(1 + a / ALT_AXIS_K) / Math.log(1 + ALT_AXIS_MAX_KM / ALT_AXIS_K);
}

/** Inverse d'altFrac. */
export function altOfFrac(f) {
  const x = Math.max(0, Math.min(1, f));
  return ALT_AXIS_K * (Math.exp(x * Math.log(1 + ALT_AXIS_MAX_KM / ALT_AXIS_K)) - 1);
}

/** Nébulosité à l'altitude `km` d'une colonne (valeurs par niveau aux altitudes `levelsKm`). */
export function coverAtAltitude(column, levelsKm, km) {
  if (!column) return NaN;
  if (km <= levelsKm[0]) return column[0];
  for (let i = 1; i < levelsKm.length; i++) {
    if (km <= levelsKm[i]) {
      const t = (km - levelsKm[i - 1]) / (levelsKm[i] - levelsKm[i - 1]);
      return column[i - 1] + (column[i] - column[i - 1]) * t;
    }
  }
  return column[column.length - 1];
}

/**
 * Champ (rows × cols, ligne 0 = sol) de nébulosité dans l'espace de l'axe d'altitude.
 * `columns[c]` = valeurs par niveau pour l'heure c (null = pas de données -> NaN).
 */
export function buildCloudField(columns, levelsKm, rows = 64) {
  const cols = columns.length;
  const field = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    const km = altOfFrac((r + 0.5) / rows);
    for (let c = 0; c < cols; c++) {
      field[r * cols + c] = coverAtAltitude(columns[c], levelsKm, km);
    }
  }
  return field;
}

/** Flou 3×3 répété (ignore les NaN) : contours de nuages arrondis. */
export function blurField(field, rows, cols, passes = 2) {
  let cur = Float32Array.from(field);
  for (let p = 0; p < passes; p++) {
    const next = new Float32Array(cur.length);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const self = cur[r * cols + c];
        if (Number.isNaN(self)) {
          next[r * cols + c] = NaN;
          continue;
        }
        let sum = 0;
        let n = 0;
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const rr = r + dr;
            const cc = c + dc;
            if (rr < 0 || rr >= rows || cc < 0 || cc >= cols) continue;
            const v = cur[rr * cols + cc];
            if (Number.isNaN(v)) continue;
            const w = dr === 0 && dc === 0 ? 4 : dr === 0 || dc === 0 ? 2 : 1;
            sum += v * w;
            n += w;
          }
        }
        next[r * cols + c] = n ? sum / n : NaN;
      }
    }
    cur = next;
  }
  return cur;
}

function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Couleur RGBA (alpha 0-255) d'une nébulosité : 5 paliers aux bords adoucis. */
export function cloudColor(pct) {
  if (!Number.isFinite(pct) || pct < CLOUD_STEPS[0].pct - 3) return null;
  let rgb = CLOUD_STEPS[0].rgb;
  for (let i = 1; i < CLOUD_STEPS.length; i++) {
    const k = smoothstep(CLOUD_STEPS[i].pct - 3, CLOUD_STEPS[i].pct + 3, pct);
    if (k <= 0) break;
    rgb = rgb.map((v, j) => Math.round(v + (CLOUD_STEPS[i].rgb[j] - v) * k));
  }
  const alpha = Math.round(smoothstep(CLOUD_STEPS[0].pct - 3, CLOUD_STEPS[0].pct + 3, pct) * 0.88 * 255);
  return [...rgb, alpha];
}

/** Rastérise le champ (bilinéaire) en pixels RGBA w × h (ligne 0 de l'image = sommet). */
export function rasterizeCloudField(field, rows, cols, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  const at = (r, c) => field[Math.max(0, Math.min(rows - 1, r)) * cols + Math.max(0, Math.min(cols - 1, c))];
  for (let py = 0; py < h; py++) {
    const gy = (1 - (py + 0.5) / h) * rows - 0.5;
    const r0 = Math.floor(gy);
    const fy = gy - r0;
    for (let px = 0; px < w; px++) {
      const gx = ((px + 0.5) / w) * cols - 0.5;
      const c0 = Math.floor(gx);
      const fx = gx - c0;
      const q = [at(r0, c0), at(r0, c0 + 1), at(r0 + 1, c0), at(r0 + 1, c0 + 1)];
      const wts = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
      let sum = 0;
      let n = 0;
      for (let k = 0; k < 4; k++) {
        if (Number.isNaN(q[k])) continue;
        sum += q[k] * wts[k];
        n += wts[k];
      }
      if (n < 0.5) continue;
      const col = cloudColor(sum / n);
      if (!col) continue;
      const o = (py * w + px) * 4;
      out[o] = col[0];
      out[o + 1] = col[1];
      out[o + 2] = col[2];
      out[o + 3] = col[3];
    }
  }
  return out;
}

/** Pipeline complet : colonnes horaires -> pixels RGBA de la coupe (w × h). */
export function renderCloudSection(columns, levelsKm, w, h, rows = 64) {
  const field = blurField(buildCloudField(columns, levelsKm, rows), rows, columns.length, 2);
  return rasterizeCloudField(field, rows, columns.length, w, h);
}
