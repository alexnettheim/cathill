# Auuki upstream

- Upstream: https://github.com/dvmarinoff/Auuki
- Pinned commit: `c0d1d4a045f0262604a8c85a4f6b088a4d6f4178`
- License: GNU Affero General Public License v3.0; see `LICENSE.txt`.
- Imported: 2026-10-23

Local modifications are intentionally small: a same-origin Workout Finder handoff,
an in-app return/status banner, and a build target that emits the trainer under
`dist/ride`. Keep upstream changes reviewable and retain this license and notice in
every distributed build.

## CATHILL World changes (2026-11)

- `src/index.js` imports `./world/index.js`: an optional, lazily loaded 3D route view (`src/world/`)
  behind the Ride page. It reads Auuki state from `db:*` events and only writes
  `ui:slope-target-set`, `ui:mode-set` (Road feel, free rides), `ui:sim-difficulty-set` and
  `course:position` (optional GPS track).
- `src/models/models.js` (VirtualState.onWeight): keep `this.mass` in sync with the rider weight;
  upstream computed `systemWeight` but the speed model kept using the 85 kg default.
- `src/db.js` + `src/ble/reactive-connectable.js`: `db.simDifficulty` (0..1, default 1) scales only
  the grade sent to the trainer in SIM; `db.slopeTarget` (speed model, FIT grade, altitude) stays
  the true road grade.
- `package-lock.json` is tracked so Parcel resolves this folder as the project root.
