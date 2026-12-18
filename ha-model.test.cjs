const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SCENARIOS,
  UPGRADE,
  OPLOG,
  LAG_BRANCHES,
  majority,
  assignZones,
  assignRegions,
  assignMembers,
  manualNodeCount,
  regionsThatKeepMajority,
  matchingScenario,
  damagedIndices,
  upgradeSteps,
  oplogWindowHours,
  headroomHours,
  canCatchUp,
  initialSyncFits,
  lagSteps,
  storyPlayback,
  memberBadge,
  brief,
} = require("./ha-model.js");

function failedInRegions(nodeRegions, regions) {
  return nodeRegions
    .map((region, index) => (regions.includes(region) ? index : -1))
    .filter((index) => index >= 0);
}

function stateFor(scenarioId, overrides = {}) {
  const scenario = SCENARIOS.find((item) => item.id === scenarioId);
  const members = assignMembers(
    scenario.totalNodes,
    scenario.regionMode,
    scenario.regionCount,
    scenario.layout
  );
  return {
    totalNodes: members.length,
    regionMode: scenario.regionMode,
    regionCount: scenario.regionCount,
    layout: scenario.layout,
    members,
    nodeRegions: members.map((member) => member.region),
    failedIndices: [],
    ...overrides,
  };
}

test("majority matches replica set voting rules", () => {
  assert.equal(majority(3), 2);
  assert.equal(majority(5), 3);
  assert.equal(majority(7), 4);
});

test("guided stories use the topologies an SA walks in the room", () => {
  const byId = Object.fromEntries(SCENARIOS.map((scenario) => [scenario.id, scenario]));

  assert.deepEqual(
    assignRegions(byId.az.totalNodes, byId.az.regionMode, byId.az.regionCount),
    [1, 1, 1]
  );
  assert.deepEqual(assignZones(3), ["A", "B", "C"]);
  assert.deepEqual(assignZones(5), ["A", "B", "C", "A", "B"]);
  assert.deepEqual(
    assignRegions(byId["two-region"].totalNodes, "multi", 2),
    [1, 1, 1, 2, 2]
  );
  assert.deepEqual(
    assignRegions(byId.region.totalNodes, "multi", 3),
    [1, 1, 2, 2, 3]
  );
  assert.deepEqual(regionsThatKeepMajority([1, 1, 1, 2, 2]), [2]);
  assert.deepEqual(regionsThatKeepMajority([1, 1, 2, 2, 3]), [1, 2, 3]);
});

test("manual layouts split nodes evenly and give the remainder to the lowest regions", () => {
  assert.deepEqual(assignRegions(3, "multi", 2), [1, 1, 2]);
  assert.deepEqual(assignRegions(7, "multi", 2), [1, 1, 1, 1, 2, 2, 2]);
  assert.deepEqual(assignRegions(3, "multi", 3), [1, 2, 3]);
  assert.deepEqual(assignRegions(7, "multi", 3), [1, 1, 1, 2, 2, 3, 3]);
  assert.deepEqual(assignRegions(4, "multi", 2), [1, 1, 2, 2]);
  assert.deepEqual(assignRegions(5, "single", 3), [1, 1, 1, 1, 1]);
});

test("leaving any story through the deployment controls keeps its voting count and fills every region", () => {
  const expected = { az: 3, "two-region": 5, "read-node": 3, psa: 3, region: 5, "bad-write": 5, upgrade: 3, lag: 3 };

  SCENARIOS.forEach((scenario) => {
    const { members } = stateFor(scenario.id);
    const count = manualNodeCount(members);
    assert.equal(count, expected[scenario.id], `${scenario.id} manual count`);

    [
      ["single", 2],
      ["multi", 2],
      ["multi", 3],
    ].forEach(([regionMode, regionCount]) => {
      const manual = assignMembers(count, regionMode, regionCount, "data");
      const regions = new Set(manual.map((member) => member.region));
      const wanted = regionMode === "single" ? 1 : regionCount;
      assert.equal(manual.length, count);
      assert.ok(manual.every((member) => member.kind === "data"), `${scenario.id} drops story extras`);
      assert.equal(regions.size, wanted, `${scenario.id} ${regionMode}/${regionCount} fills every region`);
      assert.doesNotMatch(
        brief({ totalNodes: count, regionMode, regionCount, layout: "data", members: manual, failedIndices: [] }).infra,
        /Fail\s+and/,
        `${scenario.id} ${regionMode}/${regionCount} names a survivable region`
      );
    });
  });
});

test("every story carries the comparison lines", () => {
  SCENARIOS.forEach((scenario) => {
    const state = stateFor(scenario.id);
    state.playback = storyPlayback(scenario.layout, state.members);
    const decision = brief(state);
    assert.ok(decision.objective.length > 0, `${scenario.id} objective`);
    assert.match(decision.rpoRto, /RPO/, `${scenario.id} rpo`);
    assert.ok(decision.actor.length > 0, `${scenario.id} actor`);
  });
});

test("one availability-zone loss on a 3-node set still accepts writes", () => {
  const healthy = brief(stateFor("az"));
  const oneDown = brief(stateFor("az", { failedIndices: [0] }));

  assert.equal(healthy.phase, "writable");
  assert.match(healthy.infra, /availability zone/i);
  assert.match(healthy.architect, /regional outage stops writes/i);
  assert.match(healthy.actor, /retryable writes/i);
  assert.equal(oneDown.phase, "writable");
  assert.equal(oneDown.quorum, "2 of 3 voting members up. Majority is 2.");
});

test("losing majority is a write outage, and the set is not described as read-only", () => {
  const decision = brief(stateFor("az", { failedIndices: [0, 1] }));

  assert.equal(decision.phase, "no-primary");
  assert.equal(decision.statusLabel, "No primary. Writes rejected.");
  assert.match(decision.writes, /rejected/i);
  assert.match(decision.reads, /secondary read preference/);
  assert.doesNotMatch(`${decision.statusLabel} ${decision.reads} ${decision.writes}`, /read-only/i);
});

test("two-region design keeps writes only when the majority region stays up", () => {
  const state = stateFor("two-region");
  const loseMajorityRegion = brief({
    ...state,
    failedIndices: failedInRegions(state.nodeRegions, [1]),
  });
  const loseSmallerRegion = brief({
    ...state,
    failedIndices: failedInRegions(state.nodeRegions, [2]),
  });

  assert.equal(loseMajorityRegion.phase, "no-primary");
  assert.match(loseMajorityRegion.infra, /Region 1 is down/);
  assert.match(loseMajorityRegion.architect, /Region 1 \(3 members\)/);
  assert.match(loseMajorityRegion.rpoRto, /no automatic path/i);
  assert.equal(loseSmallerRegion.phase, "writable");
  assert.match(loseSmallerRegion.infra, /enough to elect a primary/);
});

test("five nodes across three regions survive any one region and lose writes if two regions fail", () => {
  const state = stateFor("region");

  [1, 2, 3].forEach((region) => {
    const decision = brief({
      ...state,
      failedIndices: failedInRegions(state.nodeRegions, [region]),
    });
    assert.equal(decision.phase, "writable", `region ${region} should be survivable`);
  });

  const twoRegionsDown = brief({
    ...state,
    failedIndices: failedInRegions(state.nodeRegions, [1, 2]),
  });
  assert.equal(twoRegionsDown.phase, "no-primary");
  assert.match(twoRegionsDown.architect, /Any single region can fail/);
  assert.match(twoRegionsDown.architect, /majority-acknowledged write/i);
  assert.match(twoRegionsDown.actor, /No human in the path/);
});

test("a witness arbiter keeps election quorum and stalls majority writes when one data region is lost", () => {
  const state = stateFor("psa");

  assert.deepEqual(
    state.members.map((member) => member.kind),
    ["data", "data", "arbiter"]
  );

  const healthy = brief(state);
  assert.equal(healthy.phase, "writable");
  assert.match(healthy.infra, /election majority/i);
  assert.match(healthy.architect, /stores no data/i);
  assert.match(healthy.architect, /inside one of the two regions/i);
  assert.match(healthy.architect, /implicit default write concern here is w:1/);

  [1, 2].forEach((region) => {
    const decision = brief({
      ...state,
      failedIndices: failedInRegions(state.nodeRegions, [region]),
    });
    assert.equal(decision.phase, "majority-stalled", `region ${region} should stall majority writes`);
    assert.match(decision.statusLabel, /Majority writes stalled/);
    assert.match(decision.writes, /w:majority/);
    assert.match(decision.quorum, /Data-bearing voters up: 1/);
    assert.match(decision.infra, /Election quorum remains/);
    assert.match(decision.infra, /uncommitted cache/);
  });

  const witnessDown = brief({ ...state, failedIndices: [2] });
  assert.equal(witnessDown.phase, "writable");
  assert.match(witnessDown.infra, /majority writes continue/i);

  const onlyArbiter = brief({ ...state, failedIndices: [0, 1] });
  assert.equal(onlyArbiter.phase, "no-primary");
  assert.match(onlyArbiter.infra, /cannot become primary/);
});

test("a remote read node does not vote and cannot rescue the voting region", () => {
  const state = stateFor("read-node");
  assert.deepEqual(
    state.members.map((member) => member.kind),
    ["data", "data", "data", "readonly"]
  );

  const healthy = brief(state);
  assert.equal(healthy.phase, "writable");
  assert.match(healthy.quorum, /3 of 3 voting members up. Majority is 2. 1 non-voting member does not count./);
  assert.match(healthy.objective, /Not failover/);

  const loseVotingRegion = brief({
    ...state,
    failedIndices: failedInRegions(state.nodeRegions, [1]),
  });
  assert.equal(loseVotingRegion.phase, "no-primary");
  assert.match(loseVotingRegion.infra, /cannot become primary/);
  assert.match(loseVotingRegion.infra, /secondary reads/);

  const loseReadNode = brief({ ...state, failedIndices: [3] });
  assert.equal(loseReadNode.phase, "writable");
  assert.match(loseReadNode.infra, /Nothing about writes changes/);
});

test("a bad write keeps quorum, marks every voting copy, and leaves the delayed member clean", () => {
  const state = stateFor("bad-write");
  assert.deepEqual(
    state.members.map((member) => member.kind),
    ["data", "data", "data", "data", "data", "delayed"]
  );

  const beforeCorruption = brief(state);
  assert.equal(beforeCorruption.phase, "writable");
  assert.match(beforeCorruption.infra, /Click Corrupt data/);
  assert.deepEqual(damagedIndices(state), []);

  const corrupted = brief({ ...state, corrupted: true });
  assert.equal(corrupted.phase, "corrupted");
  assert.match(corrupted.statusLabel, /Data damaged on every voting member/);
  assert.match(corrupted.writes, /election cannot undo it/i);
  assert.match(corrupted.reads, /delayed member and the backup/);
  assert.match(corrupted.infra, /no election will undo it/);
  assert.match(corrupted.architect, /healthy primary can still be a disaster/i);
  assert.match(corrupted.rpoRto, /Point-in-time restore/);
  assert.match(corrupted.rpoRto, /stops it before the bad write replays/);
  assert.doesNotMatch(corrupted.rpoRto, /reconfigure/);
  assert.match(corrupted.actor, /A person declares/);
  assert.deepEqual(damagedIndices({ ...state, corrupted: true }), [0, 1, 2, 3, 4]);

  const corruptedAndRegionDown = brief({
    ...state,
    corrupted: true,
    failedIndices: failedInRegions(state.nodeRegions, [1]),
  });
  assert.equal(corruptedAndRegionDown.phase, "corrupted");

  const corruptedNoQuorum = brief({
    ...state,
    corrupted: true,
    failedIndices: failedInRegions(state.nodeRegions, [1, 2]),
  });
  assert.equal(corruptedNoQuorum.phase, "no-primary");
});

test("a rolling upgrade never loses quorum, elects once, and flips FCV last", () => {
  const state = stateFor("upgrade");
  const steps = upgradeSteps(state.members, 0);

  assert.equal(steps.length, 9);
  assert.deepEqual(steps[0].versions, [UPGRADE.from, UPGRADE.from, UPGRADE.from]);
  assert.equal(steps[0].fcv, UPGRADE.from);

  const primaries = [];
  steps.forEach((step, index) => {
    assert.ok(step.down.length <= 1, `step ${index} restarts at most one member`);
    const decision = brief({
      ...state,
      failedIndices: step.down,
      playback: { label: "Upgrade", steps, index },
    });
    assert.equal(decision.phase, "writable", `step ${index} keeps writes`);
    assert.equal(decision.infra, step.detail);
    assert.match(decision.quorum, new RegExp(`FCV ${step.fcv.replace(".", "\\.")}`));
    assert.equal(decision.step.label, `Upgrade step ${index + 1} of 9`);
    assert.equal(decision.step.title, step.title);
    if (step.down.length === 1) {
      assert.notEqual(step.down[0], step.primaryIndex, `step ${index} never restarts the primary`);
    }
    if (primaries[primaries.length - 1] !== step.primaryIndex) primaries.push(step.primaryIndex);
  });

  assert.deepEqual(primaries, [0, 1], "exactly one election, to the first upgraded secondary");
  const stepDown = steps.find((step) => /Step down/.test(step.title));
  assert.equal(stepDown.versions[stepDown.primaryIndex], UPGRADE.to, "new primary already runs the new binary");

  const fcvFlips = steps.filter((step) => step.fcv === UPGRADE.to);
  assert.equal(fcvFlips.length, 1);
  assert.equal(steps[steps.length - 1].fcv, UPGRADE.to);
  assert.deepEqual(steps[steps.length - 2].versions, [UPGRADE.to, UPGRADE.to, UPGRADE.to]);
  assert.equal(steps[steps.length - 2].fcv, UPGRADE.from, "all binaries upgraded before FCV changes");
  assert.deepEqual(UPGRADE, { from: "8.0", to: "9.0" });
  assert.match(steps[steps.length - 2].detail, /rolls binaries back to 8\.0 with no restore/);
  assert.match(steps[steps.length - 1].detail, /confirm: true/);
  assert.match(steps[steps.length - 1].detail, /removing every persisted 9\.0-only feature/);
});

function playLag(branchId) {
  const state = stateFor("lag");
  const playback = storyPlayback("lag", state.members, branchId);
  return playback.steps.map((step, index) => ({
    step,
    decision: brief({ ...state, failedIndices: step.down, playback: { ...playback, index } }),
  }));
}

const LAGGING = 2;
const lastOf = (items) => items[items.length - 1];

test("the oplog window is size over churn, and it decides between replay and resync", () => {
  assert.equal(oplogWindowHours(OPLOG), 25);
  assert.equal(oplogWindowHours({ sizeGB: 50, churnGBPerHour: 10 }), 5);
  assert.equal(headroomHours(25, 6), 19);
  assert.equal(headroomHours(25, 30), 0);

  const byId = Object.fromEntries(LAG_BRANCHES.map((branch) => [branch.id, branch]));
  assert.ok(canCatchUp(oplogWindowHours(OPLOG), byId.short.outageHours), "short outage fits the window");
  assert.ok(!canCatchUp(oplogWindowHours(OPLOG), byId.long.outageHours), "long outage falls off the oplog");
  assert.ok(initialSyncFits(oplogWindowHours(OPLOG), OPLOG.initialSyncHours));
  assert.ok(
    !initialSyncFits(oplogWindowHours({ sizeGB: OPLOG.sizeGB, churnGBPerHour: byId.bulk.bulkChurnGBPerHour }), OPLOG.initialSyncHours),
    "bulk churn shrinks the window below the initial sync"
  );
});

test("a secondary away inside the oplog window catches up by replay with no resync", () => {
  const played = playLag("short");

  played.forEach(({ step, decision }, index) => {
    assert.equal(decision.phase, "writable", `step ${index} keeps writes`);
    assert.equal(step.primaryIndex, 0, `step ${index} needs no election`);
    assert.ok(step.gauge.fits, `step ${index} stays inside the window`);
    assert.ok(!step.states.some((state) => state === "RECOVERING" || state === "STARTUP2"), `step ${index} needs no resync`);
    assert.equal(decision.infra, step.detail);
    assert.equal(decision.step.label, `Short outage step ${index + 1} of ${played.length}`);
  });

  const away = played.find(({ step }) => step.lagHours[LAGGING] > 0 && step.states[LAGGING] === "DOWN");
  assert.equal(away.step.gauge.headroomHours, 19);
  assert.match(away.decision.quorum, /window 25 h\. Zone C lag 6 h, headroom 19 h/);

  const replaying = played.find(({ step }) => step.states[LAGGING] === "SECONDARY" && step.lagHours[LAGGING] > 0);
  assert.match(replaying.decision.reads, /Zone C returns data 6 h old/);
  assert.equal(memberBadge(replaying.step, LAGGING), "6 h behind");

  const { step: last } = lastOf(played);
  assert.deepEqual([...last.states], ["PRIMARY", "SECONDARY", "SECONDARY"]);
  assert.deepEqual([...last.lagHours], [0, 0, 0]);
  assert.match(last.detail, /no human action/);
});

test("a secondary away past the window goes stale, resyncs, and stalls majority writes if a second member fails", () => {
  const played = playLag("long");
  const window = oplogWindowHours(OPLOG);

  played.forEach(({ step, decision }, index) => {
    assert.notEqual(decision.phase, "no-primary", `step ${index} keeps a primary`);
    assert.equal(step.primaryIndex, 0, `step ${index} needs no election`);
    assert.ok(step.down.length <= 1, `step ${index} loses at most one member`);
    if (step.states[LAGGING] === "RECOVERING") {
      assert.ok(step.lagHours[LAGGING] > window, `step ${index} is stale only past the window`);
    }
  });

  const stale = played.find(({ step }) => step.states[LAGGING] === "RECOVERING");
  assert.equal(stale.decision.phase, "writable");
  assert.match(stale.decision.quorum, /3 of 3 voting members up/);
  assert.match(stale.decision.quorum, /Can acknowledge w:majority: 2\. A member in RECOVERING votes/);
  assert.match(stale.decision.reads, /serves no reads while it is RECOVERING/);
  assert.match(stale.step.detail, /manual intervention/);
  assert.equal(memberBadge(stale.step, LAGGING), "too stale to catch up");
  assert.ok(!stale.step.gauge.fits);

  const resync = played.find(({ step }) => step.states[LAGGING] === "STARTUP2");
  assert.match(resync.step.detail, /empties its dbPath/);
  assert.match(resync.step.detail, /File copy based initial sync \(Enterprise\)/);
  assert.match(resync.step.detail, /On Atlas/);
  assert.equal(resync.step.gauge.needHours, OPLOG.initialSyncHours);
  assert.ok(resync.step.gauge.fits);

  const stalled = played.filter(({ decision }) => decision.phase === "majority-stalled");
  assert.equal(stalled.length, 1, "only the second failure stalls majority writes");
  assert.equal(stalled[0].step.states[1], "DOWN");
  assert.equal(stalled[0].step.states[LAGGING], "STARTUP2");
  assert.equal(stalled[0].decision.statusLabel, "Primary elected. Majority writes stalled.");
  assert.match(stalled[0].decision.step.label, /^Long outage step \d of 9$/);
  assert.match(stalled[0].decision.quorum, /2 of 3 voting members up/);
  assert.match(stalled[0].decision.writes, /fewer members than a majority can acknowledge/);

  const { step: last } = lastOf(played);
  assert.deepEqual([...last.states], ["PRIMARY", "SECONDARY", "SECONDARY"]);
  assert.match(last.detail, /oplog over 60 GB/);
});

test("an initial sync longer than the oplog window restarts until the source oplog grows", () => {
  const played = playLag("bulk");

  played.forEach(({ step, decision }, index) => {
    assert.equal(decision.phase, "writable", `step ${index} keeps writes`);
    if (step.states[LAGGING] === "SECONDARY") {
      assert.ok(step.oplog.windowHours > OPLOG.initialSyncHours, `step ${index} completes only with a wide enough window`);
    }
  });

  const tooShort = played.filter(({ step }) => step.states[LAGGING] === "STARTUP2" && !step.gauge.fits);
  assert.ok(tooShort.length > 0, "the bulk load makes the window shorter than the sync");
  assert.match(tooShort[0].decision.quorum, /longer than the window/);

  const restart = played.find(({ step }) => /finds a gap and restarts/.test(step.title));
  assert.equal(restart.step.attempt, 2);
  assert.equal(memberBadge(restart.step, LAGGING), "cloningData, attempt 2");
  assert.match(restart.step.detail, /after 10 restarts/);

  const resize = played.find(({ step }) => /replSetResizeOplog/.test(step.detail));
  assert.ok(resize.step.gauge.fits);
  assert.equal(resize.step.oplog.sizeGB, 100);
  assert.match(resize.step.detail, /minRetentionHours/);
  assert.ok(played.indexOf(resize) > played.indexOf(restart), "the fix comes after the failed attempt");

  assert.equal(lastOf(played).step.states[LAGGING], "SECONDARY");
});

test("every presenter step explains itself to the room in one short line", () => {
  const steppedStories = [
    ["upgrade", undefined],
    ...LAG_BRANCHES.map((branch) => ["lag", branch.id]),
  ];

  steppedStories.forEach(([layout, branchId]) => {
    const state = stateFor(layout);
    const playback = storyPlayback(layout, state.members, branchId);
    playback.steps.forEach((step, index) => {
      const where = `${layout}/${branchId ?? "-"} step ${index + 1}`;
      const card = brief({ ...state, failedIndices: step.down, playback: { ...playback, index } }).step;
      assert.equal(card.label, `${playback.label} step ${index + 1} of ${playback.steps.length}`, where);
      assert.ok(card.title.length > 0, `${where} title`);
      assert.ok(card.detail.length > 0, `${where} detail`);
      assert.ok(card.why.length > 0 && card.why.length <= 120, `${where} why is one short line`);
      assert.notEqual(card.why, card.detail, `${where} why adds something`);
    });
  });

  assert.equal(brief(stateFor("az")).step, null, "failover stories have no step card");
});

test("majority-stalled follows who can acknowledge, so the arbiter story is unchanged", () => {
  const members = assignMembers(3, "single", 2, "lag");
  assert.deepEqual(lagSteps(members, "unknown"), lagSteps(members, "short"));
  assert.equal(brief(stateFor("psa", { failedIndices: [0] })).phase, "majority-stalled");
  assert.equal(brief(stateFor("az", { failedIndices: [1] })).phase, "writable");
});

test("scenario highlight follows the visible topology", () => {
  assert.equal(
    matchingScenario({ totalNodes: 3, regionMode: "single", regionCount: 3 })?.id,
    "az"
  );
  assert.equal(
    matchingScenario({ totalNodes: 5, regionMode: "multi", regionCount: 2 })?.id,
    "two-region"
  );
  assert.equal(
    matchingScenario({ totalNodes: 7, regionMode: "multi", regionCount: 3 }),
    null
  );
  assert.equal(
    matchingScenario({ totalNodes: 3, regionMode: "multi", regionCount: 3, layout: "data" }),
    null
  );
  assert.equal(
    matchingScenario({ totalNodes: 3, regionMode: "multi", regionCount: 3, layout: "psa" })?.id,
    "psa"
  );
  assert.equal(
    matchingScenario({ totalNodes: 3, regionMode: "single", regionCount: 2, layout: "upgrade" })?.id,
    "upgrade"
  );
  assert.equal(
    matchingScenario({ totalNodes: 6, regionMode: "multi", regionCount: 3, layout: "bad-write" })?.id,
    "bad-write"
  );
  assert.equal(
    matchingScenario({ totalNodes: 3, regionMode: "single", regionCount: 2, layout: "lag" })?.id,
    "lag"
  );
});

test("a shared cloud can remove quorum even when each region is survivable", () => {
  const { nextFailures } = require("./ha-model");
  const state = {
    regionMode: "multi",
    totalNodes: 5,
    members: assignMembers(5, "multi", 3),
    failedIndices: new Set(),
  };
  const rows = nextFailures(state, { 1: "Azure", 2: "AWS", 3: "AWS" });
  assert.ok(rows.slice(0, 3).every((row) => row.phase === "writable"));
  assert.deepEqual(rows.at(-1).lost, [2, 3, 4]);
  assert.equal(rows.at(-1).phase, "no-primary");
  const split = nextFailures(state, { 1: "Azure", 2: "AWS", 3: "GCP" });
  assert.ok(split.every((row) => row.phase === "writable"));
  assert.equal(state.failedIndices.size, 0);
});

test("zone projections include existing failures and exclude duplicate outages", () => {
  const { nextFailures } = require("./ha-model");
  const state = {
    regionMode: "single",
    totalNodes: 5,
    members: assignMembers(5, "single", 2),
    failedIndices: new Set([0, 3]),
  };
  const rows = nextFailures(state);
  assert.deepEqual(rows[0].lost, []);
  assert.equal(rows[1].votingUp, 1);
  assert.equal(rows[2].phase, "no-primary");
  assert.equal(rows[3].phase, "offline");
  assert.deepEqual([...state.failedIndices], [0, 3]);
});

test("PSA projection separates data acknowledgments from voting quorum", () => {
  const { nextFailures } = require("./ha-model");
  const state = { regionMode: "multi", totalNodes: 3, members: assignMembers(3, "multi", 3, "psa") };
  const [primary, secondary, witness] = nextFailures(state);
  assert.equal(primary.votingUp, 2);
  assert.equal(primary.ackersUp, 1);
  assert.equal(secondary.phase, "majority-stalled");
  assert.equal(witness.phase, "writable");
  assert.equal(witness.ackersUp, 2);
});

test("the diagnostics and scenario guidance agree for every failure combination", () => {
  const { availability, nextFailures } = require("./ha-model");
  for (const scenario of SCENARIOS.filter((s) => !["upgrade", "lag"].includes(s.layout))) {
    const { totalNodes, regionMode, regionCount, layout } = scenario;
    const members = assignMembers(totalNodes, regionMode, regionCount, layout);
    for (let mask = 0; mask < 2 ** members.length; mask++) {
      const failedIndices = members.flatMap((_, i) => (mask & (1 << i) ? [i] : []));
      const state = { ...scenario, members, failedIndices, nodeRegions: members.map((m) => m.region) };
      const observed = availability(state);
      assert.equal(observed.phase, brief(state).phase);
      assert.ok(observed.ackersUp <= observed.votingUp);
      for (const row of nextFailures(state)) {
        assert.equal(
          row.phase,
          brief({ ...state, failedIndices: [...failedIndices, ...row.lost] }).phase,
        );
      }
    }
  }
});
