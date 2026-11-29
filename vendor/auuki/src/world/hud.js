// CATHILL World: heads-up display over the 3D view (climb panel, profile, camera, GPS, quality and
// stats buttons, and the stats overlay).

import { clamp } from './route.js';
import { fmtKm } from './util.js';

export const CAMS = ['chase', 'side', 'high', 'rider'];

export function createHud({ hud, route, meta, settings, onSettings, routes = [], routeId = '' }) {
    const { Y, STEP, N, L } = route;
    hud.innerHTML = `
        <div class="wh-panel wh-climb">
            <div class="wh-route"></div><div class="wh-sub"></div>
            <div class="wh-grade"><span>0.0</span><small>%</small></div>
            <div class="wh-row"><div><b class="wh-elev">–</b>altitude</div><div><b class="wh-togo">–</b><span class="wh-togo-l">to the top</span></div><div><b class="wh-hp">–</b>hairpin</div></div>
            <div class="wh-note" role="status"></div>
        </div>
        <div class="wh-panel wh-profile"><canvas aria-label="Climb profile"></canvas></div>
        <div class="wh-panel wh-tools">
            <div class="wh-route-pick">
                <button type="button" class="wh-route-btn" aria-haspopup="true" aria-expanded="false" title="Choose the climb">Route</button>
                <ul class="wh-route-menu" role="menu" hidden></ul>
            </div>
            <button type="button" class="wh-cam">Camera: chase</button>
            <button type="button" class="wh-gps" aria-pressed="false" title="Write this road's GPS track into the saved activity">GPS in activity</button>
            <button type="button" class="wh-sim" aria-pressed="false" hidden title="Free ride: the trainer simulates the road grade (SIM mode)">Road feel</button>
            <button type="button" class="wh-diff" hidden title="How much of the road grade the trainer simulates">100 %</button>
            <button type="button" class="wh-quality" title="Graphics quality. Auto steps down when the frame rate stays low and back up when there is headroom">Quality: Auto</button>
            <button type="button" class="wh-stats-btn" aria-pressed="false" title="Show frame rate and render statistics">Stats</button>
        </div>
        <pre class="wh-panel wh-stats" hidden aria-live="off"></pre>
        <div class="wh-attr"></div>`;
    const $ = sel => hud.querySelector(sel);
    $('.wh-route').textContent = meta.name;
    $('.wh-sub').textContent = [meta.subtitle, `${fmtKm(L)} km${route.loop ? ' loop' : ''}`, route.hairpins.length ? `${route.hairpins.length} hairpins` : ''].filter(Boolean).join(' · ');
    $('.wh-hp').parentElement.hidden = !route.hairpins.length;   // park loops have none
    $('.wh-attr').textContent = (meta.attribution || []).join(' · ');
    let camMode = clamp(settings.camera | 0, 0, CAMS.length - 1);
    const camBtn = $('.wh-cam'), gpsBtn = $('.wh-gps'), simBtn = $('.wh-sim'), diffBtn = $('.wh-diff');
    camBtn.textContent = `Camera: ${CAMS[camMode]}`;
    camBtn.addEventListener('click', () => { camMode = (camMode + 1) % CAMS.length; camBtn.textContent = `Camera: ${CAMS[camMode]}`; onSettings({ camera: camMode }); });

    // The filled profile is cached in an offscreen canvas; only the position dot is redrawn.
    const profileCanvas = $('.wh-profile canvas');
    let profileBase = null;
    function drawProfile(s) {
        const dpr = Math.min(devicePixelRatio || 1, 2), r = profileCanvas.getBoundingClientRect();
        const W = Math.max(1, Math.round(r.width * dpr)), H = Math.max(1, Math.round(r.height * dpr));
        if (profileCanvas.width !== W || profileCanvas.height !== H) { profileCanvas.width = W; profileCanvas.height = H; profileBase = null; }
        let lo = Infinity, hi = -Infinity; for (let i = 0; i < N; i += 10) { lo = Math.min(lo, Y[i]); hi = Math.max(hi, Y[i]); }
        lo -= 20; hi += 40;
        const yOf = y => H - (y - lo) / (hi - lo) * H * 0.92;
        if (!profileBase) {
            profileBase = document.createElement('canvas'); profileBase.width = W; profileBase.height = H;
            const b = profileBase.getContext('2d'), grd = b.createLinearGradient(0, 0, 0, H);
            grd.addColorStop(0, 'rgba(255,106,43,.8)'); grd.addColorStop(1, 'rgba(255,106,43,.08)');
            b.beginPath(); b.moveTo(0, H); for (let x = 0; x <= W; x++) b.lineTo(x, yOf(route.elevationAt(x / W * L))); b.lineTo(W, H); b.closePath(); b.fillStyle = grd; b.fill();
            b.fillStyle = 'rgba(255,255,255,.55)'; for (const i of route.hairpins) { const x = i * STEP / L * W; b.fillRect(x, yOf(Y[i]) - 6 * dpr, dpr, 4 * dpr); }
        }
        const g = profileCanvas.getContext('2d'); g.clearRect(0, 0, W, H); g.drawImage(profileBase, 0, 0);
        const x = s / L * W, y = yOf(route.elevationAt(s));
        g.fillStyle = '#fff'; g.beginPath(); g.arc(x, y, 4.5 * dpr, 0, 7); g.fill(); g.strokeStyle = '#ff6a2b'; g.lineWidth = 2 * dpr; g.stroke();
    }

    // Text readouts from a bridge frame state `st` at route distance `s`.
    function update(st, s) {
        const gEl = $('.wh-grade span'), g = st.grade;
        gEl.textContent = (Math.abs(g) < 0.05 ? 0 : g).toFixed(1);
        gEl.parentElement.className = 'wh-grade ' + (g < 3 ? '' : g < 6 ? 'wh-steep-1' : g < 9 ? 'wh-steep-2' : g < 12 ? 'wh-steep-3' : 'wh-steep-4');
        $('.wh-elev').textContent = `${Math.round(route.elevationAt(s)).toLocaleString()} m`;
        $('.wh-togo').textContent = `${fmtKm(st.dir > 0 ? L - s : s)} km`;
        $('.wh-togo-l').textContent = route.loop ? `to go · lap ${(st.lap || 0) + 1}` : st.dir > 0 ? 'to the top' : 'to the valley';
        let hp = '–'; for (let k = 0; k < route.hairpins.length; k++) if (route.hairpins[k] * STEP > s) { hp = `${route.hairpins.length - k}/${route.hairpins.length}`; break; }
        $('.wh-hp').textContent = st.dir > 0 ? hp : '–';
        // Road feel (SIM) is offered only in free rides: Auuki puts ERG back on for workout power steps.
        simBtn.hidden = !st.freeRide;
        simBtn.setAttribute('aria-pressed', String(st.roadFeel));
        diffBtn.hidden = !st.freeRide || !st.roadFeel;
        diffBtn.textContent = `${Math.round(st.simDifficulty * 100)} %`;
        $('.wh-note').textContent = !st.connected ? 'Waiting for the Ride page…'
            : st.speedSource !== 'power' ? 'Virtual speed is set to trainer speed: the climb will not slow you down. Set it to power in Settings.'
            : st.workoutOwnsGrade ? 'This workout step sets its own grade.'
            : !st.running ? 'Start the workout to ride the climb.' : '';
    }

    // Route picker: a button that opens a short list. Picking calls the onRoutePick handler; the
    // world is then rebuilt by the caller, so this HUD does not change itself.
    const routeBtn = $('.wh-route-btn'), routeMenu = $('.wh-route-menu');
    let routePick = null;
    routeBtn.textContent = `Route: ${routes.find(r => r.id === routeId)?.name || meta.name} ▾`;
    for (const r of routes) {
        const li = document.createElement('li'), b = document.createElement('button');
        b.type = 'button'; b.setAttribute('role', 'menuitemradio'); b.dataset.route = r.id; b.textContent = r.name;
        b.setAttribute('aria-checked', String(r.id === routeId));
        b.addEventListener('click', () => { setMenu(false); if (r.id !== routeId) { routeBtn.textContent = `Route: ${r.name} …`; routePick?.(r.id); } });
        li.append(b); routeMenu.append(li);
    }
    function setMenu(open) { routeMenu.hidden = !open; routeBtn.setAttribute('aria-expanded', String(open)); if (open) routeMenu.querySelector('[aria-checked="true"]')?.focus(); }
    routeBtn.addEventListener('click', () => setMenu(routeMenu.hidden));
    routeMenu.addEventListener('keydown', e => { if (e.key === 'Escape') { setMenu(false); routeBtn.focus(); } });
    const pickEl = $('.wh-route-pick');   // listeners stay on elements this HUD owns (the hud node outlives it)
    pickEl.addEventListener('focusout', e => { if (!routeMenu.hidden && !pickEl.contains(e.relatedTarget)) setMenu(false); });

    const qualityBtn = $('.wh-quality'), statsBtn = $('.wh-stats-btn'), statsEl = $('.wh-stats');
    return {
        get camera() { return CAMS[camMode]; },
        setQualityLabel(text) { qualityBtn.textContent = `Quality: ${text}`; },
        onQualityClick(fn) { qualityBtn.addEventListener('click', fn); },
        onStatsClick(fn) { statsBtn.addEventListener('click', fn); },
        setStatsVisible(on) { statsBtn.setAttribute('aria-pressed', String(on)); statsEl.hidden = !on; },
        setStats(text) { statsEl.textContent = text; },
        setGpsPressed(on) { gpsBtn.setAttribute('aria-pressed', String(on)); },
        onGpsClick(fn) { gpsBtn.addEventListener('click', fn); },
        onSimClick(fn) { simBtn.addEventListener('click', fn); },
        onDifficultyClick(fn) { diffBtn.addEventListener('click', fn); },
        onRoutePick(fn) { routePick = fn; },
        update, drawProfile,
    };
}
