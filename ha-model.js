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
      "w:1 writes can succeed on the primary. w:majority writes cannot succeed while fewer members than a majority can acknowledge them.",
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
  const ELECTION_RTO = "Primary loss requires an election. Application RTO also depends on discovery and request deadlines.";
  const OPLOG = Object.freeze({ sizeGB: 50, churnGBPerHour: 2, initialSyncHours: 8 });
  const LAG_BRANCHES = Object.freeze([
    Object.freeze({ id: "short", label: "Short outage (6 h)", name: "Short outage", outageHours: 6 }),
    Object.freeze({ id: "long", label: "Long outage (30 h)", name: "Long outage", outageHours: 30 }),
    Object.freeze({
      id: "bulk",
      label: "Bulk load during resync",
      name: "Bulk load",
      outageHours: 30,
      bulkChurnGBPerHour: 10,
      resizedGB: 100,
    }),
  ]);
  const NON_ACK_STATES = Object.freeze(["RECOVERING", "STARTUP2"]);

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
    Object.freeze({
      id: "lag",
      label: "Replication lag",
      totalNodes: 3,
      regionMode: "single",
      regionCount: 2,
      layout: "lag",
    }),
  ]);

  const isVoting = (member) => member.kind === "data" || member.kind === "arbiter";
  const holdsData = (member) => member.kind !== "arbiter";
  const isElectable = (member) => member.kind === "data";
  const replaceAt = (items, index, value) => items.map((item, i) => (i === index ? value : item));

  const ZONE_TRIO = Object.freeze([
    { region: 1, kind: "data" },
    { region: 1, kind: "data" },
    { region: 1, kind: "data" },
  ]);
  const STORY_MEMBERS = Object.freeze({
    psa: [
      { region: 1, kind: "data" },
      { region: 2, kind: "data" },
      { region: 3, kind: "arbiter" },
    ],
    "read-node": [
      { region: 1, kind: "data" },
      { region: 1, kind: "data" },
      { region: 1, kind: "data" },
      { region: 2, kind: "readonly" },
    ],
    "bad-write": [
      { region: 1, kind: "data" },
      { region: 1, kind: "data" },
      { region: 2, kind: "data" },
      { region: 2, kind: "data" },
      { region: 3, kind: "data" },
      { region: 3, kind: "delayed" },
    ],
    upgrade: ZONE_TRIO,
    lag: ZONE_TRIO,
  });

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
    const story = STORY_MEMBERS[layout];
    if (story) return story.map((member) => ({ ...member }));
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

    const push = (title, detail, why, down) => {
      steps.push(
        Object.freeze({
          title,
          detail,
          why,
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
      "Every step that follows keeps a majority up, so the application never loses the ability to write.",
      []
    );

    secondaries.forEach((index) => {
      push(
        `Restart the secondary in Zone ${zones[index]} on ${UPGRADE.to}`,
        `The secondary stops and its binary is swapped to ${UPGRADE.to}. ${count - 1} of ${count} voting members remain, majority ${majority(count)}. The primary keeps accepting writes.`,
        "Only one member is ever down at a time, so the vote math never changes for the application.",
        [index]
      );
      versions = replaceAt(versions, index, UPGRADE.to);
      push(
        `Zone ${zones[index]} rejoins on ${UPGRADE.to}`,
        `It replays the oplog it missed and catches up. ${count} of ${count} voting members up. Mixed ${UPGRADE.from} and ${UPGRADE.to} members are supported for the length of the roll.`,
        "A member that was down for a few minutes catches up from the oplog on its own, with no data copy.",
        []
      );
    });

    const oldPrimary = primary;
    primary = secondaries[0];
    push(
      "Step down the primary",
      `rs.stepDown() on the ${UPGRADE.from} primary in Zone ${zones[oldPrimary]}. The ${UPGRADE.to} secondary in Zone ${zones[primary]} wins the election in seconds. Retryable writes resend the one write that was in flight. No acknowledged write is lost.`,
      "The step-down can interrupt writes. Test whether eligible retries fit the application deadline.",
      []
    );
    push(
      `Restart the old primary on ${UPGRADE.to}`,
      `Last binary swap. ${count - 1} of ${count} voting members remain and the new primary keeps accepting writes.`,
      "Upgrading the primary last means the set only ever elects a member that already runs the new version.",
      [oldPrimary]
    );
    versions = replaceAt(versions, oldPrimary, UPGRADE.to);
    push(
      `All binaries on ${UPGRADE.to}, FCV still ${UPGRADE.from}`,
      `Every member runs ${UPGRADE.to}, but the cluster still writes ${UPGRADE.from} on-disk formats. This is the burn-in window. If anything is wrong, the documented downgrade rolls binaries back to ${UPGRADE.from} with no restore.`,
      "This is the safe point to test the application, because going back is still only a binary swap.",
      []
    );
    fcv = UPGRADE.to;
    push(
      `setFeatureCompatibilityVersion ${UPGRADE.to}`,
      `One cluster-wide flag, run on the primary with confirm: true. New persistent formats and features turn on. Going back to ${UPGRADE.from} now means lowering FCV and removing every persisted ${UPGRADE.to}-only feature first, so flip FCV only after the application has been validated on ${UPGRADE.to}.`,
      "This is the one switch that is hard to undo, so it goes last, after the application is validated.",
      []
    );

    return Object.freeze(steps);
  }

  function versionSummary(versions) {
    const counts = new Map();
    versions.forEach((version) => counts.set(version, (counts.get(version) ?? 0) + 1));
    return [...counts.entries()].map(([version, count]) => `${version} x${count}`).join(", ");
  }

  const oplogWindowHours = ({ sizeGB, churnGBPerHour }) => sizeGB / churnGBPerHour;
  const headroomHours = (windowHours, usedHours) => Math.max(0, windowHours - usedHours);
  const canCatchUp = (windowHours, lagHours) => lagHours < windowHours;
  const initialSyncFits = (windowHours, initialSyncHours) => initialSyncHours < windowHours;
  const formatHours = (hours) => `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;

  function lagBranch(branchId) {
    return LAG_BRANCHES.find((branch) => branch.id === branchId) ?? LAG_BRANCHES[0];
  }

  function lagSteps(members, branchId = LAG_BRANCHES[0].id, oplog = OPLOG) {
    const branch = lagBranch(branchId);
    const count = members.length;
    const zones = assignZones(count);
    const zone = (index) => `Zone ${zones[index]}`;
    const fmt = formatHours;
    const primary = 0;
    const partner = 1;
    const lagging = count - 1;
    const syncHours = oplog.initialSyncHours;
    const outage = branch.outageHours;
    const steps = [];
    let sizeGB = oplog.sizeGB;
    let churn = oplog.churnGBPerHour;
    let states = members.map((_, index) => (index === primary ? "PRIMARY" : "SECONDARY"));
    let lag = Array(count).fill(0);
    let syncPhases = Array(count).fill(null);
    let down = [];
    let attempt = 0;
    let syncElapsed = null;

    const windowNow = () => oplogWindowHours({ sizeGB, churnGBPerHour: churn });
    const setLagging = (state, lagHours, syncPhase = null) => {
      states = replaceAt(states, lagging, state);
      lag = replaceAt(lag, lagging, lagHours);
      syncPhases = replaceAt(syncPhases, lagging, syncPhase);
    };
    const setPartner = (state) => {
      states = replaceAt(states, partner, state);
      down = state === "DOWN" ? [partner] : [];
    };

    const push = (title, detail, why) => {
      const windowHours = windowNow();
      const syncing = syncElapsed !== null;
      const usedHours = syncing ? syncElapsed : lag[lagging];
      steps.push(
        Object.freeze({
          title,
          detail,
          why,
          down: Object.freeze([...down]),
          states: Object.freeze([...states]),
          lagHours: Object.freeze([...lag]),
          syncPhases: Object.freeze([...syncPhases]),
          attempt,
          primaryIndex: primary,
          laggingIndex: lagging,
          oplog: Object.freeze({ sizeGB, churnGBPerHour: churn, windowHours }),
          gauge: Object.freeze({
            label: syncing ? `${zone(lagging)} initial sync` : `${zone(lagging)} lag`,
            windowHours,
            usedHours,
            needHours: syncing ? syncHours : null,
            headroomHours: headroomHours(windowHours, usedHours),
            fits: syncing ? initialSyncFits(windowHours, syncHours) : canCatchUp(windowHours, usedHours),
          }),
        })
      );
    };

    const start = () =>
      push(
        "Start",
        `All ${count} members are caught up. The oplog is ${sizeGB} GB and the workload writes ${churn} GB of oplog per hour, so the oplog window is ${fmt(windowNow())}. A secondary can be away that long and still catch up by replaying the oplog.`,
        "The oplog window is the time budget a secondary has to come back and catch up on its own."
      );

    const laggingGoesDown = () => {
      down = [lagging];
      setLagging("DOWN", 0);
      push(
        `${zone(lagging)} goes down`,
        `The secondary in ${zone(lagging)} stops replicating. The primary and ${zone(partner)} are still ${count - 1} of ${count}, so w:majority writes keep committing. ${zone(lagging)} falls further behind every hour, and its headroom is the oplog window minus that lag.`,
        "Losing one of three members costs no writes, but the clock on the oplog window starts now."
      );
    };

    const startResync = () => {
      attempt += 1;
      syncElapsed = 0;
      setLagging("STARTUP2", null, "cloningData");
      push(
        `Resync ${zone(lagging)} with an initial sync`,
        `The operator stops ${zone(lagging)}, empties its dbPath, and restarts it. It enters STARTUP2 and runs a logical initial sync from the primary, the default source for a voting member. It clones every collection, builds indexes as it copies, and buffers new oplog entries in its local database. That takes about ${fmt(syncHours)} at this data size and adds read load on the primary. File copy based initial sync (Enterprise) can be faster. On Atlas, an initial sync can restore a cloud provider snapshot of the source instead.`,
        "A resync copies the whole data set, so it takes hours and adds load on the primary the whole time."
      );
    };

    const applyBuffered = (title, detail, why) => {
      syncElapsed = syncHours - 1;
      setLagging("STARTUP2", null, "applyingOplog");
      push(title, detail, why);
    };

    const finishResync = (detail, why) => {
      syncElapsed = null;
      setLagging("SECONDARY", 0);
      push(`${zone(lagging)} is a secondary again`, detail, why);
    };

    if (branch.id === "short") {
      start();
      laggingGoesDown();
      setLagging("DOWN", outage);
      push(
        `${fmt(outage)} later, ${zone(lagging)} is still down`,
        `${zone(lagging)} is ${fmt(outage)} behind with ${fmt(headroomHours(windowNow(), outage))} of headroom. Its last applied entry is still in the primary's oplog, so it can still catch up. rs.printSecondaryReplicationInfo() on the primary shows the lag. On Atlas, the recommended high-priority Replication Lag alert is over 1 h.`,
        "Headroom is the number to watch: while it is above zero, nobody needs to do anything."
      );
      down = [];
      setLagging("SECONDARY", outage);
      push(
        `${zone(lagging)} returns and replays the oplog`,
        `${zone(lagging)} rejoins as SECONDARY and fetches the ${fmt(outage)} of oplog it missed from its sync source. Its reads are ${fmt(outage)} stale until the replay finishes. No operator is involved.`,
        "Inside the window, recovery is automatic: the member simply reads what it missed."
      );
      setLagging("SECONDARY", 0);
      push(
        `${zone(lagging)} is caught up`,
        `${zone(lagging)} has applied every entry it missed, and ${count} of ${count} members acknowledge writes again. Inside the window, recovery took no human action: the oplog did the work.`,
        `A big enough oplog turns a ${fmt(outage)} outage into a non-event.`
      );
      return Object.freeze(steps);
    }

    if (branch.id === "long") {
      const windowHours = windowNow();
      const partnerDownAt = syncHours / 2;
      start();
      laggingGoesDown();
      setLagging("DOWN", windowHours);
      push(
        `${fmt(windowHours)} later, headroom reaches 0`,
        `${zone(lagging)} has been down for the whole ${fmt(windowHours)} window. The primary now truncates entries ${zone(lagging)} never applied. The commit point keeps moving on the primary and ${zone(partner)}, so the oplog does not grow past its size to save ${zone(lagging)}. On Atlas, this is Replication Headroom reaching 0, which means a full resync.`,
        "This is the moment a routine outage becomes a rebuild, and the oplog size decided it, not the outage."
      );
      down = [];
      setLagging("RECOVERING", outage);
      push(
        `${zone(lagging)} returns too stale`,
        `${zone(lagging)} comes back ${fmt(outage)} behind, ${fmt(outage - windowHours)} past the window. Its sync source no longer holds the entries it needs, so it enters RECOVERING and needs manual intervention. It still votes, so quorum reads ${count} of ${count}, but it serves no reads and acknowledges no writes. w:majority now rests on ${zone(partner)} alone.`,
        "Quorum still looks healthy, but the set has quietly lost one usable copy of the data."
      );
      startResync();
      syncElapsed = partnerDownAt;
      setPartner("DOWN");
      push(
        `${zone(partner)} fails during the resync`,
        `${fmt(partnerDownAt)} into the resync, ${zone(partner)} goes down. ${zone(lagging)} still votes during its initial sync, so the primary sees ${count - 1} of ${count} voting members and stays primary. Only the primary can acknowledge writes, so w:majority stalls and w:1 writes exist on one copy. This is the risk of running a copy short.`,
        "While one copy is rebuilding, a second failure stops majority writes even though a primary is still up."
      );
      syncElapsed = partnerDownAt + 1;
      setPartner("SECONDARY");
      push(
        `${zone(partner)} returns`,
        `${zone(partner)} was down for 1 h, well inside the window, so it replays the oplog and catches up on its own. w:majority writes commit again. ${zone(lagging)}'s initial sync never stopped, because its source is the primary.`,
        "A short outage inside the window heals itself, even in the middle of a resync."
      );
      applyBuffered(
        `${zone(lagging)} applies the buffered oplog`,
        `Cloning is done. ${zone(lagging)} applies the oplog entries it buffered during the copy and checks them against the source for gaps. The ${fmt(syncHours)} sync fits inside the ${fmt(windowHours)} window, so there is no gap.`,
        "The resync depends on the oplog window too: the window has to cover the whole copy."
      );
      finishResync(
        `The initial sync completes after ${fmt(syncHours)} and ${zone(lagging)} becomes SECONDARY. ${count} of ${count} members acknowledge writes again. The outage cost a full copy of the data over the network and ${fmt(syncHours)} with a thinner durability margin. An oplog over ${outage * churn} GB, a window longer than the ${fmt(outage)} outage, would have made this a replay.`,
        "Sizing the oplog for the longest outage you plan for would have avoided this resync entirely."
      );
      return Object.freeze(steps);
    }

    const calmWindow = windowNow();
    const bulkWindow = oplogWindowHours({ sizeGB, churnGBPerHour: branch.bulkChurnGBPerHour });
    const resizedWindow = oplogWindowHours({ sizeGB: branch.resizedGB, churnGBPerHour: branch.bulkChurnGBPerHour });
    setLagging("RECOVERING", outage);
    push(
      "Start",
      `${zone(lagging)} was down ${fmt(outage)}, past the ${fmt(calmWindow)} oplog window, and is RECOVERING. The oplog is ${sizeGB} GB at ${churn} GB/h. An initial sync takes about ${fmt(syncHours)} at this data size, so the window covers it with room to spare.`,
      "This member already needs a full resync. The question now is whether that resync can finish."
    );
    startResync();
    syncElapsed = 2;
    churn = branch.bulkChurnGBPerHour;
    push(
      "A bulk load starts on the primary",
      `${fmt(syncElapsed)} into the sync, the application starts a bulk load. Oplog churn jumps from ${oplog.churnGBPerHour} to ${churn} GB/h, so the same ${sizeGB} GB oplog now holds ${fmt(bulkWindow)}, shorter than the ${fmt(syncHours)} sync. On Atlas, the Oplog GB / Hour chart shows the jump, and a window under 24 h trips the recommended low-priority Oplog Window alert.`,
      "The window is set by how fast you write, so a heavy job shrinks it while it runs."
    );
    attempt += 1;
    syncElapsed = 0;
    setLagging("STARTUP2", null, "cloningData");
    push(
      `Attempt ${attempt - 1} finds a gap and restarts`,
      `The oplog window has to cover the whole initial sync. At ${churn} GB/h it covers ${fmt(bulkWindow)} of the ${fmt(syncHours)}, so entries roll off the source before ${zone(lagging)} fetches them. ${zone(lagging)} finds the gap when it checks continuity against the source and restarts the initial sync from the beginning. With these numbers every attempt fails the same way, and after 10 restarts the initial sync returns a fatal error.`,
      "If the window is shorter than the resync, the resync can never finish, no matter how often it retries."
    );
    sizeGB = branch.resizedGB;
    syncElapsed = 1;
    push(
      "Grow the oplog on the source",
      `The operator runs replSetResizeOplog (size: ${sizeGB * 1024} MB) on the primary and on ${zone(partner)}. ${sizeGB} GB holds ${fmt(resizedWindow)} at ${churn} GB/h, so every entry this attempt needs stays in the oplog. Setting minRetentionHours does the same by time. Either may need more disk first, and pausing the bulk load until the sync finishes also works. On Atlas, raise the oplog size in the cluster configuration.`,
      "The fix is on the source: give its oplog enough room to cover the whole resync."
    );
    applyBuffered(
      `Attempt ${attempt} applies the buffered oplog`,
      `Cloning is done. The ${fmt(syncHours)} sync fits inside the ${fmt(resizedWindow)} window, so the continuity check finds no gap.`,
      `With a ${fmt(resizedWindow)} window, the ${fmt(syncHours)} resync finally has room to finish.`
    );
    finishResync(
      `Attempt ${attempt} completes and ${zone(lagging)} becomes SECONDARY. The fix was on the source, not on ${zone(lagging)}: the window has to cover the whole initial sync at the churn of whatever runs during it.`,
      "Size the oplog for the churn of your heaviest job, not your average day."
    );
    return Object.freeze(steps);
  }

  function storyPlayback(layout, members, branchId) {
    if (layout === "upgrade") {
      return Object.freeze({ label: "Upgrade", steps: upgradeSteps(members, 0), index: 0 });
    }
    if (layout === "lag") {
      const branch = lagBranch(branchId);
      return Object.freeze({ label: branch.name, branch: branch.id, steps: lagSteps(members, branch.id), index: 0 });
    }
    return null;
  }

  function currentStep(state) {
    const playback = state.playback;
    return playback && playback.steps ? playback.steps[playback.index] ?? null : null;
  }

  function oplogSummary(step) {
    const { oplog, gauge } = step;
    const head = `Oplog ${oplog.sizeGB} GB at ${oplog.churnGBPerHour} GB/h: window ${formatHours(oplog.windowHours)}.`;
    if (gauge.needHours !== null) {
      const verdict = gauge.fits ? "" : ", longer than the window";
      return `${head} ${gauge.label} needs ${formatHours(gauge.needHours)}${verdict}. ${formatHours(gauge.usedHours)} elapsed.`;
    }
    return `${head} ${gauge.label} ${formatHours(gauge.usedHours)}, headroom ${formatHours(gauge.headroomHours)}.`;
  }

  function stepCaption(step) {
    return step.fcv ? `FCV ${step.fcv}` : `Window ${formatHours(step.oplog.windowHours)}`;
  }

  function memberBadge(step, index) {
    if (!step.states) return "";
    const state = step.states[index];
    if (state === "PRIMARY") return "";
    if (state === "RECOVERING") return "too stale to catch up";
    if (state === "STARTUP2") {
      const phase = step.syncPhases[index];
      return step.attempt > 1 ? `${phase}, attempt ${step.attempt}` : phase;
    }
    const lagHours = step.lagHours[index];
    const behind = lagHours > 0 ? `${formatHours(lagHours)} behind` : "";
    if (state === "DOWN") return behind ? `down, ${behind}` : "down";
    return behind || "caught up";
  }

  function lagReads(step) {
    const index = step.laggingIndex;
    const state = step.states[index];
    const zone = `Zone ${assignZones(step.states.length)[index]}`;
    const lagHours = step.lagHours[index];
    if (state === "RECOVERING") return `${READS.writable} ${zone} serves no reads while it is RECOVERING.`;
    if (state === "STARTUP2") return `${READS.writable} ${zone} serves no reads until its initial sync completes.`;
    if (state === "SECONDARY" && lagHours > 0) {
      return `${READS.writable} A secondary read from ${zone} returns data ${formatHours(lagHours)} old until it catches up.`;
    }
    return READS.writable;
  }

  function profile(state, members) {
    const layout = state.layout || "data";
    if (layout === "upgrade") {
      return {
        objective: "Minimize interruptions during maintenance. Binary upgrade and patching roll one member at a time.",
        rpoRto:
          "RPO 0 for majority-committed writes across a normal election. Step-down can pause writes until the driver discovers a new primary.",
        actor:
          "An operator runs the roll, or Atlas automates it. The application needs retryable writes and a driver that follows elections.",
      };
    }
    if (layout === "lag") {
      return {
        objective:
          "Keep any returning secondary inside the oplog window, so recovery is an oplog replay, not a full resync.",
        rpoRto:
          "RPO 0 for w:majority writes while a majority can acknowledge them. Inside the window, the member's RTO is replaying its backlog. Past the window, RTO is a full initial sync, sized by data volume, and the set runs one copy short the whole time.",
        actor:
          "Inside the window, nobody: the member catches up on its own. Past the window, an operator, or Atlas, runs the resync.",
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
        "Smaller region lost: majority-committed writes survive. No election is needed if the primary remains reachable. Majority region lost: no automatic path. RPO and RTO are those of a backup restore, or of a forced reconfiguration that accepts possible data loss.",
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
    const step = currentStep(state);
    if (step) return step.detail;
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
      return "Any single region can fail. A surviving primary stays in place. If it fails, the simulation elects the first eligible survivor.";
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
    if (layout === "lag") {
      return "The oplog window is oplog size divided by oplog churn, the GB of oplog written per hour. Churn sets it, not data size: multi-updates, in-place updates, and deletes that match inserts fill the oplog without growing the data. Size the window for the longest secondary outage you plan for plus a full initial sync, because a resync also has to fit inside it. The docs ask for at least 24 h, and many teams keep 72 h or a week. On Atlas, alert on Replication Oplog Window and on Replication Headroom, the window minus a secondary's lag. Headroom 0 means a full resync.";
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

  function canAcknowledge(member, down, replState) {
    return member.kind === "data" && !down && !NON_ACK_STATES.includes(replState);
  }

  function availability(state) {
    const failed = toFailedSet(state.failedIndices);
    const members = membersOf(state);
    const failedCount = failed.size;
    const votingTotal = members.filter(isVoting).length;
    const votingUp = members.filter((member, index) => isVoting(member) && !failed.has(index)).length;
    const votesNeeded = majority(votingTotal);
    const dataVotersUp = members.filter(
      (member, index) => member.kind === "data" && !failed.has(index)
    ).length;
    const step = currentStep(state);
    const replStates = step && step.states ? step.states : [];
    const ackersUp = members.filter(
      (member, index) =>
        canAcknowledge(member, failed.has(index), replStates[index])
    ).length;

    let phase = "writable";
    if (failedCount === members.length) phase = "offline";
    else if (votingUp < votesNeeded || ackersUp === 0) phase = "no-primary";
    else if (ackersUp < votesNeeded) phase = "majority-stalled";
    else if (state.corrupted) phase = "corrupted";

    return { phase, votingUp, votingTotal, votesNeeded, failedCount, dataVotersUp, ackersUp };
  }

  // Each row independently adds a failure to the current incident.
  function nextFailures(state, providers = {}) {
    if (state.playback) return [];
    const members = membersOf(state);
    const zones = assignZones(members.length);
    const groups = new Map();
    function add(label, index) {
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(index);
    }
    members.forEach((member, i) => {
      if (state.regionMode === "single") add("Zone " + zones[i], i);
      else add(member.kind === "arbiter" ? "Witness" : "Region " + member.region, i);
    });
    if (state.regionMode === "single") groups.set("Whole region", members.map((_, i) => i));
    else members.forEach((member,i) => {
      if (providers[member.region]) add(providers[member.region], i);
    });
    const failed = toFailedSet(state.failedIndices);
    return [...groups].map(([label, indices]) => {
      const lost = indices.filter(i => !failed.has(i));
      const remaining = availability({ ...state, failedIndices: new Set([...failed, ...lost]) });
      return { label, lost, ...remaining };
    });
  }

  function brief(state) {
    const health = availability(state);
    const { phase, votingUp, votingTotal, votesNeeded, dataVotersUp, ackersUp } = health;
    const failed = toFailedSet(state.failedIndices);
    const members = membersOf(state);
    const nonVoting = members.length - votingTotal;
    const hasArbiter = members.some(member => member.kind === "arbiter");
    const step = currentStep(state);
    const notAcknowledging = (step?.states || []).filter(s => NON_ACK_STATES.includes(s));

    const quorumParts = [`${votingUp} of ${votingTotal} voting members up. Majority is ${votesNeeded}.`];
    if (hasArbiter) quorumParts.push(`Data-bearing voters up: ${dataVotersUp}.`);
    if (notAcknowledging.length > 0) {
      quorumParts.push(
        `Can acknowledge w:majority: ${ackersUp}. A member in ${notAcknowledging[0]} votes but does not acknowledge writes.`
      );
    }
    if (nonVoting > 0) {
      quorumParts.push(
        `${nonVoting} non-voting member${nonVoting === 1 ? "" : "s"} do${nonVoting === 1 ? "es" : ""} not count.`
      );
    }
    if (step && step.versions) {
      quorumParts.push(`Binaries: ${versionSummary(step.versions)}. FCV ${step.fcv}.`);
    }
    if (step && step.oplog) {
      quorumParts.push(oplogSummary(step));
    }

    const stepCard = step
      ? {
          label: `${state.playback.label} step ${state.playback.index + 1} of ${state.playback.steps.length}`,
          title: step.title,
          detail: step.detail,
          why: step.why,
        }
      : null;

    return {
      phase,
      statusLabel: STATUS_LABEL[phase],
      step: stepCard,
      quorum: quorumParts.join(" "),
      writes: WRITES[phase],
      reads: phase === "writable" && step && step.states ? lagReads(step) : READS[phase],
      infra: infraLine(state, failed, health, members),
      architect: architectLine(state, members),
      ...profile(state, members),
    };
  }

  return {
    canAcknowledge,
    availability,
    nextFailures,
    SCENARIOS,
    UPGRADE,
    DELAY_LABEL,
    OPLOG,
    LAG_BRANCHES,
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
    oplogWindowHours,
    headroomHours,
    canCatchUp,
    initialSyncFits,
    lagSteps,
    storyPlayback,
    oplogSummary,
    stepCaption,
    memberBadge,
    brief,
  };
});
