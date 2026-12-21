// =========================================================================
// CLIENT DE L'API hike-planner (comptes, randonnées sauvegardées, recherche)
// =========================================================================
// Chemin relatif « ./api/ » : fonctionne à la racine comme sous /hike-planner/.
// Si l'API est absente (hébergement purement statique), l'app reste utilisable
// en mode « catalogue » (randonnées intégrées).

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function apiUrl(path) {
  const base = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
  return new URL(`./api/${path.replace(/^\//, '')}`, base).toString();
}

export async function api(method, path, body, { timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(apiUrl(path), {
      method,
      credentials: 'same-origin',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'X-Requested-With': 'hike-planner'
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  } catch (err) {
    throw new ApiError('Serveur injoignable', 0);
  } finally {
    clearTimeout(timer);
  }
  const ctype = res.headers.get('content-type') || '';
  const data = ctype.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok || data === null) {
    throw new ApiError(data?.error || `Erreur ${res.status}`, res.status);
  }
  return data;
}

export const getMe = () => api('GET', 'me', undefined, { timeoutMs: 6000 });
export const login = (username, password) => api('POST', 'auth/login', { username, password });
export const register = (username, password, display_name) =>
  api('POST', 'auth/register', { username, password, display_name });
export const logout = () => api('POST', 'auth/logout', {});
export const listHikes = () => api('GET', 'hikes');
export const getHike = id => api('GET', `hikes/${encodeURIComponent(id)}`);
export const saveHike = doc => api('POST', 'hikes', doc);
export const updateHike = (id, doc) => api('PUT', `hikes/${encodeURIComponent(id)}`, doc);
export const deleteHike = id => api('DELETE', `hikes/${encodeURIComponent(id)}`);
export const startSearch = params => api('POST', 'search', params);
export const getSearch = jobId => api('GET', `search/${encodeURIComponent(jobId)}`);

/** Lance une recherche et appelle `onProgress(job)` jusqu'à la fin ; renvoie le résultat. */
export async function runSearch(params, onProgress, { intervalMs = 1200, isCancelled = () => false } = {}) {
  const { job } = await startSearch(params);
  for (;;) {
    await new Promise(r => setTimeout(r, intervalMs));
    if (isCancelled()) throw new ApiError('Recherche annulée', 0);
    const state = await getSearch(job);
    onProgress?.(state);
    if (state.status === 'done') return state.result;
    if (state.status === 'error') throw new ApiError(state.error || 'Recherche impossible', 500);
  }
}

/** Géocodage IGN (France) : propositions de lieux pour l'autocomplétion. */
export async function geocode(query, limit = 6) {
  const q = query.trim();
  if (q.length < 3) return [];
  const url = `https://data.geopf.fr/geocodage/search?q=${encodeURIComponent(q)}&limit=${limit}&index=address`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const data = await res.json();
  return (data.features || []).map(f => ({
    name: f.properties.city && f.properties.type !== 'municipality'
      ? `${f.properties.label}`
      : f.properties.label,
    city: f.properties.city || f.properties.label,
    lat: f.geometry.coordinates[1],
    lon: f.geometry.coordinates[0]
  }));
}

export async function reverseGeocode(lat, lon) {
  try {
    const url = `https://data.geopf.fr/geocodage/reverse?lon=${lon.toFixed(5)}&lat=${lat.toFixed(5)}&limit=1&index=address`;
    const res = await fetch(url);
    const data = await res.json();
    return data.features?.[0]?.properties?.city || null;
  } catch (_) {
    return null;
  }
}
