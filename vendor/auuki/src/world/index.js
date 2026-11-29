// CATHILL World entry: a "3D" toggle on the Ride page. The renderer and Three.js load only when the
// world is first switched on, so the Ride page stays as light as before for everyone else.

import './world.css';
import { DEFAULT_ROUTE, isRouteId, applyHandoffRoute } from './catalog.js';

const SETTINGS_KEY = 'cathill-world:v1';
const HANDOFF_KEY = 'workout-finder:ride-now:v1';   // written by CATHILL Calendar (dist/ride-handoff.js)
const DEFAULTS = { enabled: false, route: DEFAULT_ROUTE, camera: 0, gps: false };

function loadSettings() {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; }
    catch (_) { return { ...DEFAULTS }; }
}
function saveSettings(s) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (_) { /* private mode */ }
}

// Auuki broadcasts its whole state with every db:* event. Remember the latest from app start, so
// the world (loaded later, on demand) has Auuki's state at once instead of waiting for a change.
let latestDb = null;
for (const name of ['db:power', 'db:cadence', 'db:heartRate', 'db:distance', 'db:watchStatus', 'db:workout',
    'db:mode', 'db:sources', 'db:ftp', 'db:weight', 'db:page', 'db:elapsed', 'db:powerTarget']) {
    window.addEventListener(name, e => { latestDb = e.detail?.data ?? latestDb; });
}

function init() {
    const settings = loadSettings();
    const params = new URLSearchParams(location.search);
    if (params.has('world')) settings.enabled = params.get('world') !== '0';
    if (window.CATHILL_WORLD_ON === true) settings.enabled = true;
    try { if (applyHandoffRoute(settings, localStorage.getItem(HANDOFF_KEY))) saveSettings(settings); } catch (_) { /* storage blocked */ }
    if (!isRouteId(settings.route)) settings.route = DEFAULT_ROUTE;

    const root = document.createElement('div');
    root.id = 'world-root';
    root.setAttribute('aria-hidden', 'true');
    document.body.prepend(root);

    const hud = document.createElement('div');
    hud.id = 'world-hud';
    document.querySelector('#graph-workout')?.before(hud);

    const toggle = document.createElement('button');
    toggle.id = 'world-toggle';
    toggle.type = 'button';
    toggle.textContent = '3D world';
    toggle.title = 'Ride the workout on a real climb';
    document.body.append(toggle);

    let world = null, loading = null, devSimStarted = false, carryRoadFeel = false;
    // No world active (turned off mid-build, or a build failed): make sure Auuki is not left on the
    // previous climb's grade, in SIM the world asked for, or repeating a stale GPS point.
    function resetRoad() {
        const db = latestDb;
        if (!db) return;
        const send = (type, data) => window.dispatchEvent(new CustomEvent(type, { detail: { data } }));
        const step = db.workout?.intervals?.[db.intervalIndex]?.steps?.[db.stepIndex];
        if (carryRoadFeel && db.mode === 'sim') send('ui:mode-set', 'erg');
        carryRoadFeel = false;
        if (!db.workout?.points && step?.slope === undefined && db.slopeTarget) send('ui:slope-target-set', 0);
        if (db.position_lat || db.position_long) send('course:position', { position_lat: 0, position_long: 0 });
    }
    const mount = () => import('./world.js').then(m => {
        // ?world-sim, or a page-level flag for previews where a URL can't carry a query string
        const devSim = (params.has('world-sim') || window.CATHILL_WORLD_SIM === true) && !devSimStarted; devSimStarted ||= devSim;
        return m.mountWorld({
            root, hud, settings, initialDb: () => latestDb, devSim, initialRoadFeel: carryRoadFeel,
            onSettings: patch => { Object.assign(settings, patch); saveSettings(settings); },
            onRoute: changeRoute,
        });
    });
    async function setEnabled(on) {
        settings.enabled = on;
        saveSettings(settings);
        toggle.setAttribute('aria-pressed', String(on));
        document.documentElement.classList.toggle('world-on', on); // <html>: Auuki's theme switch rewrites body.className
        if (on && !world) {
            if (!loading) root.innerHTML = '<div id="world-loading">Building the climb…</div>';
            loading ??= mount();
            try { world = await loading; }
            catch (err) {
                loading = null;
                resetRoad();
                console.error('CATHILL World failed to start:', err);
                root.innerHTML = `<div id="world-loading">Could not build the 3D world: ${err.message}</div>`;
                return;
            }
        }
        if (world) world.setActive(on && settings.enabled);
        else if (!on) resetRoad();
    }
    // Route picker: tear the whole world down and build the new climb. The rider's place comes from
    // Auuki's distance, so mid-ride it simply maps onto the new road.
    async function changeRoute(id) {
        if (!isRouteId(id) || loading && !world) return;   // a build is already under way
        settings.route = id; saveSettings(settings);
        carryRoadFeel = !!world?.bridge?.roadFeel();
        world?.destroy(); world = null;
        hud.innerHTML = '';
        root.innerHTML = '<div id="world-loading">Building the climb…</div>';
        loading = mount();
        await setEnabled(settings.enabled);
    }
    toggle.addEventListener('click', () => setEnabled(!settings.enabled));
    setEnabled(settings.enabled);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
