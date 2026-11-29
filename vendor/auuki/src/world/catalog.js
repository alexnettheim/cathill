// CATHILL World: the routes the world can draw (ids and display names only). Shared by index.js,
// which must not load the renderer chunk just to validate a route id, and by world.js, which maps
// each id to its route pack URL.

export const DEFAULT_ROUTE = 'alpe-dhuez';

export const ROUTE_LIST = [
    { id: 'alpe-dhuez', name: "Alpe d'Huez" },
    // palette (optional, sRGB 0-255): mean colour the terrain's rock and scree photos are graded to;
    // a pack's meta.palette overrides it. Ventoux's bare summit is pale limestone scree.
    { id: 'mont-ventoux', name: 'Mont Ventoux', palette: { rock: [196, 194, 186], scree: [212, 210, 202] } },
    { id: 'stelvio', name: 'Passo dello Stelvio' },
    { id: 'palomar', name: 'Palomar Mountain' },
    { id: 'central-park', name: 'Central Park' },
    { id: 'prospect-park', name: 'Prospect Park' },
];

export const isRouteId = id => typeof id === 'string' && ROUTE_LIST.some(r => r.id === id);

// A Calendar handoff may name a route (optional `routeId`, payload version 1). It sets the starting
// route once per handoff (keyed by createdAt), so a route picked later in the HUD sticks on reload.
export function applyHandoffRoute(settings, raw) {
    let payload = null;
    try { payload = JSON.parse(raw || 'null'); } catch (_) { return false; }
    if (!payload || payload.version !== 1 || !isRouteId(payload.routeId)) return false;
    const key = String(payload.createdAt || payload.workoutId || '');
    if (settings.routeHandoff === key) return false;
    settings.route = payload.routeId; settings.routeHandoff = key;
    return true;
}
