package main

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"slices"
	"testing"
	"time"
)

var pruneNow = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

func days(n int) time.Time { return pruneNow.Add(-time.Duration(n) * 24 * time.Hour) }

func pruneFixture() EdgeEdits {
	return EdgeEdits{
		Manual: []ManualEdge{{"nex/lib#3", "nex/app#7"}, {"nex/lib", "nex/app"}, {"nex/lib#4", "nex/app#7"}},
		Hidden: []HiddenEdge{{"nex/lib", "nex/app#7", EdgeRepo}, {"nex/lib#4", "nex/app#8", EdgeLikely}},
		Places: map[string]Place{
			"nex/app":   {"", 1, 2},
			"nex/app#7": {"nex/app#stack-2", 3, 4},
			"nex/lib#4": {"nex/lib", 5, 6},
		},
		Seen: map[string]time.Time{
			"nex/lib#3": pruneNow, "nex/app#7": pruneNow, "nex/lib#4": pruneNow,
			"nex/app#8": pruneNow, "nex/app#stack-2": pruneNow,
		},
		Pruned: pruneNow,
	}
}

func allPresent() map[string]bool {
	return map[string]bool{"nex/lib#3": true, "nex/app#7": true, "nex/lib#4": true, "nex/app#8": true, "nex/app#stack-2": true}
}

func TestPruneEditsNoChange(t *testing.T) {
	ed := pruneFixture()
	if _, changed := pruneEdits(ed, allPresent(), pruneNow.Add(time.Hour)); changed {
		t.Error("changed, want no change for fresh seen times")
	}
}

func TestPruneEditsPresentMovesOldSeen(t *testing.T) {
	ed := pruneFixture()
	ed.Seen["nex/lib#3"] = days(2)
	out, changed := pruneEdits(ed, allPresent(), pruneNow)
	if !changed || !out.Seen["nex/lib#3"].Equal(pruneNow) {
		t.Errorf("changed %v, seen %v; want the seen time moved to now", changed, out.Seen["nex/lib#3"])
	}
	if len(out.Manual) != 3 || len(out.Hidden) != 2 || len(out.Places) != 3 {
		t.Errorf("edits lost: %+v", out)
	}
}

// An old file has no seen times. Its edits stay, and the clock starts now.
func TestPruneEditsAbsentNew(t *testing.T) {
	ed := pruneFixture()
	ed.Seen = nil
	out, changed := pruneEdits(ed, map[string]bool{}, pruneNow)
	if !changed {
		t.Fatal("no change, want seen times")
	}
	if len(out.Manual) != 3 || len(out.Hidden) != 2 || len(out.Places) != 3 {
		t.Errorf("edits lost: %+v", out)
	}
	want := []string{"nex/app#7", "nex/app#8", "nex/app#stack-2", "nex/lib#3", "nex/lib#4"}
	if got := slices.Sorted(maps.Keys(out.Seen)); !slices.Equal(got, want) {
		t.Errorf("seen %v, want %v", got, want)
	}
	for id, at := range out.Seen {
		if !at.Equal(pruneNow) {
			t.Errorf("seen %s at %v, want now", id, at)
		}
	}
}

func TestPruneEditsAbsentRecent(t *testing.T) {
	ed := pruneFixture()
	ed.Seen["nex/lib#4"] = days(29)
	present := allPresent()
	delete(present, "nex/lib#4")
	if _, changed := pruneEdits(ed, present, pruneNow); changed {
		t.Error("changed, want the edits of a PR gone for 29 days to stay")
	}
}

func TestPruneEditsAbsentOld(t *testing.T) {
	ed := pruneFixture()
	ed.Seen["nex/lib#4"] = days(31)
	ed.Seen["nex/app#stack-2"] = days(31)
	present := allPresent()
	delete(present, "nex/lib#4")
	delete(present, "nex/app#stack-2")
	out, changed := pruneEdits(ed, present, pruneNow)
	if !changed {
		t.Fatal("no change, want the old edits dropped")
	}
	if want := []ManualEdge{{"nex/lib#3", "nex/app#7"}, {"nex/lib", "nex/app"}}; !slices.Equal(out.Manual, want) {
		t.Errorf("manual %v, want %v", out.Manual, want)
	}
	if want := []HiddenEdge{{"nex/lib", "nex/app#7", EdgeRepo}}; !slices.Equal(out.Hidden, want) {
		t.Errorf("hidden %v, want %v", out.Hidden, want)
	}
	// The place of #7 goes with its stack, and the repo place stays.
	if want := map[string]Place{"nex/app": {"", 1, 2}}; !maps.Equal(out.Places, want) {
		t.Errorf("places %v, want %v", out.Places, want)
	}
	// #8 has no edit after the prune, so its seen time goes too.
	want := []string{"nex/app#7", "nex/lib#3"}
	if got := slices.Sorted(maps.Keys(out.Seen)); !slices.Equal(got, want) {
		t.Errorf("seen %v, want %v", got, want)
	}
}

func TestPruneEditsKeepsRepoEdits(t *testing.T) {
	ed := EdgeEdits{
		Manual: []ManualEdge{{"nex/lib", "nex/app"}},
		Hidden: []HiddenEdge{},
		Places: map[string]Place{"nex/app": {"", 1, 2}, "nex/lib": {"", 0, 0}},
		Pruned: pruneNow,
	}
	out, changed := pruneEdits(ed, map[string]bool{}, pruneNow)
	if changed {
		t.Errorf("changed to %+v, want repo edits to stay as they are", out)
	}
}

func TestPruneEditsDropsUnusedSeen(t *testing.T) {
	ed := pruneFixture()
	ed.Seen["nex/old#1"] = days(3)
	out, changed := pruneEdits(ed, allPresent(), pruneNow)
	if _, ok := out.Seen["nex/old#1"]; !changed || ok {
		t.Errorf("changed %v, seen %v; want the unused key dropped", changed, out.Seen)
	}
}

func TestEdgeStorePrune(t *testing.T) {
	store := testStore(t)
	h := uiHandler(testHost, nil, graphFixture, store)
	if w := post(t, h, `{"op":"add_edge","from":"nex/lib#3","to":"nex/app#7"}`); w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	if err := store.Prune(map[string]bool{"nex/app#7": true}, pruneNow); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(store.path)
	if err != nil {
		t.Fatal(err)
	}

	// An edit keeps the seen times that the prune wrote.
	if w := post(t, h, `{"op":"move","id":"nex/app","x":1,"y":1}`); w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	ed, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	if len(ed.Seen) != 2 || !ed.Seen["nex/lib#3"].Equal(pruneNow) {
		t.Errorf("seen %v after an edit, want two times at now", ed.Seen)
	}

	// A prune with no change does not write the file.
	fi, _ = os.Stat(store.path)
	before := fi.ModTime()
	raw, _ := os.ReadFile(store.path)
	if err := os.Chtimes(store.path, before.Add(-time.Hour), before.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := store.Prune(map[string]bool{"nex/app#7": true}, pruneNow.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	fi, _ = os.Stat(store.path)
	if !fi.ModTime().Equal(before.Add(-time.Hour)) {
		t.Error("prune wrote the file, want no write")
	}
	after, _ := os.ReadFile(store.path)
	if string(after) != string(raw) {
		t.Error("file changed")
	}

	// After 31 days of polls the edge of the closed PR goes.
	for d := 1; d <= 31; d++ {
		if err := store.Prune(map[string]bool{"nex/app#7": true}, pruneNow.Add(time.Duration(d)*24*time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	ed, _ = store.Load()
	if len(ed.Manual) != 0 || len(ed.Places) != 1 {
		t.Errorf("edits %+v, want the manual edge gone and the repo place kept", ed)
	}
	var file map[string]json.RawMessage
	raw, _ = os.ReadFile(store.path)
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if _, ok := file["seen"]; ok {
		t.Errorf("file has seen %s, want none with no PR edits", file["seen"])
	}
}

func TestPresentIDs(t *testing.T) {
	ids := presentIDs(graphFixture())
	for _, id := range []string{"nex/app#7", "nex/app#8", "nex/lib#3", "nex/svc#9", "nex/app#stack-2"} {
		if !ids[id] {
			t.Errorf("%s not present in %v", id, ids)
		}
	}
	if ids["nex/app"] {
		t.Error("repo ID in present IDs")
	}
}

// Time while honk does not run does not count. After a gap of 40 days the
// first prune drops nothing, as the dependency readers are still empty.
func TestPruneEditsAfterGap(t *testing.T) {
	ed := pruneFixture()
	ed.Seen["nex/lib#4"] = days(20)
	present := allPresent()
	delete(present, "nex/lib#4")
	later := pruneNow.Add(40 * 24 * time.Hour)
	out, changed := pruneEdits(ed, present, later)
	if !changed || !out.Pruned.Equal(later) {
		t.Fatalf("changed %v, pruned %v; want pruned at now", changed, out.Pruned)
	}
	if len(out.Manual) != 3 || len(out.Hidden) != 2 || len(out.Places) != 3 {
		t.Errorf("edits lost after a gap: %+v", out)
	}
	if want := later.Add(-20 * 24 * time.Hour); !out.Seen["nex/lib#4"].Equal(want) {
		t.Errorf("seen %v, want %v", out.Seen["nex/lib#4"], want)
	}

	// The clock goes on from there: 11 more days of polls drop the edits.
	for d := 1; d <= 11; d++ {
		out, _ = pruneEdits(out, present, later.Add(time.Duration(d)*24*time.Hour))
	}
	if len(out.Manual) != 2 || len(out.Hidden) != 1 {
		t.Errorf("edits %+v, want the edits of nex/lib#4 gone", out)
	}
}

// A running honk polls each few minutes, and moves Pruned once a day.
func TestPruneEditsWhileRunning(t *testing.T) {
	ed := pruneFixture()
	present := allPresent()
	delete(present, "nex/lib#4")
	writes := 0
	for at := pruneNow; at.Before(pruneNow.Add(31*24*time.Hour + time.Hour)); at = at.Add(30 * time.Minute) {
		var changed bool
		if ed, changed = pruneEdits(ed, present, at); changed {
			writes++
		}
	}
	if slices.ContainsFunc(ed.Manual, func(m ManualEdge) bool { return m.From == "nex/lib#4" }) {
		t.Errorf("edits %+v, want the edits of nex/lib#4 gone after 31 days", ed)
	}
	if writes > 40 {
		t.Errorf("%d writes in 31 days, want about one a day", writes)
	}
}

// The tray does not prune before both readers end a run, as the graph lacks
// the PRs that only an edge reaches until then.
func TestTrayPruneWaitsForReaders(t *testing.T) {
	snap := nexSnapshot()
	tr := &tray{seenOrgs: map[string]bool{"AcmeCorp": true, "example-org": true},
		deps: NewDepReader(), links: NewLinkReader(), edits: testStore(t), snap: snap}
	now := time.Now()
	old := EdgeEdits{
		Manual: []ManualEdge{{"nex/gone#1", "nex/gone#2"}},
		Hidden: []HiddenEdge{},
		Places: map[string]Place{},
		Seen:   map[string]time.Time{"nex/gone#1": now.Add(-40 * 24 * time.Hour), "nex/gone#2": now.Add(-40 * 24 * time.Hour)},
		Pruned: now,
	}
	if err := tr.edits.save(old); err != nil {
		t.Fatal(err)
	}
	manual := func() int {
		ed, err := tr.edits.Load()
		if err != nil {
			t.Fatal(err)
		}
		return len(ed.Manual)
	}

	tr.pruneEdits(snap, now)
	if manual() != 1 {
		t.Fatal("pruned before the readers ran")
	}

	cut, cancel := context.WithCancel(context.Background())
	cancel()
	tr.deps.Run(cut, nexFetcher(), snap, tr.depOrgs())
	tr.links.Run(cut, &fakeLinks{}, snap, tr.depOrgs())
	tr.pruneEdits(snap, now)
	if manual() != 1 {
		t.Fatal("pruned after cut runs")
	}

	tr.deps.Run(context.Background(), nexFetcher(), snap, tr.depOrgs())
	tr.pruneEdits(snap, now)
	if manual() != 1 {
		t.Fatal("pruned before the link reader ran")
	}

	tr.links.Run(context.Background(), &fakeLinks{}, snap, tr.depOrgs())
	tr.pruneEdits(snap, now)
	if manual() != 0 {
		t.Error("no prune after both readers ran")
	}
}
