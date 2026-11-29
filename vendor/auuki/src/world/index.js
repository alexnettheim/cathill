// CATHILL World entry: a "3D" toggle on the Ride page. The renderer and Three.js load only when the
// world is first switched on, so the Ride page stays as light as before for everyone else.

import './world.css';

const SETTINGS_KEY = 'cathill-world:v1';
const DEFAULTS = { enabled: false, route: 'alpe-dhuez', camera: 0, gps: false };

function loadSettings() {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; }
    catch (_) { return { ...DEFAULTS }; }
}
function saveSettings(s) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (_) { /* private mode */ }
}

function init() {
    const settings = loadSettings();
    const params = new URLSearchParams(location.search);
    if (params.has('world')) settings.enabled = params.get('world') !== '0';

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

    let world = null, loading = null;
    async function setEnabled(on) {
        settings.enabled = on;
        saveSettings(settings);
        toggle.setAttribute('aria-pressed', String(on));
        document.documentElement.classList.toggle('world-on', on); // <html>: Auuki's theme switch rewrites body.className
        if (on && !world) {
            root.innerHTML = '<div id="world-loading">Building the climb…</div>';
            loading ??= import('./world.js').then(m => m.mountWorld({
                root, hud, settings,
                onSettings: patch => { Object.assign(settings, patch); saveSettings(settings); },
                devSim: params.has('world-sim'),
            }));
            try { world = await loading; }
            catch (err) {
                console.error('CATHILL World failed to start:', err);
                root.innerHTML = `<div id="world-loading">Could not build the 3D world: ${err.message}</div>`;
                return;
            }
        }
        world?.setActive(on && settings.enabled);
    }
    toggle.addEventListener('click', () => setEnabled(!settings.enabled));
    setEnabled(settings.enabled);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
