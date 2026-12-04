package atlas_registry

import (
	"strconv"
	"strings"
	"testing"

	"gno.land/p/nt/avl/v0"
	"gno.land/p/nt/testutils/v0"
)

// Deterministic, checksum-valid test addresses.
var (
	alice = testutils.TestAddress("alice")
	bob   = testutils.TestAddress("bob")
)

var (
	hashA = strings.Repeat("a", 64)
	hashB = strings.Repeat("0123456789abcdef", 4) // 64 hex characters
)

// resetState gives every test a clean registry: tests in one package
// share package-level state, exactly like on-chain state is shared.
func resetState() {
	snapshots = avl.Tree{}
}

// mustPanic asserts that f aborts. RegisterSnapshot is a crossing
// function, so its panics cross a realm boundary and cannot be caught
// by defer/recover; revive is the test-mode builtin for asserting on
// them. Validation panics happen before any state is touched, so a
// rejected call leaves the registry unchanged.
func mustPanic(t *testing.T, what string, f func()) {
	t.Helper()
	if r := revive(f); r == nil {
		t.Fatalf("expected panic: %s", what)
	}
}

func TestRegisterAndGet(cur realm, t *testing.T) {
	resetState()
	testing.SetHeight(456)
	testing.SetRealm(testing.NewUserRealm(alice))
	RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", hashA, 11, 15)

	if Count() != 1 {
		t.Fatalf("Count() = %d, want 1", Count())
	}
	snapshotHash, nodeCount, edgeCount, count, recorder, height, found := GetSnapshot("gno.land/r/gnoland/wugnot")
	if !found {
		t.Fatal("GetSnapshot did not find the registered seed")
	}
	if snapshotHash != hashA {
		t.Errorf("snapshotHash = %q, want %q", snapshotHash, hashA)
	}
	if nodeCount != 11 || edgeCount != 15 {
		t.Errorf("node/edge = %d/%d, want 11/15", nodeCount, edgeCount)
	}
	if count != 1 {
		t.Errorf("count = %d, want 1", count)
	}
	if recorder != alice {
		t.Errorf("recorder = %s, want %s", recorder.String(), alice.String())
	}
	if height != 456 {
		t.Errorf("height = %d, want 456", height)
	}

	if _, _, _, _, _, _, found := GetSnapshot("gno.land/r/gnoland/unknown"); found {
		t.Error("GetSnapshot found a seed that was never registered")
	}
}

func TestRegisterAgainUpdatesLatestSnapshot(cur realm, t *testing.T) {
	resetState()
	testing.SetRealm(testing.NewUserRealm(alice))
	RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", hashA, 11, 15)

	testing.SetRealm(testing.NewUserRealm(bob))
	RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", hashB, 12, 16)

	if Count() != 1 {
		t.Fatalf("Count() = %d, want 1 (same seed registered twice)", Count())
	}
	snapshotHash, nodeCount, _, count, recorder, _, found := GetSnapshot("gno.land/r/gnoland/wugnot")
	if !found {
		t.Fatal("GetSnapshot did not find the registered seed")
	}
	if count != 2 {
		t.Errorf("count = %d, want 2", count)
	}
	if snapshotHash != hashB {
		t.Errorf("snapshotHash = %q, want latest hash %q", snapshotHash, hashB)
	}
	if nodeCount != 12 {
		t.Errorf("nodeCount = %d, want latest 12", nodeCount)
	}
	if recorder != bob {
		t.Errorf("recorder = %s, want latest recorder %s", recorder.String(), bob.String())
	}
}

func TestUppercaseHashIsNormalized(cur realm, t *testing.T) {
	resetState()
	testing.SetRealm(testing.NewUserRealm(alice))
	RegisterSnapshot(cross(cur), "gno.land/r/sys/users", strings.ToUpper(hashB), 9, 11)
	snapshotHash, _, _, _, _, _, found := GetSnapshot("gno.land/r/sys/users")
	if !found {
		t.Fatal("GetSnapshot did not find the registered seed")
	}
	if snapshotHash != hashB {
		t.Errorf("snapshotHash = %q, want lowercase %q", snapshotHash, hashB)
	}
}

func TestRegisterRejectsInvalidInput(cur realm, t *testing.T) {
	resetState()

	testing.SetRealm(testing.NewUserRealm(alice))
	mustPanic(t, "empty seed path", func() {
		RegisterSnapshot(cross(cur), "", hashA, 1, 0)
	})
	testing.SetRealm(testing.NewUserRealm(alice))
	mustPanic(t, "seed path without gno.land/ prefix", func() {
		RegisterSnapshot(cross(cur), "r/gnoland/wugnot", hashA, 1, 0)
	})
	testing.SetRealm(testing.NewUserRealm(alice))
	mustPanic(t, "seed path naming nothing below gno.land/", func() {
		RegisterSnapshot(cross(cur), "gno.land/", hashA, 1, 0)
	})
	testing.SetRealm(testing.NewUserRealm(alice))
	mustPanic(t, "short snapshot hash", func() {
		RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", "abcd", 1, 0)
	})
	testing.SetRealm(testing.NewUserRealm(alice))
	mustPanic(t, "non-hex snapshot hash", func() {
		RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", strings.Repeat("g", 64), 1, 0)
	})
	testing.SetRealm(testing.NewUserRealm(alice))
	mustPanic(t, "zero node count", func() {
		RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", hashA, 0, 0)
	})
	testing.SetRealm(testing.NewUserRealm(alice))
	mustPanic(t, "negative edge count", func() {
		RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", hashA, 1, -1)
	})
	testing.SetRealm(testing.NewUserRealm(alice))
	mustPanic(t, "absurd node count", func() {
		RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", hashA, 1000001, 0)
	})

	if Count() != 0 {
		t.Fatalf("Count() = %d, want 0 after rejected registrations", Count())
	}
}

func TestRenderListsSeedAndGraphSize(cur realm, t *testing.T) {
	resetState()
	testing.SetRealm(testing.NewUserRealm(alice))
	RegisterSnapshot(cross(cur), "gno.land/r/gnoland/wugnot", hashA, 11, 15)

	out := Render("")
	// sanitize.TableCell escapes "." (and "-" and "_"), so the raw
	// markdown carries gno\.land; it displays as gno.land. Machine
	// consumers should use GetSnapshot, not parse Render.
	if !strings.Contains(out, "gno\\.land/r/gnoland/wugnot") {
		t.Errorf("Render does not contain the seed path:\n%s", out)
	}
	if !strings.Contains(out, "| 11 | 15 | 1 |") {
		t.Errorf("Render does not contain node/edge/snapshot counts:\n%s", out)
	}
	if !strings.Contains(out, hashA) {
		t.Errorf("Render does not contain the snapshot hash:\n%s", out)
	}
	if !strings.Contains(out, "Mapped seeds: 1") {
		t.Errorf("Render does not contain the seed count:\n%s", out)
	}
}

func TestRenderEmptyRegistry(cur realm, t *testing.T) {
	resetState()
	out := Render("")
	if !strings.Contains(out, "No snapshots anchored yet.") {
		t.Errorf("Render of empty registry is missing the empty note:\n%s", out)
	}
}

func TestRenderSanitizesEvilPath(cur realm, t *testing.T) {
	resetState()
	evil := "gno.land/r/evil/[click](javascript:alert(1))|x\n# Evil"
	testing.SetRealm(testing.NewUserRealm(alice))
	RegisterSnapshot(cross(cur), evil, hashA, 3, 2)

	out := Render("")
	// The raw markdown must not survive: no live link, no table-cell
	// breakout, and no injected heading.
	if strings.Contains(out, "[click](") {
		t.Errorf("Render contains a raw markdown link from the path:\n%s", out)
	}
	if strings.Contains(out, "](javascript:") {
		t.Errorf("Render contains a raw javascript: link from the path:\n%s", out)
	}
	if strings.Contains(out, "\n# Evil") {
		t.Errorf("Render contains an injected heading from the path:\n%s", out)
	}
	// The entry is still listed, with its graph size.
	if !strings.Contains(out, "click") {
		t.Errorf("Render does not list the evil path at all:\n%s", out)
	}
	if !strings.Contains(out, "| 3 | 2 | 1 |") {
		t.Errorf("Render does not contain the graph size:\n%s", out)
	}
}

func TestRenderIsBounded(cur realm, t *testing.T) {
	resetState()
	for i := 0; i < 60; i++ {
		testing.SetRealm(testing.NewUserRealm(alice))
		RegisterSnapshot(cross(cur), "gno.land/r/demo/realm"+strconv.Itoa(i), hashA, 1, 0)
	}
	if Count() != 60 {
		t.Fatalf("Count() = %d, want 60", Count())
	}

	out := Render("")
	if rows := strings.Count(out, "| gno\\.land/r/demo/realm"); rows != 50 {
		t.Errorf("Render shows %d entries, want the bound of 50:\n%s", rows, out)
	}
	if !strings.Contains(out, "Showing the first 50 of 60") {
		t.Errorf("Render does not note the bound:\n%s", out)
	}
}
