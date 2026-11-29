#!/usr/bin/env node
// Builds a CATHILL World route pack: one binary file holding the road centreline, its elevation
// profile, a detailed terrain corridor (road bench carved in), a wide backdrop terrain, a landcover
// raster, building footprints, side roads, rivers and place names.
//
//   node scripts/build-route.js scripts/routes/alpe-dhuez.json [--no-osm | --osm-file=export.json] [--out=dir] [--no-compress]
//
// Packs are written as version 2 (gzip, height grids row-delta coded; see route.js parsePack) unless
// --no-compress or "compress": false in the route config asks for a plain version 1 pack.
//
// Data: route geometry from OSRM (bicycle) or a GPX file; elevation from AWS Terrain Tiles
// (Terrarium encoding); features from OpenStreetMap via Overpass (ODbL; attribution required).
// Downloads are cached under scripts/.cache so rebuilding is offline and polite to public servers.

"use strict";
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..");
const CACHE = path.join(__dirname, ".cache");
const OUT_DIR = path.join(ROOT, "vendor/auuki/src/world/routes");
const R_EARTH = 6378137;

// ───────────── utilities ─────────────
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const log = (...a) => console.log("[route]", ...a);

async function cachedFetch(url, { body, ext = "bin" } = {}) {
  fs.mkdirSync(CACHE, { recursive: true });
  const key = crypto.createHash("sha1").update(url + (body || "")).digest("hex").slice(0, 20);
  const file = path.join(CACHE, `${key}.${ext}`);
  if (fs.existsSync(file)) return fs.readFileSync(file);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, body ? {
        method: "POST", body: new URLSearchParams({ data: body }),
        headers: { "User-Agent": "cathill-route-builder/1.0" },
      } : { headers: { "User-Agent": "cathill-route-builder/1.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(file, buf);
      return buf;
    } catch (err) {
      if (attempt >= 4) throw err;
      log(`retry ${attempt} ${url.slice(0, 80)}: ${err.message}`);
      await new Promise(r => setTimeout(r, 1500 * attempt * attempt));
    }
  }
}

// Minimal PNG decoder: 8-bit RGB/RGBA, non-interlaced (what Terrarium tiles use).
function decodePNG(buf) {
  let p = 8, w = 0, h = 0, ct = 0; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString("ascii", p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9];
      if (data[8] !== 8 || (ct !== 2 && ct !== 6) || data[12] !== 0) throw new Error("unsupported PNG");
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : 3, stride = w * bpp, raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[dst + x - bpp] : 0, b = y ? out[dst - stride + x] : 0, c = (x >= bpp && y) ? out[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += (pa <= pb && pa <= pc) ? a : pb <= pc ? b : c; }
      out[dst + x] = v & 255;
    }
  }
  return { w, h, bpp, data: out };
}

// ───────────── projection (local tangent plane; x = east, z = south, metres) ─────────────
function makeProjection(lon0, lat0) {
  const k = Math.PI / 180, cos0 = Math.cos(lat0 * k);
  return {
    lon0, lat0,
    toLocal: (lon, lat) => [(lon - lon0) * k * R_EARTH * cos0, -(lat - lat0) * k * R_EARTH],
    toLonLat: (x, z) => [lon0 + x / (k * R_EARTH * cos0), lat0 - z / (k * R_EARTH)],
  };
}

// ───────────── elevation (Terrarium tiles) ─────────────
const lon2t = (lon, z) => (lon + 180) / 360 * 2 ** z;
const lat2t = (lat, z) => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z; };

async function makeElevation(bboxLL, zoom) {
  const [w, s, e, n] = bboxLL;
  const tx0 = Math.floor(lon2t(w, zoom)), tx1 = Math.floor(lon2t(e, zoom));
  const ty0 = Math.floor(lat2t(n, zoom)), ty1 = Math.floor(lat2t(s, zoom));
  const tiles = new Map();
  const jobs = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) jobs.push([tx, ty]);
  log(`elevation z${zoom}: ${jobs.length} tiles`);
  for (let i = 0; i < jobs.length; i += 6) {
    await Promise.all(jobs.slice(i, i + 6).map(async ([tx, ty]) => {
      const png = decodePNG(await cachedFetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${zoom}/${tx}/${ty}.png`, { ext: "png" }));
      const hts = new Float32Array(256 * 256);
      for (let k = 0; k < 256 * 256; k++) { const o = k * png.bpp; hts[k] = png.data[o] * 256 + png.data[o + 1] + png.data[o + 2] / 256 - 32768; }
      tiles.set(`${tx}/${ty}`, hts);
    }));
  }
  const px = (tx, ty) => {   // global pixel fetch, clamped to the fetched tile range
    const gx = clamp(tx, tx0 * 256, tx1 * 256 + 255), gy = clamp(ty, ty0 * 256, ty1 * 256 + 255);
    return tiles.get(`${gx >> 8}/${gy >> 8}`)[(gy & 255) * 256 + (gx & 255)];
  };
  return (lon, lat) => {    // bilinear on pixel centres
    const fx = lon2t(lon, zoom) * 256 - 0.5, fy = lat2t(lat, zoom) * 256 - 0.5;
    const ix = Math.floor(fx), iy = Math.floor(fy), u = fx - ix, v = fy - iy;
    return lerp(lerp(px(ix, iy), px(ix + 1, iy), u), lerp(px(ix, iy + 1), px(ix + 1, iy + 1), u), v);
  };
}

// ───────────── route geometry ─────────────
async function loadRoute(cfg, cfgDir, features) {
  if (cfg.followRoads) return routeOnFeatures(cfg, features);
  if (cfg.gpx) {
    const xml = fs.readFileSync(path.resolve(cfgDir, cfg.gpx), "utf8");
    const pts = [...xml.matchAll(/<(?:trkpt|rtept)\b[^>]*?lat="([-\d.]+)"[^>]*?lon="([-\d.]+)"|<(?:trkpt|rtept)\b[^>]*?lon="([-\d.]+)"[^>]*?lat="([-\d.]+)"/g)]
      .map(m => m[1] ? [+m[2], +m[1]] : [+m[3], +m[4]]);
    if (pts.length < 2) throw new Error("GPX has no track points");
    return pts;
  }
  const coords = cfg.waypoints.map(p => p.join(",")).join(";");
  const url = `https://router.project-osrm.org/route/v1/${cfg.profile || "bicycle"}/${coords}?overview=full&geometries=geojson`;
  const json = JSON.parse((await cachedFetch(url, { ext: "json" })).toString());
  if (json.code !== "Ok") throw new Error(`OSRM: ${json.code}`);
  return json.routes[0].geometry.coordinates;
}

// Roads OSRM's public server will not route (car-free park drives): route through the waypoints on
// the road network of the --osm-file features instead. Ways whose name matches one of
// cfg.followRoads.prefer cost 1 per metre, any other road `penalty` (default 12), so the line
// keeps to the named drives; consecutive waypoints a few hundred metres apart fix the direction.
function routeOnFeatures(cfg, features) {
  if (!features) throw new Error("followRoads needs --osm-file");
  const { prefer = [], penalty = 12 } = cfg.followRoads;
  const pref = name => !!name && prefer.some(p => String(name).toLowerCase().includes(p.toLowerCase()));
  const key = p => `${p.lon.toFixed(7)},${p.lat.toFixed(7)}`;
  const ends = [];   // way end nodes: joined to any node within 10 m below (segments rarely share exact points)
  const nodes = new Map(), adj = [], coord = [], onPref = [];
  const id = p => { const k = key(p); let i = nodes.get(k); if (i === undefined) { i = coord.length; nodes.set(k, i); coord.push([p.lon, p.lat]); adj.push([]); onPref.push(false); } return i; };
  const kx = Math.cos(cfg.waypoints[0][1] * Math.PI / 180) * 111320, kz = 110540;
  const dist = (a, b) => Math.hypot((coord[a][0] - coord[b][0]) * kx, (coord[a][1] - coord[b][1]) * kz);
  for (const el of features) {
    const t = el.tags || {};
    if (el.type !== "way" || !t.highway || !el.geometry || ["steps", "footway", "path"].includes(t.highway) && !pref(t.name)) continue;
    const w = pref(t.name) ? 1 : penalty;
    for (let k = 0; k + 1 < el.geometry.length; k++) {
      const a = id(el.geometry[k]), b = id(el.geometry[k + 1]), d = dist(a, b) * w;
      adj[a].push([b, d]); adj[b].push([a, d]);
      if (w === 1) onPref[a] = onPref[b] = true;
    }
    ends.push(id(el.geometry[0]), id(el.geometry[el.geometry.length - 1]));
  }
  {
    const cell = new Map(), C = 10, ck = (x, z) => `${x},${z}`;
    const gx = i => Math.floor(coord[i][0] * kx / C), gz = i => Math.floor(coord[i][1] * kz / C);
    for (let i = 0; i < coord.length; i++) { const k = ck(gx(i), gz(i)); if (!cell.has(k)) cell.set(k, []); cell.get(k).push(i); }
    for (const e of ends) for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const j of cell.get(ck(gx(e) + a, gz(e) + b)) || []) {
      if (j === e) continue; const d = dist(e, j); if (d > C) continue;
      adj[e].push([j, d * 2 + 1]); adj[j].push([e, d * 2 + 1]);
    }
  }
  // snap only into the largest connected network (stray fragments of a drive are useless)
  const comp = new Int32Array(coord.length).fill(-1), size = [];
  for (let s0 = 0; s0 < coord.length; s0++) if (comp[s0] < 0) {
    const st = [s0], c0 = size.length; comp[s0] = c0; let c = 0;
    while (st.length) { const u = st.pop(); c++; for (const [v] of adj[u]) if (comp[v] < 0) { comp[v] = c0; st.push(v); } }
    size.push(c);
  }
  const main = size.indexOf(Math.max(...size));
  const snap = ([lon, lat]) => {
    let best = -1, bd = Infinity;
    for (let i = 0; i < coord.length; i++) {
      if (comp[i] !== main) continue;
      const d = Math.hypot((coord[i][0] - lon) * kx, (coord[i][1] - lat) * kz) + (onPref[i] ? 0 : 150);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };
  function dijkstra(src, dst) {
    const D = new Float64Array(coord.length).fill(Infinity), prev = new Int32Array(coord.length).fill(-1), heap = [[0, src]];
    D[src] = 0;
    const push = e => { heap.push(e); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    while (heap.length) {
      const [d, u] = pop(); if (u === dst) break; if (d > D[u]) continue;
      for (const [v, w] of adj[u]) if (d + w < D[v]) { D[v] = d + w; prev[v] = u; push([D[v], v]); }
    }
    if (prev[dst] < 0 && src !== dst) throw new Error(`followRoads: no path to ${coord[dst]}`);
    const path = []; for (let u = dst; u >= 0; u = prev[u]) { path.push(u); if (u === src) break; }
    return path.reverse();
  }
  const ids = cfg.waypoints.map(snap), out = [];
  if (process.env.DEBUG_ROUTE) ids.forEach((i, k) => log("wp", k, cfg.waypoints[k].join(","), "→", coord[i].map(v => v.toFixed(5)).join(",")));
  for (let k = 0; k + 1 < ids.length; k++) { const seg = dijkstra(ids[k], ids[k + 1]); out.push(...(out.length ? seg.slice(1) : seg)); }
  return out.map(i => coord[i]);
}

// A closed loop resampled to an even step that divides its length exactly, so sample n-1 runs on
// to sample 0 one step later (no seam). The Catmull-Rom wraps round the closing point.
function resampleLoop(P, approxStep) {
  const Q = Math.hypot(P[0][0] - P[P.length - 1][0], P[0][1] - P[P.length - 1][1]) < 1 ? P.slice(0, -1) : P.slice();
  const m = Q.length, g = i => Q[((i % m) + m) % m];
  const cr = (p0, p1, p2, p3, t) => p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  const dense = [];
  for (let i = 0; i < m; i++) {
    const p0 = g(i - 1), p1 = g(i), p2 = g(i + 1), p3 = g(i + 2);
    const n = Math.max(1, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / 1.0));
    for (let k = 0; k < n; k++) { const t = k / n; dense.push([cr(p0[0], p1[0], p2[0], p3[0], t), cr(p0[1], p1[1], p2[1], p3[1], t)]); }
  }
  dense.push(dense[0]);
  const s = [0]; for (let i = 1; i < dense.length; i++) s.push(s[i - 1] + Math.hypot(dense[i][0] - dense[i - 1][0], dense[i][1] - dense[i - 1][1]));
  const L = s[s.length - 1], n = Math.round(L / approxStep), step = L / n, X = new Float32Array(n), Z = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++) {
    const si = i * step; while (j < dense.length - 2 && s[j + 1] < si) j++;
    const t = clamp((si - s[j]) / ((s[j + 1] - s[j]) || 1), 0, 1);
    X[i] = lerp(dense[j][0], dense[j + 1][0], t); Z[i] = lerp(dense[j][1], dense[j + 1][1], t);
  }
  return { X, Z, n, length: L, step, loop: true };
}

// Centripetal-ish Catmull-Rom through the OSM nodes, resampled to a fixed arc-length step.
function resample(P, step) {
  const cr = (p0, p1, p2, p3, t) => p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  const dense = [];
  for (let i = 0; i < P.length - 1; i++) {
    const p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(P.length - 1, i + 2)];
    const n = Math.max(1, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / 1.0));
    for (let k = 0; k < n; k++) { const t = k / n; dense.push([cr(p0[0], p1[0], p2[0], p3[0], t), cr(p0[1], p1[1], p2[1], p3[1], t)]); }
  }
  dense.push(P[P.length - 1]);
  const s = [0]; for (let i = 1; i < dense.length; i++) s.push(s[i - 1] + Math.hypot(dense[i][0] - dense[i - 1][0], dense[i][1] - dense[i - 1][1]));
  const L = s[s.length - 1], n = Math.floor(L / step) + 1, X = new Float32Array(n), Z = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++) {
    const si = i * step; while (j < dense.length - 2 && s[j + 1] < si) j++;
    const t = clamp((si - s[j]) / ((s[j + 1] - s[j]) || 1), 0, 1);
    X[i] = lerp(dense[j][0], dense[j + 1][0], t); Z[i] = lerp(dense[j][1], dense[j + 1][1], t);
  }
  return { X, Z, n, length: (n - 1) * step };
}

// Per-sample curvature (1/m) from the turn at each interior point of an evenly spaced polyline.
function curvatures(X, Z) {
  const n = X.length, k = new Float32Array(n);
  for (let i = 1; i < n - 1; i++) {
    const ax = X[i] - X[i - 1], az = Z[i] - Z[i - 1], bx = X[i + 1] - X[i], bz = Z[i + 1] - Z[i];
    const la = Math.hypot(ax, az) || 1e-9, lb = Math.hypot(bx, bz) || 1e-9;
    k[i] = Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz)) / ((la + lb) / 2);
  }
  return k;
}

// OSM nodes are a few metres apart, and the spline through them kinks (up to ~30° between 2 m
// samples, a ~2 m radius) where nodes bunch up; hairpin apexes are often a single sharp node. That
// folds the road mesh and jerks the rider. The fix smooths the road's heading as a function of
// distance, with a Gaussian whose width follows the local curvature (zero on ordinary road, up to
// `sigMax` in hairpins), then rebuilds the line from the smoothed headings. Spreading a turn's
// heading change evenly rounds a hairpin towards a circular arc (unlike moving points towards
// their neighbours, which keeps a pointed tip). Inside each smoothed stretch the rebuilt line is
// pinned back to the mapped road at both ends, so nothing drifts. A few passes, then resample.
// Where a hairpin's mapped legs are only w apart, its radius cannot exceed about w / 2.
function smoothCentreline(R, step, minR, maxDev) {
  if (R.loop) {   // smooth a copy padded with the loop's own ends, keep the middle, close it again
    const pad = Math.min(Math.floor(R.n / 3), Math.round(400 / R.step)), n0 = R.n, X = [], Z = [];
    for (let i = -pad; i < n0 + pad; i++) { const j = ((i % n0) + n0) % n0; X.push(R.X[j]); Z.push(R.Z[j]); }
    const r = smoothCentreline({ X: Float32Array.from(X), Z: Float32Array.from(Z), n: X.length, open: true }, R.step, minR, maxDev);
    const mid = []; for (let i = pad; i < pad + n0; i++) mid.push([r.raw.X[i], r.raw.Z[i]]);
    const out = resampleLoop(mid, step);
    const after = curvatures(out.X, out.Z);
    let tight = 0; for (const v of after) if (v > 1.05 / minR) tight++;
    return { ...r, R: out, after: Math.max(...after), tight };
  }
  const n = R.n, X0 = Float64Array.from(R.X), Z0 = Float64Array.from(R.Z);
  let X = Float64Array.from(R.X), Z = Float64Array.from(R.Z);
  const kMax = 1 / minR, before = Math.max(...curvatures(X, Z));
  const sigMax = (minR * 1.3) / step;    // samples: spreads a 180° kink to about radius minR
  let it = 0;
  for (; it < 6; it++) {
    const kr = curvatures(X, Z);
    if (Math.max(...kr) <= kMax * 1.02) break;
    const m = n - 1, H = new Float64Array(m), D = new Float64Array(m);
    for (let i = 0; i < m; i++) { H[i] = Math.atan2(Z[i + 1] - Z[i], X[i + 1] - X[i]); D[i] = Math.hypot(X[i + 1] - X[i], Z[i + 1] - Z[i]); }
    for (let i = 1; i < m; i++) H[i] = H[i - 1] + Math.atan2(Math.sin(H[i] - H[i - 1]), Math.cos(H[i] - H[i - 1]));
    // width per segment from the strongest curvature within ±12 m, then eased along the road
    const r12 = Math.round(12 / step), sig = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      let k = 0; for (let j = Math.max(0, i - r12); j <= Math.min(n - 1, i + 1 + r12); j++) k = Math.max(k, kr[j]);
      sig[i] = clamp((k / kMax - 0.8) / 1.5, 0, 1) * sigMax;
    }
    // rebuild each smoothed stretch [a, b] (points) from its first point, pin its far end to the
    // mapped road, and narrow the smoothing there if the result strays more than maxDev
    const nx = Float64Array.from(X), nz = Float64Array.from(Z);
    for (let i = 0; i < m; i++) {
      if (sig[i] < 0.3) continue;
      let j = i; while (j < m - 1 && sig[j + 1] >= 0.3) j++;
      const a = i, b = j + 1;   // points a..b
      let best = null;
      for (const f of [1, 0.7, 0.5, 0.35, 0.25, 0]) {
        if (!f && best && best.worst <= maxDev * 2 && best.k <= kMax * 2.5) {   // a hairpin that nearly fits: take the closest
          for (let q = a + 1; q < b; q++) { nx[q] = best.tx[q - a - 1]; nz[q] = best.tz[q - a - 1]; }
          break;
        }
        if (!f && process.env.DEBUG_RADIUS) log("corner-cut", (a * step / 1000).toFixed(2), "best", best && best.worst.toFixed(1), best && (1 / best.k).toFixed(1));
        if (!f) {
          // nothing fits: an acute junction turn (a V, not a hairpin). Cut its corner instead, as
          // traffic does: relax the sharp points towards their neighbours, up to 3 × maxDev.
          const cx = Array.from(X.subarray(a, b + 1)), cz = Array.from(Z.subarray(a, b + 1));
          for (let pass = 0; pass < 300; pass++) {
            const kk = curvatures(Float64Array.from(cx), Float64Array.from(cz)); let any = false;
            for (let q = 1; q < cx.length - 1; q++) {
              if (kk[q] <= kMax) continue;
              const tx = cx[q] + 0.4 * ((cx[q - 1] + cx[q + 1]) / 2 - cx[q]), tz = cz[q] + 0.4 * ((cz[q - 1] + cz[q + 1]) / 2 - cz[q]);
              if (Math.hypot(tx - X0[a + q], tz - Z0[a + q]) > maxDev * 3) continue;
              cx[q] = tx; cz[q] = tz; any = true;
            }
            if (!any) break;
          }
          for (let q = a + 1; q < b; q++) { nx[q] = cx[q - a]; nz[q] = cz[q - a]; }
          break;
        }
        const px = [X[a]], pz = [Z[a]], cum = [0];
        for (let q = a; q < b; q++) {
          const sg = sig[q] * f; let h = H[q];
          if (sg >= 0.3) { const rr = Math.ceil(sg * 3); let sh = 0, sw = 0; for (let k = -rr; k <= rr; k++) { const jj = clamp(q + k, 0, m - 1), w = Math.exp(-k * k / (2 * sg * sg)); sh += H[jj] * w; sw += w; } h = sh / sw; }
          px.push(px[px.length - 1] + D[q] * Math.cos(h)); pz.push(pz[pz.length - 1] + D[q] * Math.sin(h)); cum.push(cum[cum.length - 1] + D[q]);
        }
        const L = cum[cum.length - 1] || 1, ex = px[px.length - 1] - X[b], ez = pz[pz.length - 1] - Z[b];
        let worst = 0; const tx = [], tz = [];
        for (let q = a + 1; q < b; q++) { const t = cum[q - a] / L; tx.push(px[q - a] - ex * t); tz.push(pz[q - a] - ez * t); worst = Math.max(worst, Math.hypot(tx[tx.length - 1] - X0[q], tz[tz.length - 1] - Z0[q])); }
        if (worst <= maxDev) { for (let q = a + 1; q < b; q++) { nx[q] = tx[q - a - 1]; nz[q] = tz[q - a - 1]; } break; }
        if (!best || worst < best.worst) {
          const k = Math.max(...curvatures(Float64Array.from([X[a], ...tx, X[b]]), Float64Array.from([Z[a], ...tz, Z[b]])));
          best = { worst, tx, tz, k };
        }
      }
      i = j;
    }
    X = nx; Z = nz;
  }
  let dev = 0, devAt = 0; for (let i = 0; i < n; i++) { const d = Math.hypot(X[i] - X0[i], Z[i] - Z0[i]); if (d > dev) { dev = d; devAt = i; } }
  if (process.env.DEBUG_RADIUS) { const big = []; for (let i = 0; i < n; i += 5) { const d = Math.hypot(X[i] - X0[i], Z[i] - Z0[i]); if (d > maxDev) big.push(`${(i * step / 1000).toFixed(2)}:${d.toFixed(1)}`); } log("shift>", maxDev, big.join(" ")); }
  if (R.open) return { raw: { X, Z }, before, iterations: it, dev };   // a padded loop: the caller closes it
  const out = resample(Array.from(X, (x, i) => [x, Z[i]]), step);
  const after = curvatures(out.X, out.Z);
  let tight = 0; for (const v of after) if (v > kMax * 1.05) tight++;
  if (process.env.DEBUG_RADIUS) { const at = []; after.forEach((v, i) => { if (v > kMax * 1.05) at.push(`${(i * step / 1000).toFixed(3)}:${(1 / v).toFixed(1)}`); }); log("tight", at.join(" ")); }
  return { R: out, before, after: Math.max(...after), iterations: it, tight, dev };
}

function dedupe(P) { // drop consecutive duplicates in local metres (OSRM repeats waypoint nodes)
  const Q = P.filter((p, i) => !i || Math.hypot(p[0] - P[i - 1][0], p[1] - P[i - 1][1]) > 0.05);
  // and short out-and-back spikes (a node where the path reverses by > 165° next to a short
  // segment): way joins and snapped waypoints, not roads
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 1; i < Q.length - 1; i++) {
      const ax = Q[i][0] - Q[i - 1][0], az = Q[i][1] - Q[i - 1][1], bx = Q[i + 1][0] - Q[i][0], bz = Q[i + 1][1] - Q[i][1];
      const turn = Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz));
      if (turn > 2.88 && Math.min(Math.hypot(ax, az), Math.hypot(bx, bz)) < 12) { Q.splice(i, 1); changed = true; break; }
    }
  }
  return Q;
}

// ───────────── OSM features ─────────────
async function fetchOSM(bboxFar, bboxNear) {
  const b = ([w, s, e, n]) => `${s},${w},${n},${e}`;
  const F = b(bboxFar), N = b(bboxNear);
  const q = `[out:json][timeout:240];
(
  way["landuse"](${F}); relation["landuse"]["type"="multipolygon"](${F});
  way["natural"](${F}); relation["natural"]["type"="multipolygon"](${F});
  way["leisure"~"park|pitch|golf_course"](${N});
  way["waterway"~"^(river|stream|canal)$"](${F});
  way["building"](${N}); relation["building"]["type"="multipolygon"](${N});
  way["highway"](${N});
  way["aerialway"](${N});
  node["place"~"^(town|village|hamlet|suburb)$"](${F});
  node["natural"="peak"]["name"](${F});
);
out geom qt;`;
  const buf = await cachedFetch("https://overpass-api.de/api/interpreter", { body: q, ext: "json" });
  return JSON.parse(buf.toString()).elements;
}

// Landcover classes (renderer must match): order is paint priority, low → high.
const LC = { grass: 0, forest: 1, rock: 2, water: 3, urban: 4, farm: 5, snow: 6, scrub: 7 };
const PRIORITY = [LC.grass, LC.farm, LC.scrub, LC.urban, LC.forest, LC.snow, LC.rock, LC.water];
function classify(t = {}) {
  const lu = t.landuse, na = t.natural;
  if (na === "water" || lu === "reservoir" || lu === "basin" || t.waterway === "riverbank") return LC.water;
  if (na === "glacier") return LC.snow;
  if (["bare_rock", "scree", "shingle", "stone", "rock", "sand"].includes(na) || lu === "quarry") return LC.rock;
  if (na === "wood" || lu === "forest") return LC.forest;
  if (["residential", "commercial", "retail", "industrial", "garages", "construction", "railway", "religious", "cemetery"].includes(lu)) return LC.urban;
  if (["farmland", "orchard", "vineyard", "allotments", "farmyard"].includes(lu)) return LC.farm;
  if (["scrub", "heath", "fell"].includes(na)) return LC.scrub;
  if (["grassland", "meadow"].includes(na) || ["meadow", "grass", "recreation_ground", "village_green"].includes(lu) || t.leisure) return LC.grass;
  return -1;
}

// Join member ways of a multipolygon into closed rings.
function joinRings(ways) {
  const rings = [], open = ways.map(w => w.slice()).filter(w => w.length > 1);
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
  while (open.length) {
    let ring = open.shift();
    let grew = true;
    while (!same(ring[0], ring[ring.length - 1]) && grew) {
      grew = false;
      for (let i = 0; i < open.length; i++) {
        const w = open[i], end = ring[ring.length - 1];
        if (same(w[0], end)) ring = ring.concat(w.slice(1));
        else if (same(w[w.length - 1], end)) ring = ring.concat(w.slice().reverse().slice(1));
        else continue;
        open.splice(i, 1); grew = true; break;
      }
    }
    if (ring.length > 3) rings.push(ring);
  }
  return rings;
}

// Even-odd scanline fill of a set of rings (local metres) into a grid.
function fillRings(grid, rings, value) {
  const { x0, z0, sp, nx, nz, data } = grid;
  let zmin = Infinity, zmax = -Infinity;
  for (const r of rings) for (const p of r) { zmin = Math.min(zmin, p[1]); zmax = Math.max(zmax, p[1]); }
  const j0 = Math.max(0, Math.ceil((zmin - z0) / sp)), j1 = Math.min(nz - 1, Math.floor((zmax - z0) / sp));
  for (let j = j0; j <= j1; j++) {
    const z = z0 + j * sp, xs = [];
    for (const r of rings) for (let k = 0; k < r.length - 1; k++) {
      const a = r[k], b = r[k + 1];
      if ((a[1] <= z) !== (b[1] <= z)) xs.push(a[0] + (z - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((xs[k] - x0) / sp)), i1 = Math.min(nx - 1, Math.floor((xs[k + 1] - x0) / sp));
      for (let i = i0; i <= i1; i++) data[j * nx + i] = value;
    }
  }
}

function buildingHeight(t) {
  const h = parseFloat(t.height); if (h > 0) return clamp(h, 2.5, 600);   // Manhattan supertalls reach ~470 m
  const lv = parseFloat(t["building:levels"]); if (lv > 0) return clamp(lv * 3 + 1, 3, 600);
  return { garage: 3, garages: 3, shed: 3, hut: 3, roof: 4, church: 14, apartments: 13, hotel: 14 }[t.building] || 7;
}

// ───────────── main ─────────────
async function main() {
  const args = process.argv.slice(2);
  const cfgPath = args.find(a => !a.startsWith("--"));
  if (!cfgPath) { console.error("usage: build-route.js <route.json> [--no-osm | --osm-file=overpass.json] [--out=dir] [--print-bbox]"); process.exit(1); }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const STEP = 2, NEAR_SP = cfg.corridorSpacing || 8, NEAR_MARGIN = cfg.corridorMargin || 900;
  const FAR_SIZE = cfg.farSize || 16000, FAR_SP = cfg.farSpacing || 50;

  // 1. route → local metres → smooth 2 m centreline
  const osmFileArg = args.find(a => a.startsWith("--osm-file="))?.slice(11);
  const osmDoc = osmFileArg ? JSON.parse(fs.readFileSync(osmFileArg, "utf8")) : null;
  const ll = await loadRoute(cfg, path.dirname(cfgPath), osmDoc?.elements);
  const proj = makeProjection(ll[0][0], ll[0][1]);
  const local = dedupe(ll.map(p => proj.toLocal(p[0], p[1])));
  const R0 = cfg.loop ? resampleLoop(local, STEP) : resample(local, STEP);
  const sm = smoothCentreline(R0, STEP, cfg.minRadiusM || 8, cfg.maxCentreShiftM || 6);
  const R = sm.R;
  log(`route ${cfg.id}: ${ll.length} nodes, ${(R.length / 1000).toFixed(2)} km; centreline min radius ${(1 / sm.before).toFixed(1)} → ${(1 / sm.after).toFixed(1)} m `
    + `(${sm.iterations} relax steps, max shift ${sm.dev.toFixed(1)} m, ${sm.tight} samples still tighter than ${cfg.minRadiusM || 8} m)`);

  let bx0 = Infinity, bx1 = -Infinity, bz0 = Infinity, bz1 = -Infinity;
  for (let i = 0; i < R.n; i++) { bx0 = Math.min(bx0, R.X[i]); bx1 = Math.max(bx1, R.X[i]); bz0 = Math.min(bz0, R.Z[i]); bz1 = Math.max(bz1, R.Z[i]); }
  const near = { x0: Math.floor((bx0 - NEAR_MARGIN) / NEAR_SP) * NEAR_SP, z0: Math.floor((bz0 - NEAR_MARGIN) / NEAR_SP) * NEAR_SP, sp: NEAR_SP };
  near.nx = Math.ceil((bx1 + NEAR_MARGIN - near.x0) / NEAR_SP) + 1; near.nz = Math.ceil((bz1 + NEAR_MARGIN - near.z0) / NEAR_SP) + 1;
  const cx = (bx0 + bx1) / 2, cz = (bz0 + bz1) / 2;
  const farHalf = Math.max(FAR_SIZE / 2, (bx1 - bx0) / 2 + NEAR_MARGIN + 3000, (bz1 - bz0) / 2 + NEAR_MARGIN + 3000);
  const far = { x0: Math.round((cx - farHalf) / FAR_SP) * FAR_SP, z0: Math.round((cz - farHalf) / FAR_SP) * FAR_SP, sp: FAR_SP };
  far.nx = far.nz = Math.ceil(2 * farHalf / FAR_SP) + 1;
  const bboxLL = g => { const a = proj.toLonLat(g.x0, g.z0 + (g.nz - 1) * g.sp), b = proj.toLonLat(g.x0 + (g.nx - 1) * g.sp, g.z0); return [a[0], a[1], b[0], b[1]]; };
  const nearLL = bboxLL(near), farLL = bboxLL(far);
  if (args.includes("--print-bbox")) { console.log(JSON.stringify({ near: nearLL, far: farLL })); return; }

  // 2. elevation samplers
  const eNear = await makeElevation(nearLL, cfg.nearZoom || 14);
  const eFar = await makeElevation(farLL, cfg.farZoom || 11);
  const hNear = (x, z) => { const [lo, la] = proj.toLonLat(x, z); return eNear(lo, la); };
  const hFar = (x, z) => { const [lo, la] = proj.toLonLat(x, z); return eFar(lo, la); };

  // 2b. horizon ring (optional section "horizonH"): a coarse square ~120 km wide around the route
  // for the distant panorama beyond the far grid. "horizon": false in the config leaves it out.
  let horizon = null, HH = null;
  if (cfg.horizon !== false) {
    const H_SP = cfg.horizonSpacing || 450, half = (cfg.horizonSize || 120000) / 2;
    horizon = { x0: Math.round((cx - half) / H_SP) * H_SP, z0: Math.round((cz - half) / H_SP) * H_SP, sp: H_SP };
    horizon.nx = horizon.nz = Math.ceil(2 * half / H_SP) + 1;
    const eHor = await makeElevation(bboxLL(horizon), cfg.horizonZoom || 9);
    HH = new Float32Array(horizon.nx * horizon.nz);
    for (let j = 0; j < horizon.nz; j++) for (let i = 0; i < horizon.nx; i++) {
      const [lo, la] = proj.toLonLat(horizon.x0 + i * H_SP, horizon.z0 + j * H_SP);
      HH[j * horizon.nx + i] = Math.max(-50, eHor(lo, la));   // sea and no-data stay near sea level
    }
  }

  // 3. OSM features (optional)
  let osm = null, osmGenerator = "openstreetmap";
  if (osmDoc) {
    const doc = osmDoc;
    osm = doc.elements; if (doc.generator === "overture") osmGenerator = "overture";
    log(`osm (file${osmGenerator === "overture" ? ", Overture" : ""}): ${osm.length} elements`);
  }
  else if (!args.includes("--no-osm")) {
    try { osm = await fetchOSM(farLL, nearLL); log(`osm: ${osm.length} elements`); }
    catch (err) { log(`osm unavailable (${err.message}); using procedural landcover`); }
  }
  const toL = g => g.map(p => proj.toLocal(p.lon, p.lat));

  // 4. road elevation profile with bridges/tunnels bridged, then smoothed
  const Y = new Float32Array(R.n);
  for (let i = 0; i < R.n; i++) Y[i] = hNear(R.X[i], R.Z[i]);
  const structure = new Uint8Array(R.n); // 1 = bridge, 2 = tunnel
  if (osm) {
    const segs = [];
    for (const el of osm) if (el.type === "way" && el.tags?.highway && (el.tags.bridge || el.tags.tunnel) && el.geometry)
      segs.push({ kind: el.tags.tunnel && el.tags.tunnel !== "no" ? 2 : 1, pts: toL(el.geometry) });
    for (let i = 0; i < R.n; i++) for (const s of segs) for (let k = 0; k < s.pts.length - 1; k++) {
      const [ax, az] = s.pts[k], [bx, bz] = s.pts[k + 1], dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz || 1;
      const t = clamp(((R.X[i] - ax) * dx + (R.Z[i] - az) * dz) / l2, 0, 1);
      if (Math.hypot(ax + dx * t - R.X[i], az + dz * t - R.Z[i]) < 4) structure[i] = s.kind;
    }
    for (let i = 0; i < R.n; i++) if (structure[i]) {
      let j = i; while (j < R.n - 1 && structure[j + 1]) j++;
      const a = Math.max(0, i - 3), b = Math.min(R.n - 1, j + 3);
      for (let k = a; k <= b; k++) Y[k] = lerp(Y[a], Y[b], (k - a) / ((b - a) || 1));
      i = j;
    }
  }
  const wrapR = !!R.loop;   // a loop's profile smooths round the start/finish
  const gauss = (arr, sigma) => { // sigma in samples
    const r = Math.ceil(sigma * 3), w = []; for (let k = -r; k <= r; k++) w.push(Math.exp(-k * k / (2 * sigma * sigma)));
    const out = new Float32Array(arr.length);
    for (let i = 0; i < arr.length; i++) { let s = 0, ws = 0; for (let k = -r; k <= r; k++) { const q = wrapR && arr.length === R.n ? (((i + k) % R.n) + R.n) % R.n : clamp(i + k, 0, arr.length - 1); s += arr[q] * w[k + r]; ws += w[k + r]; } out[i] = s / ws; }
    return out;
  };
  // DEM pixels straddle the road where it is cut across a slope, so the raw profile is noisy. Smooth
  // it, then limit grade (real paved climbs rarely exceed ~15 % over 20 m) while keeping total gain.
  let Ys = gauss(Y, (cfg.profileSmoothM || 70) / STEP);
  // Where the road is cut into a slope or bends a lot, the DEM alternates between the hillside and
  // the drop, so the smoothed grade can still flip (e.g. 3 % / 12 % every few hundred metres at the
  // top of the Ventoux, a steady ~8 % road). Opt-in per route ("profileWobble"): measure how much
  // the 100 m grade wobbles around its own ~600 m trend, and only where it wobbles more than
  // `lo`…`hi` blend in a much longer smoothing. Steady ramps (a 9–11 % forest) keep their shape.
  // Off by default: on hairpin ladders (Alpe d'Huez) the flatter bends are real. `fromKm`/`toKm`
  // keep it to the stretch where the DEM is known to be noisy.
  if (cfg.profileWobble) {
    const { lo = 0.018, hi = 0.028, longM = 500, fromKm = 0, toKm = Infinity } = cfg.profileWobble;   // optional km range
    // odd (point-reflected) padding keeps the long smoothing from sagging the summit at the end
    const pad = Math.ceil(longM / STEP * 3), ext = new Float32Array(R.n + 2 * pad);
    for (let i = 0; i < ext.length; i++) { const k = i - pad; ext[i] = k < 0 ? 2 * Ys[0] - Ys[Math.min(R.n - 1, -k)] : k >= R.n ? 2 * Ys[R.n - 1] - Ys[Math.max(0, 2 * (R.n - 1) - k)] : Ys[k]; }
    const Yl = gauss(ext, longM / STEP).subarray(pad, pad + R.n), h = Math.round(50 / STEP);
    const g = Float32Array.from(Ys, (_, i) => (Ys[Math.min(R.n - 1, i + h)] - Ys[Math.max(0, i - h)]) / (2 * h * STEP));
    const gm = gauss(g, 150 / STEP), wob = gauss(Float32Array.from(g, (v, i) => (v - gm[i]) ** 2), 150 / STEP).map(Math.sqrt);
    const wt = gauss(Float32Array.from(wob, (v, i) => i * STEP >= fromKm * 1000 && i * STEP <= toKm * 1000 ? sstep(lo, hi, v) : 0), 150 / STEP);
    let share = 0;
    for (let i = 0; i < R.n; i++) { Ys[i] = lerp(Ys[i], Yl[i], wt[i]); share += wt[i]; }
    log(`profile: long smoothing (${longM} m) over ${(share / R.n * 100).toFixed(0)} % of the road; wobble per km `
      + Array.from({ length: Math.ceil(R.n * STEP / 1000) }, (_, k) => (wob[Math.min(R.n - 1, Math.round((k * 1000 + 500) / STEP))] * 100).toFixed(1)).join(" "));
  }
  const maxGrade = cfg.maxGrade || 0.13, win = Math.round(10 / STEP);
  for (let pass = 0; pass < 200; pass++) {
    let changed = false;
    for (let i = win; i < R.n; i += 1) {
      const g = (Ys[i] - Ys[i - win]) / (win * STEP);
      if (Math.abs(g) > maxGrade) {
        const excess = (Math.abs(g) - maxGrade) * win * STEP * Math.sign(g) / 2;
        Ys[i] -= excess; Ys[i - win] += excess; changed = true;
      }
    }
    if (!changed) break;
    Ys = gauss(Ys, 2);
  }

  // Long smoothing can lift a leg metres off the hillside where hairpin legs stack (the window mixes
  // in the leg above), which renders as a raised embankment. Opt-in per route ("profileTolM"): keep
  // the smoothed profile within ± tol of the DEM (bridges/tunnels exempt) by clamp → light re-smooth
  // passes, then re-apply the grade cap.
  const devOf = () => { let worst = 0, at = 0; for (let i = 0; i < R.n; i++) if (!structure[i] && Math.abs(Ys[i] - Y[i]) > Math.abs(worst)) { worst = Ys[i] - Y[i]; at = i; } return { worst, km: at * STEP / 1000 }; };
  { const d = devOf(); log(`profile: worst drift from the DEM ${d.worst.toFixed(1)} m at km ${d.km.toFixed(2)}`); }
  if (cfg.profileTolM) {
    const tol = cfg.profileTolM;
    for (let pass = 0; pass < 40; pass++) {
      for (let i = 0; i < R.n; i++) if (!structure[i]) Ys[i] = clamp(Ys[i], Y[i] - tol, Y[i] + tol);
      Ys = gauss(Ys, 12 / STEP);
    }
    for (let i = 0; i < R.n; i++) if (!structure[i]) Ys[i] = clamp(Ys[i], Y[i] - tol * 1.25, Y[i] + tol * 1.25);
    Ys = gauss(Ys, 4 / STEP);
    for (let pass = 0; pass < 100; pass++) {
      let changed = false;
      for (let i = win; i < R.n; i++) {
        const g = (Ys[i] - Ys[i - win]) / (win * STEP);
        if (Math.abs(g) > maxGrade + 0.01) { const ex = (Math.abs(g) - maxGrade - 0.01) * win * STEP * Math.sign(g) / 2; Ys[i] -= ex; Ys[i - win] += ex; changed = true; }
      }
      if (!changed) break;
    }
    const d = devOf(); log(`profile: within ±${tol} m of the DEM → worst drift now ${d.worst.toFixed(1)} m at km ${d.km.toFixed(2)}`);
  }

  // 5. near terrain with the road bench carved in
  const nN = near.nx * near.nz, HN = new Float32Array(nN);
  for (let j = 0; j < near.nz; j++) for (let i = 0; i < near.nx; i++) HN[j * near.nx + i] = hNear(near.x0 + i * NEAR_SP, near.z0 + j * NEAR_SP);
  const dNear = new Float32Array(nN).fill(1e9), yNear = new Float32Array(nN), cap = new Float32Array(nN).fill(1e9), kNear = new Int32Array(nN);
  const RAD = 45, rc = Math.ceil(RAD / NEAR_SP);
  for (let k = 0; k < R.n; k++) {
    const ci = Math.round((R.X[k] - near.x0) / NEAR_SP), cj = Math.round((R.Z[k] - near.z0) / NEAR_SP);
    for (let b = -rc; b <= rc; b++) for (let a = -rc; a <= rc; a++) {
      const i = ci + a, j = cj + b; if (i < 0 || j < 0 || i >= near.nx || j >= near.nz) continue;
      const q = j * near.nx + i, d = Math.hypot(near.x0 + i * NEAR_SP - R.X[k], near.z0 + j * NEAR_SP - R.Z[k]);
      if (d < dNear[q]) { dNear[q] = d; yNear[q] = Ys[k]; kNear[q] = k; }
      if (d < 42 && !structure[k]) cap[q] = Math.min(cap[q], Ys[k] - 0.6 + Math.max(0, d - 8) * 0.3);
    }
  }
  // Very tight hairpins (the Stelvio's legs can be < 10 m apart): a cell on one leg's bench must not
  // stand above another leg's road, or it buries it. Record the lowest other leg within 8 m.
  const otherY = new Float32Array(nN).fill(1e9), rc2 = Math.ceil(8 / NEAR_SP);
  for (let k = 0; k < R.n; k++) {
    if (structure[k]) continue;
    const ci = Math.round((R.X[k] - near.x0) / NEAR_SP), cj = Math.round((R.Z[k] - near.z0) / NEAR_SP);
    for (let b = -rc2; b <= rc2; b++) for (let a = -rc2; a <= rc2; a++) {
      const i = ci + a, j = cj + b; if (i < 0 || j < 0 || i >= near.nx || j >= near.nz) continue;
      const q = j * near.nx + i;
      if (Math.abs(k - kNear[q]) * STEP < 40 || Ys[k] >= otherY[q]) continue;
      if (Math.hypot(near.x0 + i * NEAR_SP - R.X[k], near.z0 + j * NEAR_SP - R.Z[k]) < 8) otherY[q] = Ys[k];
    }
  }
  for (let q = 0; q < nN; q++) {
    if (dNear[q] > RAD) continue;
    let h = lerp(yNear[q] - 0.3, HN[q], sstep(5, 26, dNear[q]));
    // Inside a road's own bench the road wins; further out, stay below a 30 % cut from every nearby
    // branch so stacked hairpins don't bury each other (a retaining wall appears between them).
    if (dNear[q] > 9) h = Math.min(h, cap[q]); else if (dNear[q] <= 5.5) h = yNear[q] - 0.3;
    if (otherY[q] < h + 0.3) h = otherY[q] - 0.3;
    HN[q] = h;
  }

  // 6. far terrain
  const nF = far.nx * far.nz, HF = new Float32Array(nF);
  for (let j = 0; j < far.nz; j++) for (let i = 0; i < far.nx; i++) HF[j * far.nx + i] = hFar(far.x0 + i * FAR_SP, far.z0 + j * FAR_SP);

  // 7. landcover rasters
  const lcNear = { ...near, data: new Uint8Array(nN) }, lcFar = { ...far, data: new Uint8Array(nF) };
  const buildings = [], roads = [], rivers = [], places = [], peaks = [];
  if (osm) {
    const areas = [];
    for (const el of osm) {
      const t = el.tags || {};
      if (el.type === "way" && el.geometry) {
        const g = el.geometry, closed = g.length > 3 && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon;
        if (t.building && closed) {
          const pts = toL(g).slice(0, -1);
          buildings.push({ pts, h: buildingHeight(t), roof: t["roof:shape"] || (pts.length <= 6 && buildingHeight(t) < 16 ? "gabled" : "flat"), kind: t.building, tags: t });
          continue;
        }
        if (t.highway && !t.area) {
          const w = { motorway: 10, trunk: 9, primary: 7.5, secondary: 6.5, tertiary: 6, unclassified: 4.5, residential: 5, service: 3.5, living_street: 4, track: 3, path: 1.5, footway: 1.6, cycleway: 2.5, steps: 1.5, bridleway: 1.5 }[t.highway];
          if (w) roads.push({ pts: toL(g), w, kind: t.highway, bridge: !!t.bridge && t.bridge !== "no", tunnel: !!t.tunnel && t.tunnel !== "no" });
          continue;
        }
        if (t.waterway) { rivers.push({ pts: toL(g), w: t.waterway === "river" ? 14 : t.waterway === "canal" ? 8 : 3 }); continue; }
        const c = classify(t);
        if (c >= 0 && closed) areas.push({ c, rings: [toL(g)] });
      } else if (el.type === "relation" && el.members) {
        const c = classify(el.tags); if (c < 0 && !el.tags?.building) continue;
        const rings = joinRings(el.members.filter(m => m.type === "way" && m.geometry).map(m => toL(m.geometry)));
        if (el.tags.building) { for (const r of rings.slice(0, 1)) buildings.push({ pts: r.slice(0, -1), h: buildingHeight(el.tags), roof: "flat", kind: el.tags.building, tags: el.tags }); continue; }
        if (rings.length) areas.push({ c, rings });
      } else if (el.type === "node") {
        const [x, z] = proj.toLocal(el.lon, el.lat);
        if (t.place) places.push({ name: t.name || "", kind: t.place, x: +x.toFixed(1), z: +z.toFixed(1) });
        else if (t.natural === "peak") peaks.push({ name: t.name, x: +x.toFixed(1), z: +z.toFixed(1), ele: parseFloat(t.ele) || null });
      }
    }
    for (const c of PRIORITY) for (const a of areas) if (a.c === c) { fillRings(lcNear, a.rings, c); fillRings(lcFar, a.rings, c); }
    log(`landcover areas ${areas.length}, buildings ${buildings.length}, roads ${roads.length}, rivers ${rivers.length}`);
  } else {
    // procedural fallback: forests by noise below treeline on gentle slopes, rock on steep ground and high up
    const hash = (x, y) => { let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
    const vn = (x, y) => { const xi = Math.floor(x), yi = Math.floor(y), u = x - xi, v = y - yi, a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v); return lerp(lerp(hash(xi, yi), hash(xi + 1, yi), a), lerp(hash(xi, yi + 1), hash(xi + 1, yi + 1), a), b); };
    const fill = (g, H) => { for (let j = 0; j < g.nz; j++) for (let i = 0; i < g.nx; i++) {
      const x = g.x0 + i * g.sp, z = g.z0 + j * g.sp, h = H[j * g.nx + i];
      const sl = (Math.abs(H[j * g.nx + Math.min(g.nx - 1, i + 1)] - H[j * g.nx + Math.max(0, i - 1)]) + Math.abs(H[Math.min(g.nz - 1, j + 1) * g.nx + i] - H[Math.max(0, j - 1) * g.nx + i])) / (4 * g.sp);
      const n = vn(x / 260, z / 260) * 0.7 + vn(x / 70, z / 70) * 0.3;
      g.data[j * g.nx + i] = sl > 1.2 || h > 2500 + n * 200 ? LC.rock : h > 2900 ? LC.snow : (n > 0.4 && h < 1750 + n * 250 && sl < 1.0) ? LC.forest : LC.grass;
    } };
    fill(lcNear, HN); fill(lcFar, HF);
  }

  // 8. drape-free attributes: building bases from the carved terrain
  const sampleNear = (x, z) => {
    const fx = clamp((x - near.x0) / NEAR_SP, 0, near.nx - 1.001), fz = clamp((z - near.z0) / NEAR_SP, 0, near.nz - 1.001);
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, a = j * near.nx + i;
    return lerp(lerp(HN[a], HN[a + 1], u), lerp(HN[a + near.nx], HN[a + near.nx + 1], u), v);
  };
  const inNear = (x, z) => x > near.x0 && z > near.z0 && x < near.x0 + (near.nx - 1) * NEAR_SP && z < near.z0 + (near.nz - 1) * NEAR_SP;
  const bOut = buildings.filter(b => b.pts.length >= 3 && b.pts.every(p => inNear(p[0], p[1]))).map(b => {
    const base = b.pts.reduce((m, p) => Math.min(m, sampleNear(p[0], p[1])), Infinity);
    const out = { p: b.pts.flat().map(v => +v.toFixed(1)), y: +base.toFixed(2), h: +b.h.toFixed(1), r: b.roof === "flat" ? 0 : 1 };
    // optional extras for the renderer (absent = unknown): k building class, hs 1 = h is from a
    // height/levels tag rather than a class guess, rs mapped roof:shape, lv building:levels
    const t = b.tags || {};
    if (b.kind && b.kind !== "yes") out.k = String(b.kind).slice(0, 16);
    if (parseFloat(t.height) > 0 || parseFloat(t["building:levels"]) > 0) out.hs = 1;
    if (parseFloat(t["building:levels"]) > 0) out.lv = Math.round(parseFloat(t["building:levels"]));
    if (t["roof:shape"]) out.rs = String(t["roof:shape"]).slice(0, 16);
    return out;
  });

  // 9. encode
  let hMin = Infinity, hMax = -Infinity;
  for (const H of [HN, HF, HH || []]) for (let q = 0; q < H.length; q++) { hMin = Math.min(hMin, H[q]); hMax = Math.max(hMax, H[q]); }
  const qBase = Math.floor(hMin) - 5, qMax = hMax;
  const qScale = (qMax - qBase) * 10 < 65535 ? 10 : 65535 / (qMax - qBase + 1);
  const q16 = H => Uint16Array.from(H, h => Math.round((h - qBase) * qScale));
  const round1 = pts => pts.flat().map(v => +v.toFixed(1));
  const compress = cfg.compress !== false && !args.includes("--no-compress");
  const meta = {
    format: "cathill-route", version: compress ? 2 : 1, id: cfg.id, name: cfg.name, subtitle: cfg.subtitle || "",
    origin: { lon: proj.lon0, lat: proj.lat0 }, axes: "x=east z=south y=up, metres",
    route: { step: R.step || STEP, n: R.n, length: R.length, ...(R.loop ? { loop: true } : {}), start: { name: cfg.start || "" }, finish: { name: cfg.finish || "" },
      ...(cfg.hairpinMinKm ? { hairpinFrom: cfg.hairpinMinKm * 1000 } : {}) },
    near: { x0: near.x0, z0: near.z0, sp: NEAR_SP, nx: near.nx, nz: near.nz },
    far: { x0: far.x0, z0: far.z0, sp: FAR_SP, nx: far.nx, nz: far.nz },
    ...(horizon ? { horizon: { x0: horizon.x0, z0: horizon.z0, sp: horizon.sp, nx: horizon.nx, nz: horizon.nz } } : {}),
    height: { base: qBase, scale: qScale },
    landcover: { classes: LC, source: osm ? osmGenerator : "procedural" },
    buildings: bOut,
    roads: roads.map(r => ({ p: round1(r.pts), w: r.w, k: r.kind, b: r.bridge ? 1 : 0, t: r.tunnel ? 1 : 0 })),
    rivers: rivers.map(r => ({ p: round1(r.pts), w: r.w })),
    places, peaks,
    attribution: [
      osm ? "Map data © OpenStreetMap contributors (ODbL)" : null,
      osm && osmGenerator === "overture" ? "Overture Maps Foundation (ODbL/CDLA)" : null,
      "Elevation: AWS Terrain Tiles (Mapzen Terrarium; SRTM, EU-DEM and others)",
      cfg.gpx || cfg.followRoads ? null : "Route: OSRM",   // followRoads: routed on the map data above
    ].filter(Boolean),
    builtAt: new Date().toISOString().slice(0, 10),
  };
  // row-delta coding (filter "delta2d"): smooth terrain becomes small numbers that gzip well
  const delta2d = (a, nx) => { const d = new Uint16Array(a.length); for (let q = 0; q < a.length; q++) d[q] = (a[q] - (q % nx ? a[q - 1] : q >= nx ? a[q - nx] : 0)) & 0xffff; return d; };
  const grid = (a, g) => compress ? [delta2d(a, g.nx), { filter: "delta2d", nx: g.nx }] : [a, {}];
  const [nearHq, nearHx] = grid(q16(HN), near), [farHq, farHx] = grid(q16(HF), far);
  const sections = [
    ["routeX", R.X], ["routeZ", R.Z], ["routeY", Ys], ["routeStructure", structure],
    ["nearH", nearHq, nearHx], ["nearLC", lcNear.data], ["farH", farHq, farHx], ["farLC", lcFar.data],
  ];
  if (horizon) sections.push(["horizonH", ...grid(q16(HH), horizon)]);
  let off = 0; meta.sections = {};
  for (const [name, arr, extra] of sections) { off = Math.ceil(off / 4) * 4; meta.sections[name] = { type: arr.constructor.name, offset: off, length: arr.length, ...extra }; off += arr.byteLength; }
  const json = Buffer.from(JSON.stringify(meta));
  const head = Buffer.alloc(8); head.write("CHRT", 0, "ascii"); head.writeUInt32LE(json.length, 4);
  const jsonPadded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 32)]);
  const bin = Buffer.alloc(off);
  for (const [name, arr] of sections) Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).copy(bin, meta.sections[name].offset);
  const outDir = args.find(a => a.startsWith("--out="))?.slice(6) || OUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${cfg.id}.pack`);
  const raw = Buffer.concat([head, jsonPadded, bin]);
  fs.writeFileSync(outFile, compress ? zlib.gzipSync(raw, { level: 9 }) : raw);
  if (compress) log(`v2 pack: ${(raw.length / 1048576).toFixed(2)} MB uncompressed`);
  const gain = Ys[R.n - 1] - Ys[0];
  log(`profile ${Ys[0].toFixed(0)} → ${Ys[R.n - 1].toFixed(0)} m (${gain >= 0 ? "+" : ""}${gain.toFixed(0)} m, ${(gain / R.length * 100).toFixed(1)} % avg)`);
  log(`near ${near.nx}×${near.nz} @ ${NEAR_SP} m, far ${far.nx}×${far.nz} @ ${FAR_SP} m` + (horizon ? `, horizon ${horizon.nx}×${horizon.nz} @ ${horizon.sp} m` : ""));
  log(`wrote ${path.relative(ROOT, outFile)} (${(fs.statSync(outFile).size / 1048576).toFixed(2)} MB)`);
}

main().catch(err => { console.error(err); process.exit(1); });
