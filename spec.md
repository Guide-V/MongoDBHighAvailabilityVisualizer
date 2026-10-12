# Spec

## Decision: story panel as the first customer-facing slice

The visualizer already showed replica-set failover. In a customer room that was not enough. Infrastructure teams need the voting math at the moment of the click. Enterprise architects need the design consequence: availability-zone coverage, a two-region layout that cannot fail over, or a three-region layout that can.

This slice adds three stories and a live panel. The panel is driven by pure functions in `ha-model.js` so the same quorum rule feeds the picture and the words.

### What the panel claims

- Majority is `floor(voting members / 2) + 1`.
- Writes require a primary, and a primary requires that majority.
- When the majority is lost, the status is "No primary. Writes rejected." Secondary reads are possible only with a secondary read preference, and they can be stale.
- A majority-acknowledged write survives an election. A write acknowledged only by the primary can roll back.
- On the built-in two-region layouts, only the smaller region can be lost without stopping writes.
- On the built-in three-region layouts, any one region can be lost and writes continue. Commit latency is the round trip to the nearest members that complete a majority.

### What this slice deliberately leaves out

Sharding, analytics nodes, search nodes, customer region names, and a latency or cost model. Those are later stories. The first meeting only has to make the failure-domain choice obvious.

## Decision: PSA is a witness, and election quorum is not majority durability

Customers propose an arbiter so a two-region design can still elect. That holds only when the arbiter is in its own site. One data-bearing member in Region 1, one in Region 2, and the arbiter in a witness site: losing either data region leaves 2 of 3 votes, so a primary can be elected.

MongoDB still will not acknowledge `w: majority` from an arbiter. With one data-bearing voter down, majority writes stall, the commit point lags, and the primary retains an uncommitted cache. That behavior is documented in [Mitigate Performance Issues in Self-Managed PSA Replica Sets](https://www.mongodb.com/docs/manual/tutorial/mitigate-psa-performance-issues/) and [Replica Set Arbiter](https://www.mongodb.com/docs/manual/core/replica-set-arbiter/).

Placing the arbiter inside one of the two regions moves the fatal region onto whichever site holds two of the three votes. The story says that in the architect line instead of offering that layout as a button.

A data-bearing member in the third site is the layout that keeps majority writes available. That remains the "Survive a region" story.

## Decision: a disaster story next to the failover stories

The four failover stories answer one question: can a majority still elect a primary? A customer who calls that "DR" has not yet seen the disaster that quorum cannot fix. The **Bad write** story keeps the Survive a region layout, adds a delayed non-voting member and a backup outside the set, and lets the presenter corrupt the data. The status stays "Primary accepting writes" and every voting copy is marked damaged. The sentence for the room is that a healthy primary can still be a disaster.

The delayed member and the backup are drawn as recovery copies, not as votes. A voting delayed member would change the majority count without giving the set another electable node. The delay is labelled (1 h) because RPO on that path is literally the delay.

## Decision: the panel compares stories, not just states

Every story now carries **Objective**, **RPO / RTO**, and **Who acts**. These are design properties of the topology, so they do not change when a node is clicked. Reading them down the page is the enterprise-architect view: seconds and RPO 0 for infrastructure failures with votes outside the failure domain, a restore for the two-region majority region, a person for the logical disaster. Infrastructure keeps the live Quorum and Infra lines.

## Decision: a read node is drawn, so it stops being mistaken for failover

Customers put "a node in the other region for local reads" on a diagram and count it as high availability. The **Remote read node** story shows that member with no vote and priority 0. Losing the voting region still rejects writes, and the read node is never elected. Zone labels were added to the single-region layouts for the same reason: the picture should say what the Infra line says.

## Decision: rolling upgrade is availability too

Patching and version upgrades are the most frequent planned loss of a voter, and they are the first thing an infrastructure team will ask about after failover. The **Rolling upgrade** story is a pure step list from `upgradeSteps()`: secondaries restart and rejoin one at a time, the primary steps down to an already-upgraded secondary, the old primary restarts, and `setFeatureCompatibilityVersion` flips last.

Two rules are enforced by the model and its tests. At most one member is down in any step, so quorum is never lost and every step is writable. FCV changes only after every binary is on the new version, because binary and FCV are separate switches: binaries can be swapped back during the validation window, while FCV is a cluster-wide flag that enables new on-disk formats and closes that door. Node clicks are disabled while the story owns the state, so the animation and the panel cannot disagree.

## Decision: leaving a story keeps its voting count

Bug: open Remote read node, then click Single Region and Multi-Region. The page showed four voting data members in Region 1 and an empty Region 2. Two faults combined. The deployment and region-count buttons reused the story's member count (4 for Remote read node, 6 for Bad write) and redrew every member as a voting data node, so the read node or delayed member silently gained a vote. Then `assignRegions` only had tables for 3, 5, and 7 nodes, and any other count fell back to putting every node in Region 1.

Fix, in two parts:

- `manualNodeCount(members)` returns the story's voting member count, snapped to the 3, 5, or 7 sizes the manual controls offer. Leaving a story drops its extras and keeps the vote math the room just saw: Remote read node becomes 3 and Bad write becomes 5. Keeping 4 or 6 would have drawn an even-numbered voting set that no manual button represents.
- `assignRegions` is now one rule: split members evenly, and give the remainder to the lowest-numbered regions. It reproduces the old 3, 5, and 7 tables exactly (2-1, 3-2, 4-3, 1-1-1, 2-2-1, 3-2-2) and can no longer leave a region empty for any count of at least the region count.

The page routes both buttons through one `switchToManual()`, and the second region-count click handler, a duplicate of the first, is gone.

## Decision: story text corrected against the MongoDB docs

A pass over every story against the current Database Manual (9.0) kept the quorum and failover behavior as is. It changed four sentences:

- **Rolling upgrade.** On 7.0 to 8.0, the validation window said every deployment could swap binaries back. The 8.0 downgrade policy says binary downgrades are not supported for Community Edition, and that after an FCV change an Enterprise binary downgrade needs MongoDB Support. The story has since moved to 8.0 to 9.0 (next decision). The FCV step mentions `confirm: true`, which the command requires. Sources: [Release Notes for MongoDB 8.0, Downgrade Considerations](https://www.mongodb.com/docs/manual/release-notes/8.0/) and [Upgrade a Replica Set to 8.0](https://www.mongodb.com/docs/manual/release-notes/8.0-upgrade-replica-set/).
- **Bad write.** The delayed-member RTO was "a reconfigure". Promoting a member that is behind is not a recovery path. The text now says RPO is up to the delay, only if someone stops the member before the bad write replays there, and RTO is copying the damaged data back from it. Source: [Delayed Replica Set Members](https://www.mongodb.com/docs/manual/core/replica-set-delayed-member/).
- **Election RTO.** "Typically seconds" became "typically 12 seconds or less with default settings", the documented median. Source: [Replica Set Elections](https://www.mongodb.com/docs/manual/core/replica-set-elections/).
- **Two regions + arbiter.** The architect line adds that the implicit default write concern for this layout is `w:1`. That is why an application that sets nothing keeps writing while the commit point stalls. Source: [Write Concern, Implicit Default Write Concern](https://www.mongodb.com/docs/manual/reference/write-concern/).

## Decision: the rolling upgrade goes from 8.0 to 9.0

9.0 is the current Database Manual release, so the upgrade a customer plans today starts from 8.0. `UPGRADE` is now `{ from: "8.0", to: "9.0" }`, and every step reads its versions from that constant. The steps are unchanged because the 9.0 procedure is the same roll: secondaries one at a time, `rs.stepDown()`, the old primary last, then `setFeatureCompatibilityVersion: "9.0"` with `confirm: true`. The prerequisites match the Start step: every member on 8.0 and FCV `"8.0"`.

The downgrade text changed with the version. Starting in 8.3, MongoDB documents a self-managed downgrade to the immediately previous major or minor version, and the 9.0 to 8.0 pages carry no Community or Support restriction. So the burn-in step says the documented downgrade rolls binaries back to 8.0 with no restore. The FCV step says going back means lowering FCV and removing every persisted 9.0-only feature first. Sources: [Upgrade 8.0 Replica Set to 9.0](https://www.mongodb.com/docs/manual/release-notes/9.0-upgrade-from-8.0-replica-set/) and [Downgrade 9.0 to 8.0](https://www.mongodb.com/docs/manual/release-notes/9.0-downgrade-to-8.0/).

## Decision: replication arrows never pass through another member

Arrows were straight lines from the primary to every secondary. In a row of four, the line to the far secondary ran through the two in between, and the picture read as chained replication: primary to secondary to secondary. The toggle claims arrows from the primary, so the drawing has to show exactly that.

`getReplicationFlowPath` builds a short list of candidate curves and takes the first that clears every other icon:

- The straight line, when nothing is in the way.
- For a target in the same row, a hop from the top of the primary to the top of the target, raised in proportion to the distance so nested hops stay apart.
- For a target in another row, a curve through the gap just beside each blocking icon, closest first.
- Wider bows on either side, as a last resort.

Icons are tested as ellipses with a 4 px margin. The database icon's corners are transparent, so an arrow that clips a corner does not read as touching the member. The overlay now allows overflow, because a hop over Region 1 rises a few pixels above the wrapper. This is page geometry, not HA logic, so it stays in `index.html`. It was checked in headless Chrome across every story plus the 7-node layouts: no arrow crosses another member's icon.

### Why the logic sits outside the page script

`ha-model.js` is a small UMD file. The page calls it, and `node --test ha-model.test.cjs` covers the stories: one node down still writes, two-region majority loss rejects writes, a read node cannot rescue the voting region, a witness arbiter keeps an election and stalls majority writes, each single region of the 2-2-1 layout still writes, a bad write keeps quorum and damages every voting copy, the upgrade never loses quorum, elects once, and flips FCV last, and leaving any story through the manual controls keeps its voting count and fills every region. The DOM stays a view of that result.
