# MongoDB Resilience Lab

Explore replica set failure domains, election quorum, write durability and recovery in a browser. All activity is synthetic. No Atlas account, build step or database connection is required.

Open **index.html** directly or run `python3 -m http.server 8080` from this directory and visit [localhost:8080](http://localhost:8080). **Advanced** opens by default. **Business impact** opens the separate two-deployment comparison in `compare.html`.

## Architecture and DBA walkthrough

1. Start with **Survive a region**. Five voting members span three regions. Ask which single region can stop majority writes. Each row in **Next failure** projects one additional loss from the current state.
2. Choose **Fail** beside AWS. Region 2 and Region 3 share a provider. Their simultaneous loss leaves two votes. Reset, open **Map clouds**, move Region 3 to GCP and repeat the AWS failure. Now three votes remain. These provider names illustrate shared failure domains and do not validate a specific Atlas configuration.
3. Switch to **Two regions + arbiter**. Fail a data region. Compare the two remaining election votes with the single eligible acknowledger. Restore the region and lose the witness instead.
4. Choose **Replication lag**, then **Long outage**. Step through the second failure during initial sync. Use the independent calculator to explore how sustained oplog generation affects the replay and sync windows.

The technical view shows steady states after elections, with reachable, mutually connected surviving members. The simulator keeps a surviving primary when quorum remains and uses deterministic candidate selection on loss. A recovered member rejoins immediately outside the scripted walkthroughs. The single-region view distributes members across zones A, B and C. Cloud assignments apply to entire sites and persist until reload. **Independent** excludes a site from shared-provider outages. **Reset** clears failures while retaining the design. Business impact settings are separate.

## Business impact walkthrough

1. Set the workload, request rate, average value and currency with the top-right button. Use the default 1,000 transfers per second for a quick demo.
2. Leave **Region · Singapore** selected and click **Run outage**. Both deployments have five voting members. A loses three and cannot elect a primary. B loses two and has the three votes it needs.
3. At 12 simulated seconds B has a primary. At 13 seconds the driver reconnects. By 26 seconds the queue has drained. Click a request ID to inspect samples, including the first affected request.
4. Pause at 30 seconds. With the default 20-second deadline, A has 20,000 queued and 10,000 timed out. B has retried all 13,000 delayed requests. Compare the value exposed and the annual downtime budget left.
5. Select **Restore sites** and play to recover A. **Reset** clears the run and keeps your inputs. Try **Cloud · AWS** next. B now loses both Bangkok members and the Tokyo member.
6. Use **Edit** to move individual voters between clouds, regions and zones. Match region names across providers for shared geographic failures. A cloud region is provider-specific and an AZ belongs to one cloud region. Primary and secondary tests target the initial primary and one secondary in each deployment.

## How to interpret the numbers

- The simulator uses the majority function from `ha-model.js`. All members in Business impact are assumed current, data-bearing, voting and eligible for election. Node 1 starts as primary. The first surviving candidate wins after the configured interval. The model assumes application connectivity to survivors and immediate member rejoin on restore.
- Playback is in one-second batches. The clock restarts at injection. Completed requests include pre-outage traffic. App downtime runs until writes resume, including driver discovery. The throughput line shows the current service rate over a 40-second window with a steady baseline.
- The simulated application buffers one batch per second up to its deadline and retries with 100% spare capacity after reconnecting. This is an illustrative application policy, not a driver guarantee. A timed-out operation requires reconciliation.
- Exposure is affected requests multiplied by average value. Estimated unrecovered value is timed-out requests multiplied by average value and the assumed unrecovered share. Neither is evidence of lost data or actual lost revenue. The downtime budget is 365 days multiplied by the allowed unavailable fraction, less this run's interruption.
- Provider and location labels describe failure domains. The simulator does not validate Atlas availability, network topology, latency or service guarantees. Settings last until the page reloads.

Run both test suites with `node --test *.test.cjs`.

## Advanced mode


1. **Survive an AZ.** 3 voting members, one per availability zone, in one region. Fail one node. Writes continue. A regional outage still stops writes.
2. **Two-region design.** 5 voting members, 3 in Region 1 and 2 in Region 2. Fail Region 1 and writes stop. Fail Region 2 and writes continue. The smaller region cannot take over.
3. **Remote read node.** 3 voting members in Region 1 and a non-voting, priority 0 member in Region 2. It serves local reads. Fail Region 1 and writes stop; the read node cannot be elected. Fail Region 2 and nothing about writes changes.
4. **Two regions + arbiter.** One data-bearing member in each region, and an arbiter in its own witness site. Fail either data region and an election still completes. Majority writes stall, because the arbiter votes and stores no data. The implicit default write concern in this layout is `w:1`, so an application that does not ask for `w:majority` keeps getting acknowledgments while the commit point stalls. Fail the witness and both data members still accept majority writes. Putting the arbiter inside one of the two regions makes that region fatal again.
5. **Survive a region.** 5 voting members across 3 regions (2, 2, and 1). Fail any one region and writes continue, including majority writes.
6. **Bad write.** The Survive a region layout, plus a delayed non-voting member and a backup outside the set. Click **Corrupt data**. Quorum stays intact, the primary keeps accepting writes, and every voting copy is damaged. Only the delayed member and the point-in-time backup still hold the earlier data. Recovery is a person, not an election.
7. **Rolling upgrade.** 3 members, one per zone, going from 8.0 to 9.0. The steps walk the roll: each secondary restarts on the new binary and rejoins, the primary steps down to an upgraded secondary, the old primary restarts, and only then does `setFeatureCompatibilityVersion` flip (with `confirm: true`). The view shows settled states. A primary step-down can briefly interrupt writes. Before the flip, the documented downgrade rolls binaries back to 8.0 with no restore. After it, going back means lowering FCV and removing every persisted 9.0-only feature first. The FCV flip is the point of no easy return, so it comes last.
8. **Replication lag.** 3 members, one per zone, with a 50 GB oplog and 2 GB/h of oplog churn, so the oplog window is 25 h. An initial sync takes 8 h. A gauge under the picture shows the window, the lagging member's lag or its initial sync progress, and the headroom left. Pick a branch, then step through it:
   - **Short outage (6 h).** The Zone C secondary goes down and comes back inside the window. It replays the oplog and catches up. Nobody acts.
   - **Long outage (30 h).** Headroom reaches 0 and Zone C returns too stale, in `RECOVERING`. The operator empties its `dbPath` and it runs a logical initial sync (`STARTUP2`) from the primary. Zone B fails during the resync: the primary stays, because the resyncing member still votes, but `w:majority` stalls, because that member cannot acknowledge writes. Zone B returns, the sync completes, and Zone C is a secondary again. An oplog over 60 GB would have made this a replay.
   - **Bulk load during resync.** Churn jumps to 10 GB/h and the window drops to 5 h, shorter than the 8 h sync. The sync finds a gap and restarts. `replSetResizeOplog` to 100 GB on the source gives a 10 h window, and the next attempt completes.

   Each recovery step names the self-managed command and adds the Atlas equivalent: the Replication Oplog Window, Replication Lag, and Replication Headroom alerts, and a snapshot-based initial sync.

### Presenting step by step

Rolling upgrade and Replication lag run as steps. **Play** advances on its own. To present manually:

- **Back** and **Next step** move one step at a time.
- The numbered buttons jump straight to any step, which helps when the room asks about an earlier one. Hover a number to see that step's title.
- The keyboard and a presentation clicker work too:
  - Right arrow or Page Down moves forward.
  - Left arrow or Page Up moves back.
  - Home and End jump to the first and last step.

Any manual move stops **Play**. A step card under the status line shows the step number, its title, what happens, and a one-line **Why it matters** written for the room. While the card is showing, it takes over the panel's Infra line.

The panel under the picture states quorum, write behavior, read behavior, the operator consequence, and the architecture consequence. Below a rule it adds the three lines that make the stories comparable: **Objective**, **RPO / RTO**, and **Who acts**.

Losing majority is **no primary, writes rejected**. It is not a read-only cluster. Secondary reads work only when the application asks for them, and those reads can be stale.

Manual controls are still there: 3, 5, or 7 nodes, single region or 2 or 3 regions, and replication arrows from the primary. An arrow that would run through another member hops over it or curves around it, so the picture never suggests chained replication. Manual layouts split members evenly across regions, and any remainder goes to the lowest-numbered regions. Leaving a story with **Deployment** or **# of Regions** keeps the story's voting member count and drops its extras (read node, delayed member, arbiter). So Remote read node becomes 3 data members, and Bad write becomes 5.

### Run locally

```bash
python3 -m http.server 8080
```

Open `http://localhost:8080/advanced.html`. The page loads `ha-model.js` with a normal script tag, so a static server or GitHub Pages both work.

### Tests

The golden path is the quorum decision, the comparison lines, the upgrade sequence, and the three replication lag branches (oplog window math, replay versus resync, the stall during a resync, and the resync that only completes after the oplog grows) for the eight stories above, a presenter card with a "why it matters" line for every step, and leaving any story through the manual controls.

```bash
node --test ha-model.test.cjs
```

### Out of scope

Advanced mode does not visualize sharded clusters, dedicated search nodes, or analytics nodes. Region labels are generic. It does not estimate cross-region latency or cost, and it does not animate a restore. The replication lag story uses presets independently of the sizing calculator and does not cover flow control or `maxStalenessSeconds`.
