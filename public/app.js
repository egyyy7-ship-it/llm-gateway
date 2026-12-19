// llm-gateway dashboard. Plain JavaScript + SVG, no dependencies.
// All API-provided strings are inserted with textContent / createTextNode (never innerHTML).

const $ = (id) => document.getElementById(id);
const SVG_NS = "http://www.w3.org/2000/svg";
const WINDOWS = {
  "15m": 15 * 60e3,
  "1h": 60 * 60e3,
  "24h": 24 * 60 * 60e3,
  "7d": 7 * 24 * 60 * 60e3,
};
const state = {
  window: localStorage.getItem("gw_window") || "1h",
  stats: null,
  recent: [],
  timer: null,
};

// ---- formatting ---------------------------------------------------------------------------------
const fmt = {
  int: (n) => Number(n).toLocaleString("en-US"),
  compact: (n) =>
    n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e4
        ? `${(n / 1e3).toFixed(1)}K`
        : Number(n).toLocaleString("en-US"),
  ms: (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`),
  pct: (x) => `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0)}%`,
  usd: (x) => (x >= 1 ? `$${x.toFixed(2)}` : x >= 0.01 ? `$${x.toFixed(3)}` : `$${x.toFixed(5)}`),
  when: (ts, windowMs) =>
    windowMs > 86400e3
      ? `${new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" })} ${fmt.clock(ts)}`
      : fmt.clock(ts),
  clock: (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
  axisTime: (ts, windowMs) =>
    windowMs > 86400e3
      ? new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" })
      : new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
};

// ---- DOM helpers --------------------------------------------------------------------------------
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat())
    if (c != null) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, String(v));
  }
  for (const c of children.flat())
    if (c != null) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

const cssVar = (name) =>
  getComputedStyle(document.querySelector(".viz-root")).getPropertyValue(name).trim();

// ---- tooltip (enhances; every value is also in the table views) ---------------------------------
const tooltip = $("tooltip");
function showTooltip(event, head, rows) {
  tooltip.replaceChildren(
    el("div", { class: "t-head" }, head),
    ...rows.map(([color, value, name]) =>
      el(
        "div",
        { class: "t-row" },
        color ? el("span", { class: "t-key", style: `background:${color}` }) : null,
        el("span", { class: "t-val" }, value),
        el("span", { class: "t-name" }, name),
      ),
    ),
  );
  tooltip.hidden = false;
  const rect = event.target.getBoundingClientRect();
  const x = event.clientX ?? rect.left + rect.width / 2;
  const y = event.clientY ?? rect.top;
  const { width, height } = tooltip.getBoundingClientRect();
  tooltip.style.left = `${Math.min(window.innerWidth - width - 8, Math.max(8, x + 14))}px`;
  tooltip.style.top = `${Math.max(8, y - height - 12)}px`;
}
const hideTooltip = () => {
  tooltip.hidden = true;
};

// ---- API ----------------------------------------------------------------------------------------
function token() {
  return sessionStorage.getItem("gw_admin_token");
}

async function api(path) {
  const res = await fetch(path, { headers: { authorization: `Bearer ${token() ?? ""}` } });
  if (res.status === 401 || res.status === 503) {
    $("token-form").hidden = false;
    throw new Error(
      res.status === 503 ? "Admin API disabled (set GATEWAY_ADMIN_TOKEN)" : "Admin token required",
    );
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function load() {
  if (!token()) {
    $("token-form").hidden = false;
    $("updated").textContent = "Enter the admin token to load data";
    return;
  }
  $("content").classList.add("loading");
  try {
    const [stats, recent] = await Promise.all([
      api(`/admin/stats?window=${encodeURIComponent(state.window)}`),
      api("/admin/requests?limit=12"),
    ]);
    state.stats = stats;
    state.recent = recent.data;
    $("token-form").hidden = true;
    render();
    $("updated").textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    $("updated").textContent = err.message;
  } finally {
    $("content").classList.remove("loading");
  }
}

// ---- scales -------------------------------------------------------------------------------------
function niceMax(max, ticks = 4) {
  if (max <= 0) return { max: ticks, step: 1 };
  const raw = max / ticks;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  return { max: step * Math.ceil(max / step), step };
}

function roundedTopRect(x, y, w, h, r) {
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}

function roundedRightRect(x, y, w, h, r) {
  const rr = Math.min(r, w, h / 2);
  return `M${x},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h - rr} Q${x + w},${y + h} ${x + w - rr},${y + h} H${x} Z`;
}

function yAxis(group, plot, scale) {
  for (let v = 0; v <= scale.max + 1e-9; v += scale.step) {
    const y = plot.top + plot.height - (v / scale.max) * plot.height;
    if (v > 0)
      group.append(
        svg("line", {
          class: "grid-line",
          x1: plot.left,
          x2: plot.left + plot.width,
          y1: y,
          y2: y,
        }),
      );
    group.append(
      svg("text", { x: plot.left - 8, y: y + 3.5, "text-anchor": "end" }, plot.format(v)),
    );
  }
  const base = plot.top + plot.height;
  group.append(
    svg("line", {
      class: "baseline",
      x1: plot.left,
      x2: plot.left + plot.width,
      y1: base,
      y2: base,
    }),
  );
}

function xLabels(group, plot, series, windowMs, x) {
  const every = Math.max(1, Math.ceil(series.length / 6));
  series.forEach((p, i) => {
    if (i % every === 0) {
      group.append(
        svg(
          "text",
          { x: x(i), y: plot.top + plot.height + 16, "text-anchor": "middle" },
          fmt.axisTime(p.ts, windowMs),
        ),
      );
    }
  });
}

function table(headers, rows) {
  return el(
    "table",
    {},
    el(
      "thead",
      {},
      el("tr", {}, ...headers.map(([label, num]) => el("th", num ? { class: "num" } : {}, label))),
    ),
    el(
      "tbody",
      {},
      ...rows.map((r) =>
        el(
          "tr",
          {},
          ...r.map((cell, i) => el("td", headers[i]?.[1] ? { class: "num" } : {}, cell)),
        ),
      ),
    ),
  );
}

// ---- charts -------------------------------------------------------------------------------------
function requestsChart(container, series, windowMs) {
  const width = Math.max(320, container.clientWidth);
  const height = 220;
  const plot = {
    left: 40,
    top: 10,
    width: width - 52,
    height: height - 38,
    format: (v) => fmt.compact(v),
  };
  const ok = cssVar("--series-1");
  const bad = cssVar("--status-critical");
  const scale = niceMax(Math.max(...series.map((p) => p.requests), 1));
  const root = svg("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": "Requests over time, stacked by outcome",
  });
  const axes = svg("g");
  yAxis(axes, plot, scale);
  const slot = plot.width / series.length;
  const barW = Math.min(24, slot * 0.68);
  const x = (i) => plot.left + slot * i + slot / 2;
  xLabels(axes, plot, series, windowMs, x);
  root.append(axes);
  const yOf = (v) => (v / scale.max) * plot.height;
  const base = plot.top + plot.height;

  series.forEach((p, i) => {
    const okCount = p.requests - p.errors;
    const hOk = yOf(okCount);
    const hErr = yOf(p.errors);
    const left = x(i) - barW / 2;
    const marks = svg("g", { class: "mark" });
    if (okCount > 0) {
      const top = base - hOk;
      marks.append(
        p.errors > 0
          ? svg("rect", { x: left, y: top, width: barW, height: hOk, fill: ok })
          : svg("path", { d: roundedTopRect(left, top, barW, hOk, 4), fill: ok }),
      );
    }
    if (p.errors > 0) {
      const gap = okCount > 0 ? 2 : 0; // 2px surface gap between stacked segments
      const top = base - hOk - gap - hErr;
      marks.append(
        svg("path", { d: roundedTopRect(left, top, barW, Math.max(hErr, 2), 4), fill: bad }),
      );
    }
    const hit = svg("rect", {
      class: "hit",
      x: plot.left + slot * i,
      y: plot.top,
      width: slot,
      height: plot.height,
      tabindex: 0,
      "aria-label": `${fmt.axisTime(p.ts, windowMs)}: ${p.requests} requests, ${p.errors} errors`,
    });
    const tip = (e) =>
      showTooltip(e, fmt.when(p.ts, windowMs), [
        [null, fmt.int(p.requests), "requests"],
        [ok, fmt.int(okCount), "successful"],
        [bad, fmt.int(p.errors), "errors"],
        [null, p.requests ? fmt.ms(p.p95LatencyMs) : "–", "p95 latency"],
      ]);
    hit.addEventListener("pointermove", tip);
    hit.addEventListener("focus", tip);
    hit.addEventListener("pointerleave", hideTooltip);
    hit.addEventListener("blur", hideTooltip);
    root.append(hit, marks);
  });
  container.replaceChildren(root);
  $("legend-requests").replaceChildren(
    el("li", {}, el("span", { class: "swatch", style: `background:${ok}` }), "Successful"),
    el("li", {}, el("span", { class: "swatch", style: `background:${bad}` }), "Errors"),
  );
  $("table-requests").replaceChildren(
    table(
      [["Interval start"], ["Requests", true], ["Errors", true], ["p95 latency", true]],
      series.map((p) => [
        fmt.when(p.ts, windowMs),
        fmt.int(p.requests),
        fmt.int(p.errors),
        p.requests ? fmt.ms(p.p95LatencyMs) : "–",
      ]),
    ),
  );
}

function latencyChart(container, series, windowMs) {
  const width = Math.max(280, container.clientWidth);
  const height = 220;
  const plot = {
    left: 46,
    top: 10,
    width: width - 104,
    height: height - 38,
    format: (v) => fmt.ms(v),
  };
  const line = cssVar("--series-1");
  const surface = cssVar("--surface-1");
  const points = series.map((p, i) => ({ ...p, i })).filter((p) => p.requests > 0);
  if (!points.length) {
    container.replaceChildren(el("div", { class: "empty" }, "No requests in this window"));
    $("table-latency").replaceChildren();
    return;
  }
  const scale = niceMax(Math.max(...points.map((p) => p.p95LatencyMs), 1));
  const slot = plot.width / series.length;
  const x = (i) => plot.left + slot * i + slot / 2;
  const y = (v) => plot.top + plot.height - (v / scale.max) * plot.height;
  const root = svg("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": "p95 latency over time",
  });
  const axes = svg("g");
  yAxis(axes, plot, scale);
  xLabels(axes, plot, series, windowMs, x);
  root.append(axes);

  let d = "";
  points.forEach((p, k) => {
    const gap = k === 0 || p.i !== points[k - 1].i + 1;
    d += `${gap ? "M" : "L"}${x(p.i)},${y(p.p95LatencyMs)} `;
  });
  root.append(
    svg("path", {
      d,
      fill: "none",
      stroke: line,
      "stroke-width": 2,
      "stroke-linejoin": "round",
      "stroke-linecap": "round",
    }),
  );
  const last = points.at(-1);
  root.append(
    svg("circle", {
      cx: x(last.i),
      cy: y(last.p95LatencyMs),
      r: 4,
      fill: line,
      stroke: surface,
      "stroke-width": 2,
    }),
  );
  root.append(
    svg(
      "text",
      { class: "ink", x: x(last.i) + 9, y: y(last.p95LatencyMs) + 4 },
      fmt.ms(last.p95LatencyMs),
    ),
  );

  const cross = svg("line", {
    class: "crosshair",
    y1: plot.top,
    y2: plot.top + plot.height,
    visibility: "hidden",
  });
  root.append(cross);
  const overlay = svg("rect", {
    class: "hit",
    x: plot.left,
    y: plot.top,
    width: plot.width,
    height: plot.height,
    tabindex: 0,
    "aria-label": "p95 latency; use the table view for all values",
  });
  overlay.addEventListener("pointermove", (e) => {
    const box = root.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * width;
    const nearest = points.reduce((a, b) =>
      Math.abs(x(b.i) - px) < Math.abs(x(a.i) - px) ? b : a,
    );
    cross.setAttribute("x1", x(nearest.i));
    cross.setAttribute("x2", x(nearest.i));
    cross.setAttribute("visibility", "visible");
    showTooltip(e, fmt.when(nearest.ts, windowMs), [
      [line, fmt.ms(nearest.p95LatencyMs), "p95 latency"],
      [null, fmt.int(nearest.requests), "requests"],
    ]);
  });
  overlay.addEventListener("pointerleave", () => {
    cross.setAttribute("visibility", "hidden");
    hideTooltip();
  });
  root.append(overlay);
  container.replaceChildren(root);
  $("table-latency").replaceChildren(
    table(
      [["Interval start"], ["p95 latency", true], ["Requests", true]],
      points.map((p) => [fmt.when(p.ts, windowMs), fmt.ms(p.p95LatencyMs), fmt.int(p.requests)]),
    ),
  );
}

function rankedBars(container, tableHost, rows, metric, label, tipRows, tableSpec) {
  if (!rows.length) {
    container.replaceChildren(el("div", { class: "empty" }, "No data in this window"));
    tableHost.replaceChildren();
    return;
  }
  const width = Math.max(260, container.clientWidth);
  const rowH = 30;
  const labelW = Math.min(130, width * 0.36);
  const valueW = 64;
  const height = rows.length * rowH + 6;
  const max = Math.max(...rows.map(metric), 1e-9);
  const fill = cssVar("--series-1");
  const root = svg("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": "Ranked bars",
  });
  root.append(svg("line", { class: "baseline", x1: labelW, x2: labelW, y1: 0, y2: height }));
  rows.forEach((r, i) => {
    const y = i * rowH + 7;
    const w = Math.max(2, (metric(r) / max) * (width - labelW - valueW - 8));
    root.append(
      svg("text", { class: "ink", x: labelW - 10, y: y + 12, "text-anchor": "end" }, r.name),
    );
    const hit = svg("rect", {
      class: "hit",
      x: 0,
      y: y - 4,
      width,
      height: rowH,
      tabindex: 0,
      "aria-label": `${r.name}: ${label(r)}`,
    });
    const mark = svg("path", { class: "mark", d: roundedRightRect(labelW + 1, y, w, 16, 4), fill });
    const tip = (e) => showTooltip(e, r.name, tipRows(r, fill));
    hit.addEventListener("pointermove", tip);
    hit.addEventListener("focus", tip);
    hit.addEventListener("pointerleave", hideTooltip);
    hit.addEventListener("blur", hideTooltip);
    root.append(hit, mark, svg("text", { class: "ink", x: labelW + w + 8, y: y + 12 }, label(r)));
  });
  container.replaceChildren(root);
  tableHost.replaceChildren(table(tableSpec.headers, rows.map(tableSpec.row)));
}

// ---- summary, health, recent --------------------------------------------------------------------
function tile(label, value, note) {
  return el(
    "div",
    { class: "tile" },
    el("div", { class: "label" }, label),
    el("div", { class: "value" }, value),
    note ? el("div", { class: "note" }, note) : null,
  );
}

const STATUS = {
  closed: { cls: "good", icon: "✓", text: "Healthy" },
  half_open: { cls: "warning", icon: "!", text: "Probing" },
  open: { cls: "critical", icon: "✕", text: "Circuit open" },
};

function statusBadge(kind, text) {
  const s = STATUS[kind] ?? STATUS.closed;
  return el(
    "span",
    { class: `status ${s.cls}` },
    el("span", { class: "icon", "aria-hidden": "true" }, s.icon),
    text ?? s.text,
  );
}

function render() {
  const s = state.stats;
  const windowMs = WINDOWS[state.window];
  const t = s.totals;
  $("hero-requests").textContent = fmt.compact(t.requests);
  $("hero-hint").textContent =
    `in the last ${document.querySelector(`[data-window="${state.window}"]`).textContent}`;
  $("tiles").replaceChildren(
    tile("Error rate", fmt.pct(t.errorRate), `${fmt.int(t.errors)} failed`),
    tile(
      "p95 latency",
      t.requests ? fmt.ms(t.p95LatencyMs) : "–",
      t.requests ? `p50 ${fmt.ms(t.p50LatencyMs)}` : null,
    ),
    tile(
      "Time to first token",
      t.avgTtftMs == null ? "–" : fmt.ms(t.avgTtftMs),
      "streaming, average",
    ),
    tile(
      "Tokens",
      fmt.compact(t.inputTokens + t.outputTokens),
      `${fmt.compact(t.inputTokens)} in · ${fmt.compact(t.outputTokens)} out`,
    ),
    tile("Estimated cost", fmt.usd(t.costUsd), "from configured prices"),
    tile("Fallbacks", fmt.int(t.fallbacks), `${fmt.int(t.retries)} retries`),
  );
  requestsChart($("chart-requests"), s.timeseries, windowMs);
  latencyChart($("chart-latency"), s.timeseries, windowMs);
  rankedBars(
    $("chart-models"),
    $("table-models"),
    s.byModel,
    (r) => r.requests,
    (r) => fmt.int(r.requests),
    (r, c) => [
      [c, fmt.int(r.requests), "requests"],
      [null, fmt.pct(r.errorRate), "error rate"],
      [null, fmt.ms(r.p95LatencyMs), "p95 latency"],
      [null, fmt.usd(r.costUsd), "cost"],
    ],
    {
      headers: [["Model"], ["Requests", true], ["Error rate", true], ["p95", true], ["Cost", true]],
      row: (r) => [
        r.name,
        fmt.int(r.requests),
        fmt.pct(r.errorRate),
        fmt.ms(r.p95LatencyMs),
        fmt.usd(r.costUsd),
      ],
    },
  );
  const spend = s.byProvider
    .filter((p) => p.name !== "(none)")
    .sort((a, b) => b.costUsd - a.costUsd);
  rankedBars(
    $("chart-spend"),
    $("table-spend"),
    spend,
    (r) => r.costUsd,
    (r) => fmt.usd(r.costUsd),
    (r, c) => [
      [c, fmt.usd(r.costUsd), "spend"],
      [null, fmt.int(r.requests), "requests"],
      [null, fmt.compact(r.inputTokens + r.outputTokens), "tokens"],
    ],
    {
      headers: [["Provider"], ["Spend", true], ["Requests", true], ["Tokens", true]],
      row: (r) => [
        r.name,
        fmt.usd(r.costUsd),
        fmt.int(r.requests),
        fmt.compact(r.inputTokens + r.outputTokens),
      ],
    },
  );

  $("health").replaceChildren(
    ...s.providers.map((p) =>
      el(
        "li",
        {},
        el(
          "div",
          {},
          el("div", { class: "name" }, p.name),
          el("div", { class: "type" }, `${p.type} · ${p.consecutiveFailures} consecutive failures`),
        ),
        statusBadge(p.circuit),
      ),
    ),
  );

  const recent = table(
    [
      ["Time"],
      ["Model"],
      ["Provider"],
      ["Status"],
      ["Latency", true],
      ["Tokens", true],
      ["Cost", true],
      ["Attempts", true],
      ["Path"],
    ],
    state.recent.map((r) => [
      fmt.clock(r.ts),
      r.alias,
      r.provider ?? "–",
      r.status === "ok"
        ? statusBadge("closed", "OK")
        : statusBadge("open", `Error ${r.http_status}`),
      fmt.ms(r.latency_ms),
      r.input_tokens == null ? "–" : fmt.int(r.input_tokens + r.output_tokens),
      r.cost_usd == null ? "–" : fmt.usd(r.cost_usd),
      String(r.attempts),
      `${r.stream ? "stream" : "json"}${r.fallback ? " · fallback" : ""}`,
    ]),
  );
  $("recent").replaceChildren(...recent.childNodes);
}

// ---- wiring -------------------------------------------------------------------------------------
function selectWindow(win) {
  state.window = win;
  localStorage.setItem("gw_window", win);
  for (const b of document.querySelectorAll("[data-window]"))
    b.setAttribute("aria-pressed", String(b.dataset.window === win));
  load();
}

$("token-form").addEventListener("submit", (e) => {
  e.preventDefault();
  sessionStorage.setItem("gw_admin_token", $("token").value.trim());
  $("token").value = "";
  load();
});
for (const b of document.querySelectorAll("[data-window]"))
  b.addEventListener("click", () => selectWindow(b.dataset.window));
$("auto").addEventListener("change", schedule);
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.stats && render(), 150);
});

function schedule() {
  clearInterval(state.timer);
  if ($("auto").checked) state.timer = setInterval(load, 10_000);
}

selectWindow(state.window);
schedule();
