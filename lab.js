"use strict";
const { defaults, deployment, domains, snapshot } = LabModel;
const $ = (id) => document.getElementById(id);
const fmt = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
const escapeText = (text) =>
  String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const icons = {
  tune: "M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z",
  bolt: "M14 2 4 14h7l-1 8 10-12h-7z",
  pause: "M7 5h2v14H7zM15 5h2v14h-2z",
  play: "M6 4v16l14-8z",
  step: "M5 5v14l10-7zM19 5v14",
  reset: "M3 11a9 9 0 1 1 2 7M3 4v7h7",
  edit: "M4 16 16 4l4 4L8 20H4zM13 7l4 4",
  chart: "M3 3v18h18M7 16v-4m5 4V6m5 10V9",
  cloud: "M6 18a4.5 4.5 0 0 1 0-9 6 6 0 0 1 11.5 1A4 4 0 1 1 18 18z",
  activity: "M2 12h5l3-9 4 18 3-9h5",
};
function icon(name) {
  return (
    '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="' +
    icons[name] +
    '"/></svg>'
  );
}

const config = { ...defaults };
const layouts = [deployment([3, 2]), deployment([2, 2, 1])];
const cards = layouts.map((nodes, i) => {
  const card = $("card").content.firstElementChild.cloneNode(true);
  card.querySelector(".letter").textContent = "AB"[i];
  const edit = card.querySelector("button");
  edit.setAttribute("aria-label", "Edit deployment " + "AB"[i]);
  edit.onclick = () => design(i);
  $("cards").append(card);
  return card;
});
document.querySelectorAll("[data-icon]").forEach((el) => (el.innerHTML = icon(el.dataset.icon)));

let fault = null,
  restoredAt = null,
  time = 0,
  baseline = 0,
  paused = false;
let lastTick = performance.now(),
  fraction = 0;
const money = (n) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: config.currency,
    currencyDisplay: "symbol",
    maximumFractionDigits: 2,
    minimumFractionDigits: 0,
  }).format(n);
function duration(t) {
  return [Math.floor(t / 60), t % 60].map((v) => String(v).padStart(2, "0")).join(":");
}

function reset() {
  baseline = time = 0;
  fault = restoredAt = null;
  const selected = $("fault").value || '["region","singapore"]';
  const options = domains(layouts.flat());
  $("fault").replaceChildren(...Array.from(options, ([key, label]) => new Option(label, key)));
  $("fault").value = options.has(selected) ? selected : "primary";
  $("loadText").textContent =
    config.workload + " · " + fmt(config.rate) + " TPS · " + money(config.value);
  $("budget").innerHTML = config.target + "% target " + icon("tune");
  $("assumptions").textContent =
    "The model allows " +
    config.election +
    "s for detection and election once a majority is available, " +
    config.discover +
    "s for driver discovery and a " +
    config.deadline +
    "s request deadline. The estimated unrecovered share is " +
    config.unrecovered +
    "%. All values use " +
    config.currency +
    ".";
  cards.forEach((c) => delete c.dataset.signature);
  setPaused(false);
  render();
}

function setPaused(value) {
  paused = value;
  lastTick = performance.now();
  fraction = 0;
  $("pause").innerHTML = icon(value ? "play" : "pause");
  $("pause").setAttribute("aria-label", value ? "Play" : "Pause");
  document.body.classList.toggle("paused", value);
}
$("reset").onclick = reset;
$("inject").onclick = () => {
  if (fault && restoredAt !== null) return reset();
  if (fault) restoredAt = time;
  else fault = $("fault").value;
  setPaused(paused);
  render();
};
$("pause").onclick = () => setPaused(!paused);
$("step").onclick = () => {
  setPaused(true);
  advance(1);
};

function advance(seconds) {
  if (fault) time += seconds;
  else baseline += seconds;
  render();
}
function tick(now) {
  if (!paused && !document.hidden && !$("dialog").open && !$("log").open) {
    fraction += (Math.min(now - lastTick, 1000) * Number($("speed").value)) / 1000;
    if (fraction >= 1) {
      const steps = Math.floor(fraction);
      fraction -= steps;
      advance(steps);
    }
  }
  lastTick = now;
  requestAnimationFrame(tick);
}

// Render SVG only when membership or roles change, so packets keep moving between ticks.
function database(role) {
  return `<svg class="db ${role}" viewBox="0 0 60 64" aria-hidden="true">
    <ellipse cx="30" cy="55" rx="27" ry="7" fill="#001e2b" opacity=".09"/>
    ${[36, 22, 8]
      .map(
        (y) => `<g transform="translate(0 ${y})" stroke="var(--edge)" stroke-width="1.4">
      <path d="M7 0v13a23 8 0 0 0 46 0V0" fill="var(--side)"/>
      <path d="M12 4v12M16 6v12" opacity=".22" stroke="#fff" stroke-width="3"/>
      <ellipse cx="30" cy="0" rx="23" ry="8" fill="var(--top)"/>
      <circle cx="44" cy="12" r="1.8" fill="white" stroke="none"/></g>`,
      )
      .join("")}
    </svg>`;
}

function draw(card, nodes, s) {
  const signature = JSON.stringify([s.down, s.primary]);
  if (card.dataset.signature === signature) return;
  card.dataset.signature = signature;
  const groups = new Map();
  nodes.forEach(({ region, cloud }, i) => {
    const key = JSON.stringify([region.toLowerCase(), cloud]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  const sites = [...groups.values()];
  const regions = new Set(nodes.map((n) => n.region.toLowerCase())).size;
  const siteCount = regions === sites.length ? "" : " / " + sites.length + " sites";
  card.querySelector("h2").textContent =
    regions +
    (regions === 1 ? " region" : " regions") +
    siteCount +
    " · " +
    sites.map((g) => g.length).join(" + ");
  const order = sites.flat();
  const center = (i) => ((order.indexOf(i) + 0.5) * 100) / nodes.length;
  const from = center(s.primary);
  const wires = order
    .filter((i) => s.primary >= 0 && !s.down[i] && i !== s.primary)
    .map((i) => {
      const path = `M${from} 35 V9 H${center(i)} V35`;
      return `<path d="${path}" vector-effect="non-scaling-stroke" />`;
    })
    .join("");
  const drawing = card.querySelector(".drawing");
  drawing.style.setProperty("--n", nodes.length);
  drawing.classList.toggle("dense", nodes.length === 7);
  drawing.classList.toggle("many", sites.length > 3);
  drawing.innerHTML =
    sites
      .map((indices) => {
        const { cloud, region } = nodes[indices[0]];
        return `<div class="site ${indices.every((i) => s.down[i]) ? "lost" : ""}" style="--size:${indices.length}">
      <div class="place"><b>${escapeText(region)}</b><small>${icon("cloud")}${escapeText(cloud)}</small></div>
      <div class="members">${indices
        .map((i) => {
          const role = s.down[i] ? "Offline" : i === s.primary ? "Primary" : "Secondary";
          return `<div class="node ${role}" title="Node ${i + 1} · ${role}">
          ${database(role)}<b>${role}</b><small>AZ ${escapeText(nodes[i].zone)}</small></div>`;
        })
        .join("")}</div></div>`;
      })
      .join("") +
    `<svg class="wires" viewBox="0 0 100 35" preserveAspectRatio="none" aria-hidden="true">${wires}</svg>`;
}

function timeline(card, s) {
  const steps = ["Detect", "Elect", "Reconnect", "Retry"];
  let index = -1;
  if (s.disrupted) {
    index = ["Detecting failure", "Electing", "Reconnecting", "Draining queue", "Recovered"].indexOf(
      s.stage,
    );
  }
  let caption = "Ready for an outage";
  if (fault && !s.disrupted)
    caption = s.down.some(Boolean)
      ? "Primary reachable · no failover needed"
      : restoredAt === null
        ? "Outside the failure domain"
        : "All members available";
  if (s.disrupted) {
    if (s.primary < 0)
      caption =
        s.votes < s.required
          ? "Restore a majority to elect a primary"
          : "Primary unavailable · " + (s.elected - time) + "s to election completion";
    else if (time < s.resume) caption = "New primary · driver discovering servers";
    else
      caption =
        "Primary at " + s.elected + "s · writes at " + s.resume + "s · " + fmt(s.retried) + " retried";
  }
  card.querySelector(".timeline").innerHTML =
    '<div class="track">' +
    steps
      .map(
        (step, i) =>
          '<span class="' +
          (i < index ? "done" : i === index ? "current" : "") +
          '">' +
          step +
          "</span>",
      )
      .join("") +
    "</div><small>" +
    caption +
    "</small>";
}

function traffic(card, s) {
  const count = baseline + time;
  card.querySelector(".feed").onclick = () => ledger(s);
  const queued = s.tps === 0;
  const status = queued ? "Queued" : s.pending ? "Retrying" : "Completed";
  // Show a representative request from the current incoming or retry batch.
  const id = s.tps && s.pending ? baseline * config.rate + s.expired + s.retried : count * config.rate;
  card.querySelector("h3").innerHTML = icon("activity") + config.workload;
  card.querySelector(".feed").innerHTML =
    "<code>#" +
    String(id + 1).padStart(6, "0") +
    "</code> " +
    '<span class="' +
    (queued ? "wait" : "ok") +
    '">' +
    status +
    "</span>";
  card.querySelector(".rate").textContent = fmt(s.tps);
  const points = Array.from({ length: 41 }, (_, i) => {
    const t = time - 40 + i;
    const rate =
      t < 0 ? 1 : t < s.resume ? 0 : t - s.resume < Math.min(s.resume, config.deadline) ? 2 : 1;
    return i * 5 + "," + (34 - rate * 15);
  }).join(" ");
  card.querySelector(".chart").innerHTML =
    `<svg viewBox="0 0 200 38" preserveAspectRatio="none" role="img" aria-label="Throughput over the last 40 seconds">
    <polygon points="0,38 ${points} 200,38" fill="currentColor" opacity=".11"/>
    <polyline points="${points}" stroke="currentColor" stroke-width="2" fill="none" vector-effect="non-scaling-stroke"/></svg>`;
  card.querySelector(".numbers").innerHTML = [
    ["Completed", baseline * config.rate + s.completed],
    ["Queued", s.pending],
    ["Timed out", s.expired],
  ]
    .map(([label, value]) => "<div>" + label + "<b>" + fmt(value) + "</b></div>")
    .join("");
}

// Snapshot the first and most recent request batches while the dialog is open.
function ledger(s) {
  const batches = new Set([
    0,
    (s.expired + s.retried) / config.rate,
    ...Array.from({ length: 6 }, (_, i) => time - i),
  ]);
  const rows = [...batches]
    .filter((t) => t >= 0)
    .sort((a, b) => b - a)
    .map((t) => {
      const id = (baseline + t) * config.rate + 1;
      const status =
        !fault || t >= s.resume
          ? "Completed"
          : t * config.rate < s.expired
            ? "Timed out"
            : t * config.rate < s.expired + s.retried
              ? "Retried successfully"
              : s.tps && t * config.rate === s.expired + s.retried
                ? "Retrying"
                : "Queued";
      return "<tr><td>+" + t + "s</td><td>#" + id + "</td><td>" + status + "</td></tr>";
    });
  $("logTitle").textContent = config.workload + " · " + s.stage;
  $("logText").textContent = fault
    ? "One sample per second from the current incident, including the first request. The simulation pauses while you inspect it."
    : "Incoming requests are completing normally. Run an outage to follow a sample through failover.";
  $("batches").innerHTML = rows.join("");
  $("log").showModal();
}

function render() {
  $("clock").textContent = duration(fault ? time : baseline);
  $("fault").disabled = !!fault;
  $("action").textContent = !fault ? "Run outage" : restoredAt === null ? "Restore sites" : "New run";
  const states = layouts.map((nodes) => snapshot(nodes, config, fault, time, restoredAt));
  cards.forEach((card, i) => {
    const s = states[i];
    draw(card, layouts[i], s);
    card.dataset.health = s.votes < s.required ? "red" : !s.tps || s.pending ? "amber" : "green";
    card.querySelector(".state strong").textContent = s.stage;
    card.querySelector(".state span").textContent =
      s.votes + "/" + layouts[i].length + " votes · " + s.required + " required";
    timeline(card, s);
    traffic(card, s);
  });
  impact(states);
}

function impact(states) {
  const [a, b] = states;
  const delta = Math.abs(a.affected - b.affected);
  $("insight").textContent = delta
    ? "Deployment " +
      (a.affected < b.affected ? "A" : "B") +
      " has " +
      fmt(delta) +
      " fewer affected requests so far (" +
      money(delta * config.value) +
      " less exposure)."
    : fault
      ? "Both deployments have the same transaction exposure so far."
      : "Run the same outage against both deployments to compare customer impact.";
  const metrics = [
    ["App downtime", (s) => fmt(s.downtime) + "s"],
    ["Affected requests", (s) => fmt(s.affected)],
    ["Value exposed", (s) => money(s.exposure)],
    ["Est. unrecovered", (s) => money(s.atRisk)],
    [
      "Annual budget left",
      (s) => {
        const left = s.budget - s.downtime;
        return (
          (left < 0 ? "Over by " : "") +
          fmt(Math.abs(left)) +
          "s" +
          '<meter aria-label="Remaining downtime budget" min="0" max="' +
          s.budget +
          '" value="' +
          Math.max(0, left) +
          '"></meter>'
        );
      },
    ],
  ];
  $("results").innerHTML =
    '<div class="row labels"><span></span>' +
    metrics.map(([name]) => "<span>" + name + "</span>").join("") +
    "</div>" +
    states
      .map(
        (s, i) =>
          '<div class="row"><strong class="letter">' +
          "AB"[i] +
          "</strong>" +
          metrics.map(([name, get]) => "<div><small>" + name + "</small>" + get(s) + "</div>").join("") +
          "</div>",
      )
      .join("");
}

function openForm(title, html, save) {
  $("dialogTitle").textContent = title;
  $("fields").innerHTML = html;
  $("settings").onsubmit = (e) => {
    e.preventDefault();
    save(new FormData(e.target));
    $("dialog").close();
    reset();
  };
  $("dialog").showModal();
}
$("close").onclick = $("cancel").onclick = () => $("dialog").close();
function select(name, values, chosen) {
  return (
    '<select name="' +
    name +
    '">' +
    values.map((v) => "<option" + (v === chosen ? " selected" : "") + ">" + v + "</option>").join("") +
    "</select>"
  );
}
$("budget").onclick = $("workload").onclick = () => {
  const params = [
    [
      "workload",
      "Workload",
      ["Transfers", "Checkouts", "Activations", "Claims", "Orders", "Registrations"],
    ],
    ["currency", "Currency", ["THB", "SGD", "USD", "MYR", "EUR", "JPY", "IDR", "PHP", "VND"]],
    ["rate", "Requests per second", 1, 1000000],
    ["value", "Average transaction value", 0, 100000000, 0.01],
    ["target", "Annual availability (%)", [99, 99.9, 99.95, 99.99, 99.995, 99.999]],
    ["unrecovered", "Unrecovered timeouts (%)", 0, 100, 0.01],
    ["deadline", "Request deadline (s)", 1, 600],
    ["election", "Detection + election (s)", 2, 300],
    ["discover", "Driver discovery (s)", 1, 60],
  ];
  openForm(
    "Workload & assumptions",
    '<div class="inputs">' +
      params
        .map(
          ([key, label, min, max, step = 1]) =>
            "<label>" +
            label +
            (Array.isArray(min)
              ? select(key, min, config[key])
              : `<input required type="number" min="${min}" max="${max}" step="${step}" name="${key}" value="${config[key]}">`) +
            "</label>",
        )
        .join("") +
      "</div><p>Estimated unrecovered value is a scenario assumption. A timeout alone does not establish a financial loss.</p>",
    (data) =>
      params.forEach(
        ([key]) =>
          (config[key] = typeof defaults[key] === "number" ? Number(data.get(key)) : data.get(key)),
      ),
  );
};

function design(which) {
  const original = layouts[which];
  openForm(
    "Deployment " + "AB"[which],
    "<label>Voting members " +
      select("count", [3, 5, 7], original.length) +
      "</label>" +
      '<p>Node 1 starts as primary. Use matching region names to simulate a shared geographic outage across clouds. Zone labels are local to a cloud region.</p><div id="members"></div>',
    (data) => {
      layouts[which] = Array.from({ length: Number(data.get("count")) }, (_, i) => ({
        cloud: data.get("cloud" + i),
        region: data.get("region" + i).trim(),
        zone: data.get("zone" + i).trim(),
      }));
    },
  );
  const count = $("settings").elements.count;
  const rows = Array.from({ length: 7 }, (_, i) => {
    const node = original[i] || { cloud: "AWS", region: "Tokyo", zone: "ABCDEFG"[i] };
    const row = document.createElement("div");
    row.className = "member";
    const field = (key, label, max) =>
      `<label>${label}<input required pattern=".*\\S.*" maxlength="${max}" name="${key + i}" value="${escapeText(node[key])}"></label>`;
    row.innerHTML =
      "<b>" +
      (i + 1) +
      "</b><label>Cloud" +
      select("cloud" + i, ["Azure", "AWS", "GCP", "Private"], node.cloud) +
      "</label>" +
      field("region", "Region", 24) +
      field("zone", "AZ", 6);
    return row;
  });
  count.onchange = () => $("members").replaceChildren(...rows.slice(0, Number(count.value)));
  count.onchange();
}

reset();
requestAnimationFrame(tick);
