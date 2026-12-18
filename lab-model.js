// Deterministic, one-second snapshots. All members vote, store data and can be elected.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./ha-model.js"));
  else root.LabModel = factory(root.HaModel);
})(globalThis, function ({ majority }) {
  const defaults = {
    workload: "Transfers",
    rate: 1000,
    value: 500,
    currency: "THB",
    target: 99.99,
    deadline: 20,
    election: 12,
    discover: 1,
    unrecovered: 5,
  };

  function deployment(sizes) {
    return sizes.flatMap((size, i) =>
      Array.from({ length: size }, (_, j) => ({
        cloud: ["Azure", "AWS", "AWS"][i],
        region: ["Singapore", "Bangkok", "Tokyo"][i],
        zone: "ABC"[j],
      })),
    );
  }

  function domains(nodes) {
    const options = new Map([
      ["primary", "Primary node"],
      ["secondary", "One secondary"],
    ]);
    for (const [key, label, parts] of [
      ["region", "Region", ["region"]],
      ["cloud", "Cloud", ["cloud"]],
      ["site", "Cloud region", ["cloud", "region"]],
      ["zone", "Zone", ["cloud", "region", "zone"]],
    ]) {
      for (const node of nodes) {
        const path = parts.map((part) => node[part]);
        options.set(
          JSON.stringify([key, ...path.map((v) => v.toLowerCase())]),
          label + " · " + path.join(" / "),
        );
      }
    }
    return options;
  }

  function impacted(node, i, fault) {
    if (fault === "primary") return i === 0;
    if (fault === "secondary") return i === 1;
    return !!fault && domains([node]).has(fault);
  }

  // One incident per run. A restored site rejoins immediately in this simplified model.
  function snapshot(nodes, config, fault, time, restoredAt = null) {
    const failed = nodes.map((node, i) => impacted(node, i, fault));
    const survivors = failed.filter((x) => !x).length;
    const required = majority(nodes.length);
    const restored = restoredAt !== null && time >= restoredAt;
    const down = failed.map((x) => x && !restored);
    const votes = restored ? nodes.length : survivors;
    const blocked = survivors < required;
    const disrupted = blocked || failed[0];
    const start = blocked ? (restored ? restoredAt : Infinity) : 0;
    const elected = disrupted ? start + config.election : 0;
    const resume = disrupted ? elected + config.discover : 0;
    const primary = time < elected ? -1 : blocked ? 0 : failed.indexOf(false);
    const downtime = Math.min(time, resume);
    // Each second brings one batch. The queue holds at most deadline batches.
    // After reconnect, spare capacity drains one additional batch per second.
    const affected = downtime * config.rate;
    const expired = Math.max(0, downtime - config.deadline) * config.rate;
    const drained = Math.max(0, time - resume) * config.rate;
    const pending = Math.max(0, affected - expired - drained);
    const retried = affected - expired - pending;
    const completed = time * config.rate - pending - expired;
    const tps = time < resume ? 0 : config.rate * (pending ? 2 : 1);
    const budget = 365 * 86400 * (1 - config.target / 100);
    const exposure = affected * config.value;
    const atRisk = (expired * config.value * config.unrecovered) / 100;
    let stage = "Healthy";
    if (disrupted) {
      if (votes < required) stage = "No quorum";
      else if (time < elected)
        stage = time - start < Math.floor(config.election * 0.75) ? "Detecting failure" : "Electing";
      else if (time < resume) stage = "Reconnecting";
      else stage = pending ? "Draining queue" : "Recovered";
    } else if (votes < nodes.length) stage = "Serving writes";
    return {
      votes,
      required,
      down,
      primary,
      disrupted,
      elected,
      resume,
      stage,
      start,
      downtime,
      affected,
      expired,
      pending,
      retried,
      completed,
      tps,
      budget,
      exposure,
      atRisk,
    };
  }
  return { defaults, deployment, domains, snapshot };
});
