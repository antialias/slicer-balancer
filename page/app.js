// The slicer-balancer status page: reads GET /workers every few seconds and draws it. Read-only.
"use strict";

const POLL_MS = 5000;
const DAY_MS = 24 * 3600 * 1000;
// Each slicer's colour, in ladder order (the attic amber, the NAS teal, then any others).
const ACCENTS = ["#f08a00", "#08746c", "#6a4fc8", "#b5376b", "#3b6fb6"];

let doc = null; // the last /workers answer
let fetchedAt = 0; // performance.now() when it arrived
let serverAt = 0; // its own clock (epoch ms) at that moment
let failing = false;

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k === "style") e.style.cssText = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids) e.append(k);
  return e;
};
const svg = (tag, attrs = {}) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
};

/** The server's clock now: its time at the last answer plus what has passed here since. */
const now = () => serverAt + (performance.now() - fetchedAt);

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const ago = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const size = (b) => {
  if (!b) return "—";
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
};
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const host = (url) => url.replace(/^[a-z]+:\/\//i, "");

function workerInfo() {
  const by = new Map();
  (doc?.workers ?? []).forEach((w, i) => by.set(w.name, { ...w, accent: ACCENTS[i % ACCENTS.length], order: i + 1 }));
  return by;
}
const labelOf = (by, name) => by.get(name)?.label ?? name;
const accentOf = (by, name) => by.get(name)?.accent ?? "#5f6166";

// ------------------------------------------------------------------ header

function drawLive() {
  const box = $("live");
  const text = $("live-text");
  if (!doc) {
    box.className = "live-state wait";
    text.textContent = failing ? "Can't reach the balancer" : "Connecting";
    return;
  }
  const age = performance.now() - fetchedAt;
  const stale = failing || age > POLL_MS * 3;
  box.className = stale ? "live-state stale" : "live-state";
  text.textContent = stale ? `Offline · last update ${ago(age)}` : `Live · updated ${ago(age)}`;
}

// ------------------------------------------------------------------ now

function drawNow(by) {
  const jobs = doc.jobs ?? [];
  const slicing = jobs.filter((j) => j.state === "slicing");
  const waiting = jobs.filter((j) => j.state === "waiting");
  $("running").textContent = String(slicing.length);
  $("waiting").textContent = String(doc.waiting ?? waiting.length);
  $("waiting-of").textContent = doc.limits?.maxWaiting ? `of ${doc.limits.maxWaiting}` : "";
  const list = $("jobs");
  list.replaceChildren();
  if (jobs.length === 0) {
    list.append(el("li", { class: "none" }, "Nothing slicing or waiting."));
    return;
  }
  const t = now();
  for (const j of jobs) {
    const li = el("li", { "data-since": String(Date.parse(j.since)) });
    li.append(`job ${j.id.slice(0, 6)} · `);
    if (j.state === "slicing") {
      li.append(el("span", { style: `color:${accentOf(by, j.worker)}` }, labelOf(by, j.worker)), " · slicing");
    } else {
      li.append(j.attempt > 0 ? "waiting to re-run" : "waiting");
    }
    li.append(" · ", el("span", { class: "elapsed nowrap" }, clock(t - Date.parse(j.since))));
    list.append(li);
  }
}

// ------------------------------------------------------------------ slicer cards

function drawSlicers(by) {
  const box = $("slicers");
  box.replaceChildren();
  const t = now();
  for (const w of by.values()) {
    const cap = w.capacity; // null = no limit
    const cooling = w.cooldownUntil ? Date.parse(w.cooldownUntil) - t : 0;
    const status = !w.up
      ? el("dd", {}, el("span", { class: "down" }, "Down"), w.reason ? el("span", { class: "why" }, ` · ${w.reason}`) : "")
      : cooling > 0
        ? el("dd", {}, el("span", { class: "up" }, "Up"), el("span", { class: "why" }, ` · resting ${Math.ceil(cooling / 1000)} s after a failure`))
        : el("dd", { class: "up" }, "Up");
    const load =
      cap == null
        ? `${w.inFlight ? "Busy" : "Free"} · ${w.inFlight} running`
        : `${w.inFlight >= cap ? "Busy" : "Free"} · ${w.inFlight} of ${cap}`;
    const times =
      w.minSliceMs == null
        ? "—"
        : el("span", {}, el("span", { class: "nowrap" }, secs(w.minSliceMs)), " · ",
            el("span", { class: "nowrap" }, `Last ${w.lastSliceMs == null ? "—" : secs(w.lastSliceMs)}`));
    const polled = w.lastPollAt ? el("dd", { "data-polled": String(Date.parse(w.lastPollAt)) }, ago(t - Date.parse(w.lastPollAt))) : el("dd", {}, "not yet");

    const dl = el(
      "dl",
      {},
      el("dt", {}, "Status"), status,
      el("dt", {}, "Load"), el("dd", { class: "load" }, load),
      el("dt", {}, "Fastest"), el("dd", {}, times),
      el("dt", {}, "Health checked"), polled,
      el("dt", {}, "Orca"), el("dd", {}, w.orcaVersion ?? "—"),
      el("dt", {}, "Address"), el("dd", {}, host(w.url)),
    );
    const card = el("article", { class: "card", style: `--accent:${w.accent}` },
      el("h2", {}, el("span", { class: "ord" }, String(w.order)), el("span", {}, w.label)),
      dl,
    );
    if (cap != null) {
      const bar = el("div", { class: "bar", role: "img", "aria-label": `${w.inFlight} of ${cap} in use` });
      for (let i = 0; i < cap; i++) bar.append(el("span", i < w.inFlight ? { class: "on" } : {}));
      card.append(bar);
    }
    box.append(card);
  }
}

// ------------------------------------------------------------------ chart: the last day's slice times

function drawChart(by) {
  const box = $("chart");
  box.replaceChildren();
  const W = box.clientWidth;
  const H = box.clientHeight;
  const small = W < 700;
  const left = small ? 52 : 74;
  const right = small ? 14 : 30;
  const top = small ? 44 : 26;
  const bottom = small ? 34 : 40;
  const t1 = now();
  const t0 = t1 - DAY_MS;
  const pts = (doc.lastDay ?? []).map((s) => ({ ...s, t: Date.parse(s.at) })).filter((s) => s.t >= t0);
  const maxS = Math.max(0, ...pts.map((p) => p.sliceMs / 1000));
  const step = maxS > 180 ? 60 : 20;
  const yMax = Math.max(60, Math.ceil(maxS / step) * step);
  const x = (t) => left + ((t - t0) / DAY_MS) * (W - left - right);
  const y = (s) => H - bottom - (s / yMax) * (H - top - bottom);

  const g = svg("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Slice time by slicer over the last day" });
  for (let s = 0; s <= yMax; s += step) {
    if (s > 0) g.append(svg("line", { class: "grid", x1: left, x2: W - right, y1: y(s), y2: y(s) }));
    const lab = svg("text", { x: left - 14, y: y(s) + 6, "text-anchor": "end" });
    lab.textContent = `${s} s`;
    g.append(lab);
  }
  g.append(svg("line", { class: "axis", x1: left, x2: W - right, y1: y(0), y2: y(0) }));
  g.append(svg("line", { class: "axis", x1: left, x2: left, y1: top - 4, y2: y(0) }));
  // Hour marks every 2 h (every 4 h when narrow), on the hour in local time.
  const every = (small ? 4 : 2) * 3600 * 1000;
  const first = new Date(t0);
  first.setMinutes(0, 0, 0);
  for (let t = first.getTime() + 3600 * 1000; t <= t1; t += 3600 * 1000) {
    const h = new Date(t).getHours();
    if (h % (every / 3600000) !== 0) continue;
    g.append(svg("line", { class: "tick", x1: x(t), x2: x(t), y1: y(0), y2: y(0) + 5 }));
    const edge = x(t) > W - right - 24 ? "end" : "middle"; // the last mark stays inside the frame
    const lab = svg("text", { x: edge === "end" ? W - 4 : x(t), y: H - 10, "text-anchor": edge });
    lab.textContent = `${String(h).padStart(2, "0")}:00`;
    g.append(lab);
  }
  for (const p of pts) {
    const c = accentOf(by, p.worker);
    const ok = p.outcome === "done";
    g.append(svg("circle", { cx: x(p.t), cy: y(p.sliceMs / 1000), r: 3.6, fill: ok ? c : "#ffffff", stroke: c, "stroke-width": ok ? 0 : 1.6 }));
  }
  box.append(g);

  const legend = el("div", { class: "legend" });
  for (const w of by.values()) legend.append(el("span", { style: `--accent:${w.accent}` }, el("i"), w.label));
  box.append(legend);
  if (pts.length === 0) box.append(el("div", { class: "empty" }, "No slices in the last day."));
}

// ------------------------------------------------------------------ the last slices

function result(s, by) {
  const o = s.outcome;
  if (o === "done") return s.attempt > 1 ? ["rerun", `Re-run on ${labelOf(by, s.worker)}`] : ["done", "Done"];
  if (o === "failed(slicer)") return ["failed", "Failed · slicer error"];
  if (o.startsWith("failover(")) return ["failed", "Lost · tried again"];
  if (o.startsWith("refused(")) return ["failed", `Refused · HTTP ${o.slice(8, -1)}`];
  if (o === "ceiling") return ["failed", `Given up · over ${doc.limits?.attemptCeilingS ?? "?"} s`];
  if (o === "crash") return ["failed", "Failed · balancer error"];
  if (o === "cancelled") return ["quiet", "Cancelled"];
  return ["quiet", o];
}

function drawSlices(by) {
  const body = $("slices");
  body.replaceChildren();
  const rows = (doc.slices ?? []).slice(0, 5);
  if (rows.length === 0) {
    body.append(el("tr", { class: "none" }, el("td", { colspan: "7" }, "No slices yet.")));
    return;
  }
  for (const s of rows) {
    const [cls, text] = result(s, by);
    const tr = el(
      "tr",
      { style: `--accent:${accentOf(by, s.worker)}` },
      el("td", {}, hhmm(Date.parse(s.at))),
      el("td", { class: "who" }, labelOf(by, s.worker)),
      el("td", {}, secs(s.queuedMs)),
      el("td", {}, secs(s.sliceMs)),
      el("td", {}, size(s.bytesIn)),
      el("td", {}, size(s.bytesOut)),
      el("td", { class: cls }, text),
    );
    body.append(tr);
  }
}

// ------------------------------------------------------------------ settings

function drawSettings(by) {
  const l = doc.limits ?? {};
  const ws = [...by.values()];
  const rows = [
    ["Order", ws.map((w) => w.label).join(" → ")],
    ["At once", ws.map((w) => `${w.label} ${w.capacity ?? "no limit"}`).join(" · ")],
    ["Waiting line", l.maxWaiting ? `${l.maxWaiting} jobs` : "no limit"],
    ["Largest upload", l.maxUploadBytes ? `${Math.round(l.maxUploadBytes / 1024 / 1024)} MB` : "no limit"],
    ["Wait budget", `${l.jobBudgetS} s`],
    ["Cooldown after a failure", `${l.cooldownS} s`],
    ["Health check", `every ${l.healthIntervalS} s`],
    ["Give up a running slice after", `${l.attemptCeilingS} s`],
  ];
  $("settings").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
}

// ------------------------------------------------------------------ loop

function draw() {
  drawLive();
  if (!doc) return;
  const by = workerInfo();
  drawNow(by);
  drawSlicers(by);
  drawChart(by);
  drawSlices(by);
  drawSettings(by);
}

/** Between answers only the clocks move: "updated N s ago", job timers, "checked N s ago". */
function tick() {
  drawLive();
  if (!doc) return;
  const t = now();
  for (const li of document.querySelectorAll("#jobs li[data-since]")) {
    const e = li.querySelector(".elapsed");
    if (e) e.textContent = clock(t - Number(li.dataset.since));
  }
  for (const dd of document.querySelectorAll("dd[data-polled]")) dd.textContent = ago(t - Number(dd.dataset.polled));
}

async function poll() {
  try {
    const res = await fetch("/workers", { cache: "no-store", headers: { accept: "application/json" } });
    const type = res.headers.get("content-type") ?? "";
    if (res.ok && !type.includes("application/json")) {
      // The sign-in lapsed and the gate answered with its own page: load ours again, which signs in.
      const last = Number(sessionStorage.getItem("slicers-reload") ?? 0);
      if (Date.now() - last > 60_000) {
        sessionStorage.setItem("slicers-reload", String(Date.now()));
        location.reload();
        return;
      }
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    doc = await res.json();
    fetchedAt = performance.now();
    serverAt = doc.at ? Date.parse(doc.at) : Date.now();
    failing = false;
    draw();
  } catch {
    failing = true;
    drawLive();
  } finally {
    setTimeout(poll, POLL_MS);
  }
}

let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => doc && drawChart(workerInfo()), 100);
});
setInterval(tick, 1000);
poll();
