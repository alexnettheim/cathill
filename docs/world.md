# CATHILL World

Ride your CATHILL workouts on real climbs. The 3D world is an optional layer behind the Ride page:
Auuki (the Ride page) still owns the trainer, the workout clock, recording and saving; the world
draws where you are and feeds the road's grade back to Auuki.

## Riding
1. Calendar → pick a workout → **Ride now** (optionally choose a climb next to the button).
2. On the Ride page, connect the trainer (Sensors) and click **3D world** (top right) if it is not on.
3. Press start. Your position on the climb is Auuki's ride distance; when you reach the top you turn
   and descend, then climb again.

### Controls (world panel)
| Control | What it does |
|---|---|
| **Route ▾** | Alpe d'Huez (14 km, 21 hairpins), Mont Ventoux from Bédoin (21.4 km), Stelvio from Prato (24.7 km, 47 hairpins), Palomar Mountain South Grade (18.4 km, +1,250 m), and two loops ridden counter-clockwise: Central Park (9.8 km, from Engineers' Gate) and Prospect Park (5.4 km, from Grand Army Plaza). Switching mid-ride keeps your distance; on a loop the HUD shows the lap and the distance to go. |
| **Camera** | chase · side · high · rider (first person) |
| **GPS in activity** | Writes the real road's coordinates into the saved activity (a *virtual ride* on a map in intervals.icu/Strava). Off by default. |
| **Road feel** | Free rides only: the trainer simulates the grade (SIM). Workouts with power targets stay in ERG. |
| **50 / 75 / 100 %** | Trainer difficulty in Road feel: how much of the grade you feel. The saved ride keeps the true grade and altitude. |
| **Quality** | Auto (default) · High · Medium · Low. Auto steps down if the frame rate stays under 45 fps. |
| **Stats** | fps, frame time, pixel ratio, quality, draw calls, triangles (also `?world-stats` in the URL). |

### How the trainer is affected
- **ERG workouts:** resistance is exactly the workout's target watts. The grade only changes Auuki's
  virtual speed, so you climb slower on ramps and your saved distance, speed and altitude match the climb.
- **Road feel (free ride, SIM):** resistance follows the grade × difficulty; the KICKR Core cannot
  push you downhill, so descents feel light.
- **Workout steps with their own slope**, Auuki courses, and the flat cool-down Auuki applies after a
  workout ends are left alone by the world.
- Turning the world off returns Auuki to a flat road (and ERG if Road feel was on).
- *Settings → virtual speed source* must be **power** for the climb to slow you down (the panel warns).

## Adding a climb
```bash
python3 scripts/fetch-overture.py --route=scripts/routes/<id>.json --out=scripts/.cache/overture-<id>.json --shrub-as=grassland
```
```bash
NODE_USE_ENV_PROXY=1 node scripts/build-route.js scripts/routes/<id>.json --osm-file=scripts/.cache/overture-<id>.json
```
A route config names the start/finish and OSRM waypoints (or a GPX file) plus optional tuning
(`profileSmoothM`, `maxGrade`, `minRadiusM`, `hairpinMinKm`, `palette`, `horizon`). Register the pack in
`vendor/auuki/src/world/catalog.js` / `world.js`, add expectations to
`vendor/auuki/test/world/routes.test.js`, then `npm run build:ride`.

## Code map
`vendor/auuki/src/world/`: `index.js` (toggle, settings, mount/remount) · `bridge.js` (Auuki ⇄ world)
· `route.js` (pack format, route maths) · `world.js` (scene, loop) · `terrain.js` · `road.js` ·
`vegetation.js` · `buildings.js` (+ `building-geometry.js`, `building-material.js`) · `overlays.js` ·
`horizon.js` · `sky.js` · `rider.js` (body, kit shader, bike, procedural cycling motion) · `hud.js` · `quality.js` · `catalog.js` · `devsim.js` (`?world-sim`).

Tests: `npm test` (unit, incl. `vendor/auuki/test/world`), `npm run test:world` (browser end-to-end
data path). Status log and backlog: `docs/world-status.md`. Real-trainer checklist:
`docs/world-hardware-test.md`.

## Credits
Map data © OpenStreetMap contributors (ODbL), via Overture Maps Foundation (ODbL/CDLA). Elevation: AWS
Terrain Tiles (Mapzen Terrarium; SRTM, EU-DEM and others). Routing: OSRM. Textures and models: CC0 from
Poly Haven, ambientCG and Quaternius; the rider's body from MakeHuman (CC0 assets, rebuilt with
`scripts/build-rider-mesh.js`) — see `vendor/auuki/src/world/assets/LICENSES.md`.
