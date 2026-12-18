const { test } = require("node:test");
const assert = require("node:assert/strict");
const { deployment, defaults, snapshot, domains } = require("./lab-model");
const A = deployment([3, 2]);
const B = deployment([2, 2, 1]);
const sg = '["region","singapore"]';
const state = (nodes, t, restore = null, config = {}) =>
  snapshot(nodes, { ...defaults, ...config }, sg, t, restore);

test("same regional outage, different majority", () => {
  assert.equal(state(A, 100).stage, "No quorum");
  assert.equal(state(A, 100).votes, 2);
  assert.equal(state(A, 100).primary, -1);
  assert.equal(state(B, 100).votes, 3);
  assert.equal(state(B, 100).primary, 2);
  assert.equal(state(B, 100).stage, "Recovered");
});

test("detection, election, server discovery and queue drain run on distinct clocks", () => {
  const stages = [0, 9, 12, 13, 26].map((t) => state(B, t).stage);
  assert.deepEqual(stages, [
    "Detecting failure",
    "Electing",
    "Reconnecting",
    "Draining queue",
    "Recovered",
  ]);
  assert.equal(state(B, 12).tps, 0);
  assert.equal(state(B, 13).tps, 2000);
  assert.equal(state(B, 26).tps, 1000);
  assert.equal(state(B, 26).retried, 13000);
  assert.equal(state(B, 26).expired, 0);
  assert.equal(state(B, 26).downtime, 13);
});

test("site restoration starts a fresh election only when majority was lost", () => {
  assert.equal(state(A, 30, 30).stage, "Detecting failure");
  assert.equal(state(A, 42, 30).stage, "Reconnecting");
  assert.equal(state(A, 43, 30).tps, 2000);
  assert.equal(state(A, 63, 30).expired, 23000);
  assert.equal(state(B, 30, 30).primary, 2);
  assert.equal(state(B, 30, 30).downtime, 13);
});

test("short deadline and impact assumptions distinguish timeouts and exposure", () => {
  const s = state(B, 35, null, { deadline: 3, rate: 100, value: 20, unrecovered: 2, target: 99.999 });
  assert.equal(s.affected, 1300);
  assert.equal(s.expired, 1000);
  assert.equal(s.retried, 300);
  assert.equal(s.exposure, 26000);
  assert.equal(s.atRisk, 400);
  assert.ok(Math.abs(s.budget - 315.36) < 1e-6);
});

test("geography crosses providers while zone faults stay within one site", () => {
  const nodes = deployment([2, 2, 1]);
  nodes[2].region = "SINGAPORE";
  const inspect = (key) => snapshot(nodes, defaults, key, 30);
  assert.equal(inspect(sg).votes, 2);
  assert.equal(inspect('["site","azure","singapore"]').votes, 3);
  assert.equal(inspect('["zone","azure","singapore","a"]').votes, 4);
  assert.equal(inspect('["cloud","aws"]').stage, "No quorum");
  assert.equal(inspect("secondary").downtime, 0);
  assert.equal(inspect("primary").primary, 1);
  assert.equal(inspect('["region","absent"]').stage, "Healthy");
});

test("all layouts conserve requests and never serve without a majority", () => {
  for (const nodes of [deployment([3]), A, B, deployment([3, 2, 2])]) {
    for (const key of domains(nodes).keys()) {
      for (const restore of [null, 0, 5, 40]) {
        for (let t = 0; t < 80; t++) {
          const s = snapshot(nodes, defaults, key, t, restore);
          assert.equal(s.completed + s.pending + s.expired, t * defaults.rate);
          assert.equal(s.affected, s.retried + s.pending + s.expired);
          if (s.tps) assert.ok(s.votes >= s.required && s.primary >= 0 && !s.down[s.primary]);
        }
      }
    }
  }
});
