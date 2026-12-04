# Atlas — Realm Dependency Cartographer for Gno.land

**Paste a realm path. Atlas crawls its import graph live from on-chain
source, maps who imports whom, and shows the blast radius if a package
changes. No wallet, no backend, one click.**

Built for the Gnome Tavern Hackathon by Gno.land (DoraHacks).

**Live demo:** https://untunge.github.io/atlas/ — map a realm in one
click, no wallet needed.

**Source:** https://github.com/Untunge/untunge.github.io/tree/main/atlas

## The problem

Gno.land's superpower is that smart-contract source lives on-chain —
what you read is exactly what runs. That also means the ecosystem's
dependency graph is on-chain, but nobody can see it. Before changing a
shared package, upgrading a library, or auditing a realm, a developer
has to answer by hand:

- What does this realm actually depend on, transitively?
- Which packages are load-bearing — how much breaks if they change?
- How big is the code I'm trusting, package by package?
- Are there import cycles hiding in the graph?

Atlas draws that map, live, from the chain itself.

## How it works

1. **Crawl.** The browser queries the Onyx testnet RPC (`vm/qfile`
   ABCI query, CORS-open) for the seed package's file list, then each
   `.gno` source file (test files excluded), and follows
   `gno.land/r/…` and `gno.land/p/…` imports breadth-first. Default
   limits: depth ≤ 3, ≤ 60 nodes (adjustable in the UI). Packages
   beyond the depth limit appear as frontier stubs; hitting either
   limit sets an explicit truncation flag with reasons — never silent.
2. **Parse.** A dependency-free engine (`src/atlas.js`, runs in browser
   and Node) masks comments and string/rune/raw literals before
   reading import declarations, so an import mentioned in a comment or
   a string is never counted. Single, grouped, aliased, blank (`_`),
   and dot (`.`) imports are all understood.
3. **Measure.** Per package: kind (realm/package), depth, status
   (fetched/frontier/error), files, lines, bytes, imports in/out, and
   **blast radius** — the transitive dependents inside the crawled
   graph. Import cycles are detected as strongly connected components
   (Tarjan). The graph renders as a layered SVG (one column per crawl
   depth); clicking a node highlights its blast radius and opens a
   detail panel. Results export as JSON or Markdown.
4. **Anchor.** The snapshot's SHA-256 hash (over a canonical,
   timestamp-free serialization — the same chain state and limits
   always produce the same hash) can be registered in Atlas's own
   registry realm on Onyx, building a public, verifiable history of
   ecosystem maps. The UI generates the ready-to-run `gnokey` command.

## Dogfooding results (Onyx, 4 Dec 2026, depth ≤ 3, ≤ 60 nodes)

| Seed | Packages | Edges | Source lines read | Largest blast radius |
| --- | ---: | ---: | ---: | --- |
| `gno.land/r/gnoland/wugnot` | 11 | 15 | 5,721 | `gno.land/p/nt/avl/v0` — 4 dependents |
| `gno.land/r/sys/users` | 9 | 11 | 4,764 | `gno.land/p/nt/bptree/v0` — 3 dependents |
| `gno.land/r/gnoland/blog` | 9 | 11 | 4,630 | `gno.land/p/nt/ufmt/v0` — 3 dependents |
| `gno.land/r/sys/cla` | 13 | 13 | 6,551 | `gno.land/p/nt/cford32/v0` — 3 dependents |
| Atlas registry itself | 3 | 2 | 2,632 | `gno.land/p/nt/avl/v0` — 1 dependent |

No crawl was truncated, no fetch failed, and no import cycles were
found in these graphs. (The `boards` realm is not deployed on Onyx —
`gno.land/r/gnoland/boards` and variants return "package is not
available" — so `sys/cla` is the fourth one-click example instead;
every example path in the UI was verified live.)

## Registry realm

```
gno.land/r/g1vgwgk9s3sprcklcwf8g2g5duy5z2hspahd5zrd/atlas_registry
```

Browse: https://latest.testnets.gno.land/r/g1vgwgk9s3sprcklcwf8g2g5duy5z2hspahd5zrd/atlas_registry

Live on the Onyx testnet (chain `onyx-1`), deployed 4 Dec 2026:

- Deploy tx `iKm7p8k2P7PXQAAPpGqY7bLhFHTqDkaYN9ACh8nKXhE=` at height
  1618537 (package activated on the testnet shortly after; verified
  via `vm/qfile`, `vm/qrender`, and `vm/qeval`).
- First anchored snapshot: `gno.land/r/gnoland/wugnot`, 11 nodes /
  15 edges, snapshot hash
  `9ef0282aef3c13d0f5c76b5df2b7aac4a23a88b181eef3a3234ae9d221860593`,
  tx `j3DPvmIBLQr07KAsc14PMsOS1ThLacvXPFuj40Wlbss=` at height 1618570.
  The registry `Render` shows the snapshot row.

`RegisterSnapshot(cur realm, seedPath, snapshotHash, nodeCount, edgeCount)`
records the latest snapshot per seed path (AVL storage, bounded
sanitized `Render`, attached coins rejected). See
[realm/README.md](realm/README.md).

## Run it locally

```sh
# frontend (any static server)
python3 -m http.server 8000
# open http://localhost:8000

# engine tests (Node 24, zero dependencies)
node --test        # 28 tests

# registry realm tests (gno v1.8.1)
cd realm/atlas_registry
gno test ./... -v  # 8 tests
```

Deep links work too: `?seed=gno.land/r/sys/users` maps that realm on
load. An optional `?rpc=<url>` overrides the RPC endpoint (useful
behind a proxy); the default is the public Onyx RPC.

## Architecture

```
index.html + assets/      static frontend, no backend, no tracking
src/atlas.js              graph engine (browser + Node, zero dependencies)
test/atlas.test.mjs       28 fixture tests: parsing, masking, cycles,
                          blast radius, truncation, snapshot hash
realm/atlas_registry/     Gno registry realm + 8 tests
```

## Honest limitations

- **Heuristic parsing, not the Gno compiler.** Import extraction is a
  careful lexical pass (comments/strings masked, every import form
  handled, fixture-tested), but it does not type-check and cannot see
  dependencies that are not expressed as imports.
- **Bounded crawl.** Depth and node limits keep the map readable and
  the RPC load sane; under truncation, blast radius is a lower bound
  over the crawled subgraph, and the UI and exports say so.
- **Test files are excluded** from file/line/byte counts and from the
  graph: they are not part of the deployed package's import graph.
- **The registry records hashes; it does not verify the crawl.**
  Anyone can anchor any hash — the value is a public, timestamped
  history that later crawls can be checked against, not a trust
  oracle.

## License

MIT
