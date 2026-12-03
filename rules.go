package main

import (
	"sort"
	"strings"
	"time"
)

// Kind says what you must do on a PR.
type Kind string

const (
	// Someone waits on you. These honk.
	KindReview     Kind = "review"
	KindReReview   Kind = "re-review"
	KindMention    Kind = "mention"
	KindTeamReview Kind = "team review" // honks only with -team-honk

	// Your own PR waits on you. These chirp.
	KindFixConflict Kind = "fix conflict"
	KindFixTests    Kind = "fix tests"
	KindRespond     Kind = "respond"
	KindMerge       Kind = "merge"
)

var kindIcon = map[Kind]string{
	KindReview:      "👀",
	KindReReview:    "🔁",
	KindMention:     "💬",
	KindTeamReview:  "👥",
	KindFixConflict: "⚔️",
	KindFixTests:    "🪳",
	KindRespond:     "🪚",
	KindMerge:       "🚀",
}

// Action is one thing you must do on one PR.
type Action struct {
	Kind      Kind
	URL       string
	Repo      string
	Number    int
	Title     string
	Reason    string
	UpdatedAt time.Time
	Incoming  bool // true when someone else waits on you
	Stack     Stack
	CreatedAt time.Time // when the PR opened; zero for a mention
	WaitSince time.Time // when honk first saw the action; zero until the caller sets it
	Approved  bool
	CI        string // as in PR.CI
}

// Slow PRs get a turtle. Someone who waits on you waits a shorter time than
// your own PR, because you can act on theirs at once.
const (
	slowWait = 3 * 24 * time.Hour
	slowAge  = 7 * 24 * time.Hour
)

// Age is how long the action waited on you when someone else waits, or the
// age of the PR when it is yours. It is 0 when honk does not know.
func (a Action) Age(now time.Time) time.Duration {
	start := a.CreatedAt
	if a.Incoming {
		start = a.WaitSince
	}
	if start.IsZero() {
		return 0
	}
	return now.Sub(start)
}

// Slow is true when the action gets a turtle.
func (a Action) Slow(now time.Time) bool {
	limit := slowAge
	if a.Incoming {
		limit = slowWait
	}
	return a.Age(now) >= limit
}

// SetWaits sets WaitSince on each action from seen, the first time honk saw it.
func SetWaits(as []Action, seen map[string]time.Time) {
	for i := range as {
		as[i].WaitSince = seen[as[i].Key()]
	}
}

// Key is the identity of an action. A change of kind on the same PR is a new action.
func (a Action) Key() string { return a.URL + "#" + string(a.Kind) }

type Options struct {
	StaleAfter time.Duration // skip PRs with no update for this long; 0 keeps all
	TeamHonk   bool
}

// Idle is true when a PR last updated at updated is too old for the menu.
func (o Options) Idle(updated, now time.Time) bool {
	return o.StaleAfter > 0 && now.Sub(updated) > o.StaleAfter
}

// Decide turns a snapshot into a list of actions. It is a pure function, so the
// rules are easy to test and to change.
func Decide(s *Snapshot, now time.Time, opt Options) []Action {
	var out []Action
	seen := map[string]bool{}
	add := func(a Action) {
		if seen[a.URL] {
			return // one action per PR; the first rule that matches wins
		}
		seen[a.URL] = true
		out = append(out, a)
	}
	stale := func(t time.Time) bool { return opt.Idle(t, now) }

	// 1. Someone asked you for a review. A request to you never goes idle:
	// the author waits on you, and an old request needs you most.
	for _, p := range s.ReviewRequests {
		direct := containsFold(p.RequestedUsers, s.Me)
		if p.IsDraft || (!direct && stale(p.UpdatedAt)) || strings.EqualFold(p.Author, s.Me) {
			continue
		}
		if direct {
			add(action(p, KindReview, true, "@"+p.Author+" asked you to review"))
		} else {
			add(action(p, KindTeamReview, true, "review requested from "+teamList(p.RequestedTeams)))
		}
	}

	// 2. You asked for changes, and the author pushed new commits since then.
	// Your review still blocks the merge, so it is your turn again, idle or not.
	for _, p := range s.Reviewed {
		if p.IsDraft {
			continue
		}
		r, ok := latestReviewBy(p, s.Me)
		if ok && r.State == "CHANGES_REQUESTED" && r.CommitOID != "" && r.CommitOID != p.HeadOID {
			add(action(p, KindReReview, true, "@"+p.Author+" pushed after you asked for changes"))
		}
	}

	// 3. Someone @mentioned you and you did not open the PR since.
	for _, m := range s.Mentions {
		if stale(m.UpdatedAt) {
			continue
		}
		add(Action{Kind: KindMention, URL: m.URL, Repo: m.Repo, Number: m.Number, Title: m.Title,
			Reason: "you were @mentioned", UpdatedAt: m.UpdatedAt, Incoming: true})
	}

	// 4. Your own PRs. Order matters: the first match is the most urgent.
	for _, p := range s.Mine {
		if p.IsDraft || stale(p.UpdatedAt) {
			continue
		}
		switch {
		case p.Mergeable == "CONFLICTING":
			add(action(p, KindFixConflict, false, "merge conflict with the base branch"))
		case p.CI == "FAILURE" || p.CI == "ERROR":
			add(action(p, KindFixTests, false, "CI failed"))
		case changesRequestedOnHead(p):
			add(action(p, KindRespond, false, "changes requested"))
		case approved(p) && (p.CI == "SUCCESS" || p.CI == ""):
			add(action(p, KindMerge, false, "approved and green"))
		}
	}

	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Incoming != out[j].Incoming {
			return out[i].Incoming
		}
		return out[i].UpdatedAt.After(out[j].UpdatedAt)
	})
	// Group each menu section on its own, so a stack does not span two sections.
	n := sort.Search(len(out), func(i int) bool { return !out[i].Incoming })
	stackOf := func(a Action) (string, int) { return a.Stack.Key(a.Repo), a.Stack.Position }
	groupStacks(out[:n], stackOf)
	groupStacks(out[n:], stackOf)
	return out
}

// groupStacks puts the stacks first, and the items that are not in a stack
// after them. The PRs of one stack go next to each other, bottom first. The
// stacks, and the other items, keep their order from the first PR of each.
// stackOf gives the stack key, or "" when the item is not in a stack.
func groupStacks[T any](xs []T, stackOf func(T) (key string, position int)) {
	type item struct {
		x         T
		stacked   bool
		rank, pos int
	}
	items := make([]item, len(xs))
	first := map[string]int{}
	for i, x := range xs {
		k, pos := stackOf(x)
		rank := i
		if k != "" {
			if f, ok := first[k]; ok {
				rank = f
			} else {
				first[k] = i
			}
		}
		items[i] = item{x, k != "", rank, pos}
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].stacked != items[j].stacked {
			return items[i].stacked
		}
		if items[i].rank != items[j].rank {
			return items[i].rank < items[j].rank
		}
		return items[i].pos < items[j].pos
	})
	for i, it := range items {
		xs[i] = it.x
	}
}

func action(p PR, k Kind, incoming bool, reason string) Action {
	return Action{Kind: k, URL: p.URL, Repo: p.Repo, Number: p.Number, Title: p.Title,
		Reason: reason, UpdatedAt: p.UpdatedAt, Incoming: incoming, Stack: p.Stack,
		CreatedAt: p.CreatedAt, Approved: approved(p), CI: p.CI}
}

func latestReviewBy(p PR, login string) (Review, bool) {
	for _, r := range p.Reviews {
		if strings.EqualFold(r.Author, login) {
			return r, true
		}
	}
	return Review{}, false
}

// changesRequestedOnHead is true when a reviewer asked for changes on the
// current head commit. After you push, the turn goes back to the reviewer.
func changesRequestedOnHead(p PR) bool {
	if p.ReviewDecision != "" && p.ReviewDecision != "CHANGES_REQUESTED" {
		return false
	}
	for _, r := range p.Reviews {
		if r.State == "CHANGES_REQUESTED" && (r.CommitOID == "" || r.CommitOID == p.HeadOID) {
			return true
		}
	}
	return false
}

// approved is true when branch protection says so, or, in repos where reviews
// are optional, when one reviewer approved and no reviewer asked for changes.
func approved(p PR) bool {
	if p.ReviewDecision != "" {
		return p.ReviewDecision == "APPROVED"
	}
	ok := false
	for _, r := range p.Reviews {
		switch r.State {
		case "APPROVED":
			ok = true
		case "CHANGES_REQUESTED":
			return false
		}
	}
	return ok
}

func teamList(teams []string) string {
	if len(teams) == 0 {
		return "your team"
	}
	return "@" + strings.Join(teams, ", @")
}

// Honks says if a new action of this kind honks (true) or chirps (false).
func (a Action) Honks(opt Options) bool {
	if a.Kind == KindTeamReview {
		return opt.TeamHonk
	}
	return a.Incoming
}
