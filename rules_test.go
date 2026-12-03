package main

import (
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 11, 3, 12, 0, 0, 0, time.UTC)

func pr(url string, mod func(*PR)) PR {
	p := PR{URL: url, Repo: "o/r", Author: "alice", UpdatedAt: now.Add(-time.Hour), HeadOID: "head", Mergeable: "MERGEABLE"}
	if mod != nil {
		mod(&p)
	}
	return p
}

func kinds(as []Action) map[string]Kind {
	m := map[string]Kind{}
	for _, a := range as {
		m[a.URL] = a.Kind
	}
	return m
}

func TestDecide(t *testing.T) {
	s := &Snapshot{
		Me: "joe",
		ReviewRequests: []PR{
			pr("direct", func(p *PR) { p.RequestedUsers = []string{"Joe"} }),
			pr("team", func(p *PR) { p.RequestedTeams = []string{"nex"} }),
			pr("draft", func(p *PR) { p.IsDraft = true; p.RequestedUsers = []string{"joe"} }),
			pr("stale", func(p *PR) { p.UpdatedAt = now.Add(-100 * 24 * time.Hour); p.RequestedUsers = []string{"joe"} }),
		},
		Reviewed: []PR{
			pr("pushed-after-changes", func(p *PR) {
				p.Reviews = []Review{{Author: "joe", State: "CHANGES_REQUESTED", CommitOID: "old"}}
			}),
			pr("no-push-yet", func(p *PR) {
				p.Reviews = []Review{{Author: "joe", State: "CHANGES_REQUESTED", CommitOID: "head"}}
			}),
			pr("only-commented", func(p *PR) {
				p.Reviews = []Review{{Author: "joe", State: "COMMENTED", CommitOID: "old"}}
			}),
		},
		Mentions: []Mention{
			{URL: "mention", UpdatedAt: now},
			{URL: "direct", UpdatedAt: now}, // already a review; one action per PR
		},
		Mine: []PR{
			pr("conflict", func(p *PR) { p.Mergeable = "CONFLICTING"; p.CI = "FAILURE" }),
			pr("red", func(p *PR) { p.CI = "FAILURE" }),
			pr("changes", func(p *PR) {
				p.ReviewDecision = "CHANGES_REQUESTED"
				p.CI = "SUCCESS"
				p.Reviews = []Review{{Author: "bob", State: "CHANGES_REQUESTED", CommitOID: "head"}}
			}),
			pr("changes-then-pushed", func(p *PR) {
				p.ReviewDecision = "CHANGES_REQUESTED"
				p.Reviews = []Review{{Author: "bob", State: "CHANGES_REQUESTED", CommitOID: "old"}}
			}),
			pr("approved", func(p *PR) { p.ReviewDecision = "APPROVED"; p.CI = "SUCCESS" }),
			pr("approved-pending-ci", func(p *PR) { p.ReviewDecision = "APPROVED"; p.CI = "PENDING" }),
			pr("optional-review-approved", func(p *PR) { p.Reviews = []Review{{Author: "bob", State: "APPROVED"}} }),
			pr("waiting", func(p *PR) { p.ReviewDecision = "REVIEW_REQUIRED"; p.CI = "SUCCESS" }),
		},
	}

	got := kinds(Decide(s, now, Options{StaleAfter: 60 * 24 * time.Hour}))
	want := map[string]Kind{
		"direct":                   KindReview,
		"stale":                    KindReview, // a request to you never goes idle
		"team":                     KindTeamReview,
		"pushed-after-changes":     KindReReview,
		"mention":                  KindMention,
		"conflict":                 KindFixConflict,
		"red":                      KindFixTests,
		"changes":                  KindRespond,
		"approved":                 KindMerge,
		"optional-review-approved": KindMerge,
	}
	for url, k := range want {
		if got[url] != k {
			t.Errorf("%s: got %q, want %q", url, got[url], k)
		}
	}
	for url, k := range got {
		if _, ok := want[url]; !ok {
			t.Errorf("%s: unexpected action %q", url, k)
		}
	}
}

func TestIncomingSortsFirst(t *testing.T) {
	s := &Snapshot{
		Me:             "joe",
		Mine:           []PR{pr("mine", func(p *PR) { p.CI = "FAILURE"; p.UpdatedAt = now })},
		ReviewRequests: []PR{pr("theirs", func(p *PR) { p.RequestedUsers = []string{"joe"}; p.UpdatedAt = now.Add(-48 * time.Hour) })},
	}
	as := Decide(s, now, Options{})
	if len(as) != 2 || as[0].URL != "theirs" {
		t.Fatalf("got %+v, want the incoming PR first", as)
	}
}

func TestHonks(t *testing.T) {
	if !(Action{Kind: KindReview, Incoming: true}).Honks(Options{}) {
		t.Error("a direct review must honk")
	}
	if (Action{Kind: KindTeamReview, Incoming: true}).Honks(Options{}) {
		t.Error("a team review must not honk by default")
	}
	if (Action{Kind: KindMerge}).Honks(Options{}) {
		t.Error("your own PR must chirp, not honk")
	}
}

func TestStacksGroupInOrder(t *testing.T) {
	at := func(h int) time.Time { return now.Add(-time.Duration(h) * time.Hour) }
	s := &Snapshot{
		Me: "joe",
		Mine: []PR{
			pr("top", func(p *PR) {
				p.Mergeable = "CONFLICTING"
				p.UpdatedAt = at(1)
				p.Stack = Stack{Number: 9, Position: 4, Size: 5}
			}),
			pr("alone", func(p *PR) { p.CI = "FAILURE"; p.UpdatedAt = at(2) }),
			pr("bottom", func(p *PR) {
				p.ReviewDecision = "APPROVED"
				p.UpdatedAt = at(3)
				p.Stack = Stack{Number: 9, Position: 3, Size: 5}
			}),
			pr("other-repo", func(p *PR) {
				p.Repo = "o/other"
				p.CI = "FAILURE"
				p.UpdatedAt = at(4)
				p.Stack = Stack{Number: 9, Position: 1, Size: 1}
			}),
		},
		ReviewRequests: []PR{
			pr("theirs", func(p *PR) { p.RequestedUsers = []string{"joe"}; p.UpdatedAt = at(9) }),
		},
	}
	var got []string
	for _, a := range Decide(s, now, Options{}) {
		got = append(got, a.URL)
	}
	want := []string{"theirs", "bottom", "top", "other-repo", "alone"}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestIdleSkipsOnlyOthers(t *testing.T) {
	old := now.Add(-100 * 24 * time.Hour)
	s := &Snapshot{
		Me:             "joe",
		ReviewRequests: []PR{pr("team", func(p *PR) { p.UpdatedAt = old; p.RequestedTeams = []string{"nex"} })},
		Reviewed: []PR{pr("re-review", func(p *PR) {
			p.UpdatedAt = old
			p.Reviews = []Review{{Author: "joe", State: "CHANGES_REQUESTED", CommitOID: "old"}}
		})},
		Mine: []PR{pr("mine", func(p *PR) { p.UpdatedAt = old; p.CI = "FAILURE" })},
	}
	got := kinds(Decide(s, now, Options{StaleAfter: 60 * 24 * time.Hour}))
	if len(got) != 1 || got["re-review"] != KindReReview {
		t.Errorf("got %v, want only the re-review", got)
	}
}

func TestSlow(t *testing.T) {
	day := 24 * time.Hour
	cases := []struct {
		name string
		a    Action
		slow bool
	}{
		{"waited 3 days", Action{Incoming: true, WaitSince: now.Add(-3 * day), CreatedAt: now}, true},
		{"waited 2 days on an old PR", Action{Incoming: true, WaitSince: now.Add(-2 * day), CreatedAt: now.Add(-30 * day)}, false},
		{"wait not known", Action{Incoming: true}, false},
		{"yours, open 7 days", Action{CreatedAt: now.Add(-7 * day)}, true},
		{"yours, open 6 days", Action{CreatedAt: now.Add(-6 * day), WaitSince: now.Add(-30 * day)}, false},
	}
	for _, c := range cases {
		if got := c.a.Slow(now); got != c.slow {
			t.Errorf("%s: slow = %v, want %v", c.name, got, c.slow)
		}
	}
}

func TestMarks(t *testing.T) {
	day := 24 * time.Hour
	cases := []struct {
		a    Action
		want string
	}{
		{Action{Kind: KindFixConflict, Approved: true, CreatedAt: now}, " ✅"},
		{Action{Kind: KindMerge, Approved: true, CreatedAt: now}, ""},
		{Action{Kind: KindReview, Incoming: true, WaitSince: now.Add(-4*day - time.Hour)}, " 🐢4d"},
		{Action{Kind: KindFixTests, Approved: true, CreatedAt: now.Add(-9 * day)}, " ✅ 🐢9d"},
	}
	for _, c := range cases {
		if got := marks(c.a, now); got != c.want {
			t.Errorf("%s: marks = %q, want %q", c.a.Kind, got, c.want)
		}
	}
}
