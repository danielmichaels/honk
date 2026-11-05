package main

import (
	"strings"
	"testing"
	"time"
)

func TestBuildPRList(t *testing.T) {
	s := &Snapshot{
		Me: "joe",
		ReviewRequests: []PR{
			pr("review", func(p *PR) { p.RequestedUsers = []string{"joe"} }),
		},
		Mine: []PR{
			pr("conflict", func(p *PR) { p.Author = "joe"; p.Mergeable = "CONFLICTING" }),
			pr("waits", func(p *PR) { p.Author = "joe"; p.CI = "SUCCESS"; p.RequestedTeams = []string{"core"} }),
			pr("draft", func(p *PR) { p.Author = "joe"; p.IsDraft = true; p.ReviewDecision = "REVIEW_REQUIRED" }),
			pr("idle", func(p *PR) { p.Author = "joe"; p.UpdatedAt = now.Add(-100 * 24 * time.Hour) }),
		},
	}
	opt := Options{StaleAfter: 60 * 24 * time.Hour}

	l := buildPRList(s, now, opt, false)
	if len(l.WaitingOnYou) != 1 || l.WaitingOnYou[0].Action != "review" || l.WaitingOnYou[0].Sound != "honk" {
		t.Errorf("waiting on you = %+v", l.WaitingOnYou)
	}
	if len(l.YourPRs) != 1 || l.YourPRs[0].Action != "fix conflict" || l.YourPRs[0].Sound != "chirp" {
		t.Errorf("your PRs = %+v", l.YourPRs)
	}
	reasons := map[string]string{}
	for _, it := range l.YourOtherPRs {
		reasons[it.URL] = it.Reason
	}
	want := map[string]string{
		"waits": "CI is green; waits on review from @core",
		"draft": "draft",
	}
	for url, r := range want {
		if reasons[url] != r {
			t.Errorf("%s: reason = %q, want %q", url, reasons[url], r)
		}
	}
	if _, ok := reasons["idle"]; ok {
		t.Error("an idle PR shows without include_idle")
	}

	l = buildPRList(s, now, opt, true)
	if got := l.YourOtherPRs[len(l.YourOtherPRs)-1]; got.URL != "idle" || !strings.Contains(got.Reason, "idle for 100 days") {
		t.Errorf("include_idle: last = %+v", got)
	}
}
