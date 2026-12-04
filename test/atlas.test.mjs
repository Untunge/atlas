import { test } from "node:test";
import assert from "node:assert/strict";

import {
  normalizePackagePath,
  isGnoPackagePath,
  packageKind,
  maskSource,
  parseImports,
  buildGraph,
  findCycles,
  canonicalSnapshot,
  snapshotHash,
  sha256Hex,
  graphToJSON,
  graphToMarkdown,
} from "../src/atlas.js";

// --- path normalization -----------------------------------------------------

test("normalizePackagePath accepts canonical, short, and gnoweb forms", () => {
  assert.equal(normalizePackagePath("gno.land/r/gnoland/wugnot"), "gno.land/r/gnoland/wugnot");
  assert.equal(normalizePackagePath("  r/gnoland/wugnot/  "), "gno.land/r/gnoland/wugnot");
  assert.equal(normalizePackagePath("p/nt/avl/v0"), "gno.land/p/nt/avl/v0");
  assert.equal(
    normalizePackagePath("https://latest.testnets.gno.land/r/sys/users"),
    "gno.land/r/sys/users",
  );
  assert.equal(normalizePackagePath("/r/sys/users"), "gno.land/r/sys/users");
});

test("normalizePackagePath rejects junk", () => {
  for (const bad of ["", "hello", "gno.land/", "gno.land/x/foo", "gno.land/r/../etc",
                     "gno.land/r/has space", "example.com/r/foo", 42, null]) {
    assert.throws(() => normalizePackagePath(bad), /invalid|must be a string/);
  }
});

test("isGnoPackagePath and packageKind classify paths", () => {
  assert.equal(isGnoPackagePath("gno.land/r/gnoland/wugnot"), true);
  assert.equal(isGnoPackagePath("gno.land/p/nt/avl/v0"), true);
  assert.equal(isGnoPackagePath("strconv"), false);
  assert.equal(isGnoPackagePath("chain/banker"), false);
  assert.equal(packageKind("gno.land/r/a/b"), "realm");
  assert.equal(packageKind("gno.land/p/a/b"), "package");
  assert.equal(packageKind("strconv"), "other");
});

// --- masking ----------------------------------------------------------------

test("maskSource blanks comments and literal interiors, keeps offsets", () => {
  const src = 'a := "secret" // hidden\n/* block\ncomment */ b := `raw`';
  const { masked, literals } = maskSource(src);
  assert.equal(masked.length, src.length);
  assert.ok(!masked.includes("secret"));
  assert.ok(!masked.includes("hidden"));
  assert.ok(!masked.includes("block"));
  assert.ok(!masked.includes("raw"));
  assert.equal(masked.split("\n").length, src.split("\n").length);
  assert.deepEqual(literals.map((l) => l.value), ["secret", "raw"]);
});

test("maskSource handles escaped quotes inside strings", () => {
  const src = 's := "a \\"quoted\\" word" + "b"';
  const { literals } = maskSource(src);
  assert.deepEqual(literals.map((l) => l.value), ['a "quoted" word', "b"]);
});

// --- import parsing ---------------------------------------------------------

test("parseImports: single plain import", () => {
  const src = 'package x\n\nimport "gno.land/r/gnoland/wugnot"\n';
  assert.deepEqual(parseImports(src), [
    { path: "gno.land/r/gnoland/wugnot", alias: null, kind: "plain", line: 3 },
  ]);
});

test("parseImports: grouped imports with stdlib mixed in", () => {
  const src = [
    "package x",
    "import (",
    '\t"strconv"',
    '\t"chain/banker"',
    '\t"gno.land/p/nt/avl/v0"',
    '\t"gno.land/r/sys/users"',
    ")",
  ].join("\n");
  const paths = parseImports(src).map((i) => i.path);
  assert.deepEqual(paths, ["strconv", "chain/banker", "gno.land/p/nt/avl/v0", "gno.land/r/sys/users"]);
});

test("parseImports: named, blank, and dot imports in a group", () => {
  const src = [
    "package x",
    "import (",
    '\tusers "gno.land/r/sys/users"',
    '\t_ "gno.land/r/gnoland/blog"',
    '\t. "gno.land/p/nt/ufmt/v0"',
    '\t"gno.land/p/nt/avl/v0"',
    ")",
  ].join("\n");
  assert.deepEqual(
    parseImports(src).map(({ path, alias, kind }) => ({ path, alias, kind })),
    [
      { path: "gno.land/r/sys/users", alias: "users", kind: "named" },
      { path: "gno.land/r/gnoland/blog", alias: null, kind: "blank" },
      { path: "gno.land/p/nt/ufmt/v0", alias: null, kind: "dot" },
      { path: "gno.land/p/nt/avl/v0", alias: null, kind: "plain" },
    ],
  );
});

test("parseImports: single aliased / blank / dot imports", () => {
  assert.equal(parseImports('package x\nimport w "gno.land/r/gnoland/wugnot"')[0].alias, "w");
  assert.equal(parseImports('package x\nimport _ "gno.land/r/gnoland/wugnot"')[0].kind, "blank");
  assert.equal(parseImports('package x\nimport . "gno.land/p/nt/ufmt/v0"')[0].kind, "dot");
});

test("parseImports: multiple import declarations", () => {
  const src = [
    "package x",
    'import "gno.land/p/nt/avl/v0"',
    "import (",
    '\t"gno.land/r/sys/users"',
    ")",
    'import _ "gno.land/r/gnoland/blog"',
  ].join("\n");
  assert.deepEqual(parseImports(src).map((i) => i.path), [
    "gno.land/p/nt/avl/v0",
    "gno.land/r/sys/users",
    "gno.land/r/gnoland/blog",
  ]);
});

test("parseImports: fake imports in comments are not counted", () => {
  const src = [
    "package x",
    '// import "gno.land/r/fake/one"',
    "/*",
    'import "gno.land/r/fake/two"',
    "*/",
    'import "gno.land/r/real/three" // import "gno.land/r/fake/four"',
  ].join("\n");
  assert.deepEqual(parseImports(src).map((i) => i.path), ["gno.land/r/real/three"]);
});

test("parseImports: fake imports in string and raw literals are not counted", () => {
  const src = [
    "package x",
    'const a = "import \\"gno.land/r/fake/one\\""',
    "const b = `",
    'import "gno.land/r/fake/two"',
    "`",
    "const c = '\"'",
    'import "gno.land/r/real/three"',
  ].join("\n");
  assert.deepEqual(parseImports(src).map((i) => i.path), ["gno.land/r/real/three"]);
});

test("parseImports: commented-out entries inside a group are skipped", () => {
  const src = [
    "package x",
    "import (",
    '\t// "gno.land/r/fake/one"',
    '\t"gno.land/r/real/two" // was "gno.land/r/fake/three"',
    ")",
  ].join("\n");
  assert.deepEqual(parseImports(src).map((i) => i.path), ["gno.land/r/real/two"]);
});

test("parseImports: no imports yields empty list", () => {
  assert.deepEqual(parseImports("package x\n\nfunc F() {}\n"), []);
});

// --- graph building with fixture fetcher ------------------------------------

function fixtureFetcher(packages) {
  return async (path) => {
    if (!(path in packages)) throw new Error(`package "${path}" is not available`);
    const files = packages[path];
    return { files: Object.entries(files).map(([name, content]) => ({ name, content })) };
  };
}

const src = (...imports) =>
  "package x\n" +
  (imports.length ? "import (\n" + imports.map((i) => `\t"${i}"`).join("\n") + "\n)\n" : "");

test("buildGraph: BFS graph with metrics, degrees, blast radius", async () => {
  const fetcher = fixtureFetcher({
    "gno.land/r/a/seed": { "seed.gno": src("gno.land/p/b/lib", "gno.land/r/c/mid", "strconv") },
    "gno.land/p/b/lib": { "lib.gno": src("gno.land/p/d/base") },
    "gno.land/r/c/mid": { "mid.gno": src("gno.land/p/b/lib") },
    "gno.land/p/d/base": { "base.gno": src() },
  });
  const g = await buildGraph("gno.land/r/a/seed", fetcher);
  assert.equal(g.truncated, false);
  assert.equal(g.stats.nodeCount, 4);
  assert.equal(g.stats.edgeCount, 4);
  assert.equal(g.stats.fetchedCount, 4);
  const byPath = Object.fromEntries(g.nodes.map((n) => [n.path, n]));
  assert.equal(byPath["gno.land/r/a/seed"].depth, 0);
  assert.equal(byPath["gno.land/p/b/lib"].depth, 1);
  assert.equal(byPath["gno.land/p/d/base"].depth, 2);
  assert.equal(byPath["gno.land/p/b/lib"].inDegree, 2);
  assert.equal(byPath["gno.land/r/a/seed"].outDegree, 2);
  // base is depended on (transitively) by lib, mid, and seed.
  assert.deepEqual(byPath["gno.land/p/d/base"].blastRadius, [
    "gno.land/p/b/lib",
    "gno.land/r/a/seed",
    "gno.land/r/c/mid",
  ]);
  assert.equal(g.stats.largestBlastRadius.path, "gno.land/p/d/base");
  assert.equal(g.stats.largestBlastRadius.size, 3);
  assert.equal(byPath["gno.land/r/a/seed"].fileCount, 1);
  assert.ok(byPath["gno.land/r/a/seed"].totalLines > 0);
  assert.ok(byPath["gno.land/r/a/seed"].totalBytes > 0);
  assert.deepEqual(g.cycles, []);
});

test("buildGraph: duplicate imports across files collapse to one edge", async () => {
  const fetcher = fixtureFetcher({
    "gno.land/r/a/seed": {
      "one.gno": src("gno.land/p/b/lib"),
      "two.gno": src("gno.land/p/b/lib"),
    },
    "gno.land/p/b/lib": { "lib.gno": src() },
  });
  const g = await buildGraph("gno.land/r/a/seed", fetcher);
  assert.equal(g.stats.edgeCount, 1);
  assert.equal(g.nodes[0].fileCount, 2);
});

test("buildGraph: depth limit leaves frontier stubs and flags truncation", async () => {
  const fetcher = fixtureFetcher({
    "gno.land/r/a/one": { "a.gno": src("gno.land/r/a/two") },
    "gno.land/r/a/two": { "a.gno": src("gno.land/r/a/three") },
    "gno.land/r/a/three": { "a.gno": src("gno.land/r/a/four") },
    "gno.land/r/a/four": { "a.gno": src() },
  });
  const g = await buildGraph("gno.land/r/a/one", fetcher, { maxDepth: 1 });
  assert.equal(g.truncated, true);
  assert.match(g.truncationReasons.join(" "), /depth limit/);
  const byPath = Object.fromEntries(g.nodes.map((n) => [n.path, n]));
  assert.equal(byPath["gno.land/r/a/two"].status, "ok");
  assert.equal(byPath["gno.land/r/a/three"].status, "frontier");
  assert.equal(byPath["gno.land/r/a/three"].fileCount, 0);
  assert.equal(g.stats.frontierCount, 1);
  // The frontier stub still carries blast radius from its dependents.
  assert.equal(byPath["gno.land/r/a/three"].blastRadiusSize, 2);
});

test("buildGraph: node limit omits targets and counts them", async () => {
  const many = Array.from({ length: 10 }, (_, i) => `gno.land/p/x/lib${i}`);
  const packages = { "gno.land/r/a/seed": { "s.gno": src(...many) } };
  for (const p of many) packages[p] = { "l.gno": src() };
  const g = await buildGraph("gno.land/r/a/seed", fixtureFetcher(packages), { maxNodes: 4 });
  assert.equal(g.stats.nodeCount, 4);
  assert.equal(g.truncated, true);
  assert.match(g.truncationReasons.join(" "), /node limit/);
  assert.equal(g.omittedCount, 7);
  // Edges only exist to kept nodes.
  for (const e of g.edges) assert.ok(g.nodes.some((n) => n.path === e.to));
});

test("buildGraph: fetch failure becomes an error node, crawl continues", async () => {
  const fetcher = fixtureFetcher({
    "gno.land/r/a/seed": { "s.gno": src("gno.land/r/ghost/missing", "gno.land/p/b/lib") },
    "gno.land/p/b/lib": { "l.gno": src() },
  });
  const g = await buildGraph("gno.land/r/a/seed", fetcher);
  const ghost = g.nodes.find((n) => n.path === "gno.land/r/ghost/missing");
  assert.equal(ghost.status, "error");
  assert.match(ghost.error, /not available/);
  assert.equal(g.stats.errorCount, 1);
  assert.equal(g.stats.fetchedCount, 2);
});

test("buildGraph: seed fetch failure yields a single error node", async () => {
  const g = await buildGraph("gno.land/r/ghost/seed", fixtureFetcher({}));
  assert.equal(g.stats.nodeCount, 1);
  assert.equal(g.nodes[0].status, "error");
  assert.equal(g.stats.edgeCount, 0);
});

test("buildGraph: cycles are detected (mutual and self import)", async () => {
  const fetcher = fixtureFetcher({
    "gno.land/r/a/seed": { "s.gno": src("gno.land/p/b/lib") },
    "gno.land/p/b/lib": { "l.gno": src("gno.land/p/c/lib") },
    "gno.land/p/c/lib": { "l.gno": src("gno.land/p/b/lib", "gno.land/p/c/lib") },
  });
  const g = await buildGraph("gno.land/r/a/seed", fetcher);
  assert.deepEqual(g.cycles, [["gno.land/p/b/lib", "gno.land/p/c/lib"], ["gno.land/p/c/lib"]]);
  assert.equal(g.stats.cycleCount, 2);
  // Blast radius excludes the node itself even inside a cycle.
  const b = g.nodes.find((n) => n.path === "gno.land/p/b/lib");
  assert.ok(!b.blastRadius.includes("gno.land/p/b/lib"));
  assert.ok(b.blastRadius.includes("gno.land/p/c/lib"));
});

test("findCycles: acyclic graph has no cycles", () => {
  assert.deepEqual(
    findCycles(["a", "b", "c"], [{ from: "a", to: "b" }, { from: "b", to: "c" }]),
    [],
  );
});

test("buildGraph: invalid limits throw", async () => {
  const fetcher = fixtureFetcher({});
  await assert.rejects(() => buildGraph("gno.land/r/a/b", fetcher, { maxDepth: -1 }));
  await assert.rejects(() => buildGraph("gno.land/r/a/b", fetcher, { maxNodes: 0 }));
});

// --- snapshot hash + exports --------------------------------------------------

async function sampleGraph() {
  const fetcher = fixtureFetcher({
    "gno.land/r/a/seed": { "s.gno": src("gno.land/p/b/lib") },
    "gno.land/p/b/lib": { "l.gno": src() },
  });
  return buildGraph("gno.land/r/a/seed", fetcher);
}

test("canonicalSnapshot is stable across crawls and carries no timestamp", async () => {
  const [g1, g2] = [await sampleGraph(), await sampleGraph()];
  assert.equal(canonicalSnapshot(g1), canonicalSnapshot(g2));
  assert.ok(!/time|date/i.test(canonicalSnapshot(g1)));
  assert.equal(await snapshotHash(g1), await snapshotHash(g2));
});

test("snapshotHash changes when the graph changes", async () => {
  const g1 = await sampleGraph();
  const fetcher = fixtureFetcher({
    "gno.land/r/a/seed": { "s.gno": src("gno.land/p/b/lib", "gno.land/p/c/other") },
    "gno.land/p/b/lib": { "l.gno": src() },
    "gno.land/p/c/other": { "o.gno": src() },
  });
  const g2 = await buildGraph("gno.land/r/a/seed", fetcher);
  assert.notEqual(await snapshotHash(g1), await snapshotHash(g2));
});

test("sha256Hex matches the known empty-string digest", async () => {
  assert.equal(
    await sha256Hex(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

test("graphToJSON round-trips and graphToMarkdown summarizes", async () => {
  const g = await sampleGraph();
  const parsed = JSON.parse(graphToJSON(g));
  assert.equal(parsed.seed, "gno.land/r/a/seed");
  assert.equal(parsed.stats.nodeCount, 2);
  const md = graphToMarkdown(g);
  assert.match(md, /# Atlas dependency map — gno\.land\/r\/a\/seed/);
  assert.match(md, /gno\.land\/r\/a\/seed → gno\.land\/p\/b\/lib/);
  assert.match(md, /No import cycles/);
  assert.match(md, /Not truncated/);
});

test("graphToMarkdown reports truncation honestly", async () => {
  const fetcher = fixtureFetcher({
    "gno.land/r/a/one": { "a.gno": src("gno.land/r/a/two") },
    "gno.land/r/a/two": { "a.gno": src("gno.land/r/a/three") },
    "gno.land/r/a/three": { "a.gno": src() },
  });
  const g = await buildGraph("gno.land/r/a/one", fetcher, { maxDepth: 1 });
  assert.match(graphToMarkdown(g), /Truncated: depth limit/);
});
