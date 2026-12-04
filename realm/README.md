# Atlas registry realm

On-chain anchor for Atlas dependency-graph snapshots. Atlas runs
off-chain: it crawls a realm's import graph from on-chain source,
computes per-package metrics and transitive dependents (blast
radius), and hashes a canonical, timestamp-free snapshot of the
graph. This realm records, per seed package path, the latest snapshot
hash (64 hex characters), the graph's node and edge counts, how many
snapshots that seed has had, who recorded the latest one, and the
chain height.

## Package path

Deploy path on the Onyx testnet, under the deployer's own address namespace:

```
gno.land/r/g1vgwgk9s3sprcklcwf8g2g5duy5z2hspahd5zrd/atlas_registry
```

Browse it at
https://latest.testnets.gno.land/r/g1vgwgk9s3sprcklcwf8g2g5duy5z2hspahd5zrd/atlas_registry

## API

- `RegisterSnapshot(cur realm, seedPath string, snapshotHash string, nodeCount int, edgeCount int)`
  — crossing function, free (attached coins are rejected). Validates a
  non-empty `gno.land/` seed path, a 64-character hex hash, and sane
  graph counts; invalid input panics and rolls back. Re-registering a
  seed replaces its latest snapshot and increments its snapshot count.
- `GetSnapshot(seedPath string) (snapshotHash string, nodeCount int, edgeCount int, count int, recorder address, height int64, found bool)`
- `Count() int` — distinct seed paths mapped.
- `Render(path string) string` — Markdown table for gnoweb, at most 50
  entries in stable path order, every user-supplied string sanitized
  with `gno.land/p/nt/markdown/sanitize/v0` (`TableCell`).

Storage is an AVL tree (`gno.land/p/nt/avl/v0`) keyed by seed path. No
banker or realm value is stored, and no getter returns a pointer into
registry state.

The registry records snapshot hashes; it does not verify the crawl
itself. Anyone can anchor any hash — the value is a public,
timestamped history that later crawls can be checked against, not a
trust oracle.

## Test

```
cd atlas_registry
gno test ./... -v
```

(8 tests. On a machine without network access to resolve
`gno.land/p/nt/...` dependencies, run inside a `gnowork.toml`
workspace that contains those packages, as the authors did.)
