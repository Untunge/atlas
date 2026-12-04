// Atlas — Realm Dependency Cartographer (graph engine).
//
// Pure ES module, zero dependencies: runs in Node 24 and in the browser.
//
// On Gno.land, package source lives on-chain, so the import graph of a
// realm can be read straight from the chain. This engine:
//   1. fetches a package's .gno files (via the Onyx RPC `vm/qfile` ABCI
//      query, or any injected fetcher with the same shape),
//   2. parses `import` declarations out of the source — comments and
//      string/rune/raw literals are masked first, so an import mentioned
//      in a comment or a string is never counted,
//   3. crawls breadth-first over `gno.land/r/...` and `gno.land/p/...`
//      imports with explicit depth and node limits (truncation is
//      reported honestly in the result, never silently),
//   4. computes per-node metrics (files, lines, bytes, in/out degree,
//      depth), transitive dependents ("blast radius": everything in the
//      crawled graph that would feel a change to this package), and
//      import cycles (strongly connected components),
//   5. serializes a canonical, timestamp-free snapshot whose SHA-256
//      hash can be anchored on-chain in the Atlas registry realm.
//
// Honest limits: import parsing is a careful lexical heuristic, not the
// Gno compiler. It understands every import form Gno/Go source uses
// (single, grouped, aliased, blank `_`, dot `.`), but it does not
// type-check, and a crawl is bounded — blast radius is computed over
// the crawled subgraph only, so it is a lower bound on the true
// dependent set whenever the crawl was truncated.

export const DEFAULT_MAX_DEPTH = 3;
export const DEFAULT_MAX_NODES = 60;
export const SNAPSHOT_VERSION = 1;

const GNO_PACKAGE_RE = /^gno\.land\/[rp]\/[A-Za-z0-9][A-Za-z0-9._\-/]*$/;

// ---------------------------------------------------------------------------
// Path handling
// ---------------------------------------------------------------------------

/**
 * Normalize user input into a canonical package path.
 * Accepts "gno.land/r/gnoland/wugnot", "r/gnoland/wugnot", a gnoweb URL
 * such as "https://latest.testnets.gno.land/r/gnoland/wugnot", with or
 * without a trailing slash. Throws on anything that is not a plausible
 * gno.land realm/package path.
 */
export function normalizePackagePath(input) {
  if (typeof input !== "string") throw new Error("package path must be a string");
  let path = input.trim();
  path = path.replace(/^https?:\/\/[^/]+\//, ""); // strip gnoweb host
  path = path.replace(/^\/+/, "").replace(/\/+$/, "");
  if (/^[rp]\//.test(path)) path = "gno.land/" + path;
  if (path.includes("..") || path.includes("//") || /\s/.test(path)) {
    throw new Error(`invalid package path: ${input}`);
  }
  if (!GNO_PACKAGE_RE.test(path)) {
    throw new Error(
      `invalid package path: ${input} (expected e.g. gno.land/r/gnoland/wugnot)`,
    );
  }
  return path;
}

/** True for on-chain package paths Atlas crawls (realms and packages). */
export function isGnoPackagePath(path) {
  return typeof path === "string" && GNO_PACKAGE_RE.test(path);
}

/** "realm" for gno.land/r/..., "package" for gno.land/p/..., else "other". */
export function packageKind(path) {
  if (path.startsWith("gno.land/r/")) return "realm";
  if (path.startsWith("gno.land/p/")) return "package";
  return "other";
}

// ---------------------------------------------------------------------------
// Source masking + import parsing
// ---------------------------------------------------------------------------

/**
 * Blank out comments and the interiors of string/rune/raw literals,
 * preserving length, offsets, and newlines. Literal delimiters stay, and
 * every literal is recorded with its span and decoded value, so the
 * import parser can find the `import` keyword in masked text (where a
 * mention inside a comment or string cannot appear) and then read the
 * real path literals that follow it.
 */
export function maskSource(content) {
  const chars = content.split("");
  const literals = [];
  const blank = (i) => {
    if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
  };
  let i = 0;
  const n = content.length;
  while (i < n) {
    const c = content[i];
    const next = i + 1 < n ? content[i + 1] : "";
    if (c === "/" && next === "/") {
      while (i < n && content[i] !== "\n") blank(i++);
    } else if (c === "/" && next === "*") {
      blank(i); blank(i + 1); i += 2;
      while (i < n && !(content[i] === "*" && content[i + 1] === "/")) blank(i++);
      if (i < n) { blank(i); blank(i + 1); i += 2; }
    } else if (c === '"' || c === "'") {
      const quote = c;
      const start = i;
      i++;
      let value = "";
      while (i < n && content[i] !== quote && content[i] !== "\n") {
        if (content[i] === "\\" && i + 1 < n && content[i + 1] !== "\n") {
          value += unescapeChar(content[i + 1]);
          blank(i); blank(i + 1); i += 2;
        } else {
          value += content[i];
          blank(i); i++;
        }
      }
      if (i < n && content[i] === quote) i++;
      literals.push({ start, end: i, value, kind: quote === '"' ? "string" : "rune" });
    } else if (c === "`") {
      const start = i;
      i++;
      let value = "";
      while (i < n && content[i] !== "`") {
        value += content[i];
        blank(i); i++;
      }
      if (i < n) i++;
      literals.push({ start, end: i, value, kind: "raw" });
    } else {
      i++;
    }
  }
  return { masked: chars.join(""), literals };
}

function unescapeChar(c) {
  switch (c) {
    case "n": return "\n";
    case "t": return "\t";
    case "r": return "\r";
    default: return c; // \" \\ \' and anything else: the char itself
  }
}

function lineOf(content, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content[i] === "\n") line++;
  }
  return line;
}

/**
 * Parse every import declaration in one .gno source file.
 * Returns [{ path, alias, kind, line }] in source order, where kind is
 * "plain" | "named" | "blank" | "dot" and alias is the local name for
 * named imports (null otherwise). Standard-library imports are included;
 * callers filter with isGnoPackagePath. Imports mentioned inside
 * comments or string literals are never returned.
 */
export function parseImports(content) {
  const { masked, literals } = maskSource(content);
  const strings = literals.filter((l) => l.kind === "string" || l.kind === "raw");
  const imports = [];
  const keywordRe = /\bimport\b/g;
  let m;
  while ((m = keywordRe.exec(masked)) !== null) {
    let pos = m.index + "import".length;
    // Skip whitespace (including newlines) after the keyword.
    while (pos < masked.length && /\s/.test(masked[pos])) pos++;
    if (masked[pos] === "(") {
      // Grouped import: every string literal up to the matching paren.
      const close = matchParen(masked, pos);
      const end = close === -1 ? masked.length : close;
      for (const lit of strings) {
        if (lit.start > pos && lit.start < end) {
          imports.push(describeImport(masked, lit, content));
        }
      }
      keywordRe.lastIndex = end;
    } else {
      // Single import: the next string literal, if it starts on the
      // same logical statement (before any other token that would end
      // the declaration). An alias/blank/dot may precede it.
      const lit = strings.find((l) => l.start >= pos);
      if (!lit) break;
      const between = masked.slice(pos, lit.start);
      if (/^[\sA-Za-z0-9_.]*$/.test(between)) {
        imports.push(describeImport(masked, lit, content));
        keywordRe.lastIndex = lit.end;
      }
    }
  }
  return imports;
}

function describeImport(masked, lit, content) {
  // Look backwards from the literal over spaces/tabs (not newlines: an
  // alias sits on the same line as its path) for an alias token.
  let j = lit.start - 1;
  while (j >= 0 && (masked[j] === " " || masked[j] === "\t" || masked[j] === "\r")) j--;
  let alias = null;
  let kind = "plain";
  if (j >= 0 && /[A-Za-z0-9_.]/.test(masked[j])) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_.]/.test(masked[k])) k--;
    const token = masked.slice(k + 1, j + 1);
    if (token === "_") kind = "blank";
    else if (token === ".") kind = "dot";
    else if (token !== "import") { kind = "named"; alias = token; }
  }
  return { path: lit.value, alias, kind, line: lineOf(content, lit.start) };
}

function matchParen(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Graph construction
// ---------------------------------------------------------------------------

function countLines(content) {
  if (content === "") return 0;
  let lines = 0;
  for (let i = 0; i < content.length; i++) if (content[i] === "\n") lines++;
  return content.endsWith("\n") ? lines : lines + 1;
}

const encoder = new TextEncoder();

/**
 * Crawl the dependency graph of `seedPath` breadth-first.
 *
 * `fetchPackage(path)` must resolve to `{ files: [{ name, content }] }`
 * (the .gno source files of that package) or throw. Use
 * createRpcFetcher() for the live Onyx chain, or inject fixtures in
 * tests.
 *
 * Limits: packages are fetched up to `maxDepth` edges from the seed
 * (seed is depth 0). Import targets beyond that depth appear as
 * "frontier" stub nodes (status "frontier", not fetched). At most
 * `maxNodes` nodes are kept in total; further targets are omitted and
 * counted in `omittedCount`. Either limit sets `truncated: true` with
 * human-readable `truncationReasons`. A package that fails to fetch
 * becomes a node with status "error" and is not expanded.
 *
 * The result is fully deterministic: nodes sorted by (depth, path),
 * edges sorted, cycles sorted — independent of fetch completion order.
 */
export async function buildGraph(seedInput, fetchPackage, options = {}) {
  const seed = normalizePackagePath(seedInput);
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const onProgress = options.onProgress ?? null;
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new Error("maxDepth must be a non-negative integer");
  }
  if (!Number.isInteger(maxNodes) || maxNodes < 1) {
    throw new Error("maxNodes must be a positive integer");
  }

  const nodes = new Map(); // path -> node record (mutable during crawl)
  const edges = new Set(); // "from\0to"
  let omittedCount = 0;
  const truncationReasons = new Set();

  const makeNode = (path, depth, status) => ({
    path,
    kind: packageKind(path),
    depth,
    status, // "ok" | "error" | "frontier"
    error: null,
    fileCount: 0,
    totalLines: 0,
    totalBytes: 0,
    imports: [], // sorted unique gno.land targets found in source
    inDegree: 0,
    outDegree: 0,
    blastRadius: [],
    blastRadiusSize: 0,
  });

  nodes.set(seed, makeNode(seed, 0, "frontier"));
  let frontier = [seed];

  for (let depth = 0; depth <= maxDepth && frontier.length > 0; depth++) {
    // Deterministic level order; fetch the whole level in parallel.
    const level = [...frontier].sort();
    frontier = [];
    // Bounded-concurrency fetch (default 3): public RPCs and proxies
    // drop connections under wide parallel bursts; results stay in
    // deterministic level order regardless of completion order.
    const concurrency = Math.max(1, options.concurrency ?? 3);
    const results = new Array(level.length);
    let nextIndex = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, level.length) }, async () => {
        while (nextIndex < level.length) {
          const i = nextIndex++;
          const path = level[i];
          try {
            const pkg = await fetchPackage(path);
            results[i] = { path, files: pkg?.files ?? [], error: null };
          } catch (err) {
            results[i] = { path, files: [], error: String(err?.message ?? err) };
          }
        }
      }),
    );
    for (const { path, files, error } of results) {
      const node = nodes.get(path);
      if (error !== null) {
        node.status = "error";
        node.error = error.split("\n")[0].slice(0, 200);
        continue;
      }
      node.status = "ok";
      node.fileCount = files.length;
      const targets = new Set();
      for (const file of files) {
        node.totalLines += countLines(file.content);
        node.totalBytes += encoder.encode(file.content).length;
        for (const imp of parseImports(file.content)) {
          if (isGnoPackagePath(imp.path)) targets.add(imp.path);
        }
      }
      node.imports = [...targets].sort();
      for (const target of node.imports) {
        if (!nodes.has(target)) {
          if (nodes.size >= maxNodes) {
            omittedCount++;
            truncationReasons.add(
              `node limit reached (${maxNodes}); some import targets were omitted`,
            );
            continue;
          }
          const childDepth = depth + 1;
          nodes.set(target, makeNode(target, childDepth, "frontier"));
          if (childDepth <= maxDepth) {
            frontier.push(target);
          } else {
            truncationReasons.add(
              `depth limit reached (${maxDepth}); frontier packages were not fetched`,
            );
          }
        }
        edges.add(path + "\0" + target);
      }
      if (onProgress) {
        onProgress({ path, depth, fetched: [...nodes.values()].filter((n) => n.status === "ok").length, known: nodes.size });
      }
    }
  }

  const edgeList = [...edges]
    .map((e) => {
      const [from, to] = e.split("\0");
      return { from, to };
    })
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));

  // Degrees + reverse adjacency for blast radius.
  const dependents = new Map([...nodes.keys()].map((p) => [p, []]));
  for (const { from, to } of edgeList) {
    nodes.get(from).outDegree++;
    nodes.get(to).inDegree++;
    dependents.get(to).push(from);
  }
  for (const node of nodes.values()) {
    const seen = new Set();
    const stack = [...dependents.get(node.path)];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === node.path || seen.has(cur)) continue;
      seen.add(cur);
      for (const up of dependents.get(cur)) stack.push(up);
    }
    node.blastRadius = [...seen].sort();
    node.blastRadiusSize = node.blastRadius.length;
  }

  const cycles = findCycles([...nodes.keys()], edgeList);
  const nodeList = [...nodes.values()].sort(
    (a, b) => a.depth - b.depth || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  const okNodes = nodeList.filter((n) => n.status === "ok");
  let largestBlast = { path: seed, size: 0 };
  for (const n of nodeList) {
    if (n.blastRadiusSize > largestBlast.size) {
      largestBlast = { path: n.path, size: n.blastRadiusSize };
    }
  }

  return {
    seed,
    limits: { maxDepth, maxNodes },
    truncated: truncationReasons.size > 0,
    truncationReasons: [...truncationReasons].sort(),
    omittedCount,
    nodes: nodeList,
    edges: edgeList,
    cycles,
    stats: {
      nodeCount: nodeList.length,
      edgeCount: edgeList.length,
      fetchedCount: okNodes.length,
      errorCount: nodeList.filter((n) => n.status === "error").length,
      frontierCount: nodeList.filter((n) => n.status === "frontier").length,
      cycleCount: cycles.length,
      maxDepthReached: nodeList.reduce((m, n) => Math.max(m, n.depth), 0),
      totalFiles: okNodes.reduce((s, n) => s + n.fileCount, 0),
      totalLines: okNodes.reduce((s, n) => s + n.totalLines, 0),
      totalBytes: okNodes.reduce((s, n) => s + n.totalBytes, 0),
      largestBlastRadius: largestBlast,
    },
  };
}

/**
 * Import cycles via Tarjan's strongly-connected-components: every SCC
 * with more than one member is a cycle, as is a self-import. Returns a
 * sorted list of sorted path lists.
 */
export function findCycles(paths, edges) {
  const adjacency = new Map(paths.map((p) => [p, []]));
  const selfLoops = new Set();
  for (const { from, to } of edges) {
    if (!adjacency.has(from) || !adjacency.has(to)) continue;
    if (from === to) selfLoops.add(from);
    else adjacency.get(from).push(to);
  }
  for (const list of adjacency.values()) list.sort();

  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];
  let counter = 0;

  // Iterative Tarjan to avoid recursion limits on deep graphs.
  for (const root of [...paths].sort()) {
    if (index.has(root)) continue;
    const work = [{ node: root, child: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter++;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const children = adjacency.get(frame.node);
      if (frame.child < children.length) {
        const next = children[frame.child++];
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter);
          counter++;
          stack.push(next);
          onStack.add(next);
          work.push({ node: next, child: 0 });
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node), index.get(next)));
        }
      } else {
        work.pop();
        if (work.length > 0) {
          const parent = work[work.length - 1].node;
          low.set(parent, Math.min(low.get(parent), low.get(frame.node)));
        }
        if (low.get(frame.node) === index.get(frame.node)) {
          const scc = [];
          let member;
          do {
            member = stack.pop();
            onStack.delete(member);
            scc.push(member);
          } while (member !== frame.node);
          if (scc.length > 1) cycles.push(scc.sort());
        }
      }
    }
  }
  for (const p of selfLoops) cycles.push([p]);
  cycles.sort((a, b) => (a.join("\0") < b.join("\0") ? -1 : 1));
  return cycles;
}

// ---------------------------------------------------------------------------
// Canonical snapshot + hash + exports
// ---------------------------------------------------------------------------

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

/**
 * Canonical, timestamp-free serialization of a graph snapshot. Two
 * crawls of the same on-chain state with the same limits produce the
 * identical string (and therefore the identical SHA-256), regardless of
 * fetch order or when the crawl ran.
 */
export function canonicalSnapshot(graph) {
  return stableStringify({
    version: SNAPSHOT_VERSION,
    seed: graph.seed,
    limits: graph.limits,
    truncated: graph.truncated,
    omittedCount: graph.omittedCount,
    nodes: graph.nodes.map((n) => ({
      path: n.path,
      kind: n.kind,
      depth: n.depth,
      status: n.status,
      fileCount: n.fileCount,
      totalLines: n.totalLines,
      totalBytes: n.totalBytes,
      inDegree: n.inDegree,
      outDegree: n.outDegree,
      blastRadiusSize: n.blastRadiusSize,
    })),
    edges: graph.edges,
    cycles: graph.cycles,
  });
}

/** SHA-256 hex of a UTF-8 string (WebCrypto: browser + Node 24). */
export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 hex of the canonical snapshot — the value anchored on-chain. */
export async function snapshotHash(graph) {
  return sha256Hex(canonicalSnapshot(graph));
}

export function graphToJSON(graph) {
  return JSON.stringify(graph, null, 2) + "\n";
}

export function graphToMarkdown(graph) {
  const s = graph.stats;
  const lines = [];
  lines.push(`# Atlas dependency map — ${graph.seed}`);
  lines.push("");
  lines.push(
    `${s.nodeCount} packages · ${s.edgeCount} import edges · ` +
      `${s.fetchedCount} fetched · ${s.frontierCount} frontier (not fetched) · ` +
      `${s.errorCount} errors · ${s.cycleCount} cycles`,
  );
  lines.push(
    `Crawl limits: depth ≤ ${graph.limits.maxDepth}, nodes ≤ ${graph.limits.maxNodes}. ` +
      (graph.truncated
        ? `Truncated: ${graph.truncationReasons.join("; ")}.`
        : "Not truncated."),
  );
  lines.push(
    `Largest blast radius: ${s.largestBlastRadius.path} ` +
      `(${s.largestBlastRadius.size} transitive dependents in the crawled graph).`,
  );
  lines.push("");
  lines.push("| Package | Kind | Depth | Status | Files | Lines | Bytes | Imports | Imported by | Blast radius |");
  lines.push("| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const n of graph.nodes) {
    lines.push(
      `| ${n.path} | ${n.kind} | ${n.depth} | ${n.status} | ${n.fileCount} | ` +
        `${n.totalLines} | ${n.totalBytes} | ${n.outDegree} | ${n.inDegree} | ${n.blastRadiusSize} |`,
    );
  }
  lines.push("");
  lines.push("## Import edges");
  lines.push("");
  if (graph.edges.length === 0) lines.push("No gno.land imports found.");
  for (const e of graph.edges) lines.push(`- ${e.from} → ${e.to}`);
  lines.push("");
  lines.push("## Cycles");
  lines.push("");
  if (graph.cycles.length === 0) lines.push("No import cycles in the crawled graph.");
  for (const c of graph.cycles) lines.push(`- ${c.join(" → ")} → ${c[0]}`);
  lines.push("");
  lines.push(
    "_Blast radius counts transitive dependents inside the crawled subgraph only; " +
      "with truncation it is a lower bound. Generated by Atlas._",
  );
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Live chain fetcher (Onyx RPC, vm/qfile)
// ---------------------------------------------------------------------------

export const DEFAULT_RPC = "https://rpc.onyx.testnets.gno.land:443";

/**
 * Build a fetchPackage(path) that reads source from a Gno chain RPC.
 * The Onyx RPC answers CORS-open, so this works from any static page.
 * Test files (*_test.gno, *_filetest.gno) are excluded: they are not
 * part of the deployed package's import graph.
 */
export function createRpcFetcher(rpcUrl = DEFAULT_RPC, fetchImpl = globalThis.fetch) {
  async function abciQuery(path, data) {
    // Read-only query: safe to retry on transport failure / HTTP 5xx.
    let res;
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        res = await fetchImpl(rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "abci_query",
            params: { path, data: base64Encode(data) },
          }),
        });
        if (res.ok || res.status < 500) break;
        lastErr = new Error(`RPC returned HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    if (!res || !res.ok) throw lastErr ?? new Error("RPC request failed");
    const json = await res.json();
    if (json.error) throw new Error(json.error.message || "RPC error");
    const base = json?.result?.response?.ResponseBase;
    if (!base) throw new Error("Unexpected RPC response shape");
    if (base.Error) {
      const first = String(base.Log || "query error").split("\n").filter(Boolean)[0];
      throw new Error(first || "query error");
    }
    if (!base.Data) throw new Error("Empty response — package not found or not activated");
    return base64DecodeUtf8(base.Data);
  }

  return async function fetchPackage(pkgPath) {
    const listing = await abciQuery("vm/qfile", pkgPath);
    const names = listing.split("\n").map((s) => s.trim()).filter(Boolean);
    const gnoFiles = names.filter(
      (n) => n.endsWith(".gno") && !n.endsWith("_test.gno") && !n.endsWith("_filetest.gno"),
    );
    const files = [];
    for (const name of gnoFiles) {
      files.push({ name, content: await abciQuery("vm/qfile", `${pkgPath}/${name}`) });
    }
    return { files };
  };
}

function base64Encode(text) {
  // Package paths are ASCII, so btoa is safe in the browser; Node has Buffer.
  if (typeof Buffer !== "undefined") return Buffer.from(text, "utf8").toString("base64");
  return btoa(text);
}

function base64DecodeUtf8(b64) {
  if (typeof Buffer !== "undefined") return Buffer.from(b64, "base64").toString("utf8");
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
