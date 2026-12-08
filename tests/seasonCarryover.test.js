// Upgrade carryover into the next season must happen whichever order the
// admin does things in: end the season then add the next one, or add the
// next one early and end this one later. No DynamoDB needed — runs the
// season router against an in-memory stub of the repo module.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const repo = require("../server/db/repo");
const { keys, itemTypes } = require("../server/db/keys");

let store;
const k = (key) => `${key.PK}|${key.SK}`;
function installRepoStub(items) {
  store = new Map(items.map((i) => [k(i), { ...i }]));
  repo.getAll = async () => [...store.values()];
  repo.getItem = async (key) => store.get(k(key)) || null;
  repo.putItem = async (item) => { store.set(k(item), { ...item }); return item; };
  repo.updateItem = async (key, attrs) => { const next = { ...(store.get(k(key)) || key), ...attrs }; store.set(k(key), next); return next; };
}

function season(n, extra = {}) {
  return { ...keys.season(n), itemType: itemTypes.SEASON, seasonNumber: n, label: String(1960 + n), schedule: [{ race: 1, track: "A" }], pointsTable: [{ position: 1, points: 9 }, { position: 2, points: 6 }], ...extra };
}
function driver(driverId, order) {
  return { ...keys.driver(driverId), itemType: itemTypes.DRIVER, driverId, order, driver: driverId, player: "P", teamName: "T" };
}
function tracker(driverId, s, upgrades, extra = {}) {
  return { ...keys.upgradeTracker(driverId, s), itemType: itemTypes.UPGRADETRACKER, driverId, season: s, sponsor: null, upgrades, modification: 0, ...extra };
}
function results(driverId, s, races) {
  return { ...keys.standings(driverId, s), itemType: itemTypes.STANDINGS, driverId, season: s, races };
}
function swapLimit(position, s, maxSwaps) {
  return { ...keys.offSeasonSwapLimit(position, s), itemType: itemTypes.OFFSEASON_SWAPLIMIT, position, season: s, maxSwaps };
}

function baseItems() {
  return [
    season(1),
    { ...keys.currentSeasonPointer(), itemType: itemTypes.CURRENTSEASON_POINTER, seasonNumber: 1 },
    driver("a", 0), driver("b", 1),
    tracker("a", 1, [1, 2, 3], { sponsor: "S1" }),
    tracker("b", 1, [4, 5, 6]),
    results("a", 1, [1]), results("b", 1, [2]),
    swapLimit(1, 1, 1), swapLimit(2, 1, 2),
  ];
}

async function post(path) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { role: "admin", username: "admin" }; next(); });
  app.use("/api/season", require("../server/routes/season.routes"));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  try {
    const res = await fetch(`http://localhost:${server.address().port}/api/season${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const row = (driverId, s) => store.get(k(keys.upgradeTracker(driverId, s)));

test("end season, then add the next: upgrades carry over (existing behaviour)", async () => {
  installRepoStub(baseItems());
  assert.equal((await post("/1/end")).status, 200);
  assert.equal((await post("/")).status, 200);
  assert.deepEqual(row("a", 2).upgrades, [1, 2, 3]);
  assert.deepEqual(row("a", 2).carryoverUpgrades, [1, 2, 3]);
  assert.equal(row("a", 2).swapAllowance, 1);
  assert.equal(row("b", 2).swapAllowance, 2);
  assert.equal(row("a", 2).sponsor, null, "sponsors don't carry over");
});

test("add the next season early, then end this one: upgrades carry over on end", async () => {
  installRepoStub(baseItems());
  assert.equal((await post("/")).status, 200);
  assert.equal(row("a", 2), undefined, "nothing to carry yet — season 1 hasn't ended");

  // Someone pokes at the new season before season 1 ends.
  await repo.putItem(tracker("a", 2, [9, null, null], { sponsor: "S9", modification: 500 }));

  assert.equal((await post("/1/end")).status, 200);
  assert.deepEqual(row("a", 2).upgrades, [1, 2, 3], "early picks with no baseline are replaced");
  assert.deepEqual(row("a", 2).carryoverUpgrades, [1, 2, 3]);
  assert.equal(row("a", 2).sponsor, "S9", "sponsor kept");
  assert.equal(row("a", 2).modification, 500, "modification kept");
  assert.deepEqual(row("b", 2).upgrades, [4, 5, 6]);
  assert.equal(row("b", 2).swapAllowance, 2);
});

test("ending again after a reopen keeps swaps already made against the carryover", async () => {
  installRepoStub(baseItems());
  await post("/");
  await post("/1/end");
  // Driver a swaps one card in season 2.
  await repo.putItem({ ...row("a", 2), upgrades: [1, 2, 7] });
  await post("/1/reopen");
  await post("/1/end");
  assert.deepEqual(row("a", 2).upgrades, [1, 2, 7]);
  assert.deepEqual(row("a", 2).carryoverUpgrades, [1, 2, 3]);
});

test("a next season that's already racing is never rewritten", async () => {
  installRepoStub(baseItems());
  await post("/");
  await repo.putItem(tracker("a", 2, [9, null, null]));
  await repo.putItem(results("a", 2, [1]));
  await post("/1/end");
  assert.deepEqual(row("a", 2).upgrades, [9, null, null]);
  assert.equal(row("b", 2), undefined);
});
