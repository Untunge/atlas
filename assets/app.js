import {
  buildGraph,
  createRpcFetcher,
  normalizePackagePath,
  snapshotHash,
  graphToJSON,
  graphToMarkdown,
} from "../src/atlas.js";

// Atlas registry realm on the Onyx testnet.
const REGISTRY_PATH = "gno.land/r/g1vgwgk9s3sprcklcwf8g2g5duy5z2hspahd5zrd/atlas_registry";
const DEFAULT_RPC = "https://rpc.onyx.testnets.gno.land:443";
// Optional ?rpc= override (e.g. a local shim when recording a demo from a
// network whose egress proxy the browser cannot use). Default is Onyx.
const rpcParam = new URLSearchParams(location.search).get("rpc");
const RPC = rpcParam && /^https?:\/\//.test(rpcParam) ? rpcParam : DEFAULT_RPC;
const GNOWEB = "https://latest.testnets.gno.land";

const $ = (id) => document.getElementById(id);
const statusEl = $("status");
let lastGraph = null;
let selectedPath = null;

$("registry-link").href = `${GNOWEB}/${REGISTRY_PATH.replace(/^gno\.land\//, "")}`;

function setStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle("error", isError);
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function shortLabel(path) {
  const short = path.replace(/^gno\.land\//, "");
  return short.length > 26 ? "…" + short.slice(-25) : short;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KiB`;
}

// --- graph rendering: layered SVG, one column per crawl depth -------------

function renderGraph(graph) {
  const byDepth = new Map();
  for (const n of graph.nodes) {
    if (!byDepth.has(n.depth)) byDepth.set(n.depth, []);
    byDepth.get(n.depth).push(n);
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const colW = 248, rowH = 66, nodeW = 216, nodeH = 50, padX = 18, padY = 34;
  const maxRows = Math.max(...depths.map((d) => byDepth.get(d).length));
  const width = padX * 2 + depths.length * colW - (colW - nodeW);
  const height = padY + maxRows * rowH + 12;
  const pos = new Map();
  depths.forEach((depth, col) => {
    const layer = byDepth.get(depth);
    const yOffset = padY + ((maxRows - layer.length) * rowH) / 2;
    layer.forEach((n, row) => {
      pos.set(n.path, { x: padX + col * colW, y: yOffset + row * rowH });
    });
  });

  const selected = graph.nodes.find((n) => n.path === selectedPath) ?? null;
  const blast = new Set(selected ? selected.blastRadius : []);

  let svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Dependency graph of ${esc(graph.seed)}">`;
  svg += `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#5b7aa6"/></marker>` +
    `<marker id="arrow-blast" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#f5b942"/></marker></defs>`;
  depths.forEach((depth, col) => {
    svg += `<text x="${padX + col * colW + nodeW / 2}" y="20" text-anchor="middle" fill="#9db0c7" font-size="12" font-weight="700">depth ${depth}</text>`;
  });
  for (const e of graph.edges) {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + nodeW, y1 = a.y + nodeH / 2;
    const x2 = b.x, y2 = b.y + nodeH / 2;
    const isBlastEdge = selected && (e.to === selected.path || blast.has(e.to)) &&
      (e.from === selected.path || blast.has(e.from));
    const cls = selected ? (isBlastEdge ? "edge blast-edge" : "edge dim") : "edge";
    const marker = isBlastEdge ? "arrow-blast" : "arrow";
    if (e.from === e.to) {
      svg += `<path class="${cls}" marker-end="url(#${marker})" d="M ${a.x + nodeW - 30} ${a.y} C ${a.x + nodeW + 26} ${a.y - 30}, ${a.x + nodeW + 26} ${a.y + nodeH + 8}, ${a.x + nodeW - 8} ${a.y + nodeH - 6}"/>`;
    } else {
      const bend = Math.max(36, Math.abs(x2 - x1) / 2);
      svg += `<path class="${cls}" marker-end="url(#${marker})" d="M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2 - 4} ${y2}"/>`;
    }
  }
  for (const n of graph.nodes) {
    const p = pos.get(n.path);
    const cls = ["node", n.kind, n.status === "ok" ? "" : n.status,
      n.path === selectedPath ? "selected" : "",
      blast.has(n.path) ? "in-blast" : "",
      selected && n.path !== selectedPath && !blast.has(n.path) ? "dim" : "",
    ].join(" ");
    const sub = n.status === "ok"
      ? `${n.fileCount} files · ${n.totalLines} lines`
      : n.status;
    svg += `<g class="${cls}" data-path="${esc(n.path)}" tabindex="0" role="button" aria-label="${esc(n.path)}">` +
      `<title>${esc(n.path)}</title>` +
      `<rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="10"></rect>` +
      `<text x="${p.x + 12}" y="${p.y + 21}">${esc(shortLabel(n.path))}</text>` +
      `<text class="sub" x="${p.x + 12}" y="${p.y + 39}">${esc(n.kind)} · ${esc(sub)}</text>` +
      (n.blastRadiusSize > 0
        ? `<text class="badge" x="${p.x + nodeW - 12}" y="${p.y + 21}" text-anchor="end">blast ${n.blastRadiusSize}</text>`
        : "") +
      `</g>`;
  }
  svg += "</svg>";
  $("graph-wrap").innerHTML = svg;
  $("graph-wrap").querySelectorAll(".node").forEach((el) => {
    el.addEventListener("click", () => selectNode(el.dataset.path));
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); selectNode(el.dataset.path); }
    });
  });
}

function renderDetail(graph) {
  const box = $("detail");
  const n = graph.nodes.find((x) => x.path === selectedPath);
  if (!n) { box.hidden = true; box.innerHTML = ""; return; }
  const imports = graph.edges.filter((e) => e.from === n.path).map((e) => e.to);
  const gnoweb = `${GNOWEB}/${n.path.replace(/^gno\.land\//, "")}`;
  box.hidden = false;
  box.innerHTML =
    `<h3>${esc(n.path)}</h3>` +
    `<div class="grid">` +
    `<span>kind <b>${esc(n.kind)}</b></span>` +
    `<span>depth <b>${n.depth}</b></span>` +
    `<span>status <b>${esc(n.status)}</b></span>` +
    `<span>files <b>${n.fileCount}</b></span>` +
    `<span>lines <b>${n.totalLines}</b></span>` +
    `<span>size <b>${fmtBytes(n.totalBytes)}</b></span>` +
    `<span>imports <b>${n.outDegree}</b></span>` +
    `<span>imported by <b>${n.inDegree}</b></span>` +
    `<span>blast radius <b>${n.blastRadiusSize}</b></span>` +
    `</div>` +
    (n.error ? `<p class="muted small">Fetch error: ${esc(n.error)}</p>` : "") +
    (n.blastRadius.length
      ? `<p class="small"><strong>Blast radius</strong> — transitive dependents in this crawl; if this package changes, these feel it:</p><ul>` +
        n.blastRadius.map((p) => `<li>${esc(p)}</li>`).join("") + `</ul>`
      : `<p class="small muted">Blast radius is empty inside this crawl — nothing mapped here depends on it.</p>`) +
    (imports.length
      ? `<p class="small"><strong>Imports:</strong></p><ul>` +
        imports.map((p) => `<li>${esc(p)}</li>`).join("") + `</ul>`
      : "") +
    `<div class="row">` +
    `<button class="chip" id="detail-remap">Map from here</button>` +
    `<a class="chip" href="${esc(gnoweb)}" target="_blank" rel="noopener" style="text-decoration:none">Open on gnoweb</a>` +
    `</div>`;
  $("detail-remap").addEventListener("click", () => {
    $("realm-path").value = n.path;
    mapRealm();
  });
}

function renderTable(graph) {
  const rows = [...graph.nodes].sort(
    (a, b) => b.blastRadiusSize - a.blastRadiusSize || a.depth - b.depth || a.path.localeCompare(b.path),
  );
  $("node-table").querySelector("tbody").innerHTML = rows.map((n) =>
    `<tr data-path="${esc(n.path)}" class="${n.path === selectedPath ? "selected" : ""}">` +
    `<td class="path">${esc(n.path)}</td><td>${esc(n.kind)}</td><td>${n.depth}</td>` +
    `<td>${n.fileCount}</td><td>${n.totalLines}</td><td>${n.outDegree}</td>` +
    `<td>${n.inDegree}</td><td><strong>${n.blastRadiusSize}</strong></td></tr>`,
  ).join("");
  $("node-table").querySelectorAll("tbody tr").forEach((tr) =>
    tr.addEventListener("click", () => selectNode(tr.dataset.path)));
}

function selectNode(path) {
  selectedPath = selectedPath === path ? null : path;
  if (!lastGraph) return;
  renderGraph(lastGraph);
  renderDetail(lastGraph);
  renderTable(lastGraph);
}

async function renderResult(graph) {
  lastGraph = graph;
  selectedPath = null;
  $("result").hidden = false;
  $("result-title").textContent = `Dependency map — ${graph.seed}`;
  const s = graph.stats;
  const stats = [
    [s.nodeCount, "packages mapped"],
    [s.edgeCount, "import edges"],
    [s.fetchedCount, "fetched from chain"],
    [s.totalLines.toLocaleString("en-US"), "source lines read"],
    [s.largestBlastRadius.size, `largest blast radius (${shortLabel(s.largestBlastRadius.path)})`],
    [s.cycleCount, "import cycles"],
  ];
  $("stats").innerHTML = stats.map(([v, label]) =>
    `<div class="stat"><b>${esc(v)}</b><span>${esc(label)}</span></div>`).join("");

  const trunc = $("truncation");
  if (graph.truncated) {
    trunc.hidden = false;
    trunc.textContent =
      `Crawl truncated — ${graph.truncationReasons.join("; ")}` +
      (graph.omittedCount ? ` (${graph.omittedCount} target(s) omitted)` : "") +
      `. Blast radii are lower bounds. Raise the limits above to see more.`;
  } else {
    trunc.hidden = true;
  }
  const cyc = $("cycles");
  if (graph.cycles.length > 0) {
    cyc.hidden = false;
    cyc.textContent = "Import cycles detected: " +
      graph.cycles.map((c) => c.join(" → ") + " → " + c[0]).join(" · ");
  } else {
    cyc.hidden = true;
  }

  renderGraph(graph);
  renderDetail(graph);
  renderTable(graph);

  const hash = await snapshotHash(graph);
  $("snapshot-hash").textContent = `Snapshot SHA-256: ${hash}`;
  $("anchor-cmd").textContent =
    `gnokey maketx call -pkgpath "${REGISTRY_PATH}" -func RegisterSnapshot \\\n` +
    `  -args "${graph.seed}" -args "${hash}" -args "${s.nodeCount}" -args "${s.edgeCount}" \\\n` +
    `  -gas-fee 5000ugnot -gas-wanted 2000000 -chainid onyx-1 \\\n` +
    `  -remote ${DEFAULT_RPC} <your-key>`;
  $("result").scrollIntoView({ behavior: "smooth", block: "start" });
}

function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}
$("export-json").addEventListener("click", () => {
  if (lastGraph) download("atlas-graph.json", graphToJSON(lastGraph), "application/json");
});
$("export-md").addEventListener("click", () => {
  if (lastGraph) download("atlas-graph.md", graphToMarkdown(lastGraph), "text/markdown");
});
$("copy-anchor").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("anchor-cmd").textContent);
  setStatus("Anchor command copied.");
});

// --- actions ----------------------------------------------------------------

const fetchPackage = createRpcFetcher(RPC);

async function mapRealm() {
  let seed;
  try {
    seed = normalizePackagePath($("realm-path").value);
  } catch (err) {
    setStatus(err.message, true);
    return;
  }
  $("realm-path").value = seed;
  const btn = $("map-btn");
  btn.disabled = true;
  setStatus(`Crawling ${seed} from Onyx…`);
  try {
    const graph = await buildGraph(seed, fetchPackage, {
      maxDepth: Number($("max-depth").value),
      maxNodes: Number($("max-nodes").value),
      onProgress: ({ path, known }) =>
        setStatus(`Crawling… fetched ${path} (${known} packages known so far)`),
    });
    if (graph.nodes[0]?.status === "error") {
      setStatus(`Could not fetch ${seed}: ${graph.nodes[0].error}. Check the path — is it deployed and activated on Onyx?`, true);
      $("result").hidden = true;
      return;
    }
    await renderResult(graph);
    setStatus(
      `Mapped ${graph.stats.nodeCount} packages, ${graph.stats.edgeCount} import edges` +
      (graph.truncated ? " (truncated — see note below)." : "."),
    );
  } catch (err) {
    setStatus(`Mapping failed: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

$("map-btn").addEventListener("click", mapRealm);
$("realm-path").addEventListener("keydown", (e) => { if (e.key === "Enter") mapRealm(); });
document.querySelectorAll(".sample-path").forEach((b) =>
  b.addEventListener("click", () => { $("realm-path").value = b.dataset.path; mapRealm(); }));

// Deep link: ?seed=gno.land/r/... — otherwise map the default example so
// the first screen already shows a live graph.
const seedParam = new URLSearchParams(location.search).get("seed");
if (seedParam) $("realm-path").value = seedParam;
mapRealm();
