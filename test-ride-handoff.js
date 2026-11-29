const fs = require("fs");
const vm = require("vm");
const assert = require("assert");

let stored;
let destination;
const context = {
  window: {
    location: { assign(value) { destination = value; } },
    WorkoutSettings: { getFtp() { return 267; } },
    localStorage: { setItem(key, value) { stored = { key, value }; } },
  },
  localStorage: { setItem(key, value) { stored = { key, value }; } },
  Date,
  encodeURIComponent,
};
context.window.localStorage = context.localStorage;
vm.runInNewContext(fs.readFileSync("dist/ride-handoff.js", "utf8"), context);

const workout = { id: 317960, name: "Starlight -1" };
const zwo = "<?xml version=\"1.0\"?><workout_file><name>Starlight -1</name></workout_file>";
context.window.WorkoutRide.launch(workout, zwo);

const payload = JSON.parse(stored.value);
assert.equal(stored.key, "workout-finder:ride-now:v1");
assert.equal(payload.workoutId, "317960");
assert.equal(payload.workoutName, "Starlight -1");
assert.equal(payload.zwo, zwo);
assert.equal(payload.ftp, 267);
assert.equal(destination, "ride/index.html?source=workout-finder&workout=317960");
context.window.WorkoutRide.launch(workout, zwo, { blockId: "block-1", sessionKey: "w0s0", scheduledDate: "2026-10-23" });
const plannedPayload = JSON.parse(stored.value);
assert.deepEqual(plannedPayload.plan, { blockId: "block-1", sessionKey: "w0s0", scheduledDate: "2026-10-23" });
assert.equal(plannedPayload.returnUrl, "../index.html");
assert.throws(() => context.window.WorkoutRide.createPayload({}, "bad"), /could not be prepared/);
// Optional 3D world route: still version 1, absent unless given, and only a plain route id.
assert.equal(payload.version, 1);
assert.equal("routeId" in payload, false);
assert.equal("routeId" in plannedPayload, false);
context.window.WorkoutRide.launch(workout, zwo, null, { routeId: "stelvio" });
const routedPayload = JSON.parse(stored.value);
assert.equal(routedPayload.version, 1);
assert.equal(routedPayload.routeId, "stelvio");
assert.equal(routedPayload.zwo, zwo);
const routedPlan = context.window.WorkoutRide.createPayload(workout, zwo, { blockId: "b", sessionKey: "e1", scheduledDate: "2026-12-01" }, { routeId: "mont-ventoux" });
assert.equal(routedPlan.routeId, "mont-ventoux");
assert.equal(routedPlan.plan.sessionKey, "e1");
for (const bad of ["", "Stelvio", "../x", "a".repeat(41), 7, null]) {
  assert.equal("routeId" in context.window.WorkoutRide.createPayload(workout, zwo, null, { routeId: bad }), false);
}
// The Ride page reads the optional field; payloads without it (old ones) keep their saved route.
const catalogSrc = fs.readFileSync("vendor/auuki/src/world/catalog.js", "utf8").replace(/^export /gm, "");
const catalog = vm.runInNewContext(`${catalogSrc}; ({ applyHandoffRoute, isRouteId, DEFAULT_ROUTE })`, {});
const worldSettings = { route: "alpe-dhuez" };
assert.equal(catalog.applyHandoffRoute(worldSettings, JSON.stringify(payload)), false);
assert.equal(worldSettings.route, "alpe-dhuez");
assert.equal(catalog.applyHandoffRoute(worldSettings, JSON.stringify({ ...routedPayload, routeId: "unknown-climb" })), false);
assert.equal(catalog.applyHandoffRoute(worldSettings, JSON.stringify({ ...routedPayload, version: 2 })), false);
assert.equal(catalog.applyHandoffRoute(worldSettings, "{not json"), false);
assert.equal(catalog.applyHandoffRoute(worldSettings, null), false);
assert.equal(catalog.applyHandoffRoute(worldSettings, JSON.stringify(routedPayload)), true);
assert.equal(worldSettings.route, "stelvio");
worldSettings.route = "alpe-dhuez";   // the rider picks another route later: the same handoff does not override it
assert.equal(catalog.applyHandoffRoute(worldSettings, JSON.stringify(routedPayload)), false);
assert.equal(worldSettings.route, "alpe-dhuez");
for (const id of ["alpe-dhuez", "mont-ventoux", "stelvio"]) {
  assert(catalog.isRouteId(id), id);
  assert(fs.existsSync(`vendor/auuki/src/world/routes/${id}.pack`), `${id}.pack`);
}
assert(fs.readFileSync("vendor/auuki/src/index.html", "utf8").includes('css/workout-finder.css'));
assert(fs.readFileSync("vendor/auuki/src/index.html", "utf8").includes("CATHILL Ride"));
assert.equal(JSON.parse(fs.readFileSync("vendor/auuki/src/manifest.webmanifest", "utf8")).short_name, "CATHILL");
assert(fs.existsSync("vendor/auuki/src/css/workout-finder.css"));
console.log("Ride handoff regression passed.");
