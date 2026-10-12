(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.HaModel = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const STATUS_LABEL = {
    writable: "Primary accepting writes",
    corrupted: "Primary accepting writes. Data damaged on every voting member.",
    "majority-stalled": "Primary elected. Majority writes stalled.",
    "no-primary": "No primary. Writes rejected.",
    offline: "Cluster offline",
  };

  const WRITES = {
    writable: "A primary can accept writes.",
    corrupted:
      "The primary keeps accepting writes, and every write since the bad event lands on damaged data. Quorum is intact, so election cannot undo it.",
    "majority-stalled":
      "w:1 writes can succeed on the primary. w:majority writes cannot succeed while fewer data-bearing voters are up than a majority.",
    "no-primary": "Writes are rejected. Not enough voting members are up to elect a primary.",
    offline: "Writes are rejected. No member is reachable.",
  };

  const READS = {
    writable: "Reads to the primary succeed.",
    corrupted:
      "Reads succeed and return the damaged data. Only the delayed member and the backup still hold the earlier state.",
    "majority-stalled":
      "Reads to the primary succeed. Writes that were not majority-committed can roll back.",
    "no-primary":
      "Reads to the primary fail. Reads to a secondary succeed only if the application sets a secondary read preference, and those reads can be stale.",
    offline: "No member can serve reads.",
  };

  const UPGRADE = Object.freeze({ from: "8.0", to: "9.0" });
  const DELAY_LABEL = "1 h";
  const ZONES = Object.freeze(["A", "B", "C"]);
  const MANUAL_SIZES = Object.freeze([3, 5, 7]);
  const ELECTION_RTO = "RTO is an election, typically 12 seconds or less with default settings.";

  const SCENARIOS = Object.freeze([
    Object.freeze({
      id: "az",
      label: "Survive an AZ",
      totalNodes: 3,
      regionMode: "single",
      regionCount: 2,
      layout: "data",
    }),
    Object.freeze({
      id: "two-region",
      label: "Two-region design",
      totalNodes: 5,
      regionMode: "multi",
      regionCount: 2,
      layout: "data",
    }),
    Object.freeze({
      id: "read-node",
      label: "Remote read node",
      totalNodes: 4,
      regionMode: "multi",
      regionCount: 2,
      layout: "read-node",
    }),
    Object.freeze({
      id: "psa",
      label: "Two regions + arbiter",
      totalNodes: 3,
      regionMode: "multi",
      regionCount: 3,
      layout: "psa",
    }),
    Object.freeze({
      id: "region",
      label: "Survive a region",
      totalNodes: 5,
      regionMode: "multi",
      regionCount: 3,
      layout: "data",
    }),
    Object.freeze({
      id: "bad-write",
      label: "Bad write",
      totalNodes: 6,
      regionMode: "multi",
      regionCount: 3,
      layout: "bad-write",
    }),
    Object.freeze({
      id: "upgrade",
      label: "Rolling upgrade",
      totalNodes: 3,
      regionMode: "single",
      regionCount: 2,
      layout: "upgrade",
    }),
  ]);

  const isVoting = (member) => member.kind === "data" || member.kind === "arbiter";
  const holdsData = (member) => member.kind !== "arbiter";
  const isElectable = (member) => member.kind === "data";

  function majority(votingMembers) {
    return Math.floor(votingMembers / 2) + 1;
  }

  function assignZones(numNodes) {
    return Array.from({ length: numNodes }, (_, index) => ZONES[index % ZONES.length]);
  }

  function regionSizes(numNodes, regionCount) {
    const base = Math.floor(numNodes / regionCount);
    const extra = numNodes % regionCount;
    return Array.from({ length: regionCount }, (_, index) => base + (index < extra ? 1 : 0));
  }

  function assignRegions(numNodes, regionMode, regionCount) {
    const count = regionMode === "single" ? 1 : regionCount;
    return regionSizes(numNodes, count).flatMap((size, index) => Array(size).fill(index + 1));
  }

  function manualNodeCount(members) {
    const voting = members.filter(isVoting).length;
    return MANUAL_SIZES.find((size) => size >= voting) ?? MANUAL_SIZES[MANUAL_SIZES.length - 1];
  }

  function assignMembers(numNodes, regionMode, regionCount, layout) {
    if (layout === "psa") {
      return [
        { region: 1, kind: "data" },
        { region: 2, kind: "data" },
        { region: 3, kind: "arbiter" },
      ];
    }
    if (layout === "read-node") {
      return [
        { region: 1, kind: "data" },
        { region: 1, kind: "data" },
        { region: 1, kind: "data" },
        { region: 2, kind: "readonly" },
      ];
    }
    if (layout === "bad-write") {
      return [
        { region: 1, kind: "data" },
        { region: 1, kind: "data" },
        { region: 2, kind: "data" },
        { region: 2, kind: "data" },
        { region: 3, kind: "data" },
        { region: 3, kind: "delayed" },
      ];
    }
    if (layout === "upgrade") {
      return [
        { region: 1, kind: "data" },
        { region: 1, kind: "data" },
        { region: 1, kind: "data" },
      ];
    }
    return assignRegions(numNodes, regionMode, regionCount).map((region) => ({
      region,
      kind: "data",
    }));
  }

  function membersOf(state) {
    if (Array.isArray(state.members) && state.members.length === state.totalNodes) {
      return state.members;
    }
    const regions =
      state.nodeRegions && state.nodeRegions.length === state.totalNodes
        ? state.nodeRegions
        : Array(state.totalNodes).fill(1);
    return regions.map((region) => ({ region, kind: "data" }));
  }

  function regionHeadcount(nodeRegions) {
    const counts = new Map();
    nodeRegions.forEach((region) => {
      counts.set(region, (counts.get(region) ?? 0) + 1);
    });
    return [...counts.entries()]
      .map(([region, count]) => ({ region, count }))
      .sort((a, b) => a.region - b.region);
  }

  function regionsThatKeepMajority(nodeRegions) {
    const total = nodeRegions.length;
    const votesNeeded = majority(total);
    return regionHeadcount(nodeRegions)
      .filter(({ count }) => total - count >= votesNeeded)
      .map(({ region }) => region);
  }

  function votingRegions(members) {
    return members.filter(isVoting).map((member) => member.region);
  }

  function matchingScenario(state) {
    const layout = state.layout || "data";
    return (
      SCENARIOS.find((scenario) => {
        if ((scenario.layout || "data") !== layout) return false;
        if (scenario.regionMode !== state.regionMode || scenario.totalNodes !== state.totalNodes) {
          return false;
        }
        if (scenario.regionMode === "single") return true;
        return scenario.regionCount === state.regionCount;
      }) ?? null
    );
  }

  function regionHasData(members, region) {
    return members.some((member) => member.region === region && member.kind === "data");
  }

  function siteName(region, members) {
    const inRegion = members.filter((member) => member.region === region);
    if (inRegion.length > 0 && inRegion.every((member) => member.kind === "arbiter")) {
      return "Witness";
    }
    return `Region ${region}`;
  }

  function toFailedSet(failedIndices) {
    if (failedIndices instanceof Set) return failedIndices;
    return new Set(failedIndices ?? []);
  }

  function fullyDownRegions(nodeRegions, failed) {
    return regionHeadcount(nodeRegions)
      .filter(({ region, count }) => {
        const failedInRegion = nodeRegions.filter(
          (memberRegion, index) => memberRegion === region && failed.has(index)
        ).length;
        return failedInRegion === count;
      })
      .map(({ region }) => region);
  }

  function formatRegion(region, count) {
    const memberWord = count === 1 ? "member" : "members";
    return `Region ${region} (${count} ${memberWord})`;
  }

  function damagedIndices(state) {
    if (!state.corrupted) return [];
    return membersOf(state)
      .map((member, index) => (member.kind === "data" || member.kind === "readonly" ? index : -1))
      .filter((index) => index >= 0);
  }

  function upgradeSteps(members, primaryIndex = 0) {
    const count = members.length;
    const zones = assignZones(count);
    const secondaries = members.map((_, index) => index).filter((index) => index !== primaryIndex);
    const steps = [];
    let versions = Array(count).fill(UPGRADE.from);
    let fcv = UPGRADE.from;
    let primary = primaryIndex;

    const push = (title, detail, down) => {
      steps.push(
        Object.freeze({
          title,
          detail,
          versions: Object.freeze([...versions]),
          fcv,
          down: Object.freeze([...down]),
          primaryIndex: primary,
        })
      );
    };

    push(
      "Start",
      `All ${count} binaries run ${UPGRADE.from} and FCV is ${UPGRADE.from}. The primary accepts writes.`,
      []
    );

    secondaries.forEach((index) => {
      push(
        `Restart the secondary in Zone ${zones[index]} on ${UPGRADE.to}`,
        `The secondary stops and its binary is swapped to ${UPGRADE.to}. ${count - 1} of ${count} voting members remain, majority ${majority(count)}. The primary keeps accepting writes.`,
        [index]
      );
      versions = versions.map((version, i) => (i === index ? UPGRADE.to : version));
      push(
        `Zone ${zones[index]} rejoins on ${UPGRADE.to}`,
        `It replays the oplog it missed and catches up. ${count} of ${count} voting members up. Mixed ${UPGRADE.from} and ${UPGRADE.to} members are supported for the length of the roll.`,
        []
      );
    });

    const oldPrimary = primary;
    primary = secondaries[0];
    push(
      "Step down the primary",
      `rs.stepDown() on the ${UPGRADE.from} primary in Zone ${zones[oldPrimary]}. The ${UPGRADE.to} secondary in Zone ${zones[primary]} wins the election in seconds. Retryable writes resend the one write that was in flight. No acknowledged write is lost.`,
      []
    );
    push(
      `Restart the old primary on ${UPGRADE.to}`,
      `Last binary swap. ${count - 1} of ${count} voting members remain and the new primary keeps accepting writes.`,
      [oldPrimary]
    );
    versions = versions.map((version, i) => (i === oldPrimary ? UPGRADE.to : version));
    push(
      `All binaries on ${UPGRADE.to}, FCV still ${UPGRADE.from}`,
      `Every member runs ${UPGRADE.to}, but the cluster still writes ${UPGRADE.from} on-disk formats. This is the burn-in window. If anything is wrong, the documented downgrade rolls binaries back to ${UPGRADE.from} with no restore.`,
      []
    );
    fcv = UPGRADE.to;
    push(
      `setFeatureCompatibilityVersion ${UPGRADE.to}`,
      `One cluster-wide flag, run on the primary with confirm: true. New persistent formats and features turn on. Going back to ${UPGRADE.from} now means lowering FCV and removing every persisted ${UPGRADE.to}-only feature first, so flip FCV only after the application has been validated on ${UPGRADE.to}.`,
      []
    );

    return Object.freeze(steps);
  }

  function versionSummary(versions) {
    const counts = new Map();
    versions.forEach((version) => counts.set(version, (counts.get(version) ?? 0) + 1));
    return [...counts.entries()].map(([version, count]) => `${version} x${count}`).join(", ");
  }

  function profile(state, members) {
    const layout = state.layout || "data";
    if (layout === "upgrade") {
      return {
        objective: "Zero write-outage maintenance. Binary upgrade and patching roll one member at a time.",
        rpoRto:
          "RPO 0. Secondary restarts cost no writes. The primary step-down costs one election, typically seconds, and retryable writes hide it from users.",
        actor:
          "An operator runs the roll, or Atlas automates it. The application needs retryable writes and a driver that follows elections.",
      };
    }
    if (layout === "bad-write") {
      return {
        objective:
          "Recovery from a logical disaster that replication has already copied to every voting member.",
        rpoRto: `Delayed member: RPO is up to its delay (${DELAY_LABEL} here), and only if someone stops it before the bad write replays there. RTO is copying the damaged data back from it. Point-in-time restore: RPO is the oplog granularity inside the backup window, RTO is the restore itself.`,
        actor: "A person declares the disaster and runs the recovery. Election is not in the path.",
      };
    }
    if (layout === "read-node") {
      return {
        objective: "Local reads in a second region. Not failover.",
        rpoRto:
          "A regional read node changes nothing about RPO or RTO. Losing the voting region stops writes until it returns or a restore completes.",
        actor: "The replica set for a single member loss. A person for the voting region.",
      };
    }
    if (members.some((member) => member.kind === "arbiter")) {
      return {
        objective: "Election survives either data region. Majority durability does not.",
        rpoRto:
          "RPO about 0 only while both data members are up. After a data region loss, new writes exist on one copy and w:majority stalls. RTO is an election, then a stuck commit point until the data member returns.",
        actor:
          "The replica set elects. An operator must restore the data member or reconfigure votes to clear the stall.",
      };
    }
    if (state.regionMode === "single") {
      return {
        objective: "Availability inside one region. One zone can fail.",
        rpoRto: `RPO about 0 for a majority-acknowledged write. ${ELECTION_RTO} A regional outage has no automatic path.`,
        actor: "The replica set elects. The application retries with retryable writes.",
      };
    }
    const regions = votingRegions(members);
    const survivable = regionsThatKeepMajority(regions);
    if (survivable.length === regionHeadcount(regions).length) {
      return {
        objective: "Availability across any single region loss, including majority writes.",
        rpoRto: `RPO about 0 for a majority-acknowledged write. ${ELECTION_RTO}`,
        actor: "The replica set. No human in the path.",
      };
    }
    return {
      objective: "Availability when the smaller region fails. The majority region is a single point of failure for writes.",
      rpoRto:
        "Smaller region lost: RPO about 0, RTO an election. Majority region lost: no automatic path. RPO and RTO are those of a backup restore, or of a forced reconfiguration that accepts possible data loss.",
      actor: "The replica set for the smaller region. A person for the majority region.",
    };
  }

  function psaInfra(members, failed, health) {
    const { phase, votingUp, votingTotal, votesNeeded, failedCount, dataVotersUp } = health;
    const regions = members.map((member) => member.region);
    if (phase === "offline") {
      return "Every member is unreachable. Restore a majority of voting members before elections can run.";
    }

    const down = fullyDownRegions(regions, failed);
    const witnessDown = down.some((region) => !regionHasData(members, region));
    const dataDown = down.filter((region) => regionHasData(members, region));

    if (phase === "majority-stalled") {
      const site = dataDown.length ? `${siteName(dataDown[0], members)} is down. ` : "";
      return `${site}Election quorum remains: ${votingUp} of ${votingTotal} voting members, majority ${votesNeeded}. Majority writes need ${votesNeeded} data-bearing voters. Only ${dataVotersUp} is up, so w:majority stalls and the primary keeps the uncommitted cache.`;
    }

    if (phase === "writable" && witnessDown && dataDown.length === 0) {
      return "The witness arbiter is down. Both data-bearing members remain, so elections and majority writes continue.";
    }

    if (phase === "no-primary" && dataVotersUp === 0) {
      return "No data-bearing member is up. The arbiter cannot become primary and cannot serve data.";
    }

    if (phase === "no-primary") {
      return `${votingUp} of ${votingTotal} voting members remain, short of majority ${votesNeeded}.`;
    }

    if (failedCount === 0) {
      return "Fail either data region. The remaining data member and the arbiter still hold an election majority. Majority writes then stall, because the arbiter stores no data.";
    }

    return `${failedCount} member${failedCount === 1 ? "" : "s"} failed. ${votingUp} of ${votingTotal} voting members remain.`;
  }

  function readNodeInfra(members, failed, health) {
    const { phase, votingUp, votingTotal, votesNeeded, failedCount } = health;
    const readIndex = members.findIndex((member) => member.kind === "readonly");
    const readRegion = members[readIndex].region;
    const readDown = failed.has(readIndex);

    if (phase === "offline") {
      return "Every member is unreachable.";
    }
    if (phase === "no-primary") {
      return `${votingUp} of ${votingTotal} voting members remain, short of majority ${votesNeeded}. The read node in Region ${readRegion} has no vote and priority 0, so it cannot become primary. It can serve stale reads only to clients that ask for secondary reads.`;
    }
    if (readDown && failedCount === 1) {
      return `The read node is down. ${votingUp} of ${votingTotal} voting members remain. Nothing about writes changes; local reads in Region ${readRegion} fall back to the voting region.`;
    }
    if (failedCount === 0) {
      return `Fail Region 1. The read node in Region ${readRegion} does not vote and cannot be elected, so writes stop. Fail Region ${readRegion} and nothing about writes changes.`;
    }
    return `${failedCount} member${failedCount === 1 ? "" : "s"} failed. ${votingUp} of ${votingTotal} voting members remain, so a primary can still be elected.`;
  }

  function infraLine(state, failed, health, members) {
    if (state.upgrade && state.upgrade.steps) {
      const step = state.upgrade.steps[state.upgrade.index];
      if (step) return step.detail;
    }
    if (members.some((member) => member.kind === "arbiter")) {
      return psaInfra(members, failed, health);
    }
    if (members.some((member) => member.kind === "readonly")) {
      return readNodeInfra(members, failed, health);
    }
    const { phase, votingUp, votingTotal, votesNeeded, failedCount } = health;
    if (phase === "offline") {
      return "Every member is unreachable. Restore a majority of voting members before elections can run.";
    }

    if (phase === "corrupted") {
      const delayed = members.find((member) => member.kind === "delayed");
      const delayedText = delayed
        ? ` The delayed member in Region ${delayed.region} is ${DELAY_LABEL} behind and still holds the earlier data.`
        : "";
      return `A bad write reached the primary and replicated to every voting member in seconds. Quorum is intact, so no election will undo it.${delayedText} The backup outside the set holds point-in-time copies.`;
    }

    const nodeRegions = members.map((member) => member.region);
    const down = state.regionMode === "multi" ? fullyDownRegions(nodeRegions, failed) : [];
    if (down.length === 1) {
      const region = down[0];
      const lost = nodeRegions.filter((memberRegion) => memberRegion === region).length;
      if (phase === "writable") {
        return `Region ${region} is down (${lost} members). ${votingUp} of ${votingTotal} voting members remain, which is enough to elect a primary.`;
      }
      return `Region ${region} is down (${lost} members). ${votingUp} of ${votingTotal} voting members remain, short of majority ${votesNeeded}. Writes stay rejected until a majority is back.`;
    }

    if (failedCount > 0) {
      const memberWord = failedCount === 1 ? "member" : "members";
      if (phase === "writable") {
        return `${failedCount} ${memberWord} failed. ${votingUp} of ${votingTotal} voting members remain, so a primary can still be elected.`;
      }
      return `${failedCount} ${memberWord} failed. ${votingUp} of ${votingTotal} voting members remain, short of majority ${votesNeeded}.`;
    }

    if ((state.layout || "data") === "bad-write") {
      return `Same quorum as Survive a region, plus a delayed non-voting member (${DELAY_LABEL} behind) and a backup outside the set. Click Corrupt data to replicate a bad write everywhere.`;
    }

    if (state.regionMode === "single") {
      return "Each member sits in its own availability zone. Fail one node. A majority remains and writes continue.";
    }

    const regions = votingRegions(members);
    const headcount = regionHeadcount(regions);
    const survivable = regionsThatKeepMajority(regions);
    if (survivable.length === headcount.length) {
      return "Fail any one region. A majority of voting members remains, and the primary is placed in the lowest-numbered healthy region.";
    }

    const fatalLabel = headcount
      .filter(({ region }) => !survivable.includes(region))
      .map(({ region }) => `Region ${region}`)
      .join(" or ");
    const okLabel = survivable.map((region) => `Region ${region}`).join(" or ");
    return `Fail ${fatalLabel} and writes stop. Fail ${okLabel} and writes continue on the remaining majority.`;
  }

  function architectLine(state, members) {
    const layout = state.layout || "data";
    if (layout === "upgrade") {
      return "Binary version and FCV are two separate switches. The binary swap is per member and rolls through the set, secondaries first, primary last after a step-down. FCV is one cluster-wide flag that enables new on-disk formats. It is the point of no easy return, so flip it last, after validation. The same roll is how patching and instance resizing stay invisible to the application.";
    }
    if (layout === "bad-write") {
      return "A healthy primary can still be a disaster. Quorum protects against lost nodes, not against a dropped collection, a bad deploy, or ransomware. Recovery is a copy that did not receive the event: the delayed member for a fast operator fix inside its delay, point-in-time restore for anything older. Cluster-to-cluster sync for a second cluster also copies the bad write, so PITR stays in the design.";
    }
    if (layout === "read-node") {
      return "A non-voting member in another region gives local reads, not failover. It carries no vote and priority 0, so it never becomes primary. A region that holds every vote is still a single point of failure for writes. To survive that region, votes have to live outside it.";
    }
    if (members.some((member) => member.kind === "arbiter")) {
      return "The arbiter is a witness in its own site, so losing either data region still leaves an election majority. Placing that arbiter inside one of the two regions makes the region that holds it fatal. The arbiter stores no data: with one data-bearing member down, w:majority cannot complete and cache pressure builds. The implicit default write concern here is w:1, so an application that does not ask for w:majority keeps getting acknowledgments while the commit point stalls. A data-bearing member in the witness site keeps majority writes available after a region loss.";
    }

    if (state.regionMode === "single") {
      return "Availability-zone coverage inside one region. A regional outage stops writes. A write acknowledged by a majority of voting members survives the election. A write acknowledged only by the primary can roll back.";
    }

    const regions = votingRegions(members);
    const headcount = regionHeadcount(regions);
    const survivable = regionsThatKeepMajority(regions);
    if (survivable.length === headcount.length) {
      return "Any single region can fail and writes continue. A majority-acknowledged write is durable across the election. Commit latency is the round trip to the nearest members that complete a majority. The cost is cross-region replication.";
    }

    const fatalText = headcount
      .filter(({ region }) => !survivable.includes(region))
      .map(({ region, count }) => formatRegion(region, count))
      .join(" or ");
    const surviveText = survivable.map((region) => `Region ${region}`).join(" or ");
    return `Writes continue when ${surviveText} is lost. Losing ${fatalText} leaves fewer voting members than a majority, so writes stop until that region returns.`;
  }

  function brief(state) {
    const failed = toFailedSet(state.failedIndices);
    const members = membersOf(state);
    const failedCount = failed.size;
    const votingTotal = members.filter(isVoting).length;
    const votingUp = members.filter((member, index) => isVoting(member) && !failed.has(index)).length;
    const votesNeeded = majority(votingTotal);
    const hasArbiter = members.some((member) => member.kind === "arbiter");
    const nonVoting = members.length - votingTotal;
    const dataVotersUp = members.filter(
      (member, index) => member.kind === "data" && !failed.has(index)
    ).length;

    let phase = "writable";
    if (failedCount === members.length) phase = "offline";
    else if (votingUp < votesNeeded || dataVotersUp === 0) phase = "no-primary";
    else if (hasArbiter && dataVotersUp < votesNeeded) phase = "majority-stalled";
    else if (state.corrupted) phase = "corrupted";

    const health = { phase, votingUp, votingTotal, votesNeeded, failedCount, dataVotersUp };

    const quorumParts = [`${votingUp} of ${votingTotal} voting members up. Majority is ${votesNeeded}.`];
    if (hasArbiter) quorumParts.push(`Data-bearing voters up: ${dataVotersUp}.`);
    if (nonVoting > 0) {
      quorumParts.push(
        `${nonVoting} non-voting member${nonVoting === 1 ? "" : "s"} do${nonVoting === 1 ? "es" : ""} not count.`
      );
    }
    const step = state.upgrade && state.upgrade.steps ? state.upgrade.steps[state.upgrade.index] : null;
    if (step) {
      quorumParts.push(`Binaries: ${versionSummary(step.versions)}. FCV ${step.fcv}.`);
    }

    const statusLabel = step
      ? `${STATUS_LABEL[phase]}. Upgrade step ${state.upgrade.index + 1} of ${state.upgrade.steps.length}: ${step.title}`
      : STATUS_LABEL[phase];

    return {
      phase,
      statusLabel,
      quorum: quorumParts.join(" "),
      writes: WRITES[phase],
      reads: READS[phase],
      infra: infraLine(state, failed, health, members),
      architect: architectLine(state, members),
      ...profile(state, members),
    };
  }

  return {
    SCENARIOS,
    UPGRADE,
    DELAY_LABEL,
    majority,
    assignZones,
    assignRegions,
    assignMembers,
    manualNodeCount,
    isVoting,
    holdsData,
    isElectable,
    regionHeadcount,
    regionsThatKeepMajority,
    matchingScenario,
    damagedIndices,
    upgradeSteps,
    brief,
  };
});
