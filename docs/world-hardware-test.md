# CATHILL World — real trainer test (Wahoo KICKR Core)

Everything up to the Bluetooth radio is covered by automated tests (`npm test`, `npm run test:world`).
This checklist covers what only the real trainer can prove. Use Chrome on the Mac, not Safari.

## Setup
1. `npm run build:ride` (or use the deployed build), serve `dist/`, open Calendar → pick a workout → **Ride now**.
2. In Ride: **Settings** → check weight (72.6 kg) and FTP; make sure *Virtual speed source* is **power**
   (the world warns in its panel if it is set to trainer speed).
3. Connect the KICKR Core (Sensors → Trainer) and the HR strap.
4. Click **3D world** (top right) and pick a climb with **Route ▾** (Alpe d'Huez, Mont Ventoux, Stelvio). It loads in 1–3 s; the panel says "Start the workout to ride the climb."

## A. ERG workout (the main use)
| Check | Expected |
|---|---|
| Press start | Rider moves; wheels and legs follow speed and cadence |
| Trainer resistance | Holds the workout's target watts exactly as without the world (grade must NOT change resistance in ERG) |
| On the ramps (e.g. 3 km in, ~8–10 %) | Speed drops to ~10–14 km/h at sweet-spot power; grade shown in the panel and in Auuki's slope value |
| On a hairpin | Grade eases, speed rises a little |
| Pause / resume | Rider freezes and continues from the same spot |
| Interval changes | ERG target changes as usual; world unaffected |
| 60 fps feel | Smooth motion. Open the ride with `?world-stats` (or press **Stats** in the world panel) to see fps, pixel ratio, quality level, draw calls and triangles. **Quality: Auto** steps High → Medium → Low if fps stays under 45; note which level it settles on, the Mac model and whether it is plugged in |
| Finish and save | FIT file has distance and altitude gain matching the climb; with **GPS in activity** on, the map in intervals.icu shows the D211 to Alpe d'Huez (activity type virtual ride) |

## B. Free ride with road feel (SIM)
1. Load a free ride (no workout), press start, then in the world panel choose **Road feel** (SIM).
2. Resistance should rise on the ramps and ease on the hairpins; descending after the summit feels light
   (the KICKR Core cannot push you downhill).
3. Try the difficulty setting (50 % / 75 % / 100 %): resistance scales; 100 % = true road grade.
4. Switch back to ERG: resistance returns to the target watts.

## C. Edge cases
- Let an ERG workout run to its end → Auuki switches to SIM at 0 % after the last step; the world must
  NOT add climb resistance during the cool-down (it stays out of SIM it did not ask for).
- Road feel on, then switch route (Route ▾) mid-ride → resistance follows the new climb after the
  rebuild; switch route and immediately turn 3D off → resistance returns to flat/ERG.
- Road feel at 50 % → the KICKR feels half the grade, but the saved activity's altitude gain matches
  the real climb (difficulty only scales the trainer).
- With GPS in activity on, turn GPS off mid-ride → later records have no position (no frozen point).
- Minimise Chrome or open Auuki Settings during a SIM ride → resistance keeps following the road.
- Turn the world off mid-ride → Auuki's slope returns to 0; ERG unaffected; ride keeps recording.
- Reload the page mid-ride → world re-enables itself (remembered) and places the rider at Auuki's distance.
- Lose the trainer connection → rider coasts to a stop; on reconnect it continues.

Report anything odd with: time into ride, mode (ERG/SIM), distance on the climb, and what you felt.
