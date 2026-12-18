// Technical view of the same state used by the topology and scenario guidance.
function setupDiagnostics(inject) {
  const byId = (id) => document.getElementById(id);
  const providers = { 1: "Azure", 2: "AWS", 3: "AWS" };
  const mapping = byId("mapping");
  const toggle = byId("map-toggle");
  let previousMap = "";
  let previousLayout;
  toggle.onclick = () => {
    mapping.hidden = !mapping.hidden;
    toggle.setAttribute("aria-expanded", String(!mapping.hidden));
  };

  function renderMapping(state) {
    const single = state.regionMode === "single";
    toggle.hidden = single;
    mapping.hidden = single || toggle.getAttribute("aria-expanded") !== "true";
    const signature = state.layout + state.regionCount;
    if (signature === previousMap) return;
    previousMap = signature;
    mapping.replaceChildren();
    for (let i = 1; i <= state.regionCount; i++) {
      const label = document.createElement("label");
      label.textContent = state.layout === "psa" && i === 3 ? "Witness" : "Region " + i;
      const select = document.createElement("select");
      for (const provider of ["Azure", "AWS", "GCP", "Private", "Independent"]) {
        select.add(new Option(provider, provider === "Independent" ? "" : provider));
      }
      select.value = providers[i];
      select.onchange = () => {
        providers[i] = select.value;
        render(state);
      };
      label.append(select);
      mapping.append(label);
    }
  }

  function metric(label, count, total, required) {
    const tone = count < required ? "bad" : count === required ? "warn" : "good";
    const blocks = Array.from(
      { length: total },
      (_, i) => '<i class="' + (i < count ? "filled" : "") + '"></i>',
    ).join("");
    return `<section class="${tone}"><span>${label}</span><b>${count} / ${total}</b><div>${blocks}</div></section>`;
  }

  function renderProjection(state) {
    byId("projection").hidden = !!state.playback;
    if (state.playback) return;
    renderMapping(state);
    const rows = HaModel.nextFailures(state, providers);
    byId("projections").replaceChildren(
      ...rows.map((row) => {
        const tr = document.createElement("tr");
        const enough = row.ackersUp >= row.votesNeeded;
        const impact = !row.lost.length
          ? "Already down"
          : row.phase === "majority-stalled"
            ? "Stalled"
            : !enough
              ? "No primary"
              : state.corrupted
                ? "Damaged data"
                : row.lost.includes(state.primaryIndex)
                  ? "After election"
                  : "Continue";
        const css = !row.lost.length ? "" : !enough ? "bad" : state.corrupted ? "warn" : "good";
        tr.innerHTML = `<td></td><td>${row.votingUp} / ${row.votingTotal}</td><td class="${css}">${impact}</td><td></td>`;
        tr.cells[0].textContent = row.label;
        if (row.lost.length) {
          const button = document.createElement("button");
          button.textContent = "Fail";
          button.setAttribute("aria-label", "Fail " + row.label);
          button.onclick = () => inject(row.lost);
          tr.cells[3].append(button);
        }
        return tr;
      }),
    );
  }

  function render(state, decision = HaModel.brief(state)) {
    byId("operator").hidden = !!state.playback;
    byId("ops-detail").textContent = decision.infra;
    byId("ops-read").textContent = decision.reads;
    document.querySelectorAll(".region-row").forEach((row) => {
      const node = row.querySelector("[data-region]");
      if (!node) return;
      const label = row.querySelector(".region-row-label");
      const badge = label.querySelector("small") || document.createElement("small");
      badge.textContent = providers[node.dataset.region] || "Independent";
      label.append(badge);
    });
    const health = HaModel.availability(state);
    const { votingUp, votingTotal, ackersUp, votesNeeded, phase } = health;
    const hasPrimary = state.primaryIndex >= 0;
    const step = state.playback?.steps[state.playback.index];
    const single = state.regionMode === "single";
    const zones = HaModel.assignZones(state.totalNodes);
    const damaged = new Set(HaModel.damagedIndices(state));
    byId("hint").textContent = step ? "Use the playback controls" : "Select a node to fail or restore it";
    byId("majority-required").textContent = votesNeeded + " required for majority";
    byId("health").innerHTML =
      metric("Election votes", votingUp, votingTotal, votesNeeded) +
      metric(
        "Voters able to acknowledge",
        ackersUp,
        state.members.filter((m) => m.kind === "data").length,
        votesNeeded,
      );
    let result = "w:1 and w:majority can succeed. ";
    if (!hasPrimary)
      result =
        "No primary. Neither w:1 nor w:majority can complete. Restore a voting majority with an eligible data member.";
    else if (phase === "majority-stalled")
      result =
        "w:1 can succeed. w:majority waits for another data voter. A write concern timeout leaves the outcome uncertain.";
    else if (state.corrupted)
      result += "Replication has copied the bad write. Recovery requires a clean copy.";
    else
      result +=
        ackersUp === votesNeeded
          ? "Losing one more available acknowledger will stop majority writes."
          : "Up to " +
            (ackersUp - votesNeeded) +
            " more data voter failure" +
            (ackersUp - votesNeeded === 1 ? "" : "s") +
            " can be tolerated.";
    byId("diagnosis").textContent = result;
    renderProjection(state);
    byId("members").innerHTML = state.members
      .map((m, i) => {
        const down = state.failedIndices.has(i);
        const repl = step?.states?.[i];
        const vote = HaModel.isVoting(m) && !down;
        const ack = HaModel.canAcknowledge(m, down, repl);
        const location = single ? "AZ " + zones[i] : m.kind === "arbiter" ? "Witness" : "R" + m.region;
        const label = down
          ? "Down"
          : m.kind === "arbiter"
            ? "Arbiter"
            : m.kind === "readonly"
              ? "Read only"
              : m.kind === "delayed"
                ? "Delayed"
                : state.primaryIndex === i
                  ? "Primary"
                  : repl || "Secondary";
        const node = document.querySelector('.node[data-id="' + i + '"]');
        if (node && !single) {
          const id = node.querySelector(".number") || document.createElement("small");
          id.className = "number";
          id.textContent = i + 1;
          node.append(id);
        }
        if (node && !step) {
          node.setAttribute("role", "button");
          node.tabIndex = 0;
          node.setAttribute(
            "aria-label",
            (down ? "Restore" : "Fail") + " member " + (i + 1) + ", " + location + ", " + label,
          );
          node.onkeydown = (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              node.click();
            }
          };
        }
        const tone = down || damaged.has(i) ? "bad" : i === state.primaryIndex ? "good" : "";
        return `<tr><td>${i + 1} · ${location}</td><td class="${tone}">${label}${damaged.has(i) ? " · Damaged" : ""}</td>
        <td>${vote ? "Yes" : "—"}</td><td>${ack ? "Yes" : "—"}</td></tr>`;
      })
      .join("");
    if (state.layout !== previousLayout) byId("sizing").open = state.layout === "lag";
    previousLayout = state.layout;
  }

  const inputs = byId("oplog-inputs");
  function calculate() {
    const output = byId("estimate");
    if (!inputs.checkValidity()) {
      output.textContent = "Enter a valid size, churn, lag and sync time.";
      return;
    }
    const { size, churn, lag, sync } = Object.fromEntries(
      [...new FormData(inputs)].map(([k, v]) => [k, Number(v)]),
    );
    const windowHours = HaModel.oplogWindowHours({ sizeGB: size, churnGBPerHour: churn });
    const headroom = HaModel.headroomHours(windowHours, lag);
    const fmt = (n) => Number(n.toPrecision(5));
    const replay = HaModel.canCatchUp(windowHours, lag) ? "Replay possible" : "Replay window exhausted";
    const resync = HaModel.initialSyncFits(windowHours, sync)
      ? "Initial sync fits"
      : "Initial sync at risk";
    output.textContent = `Window ${fmt(windowHours)} h · Headroom ${fmt(headroom)} h. ${replay}. ${resync}. Allow more than ${fmt(Math.max(lag, sync) * churn)} GB to cover either interval, plus a margin for spikes.`;
  }
  inputs.onsubmit = (e) => e.preventDefault();
  inputs.oninput = calculate;
  calculate();
  return { render };
}
