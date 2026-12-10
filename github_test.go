package main

import (
	"slices"
	"testing"
	"time"
)

func mentionURLs(ms []Mention) []string {
	var out []string
	for _, m := range ms {
		out = append(out, m.URL)
	}
	return out
}

func TestKeepMentionsAfterFailedFetch(t *testing.T) {
	prev := &Snapshot{Mentions: []Mention{
		{URL: "https://github.com/o/r/pull/1", Repo: "o/r", UpdatedAt: now},
		{URL: "https://github.com/skip/r/pull/2", Repo: "skip/r", UpdatedAt: now},
	}}
	snap := &Snapshot{MentionsFailed: true}

	snap.KeepMentions(prev, []string{"Skip"})

	if got, want := mentionURLs(snap.Mentions), []string{"https://github.com/o/r/pull/1"}; !slices.Equal(got, want) {
		t.Fatalf("mentions = %v, want %v", got, want)
	}
}

func TestKeepMentionsIgnoresPreviousAfterGoodFetch(t *testing.T) {
	prev := &Snapshot{Mentions: []Mention{{URL: "old", Repo: "o/r"}}}
	snap := &Snapshot{Mentions: []Mention{{URL: "new", Repo: "o/r"}}}

	snap.KeepMentions(prev, nil)

	if got, want := mentionURLs(snap.Mentions), []string{"new"}; !slices.Equal(got, want) {
		t.Fatalf("mentions = %v, want %v", got, want)
	}
}

func TestKeepMentionsWithoutPreviousSnapshot(t *testing.T) {
	snap := &Snapshot{MentionsFailed: true}

	snap.KeepMentions(nil, nil)

	if len(snap.Mentions) != 0 {
		t.Fatalf("mentions = %v, want none", snap.Mentions)
	}
}

func TestFailedMentionsFetchDoesNotHonkAgain(t *testing.T) {
	mention := Mention{URL: "https://github.com/o/r/pull/1", Repo: "o/r", Number: 1, UpdatedAt: now}
	st := &State{Seen: map[string]time.Time{}}
	poll := func(s, prev *Snapshot, at time.Time) []Action {
		s.KeepMentions(prev, nil)
		return st.Update(Decide(s, at, Options{}), at)
	}

	first := &Snapshot{Me: "joe", Mentions: []Mention{mention}}
	if fresh := poll(first, nil, now); len(fresh) != 1 {
		t.Fatalf("first poll: %d fresh actions, want 1", len(fresh))
	}
	failed := &Snapshot{Me: "joe", MentionsFailed: true}
	if fresh := poll(failed, first, now.Add(2*time.Minute)); len(fresh) != 0 {
		t.Fatalf("failed poll: %d fresh actions, want 0", len(fresh))
	}
	again := &Snapshot{Me: "joe", Mentions: []Mention{mention}}
	if fresh := poll(again, failed, now.Add(4*time.Minute)); len(fresh) != 0 {
		t.Fatalf("poll after the failure honked again for %v", fresh)
	}
	if got := st.Seen[(Action{URL: mention.URL, Kind: KindMention}).Key()]; !got.Equal(now) {
		t.Fatalf("mention first seen at %v, want %v", got, now)
	}
}
