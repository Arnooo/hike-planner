// =========================================================================
// ÉDITEUR TACTILE DU TRACÉ (Leaflet) : glisser les points, toucher le tracé pour
// ajouter un point, toucher un point pour le supprimer / en faire un bivouac.
// Le modèle (trackedit.js) est pur ; ce module ne fait que dessiner et router.
// =========================================================================

import {
  EditHistory,
  insertViaPoint,
  moveControlPoint,
  removeControlPoint,
  setControlPointKind,
  applyRoute,
  segmentDays,
  hasPending,
  dayCount,
  MAX_EDIT_DAYS
} from './trackedit.js';
import { dayColor } from './geo.js';

const KIND_LABEL = { start: 'Départ', end: 'Arrivée', via: 'Point de passage', bivouac: 'Bivouac' };

const SVG_FLAG = '<path d="M5 21V4h11l-2 4 2 4H7v9H5z"/>';
const SVG_FINISH = '<circle cx="12" cy="12" r="5"/>';
const SVG_TENT = '<path d="M12 3L2 20h20L12 3zm0 5.8L16.8 18h-3.6L12 14.5 10.8 18H7.2L12 8.8z"/>';
const svg = path => `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">${path}</svg>`;

function cpIcon(L, cp, nightNum) {
  const inner =
    cp.kind === 'start' || cp.kind === 'end'
      ? `<span class="edit-cp-dot edit-cp-flag">${svg(cp.kind === 'start' ? SVG_FLAG : SVG_FINISH)}</span>`
      : cp.kind === 'bivouac'
        ? `<span class="edit-cp-dot edit-cp-biv" style="background:${dayColor(nightNum)}">${svg(SVG_TENT)}</span>`
        : '<span class="edit-cp-dot edit-cp-via"></span>';
  return L.divIcon({
    className: `edit-cp edit-kind-${cp.kind}`,
    html: inner,
    iconSize: [36, 36],
    iconAnchor: [18, 18]
  });
}

/**
 * Crée l'éditeur. `routeFn(a, b)` -> { points, source } ; `onChange(state, info)` appelé à chaque
 * modification (info.pending = routage en cours) ; `onBusy(bool)` ; `toast(msg)`.
 */
export function createTrackEditor({ L, map, parentLayer, initialState, routeFn, onChange, onBusy, toast }) {
  const history = new EditHistory(initialState);
  const layer = L.layerGroup().addTo(parentLayer);
  const markers = [];
  let routeSeq = 0;
  let inFlight = 0;
  let idleWaiters = [];
  let destroyed = false;
  let dragging = false;

  const state = () => history.current;

  function notify() {
    if (destroyed) return;
    onChange?.(history.current, { pending: hasPending(history.current) });
  }

  function setBusy(delta) {
    inFlight += delta;
    onBusy?.(inFlight > 0);
    if (inFlight === 0) {
      const w = idleWaiters;
      idleWaiters = [];
      w.forEach(fn => fn());
    }
  }

  // ---- dessin -------------------------------------------------------------------
  function redraw() {
    if (destroyed) return;
    layer.clearLayers();
    markers.length = 0;
    const st = history.current;
    const days = segmentDays(st);
    st.segments.forEach((seg, k) => {
      const ll = seg.points.map(p => [p[0], p[1]]);
      const color = dayColor(days[k]);
      if (seg.source === 'pending') {
        L.polyline(ll, { color: '#64748b', weight: 4, opacity: 0.9, dashArray: '6 8', interactive: false }).addTo(layer);
      } else {
        L.polyline(ll, { color: '#ffffff', weight: 8, opacity: 0.85, interactive: false }).addTo(layer);
        L.polyline(ll, {
          color: seg.source === 'straight' ? '#f97316' : color,
          weight: 5,
          opacity: 0.95,
          dashArray: seg.source === 'straight' ? '8 6' : null,
          interactive: false
        }).addTo(layer);
        // ligne invisible épaisse : zone de toucher pour le doigt
        const hit = L.polyline(ll, { color: '#000', weight: 26, opacity: 0.001, className: 'edit-hit-line' }).addTo(layer);
        hit.on('click', e => {
          L.DomEvent.stop(e);
          if (dragging) return;
          const { state: next, index } = insertViaPoint(history.current, e.latlng.lat, e.latlng.lng);
          if (index < 0) return toast?.('Nombre maximal de points atteint');
          history.push(next);
          redraw();
          notify();
        });
      }
    });

    let night = 0;
    st.controlPoints.forEach((cp, i) => {
      if (cp.kind === 'bivouac') night++;
      const m = L.marker([cp.lat, cp.lon], {
        icon: cpIcon(L, cp, night),
        draggable: true,
        autoPan: true,
        zIndexOffset: cp.kind === 'via' ? 0 : 500,
        keyboard: false
      }).addTo(layer);
      m._cpIndex = i;
      m.on('dragstart', () => {
        dragging = true;
        map.closePopup();
      });
      m.on('drag', () => drawDragPreview(i, m.getLatLng()));
      m.on('dragend', () => {
        setTimeout(() => (dragging = false), 50);
        const ll = m.getLatLng();
        const { state: next } = moveControlPoint(history.current, i, ll.lat, ll.lng);
        history.push(next);
        redraw();
        notify();
        routePending();
      });
      m.on('click', () => {
        if (!dragging) openPointMenu(i);
      });
      markers.push(m);
    });
  }

  let previewLine = null;
  function drawDragPreview(i, ll) {
    const cps = history.current.controlPoints;
    const pts = [];
    if (i > 0) pts.push([cps[i - 1].lat, cps[i - 1].lon]);
    pts.push([ll.lat, ll.lng]);
    if (i < cps.length - 1) pts.push([cps[i + 1].lat, cps[i + 1].lon]);
    if (previewLine) previewLine.setLatLngs(pts);
    else previewLine = L.polyline(pts, { color: '#475569', weight: 3, dashArray: '4 6', interactive: false }).addTo(layer);
  }

  // ---- menu d'un point ----------------------------------------------------------------
  function openPointMenu(i) {
    const st = history.current;
    const cp = st.controlPoints[i];
    if (!cp) return;
    const btn = (act, label, cls = '') =>
      `<button type="button" data-edit-act="${act}" class="edit-menu-btn ${cls}">${label}</button>`;
    const items = [];
    if (cp.kind === 'via') {
      items.push(btn('bivouac', '⛺ Bivouac ici', dayCount(st) >= MAX_EDIT_DAYS ? 'opacity-40' : ''));
      items.push(btn('remove', '🗑 Supprimer le point', 'edit-menu-danger'));
    } else if (cp.kind === 'bivouac') {
      items.push(btn('via', '➖ Simple point de passage'));
      items.push(btn('remove', '🗑 Supprimer le bivouac', 'edit-menu-danger'));
    } else {
      items.push(`<div class="edit-menu-hint">Glissez le point pour le déplacer.</div>`);
    }
    const html = `<div class="edit-menu"><div class="edit-menu-title">${KIND_LABEL[cp.kind]}</div>${items.join('')}</div>`;
    const popup = L.popup({ closeButton: true, offset: [0, -14], className: 'edit-popup', autoPanPadding: [20, 80] })
      .setLatLng([cp.lat, cp.lon])
      .setContent(html)
      .openOn(map);
    const el = popup.getElement();
    el?.querySelectorAll('[data-edit-act]').forEach(b =>
      b.addEventListener('click', ev => {
        ev.stopPropagation();
        map.closePopup();
        menuAction(i, b.dataset.editAct);
      })
    );
  }

  function menuAction(i, act) {
    const cur = history.current;
    if (act === 'remove') {
      const { state: next, dirty } = removeControlPoint(cur, i);
      if (!dirty.length) return;
      history.push(next);
      redraw();
      notify();
      routePending();
    } else if (act === 'bivouac' || act === 'via') {
      const next = setControlPointKind(cur, i, act);
      if (!next) return toast?.(`${MAX_EDIT_DAYS} jours maximum`);
      history.push(next);
      redraw();
      notify();
    }
  }

  // ---- routage des tronçons en attente -------------------------------------------------
  async function routePending() {
    const seq = ++routeSeq;
    const st = history.current;
    const jobs = [];
    st.segments.forEach((seg, k) => {
      if (seg.source !== 'pending') return;
      const a = st.controlPoints[k];
      const b = st.controlPoints[k + 1];
      jobs.push(routeFn([a.lat, a.lon], [b.lat, b.lon]).then(r => ({ k, r }), () => null));
    });
    if (!jobs.length) return;
    setBusy(1);
    try {
      const results = await Promise.all(jobs);
      if (destroyed || seq !== routeSeq) return; // une action plus récente a relancé le routage
      let next = history.current;
      let straight = false;
      for (const res of results) {
        if (!res || !res.r?.points?.length) continue;
        next = applyRoute(next, res.k, res.r.points, res.r.source);
        if (res.r.source === 'straight') straight = true;
      }
      history.replaceTop(next);
      redraw();
      notify();
      if (straight) toast?.('Pas de sentier trouvé : ligne droite (en orange)');
    } finally {
      setBusy(-1);
    }
  }

  function undo() {
    if (!history.canUndo()) return;
    history.undo();
    routeSeq++;
    redraw();
    notify();
    routePending();
  }

  function redo() {
    if (!history.canRedo()) return;
    history.redo();
    routeSeq++;
    redraw();
    notify();
    routePending();
  }

  redraw();
  notify();

  return {
    state,
    undo,
    redo,
    canUndo: () => history.canUndo(),
    canRedo: () => history.canRedo(),
    isBusy: () => inFlight > 0,
    whenIdle: () => (inFlight === 0 ? Promise.resolve() : new Promise(res => idleWaiters.push(res))),
    /** Pour les tests : positions écran des points de contrôle. */
    markerPositions: () => markers.map(m => {
      const p = map.latLngToContainerPoint(m.getLatLng());
      return { index: m._cpIndex, x: p.x, y: p.y, kind: history.current.controlPoints[m._cpIndex]?.kind };
    }),
    /** Pour les tests : zoom avant sans animation. */
    zoomIn: () => map.setZoom(map.getZoom() + 1, { animate: false }),
    /** Pour les tests : position écran (conteneur) d'un point du milieu du tronçon k. */
    segmentScreenPoint(k, frac = 0.5) {
      const seg = history.current.segments[k];
      if (!seg) return null;
      const p = seg.points[Math.floor((seg.points.length - 1) * frac)];
      const c = map.latLngToContainerPoint([p[0], p[1]]);
      return { x: c.x, y: c.y };
    },
    destroy() {
      destroyed = true;
      routeSeq++;
      map.closePopup();
      layer.remove();
      const w = idleWaiters;
      idleWaiters = [];
      w.forEach(fn => fn());
    }
  };
}
