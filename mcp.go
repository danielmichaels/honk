package main

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The MCP server lets an agent, such as Claude Code, ask honk about your PRs.
// It runs on stdio with `honk -mcp`. Each call polls GitHub, so the answer is
// live, and the menubar app does not have to run.

// PRItem is one PR in the answer of the list_prs tool.
type PRItem struct {
	Action    string    `json:"action,omitempty" jsonschema:"what honk says you must do, such as review or fix tests; empty when nothing waits on you"`
	Icon      string    `json:"icon,omitempty"`
	Repo      string    `json:"repo"`
	Number    int       `json:"number"`
	Title     string    `json:"title"`
	URL       string    `json:"url"`
	Reason    string    `json:"reason"`
	Sound     string    `json:"sound,omitempty" jsonschema:"honk or chirp: the sound the menubar app makes for a new action"`
	Stack     *PRStack  `json:"stack,omitempty" jsonschema:"the place of the PR in a stack of PRs; absent when the PR is not in a stack"`
	UpdatedAt time.Time `json:"updated_at"`
	CreatedAt time.Time `json:"created_at,omitzero"`
	// WaitSince is a pointer, so the JSON leaves it out for your own PRs.
	WaitSince *time.Time `json:"waiting_since,omitempty" jsonschema:"when honk first saw that the PR waits on you; only in waiting_on_you"`
	Approved  bool       `json:"approved,omitempty"`
	Draft     bool       `json:"draft,omitempty"`
	CI        string     `json:"ci,omitempty" jsonschema:"SUCCESS, FAILURE, ERROR, PENDING or EXPECTED; empty when there is no CI"`
	Slow      bool       `json:"slow,omitempty" jsonschema:"true when the PR waited on you for 3 days or more, or when your PR is open for 7 days or more"`
}

// PRStack is the place of a PR in a stack, such as one from `gh stack`.
type PRStack struct {
	Number   int `json:"number" jsonschema:"the stack number, unique in the repo"`
	Position int `json:"position" jsonschema:"1 is the PR closest to the base branch; merge the lower PRs first"`
	Size     int `json:"size"`
}

func prStack(s Stack) *PRStack {
	if s.Number == 0 {
		return nil
	}
	return &PRStack{Number: s.Number, Position: s.Position, Size: s.Size}
}

// PRList is the answer of the list_prs tool.
type PRList struct {
	Me           string   `json:"me"`
	WaitingOnYou []PRItem `json:"waiting_on_you" jsonschema:"PRs where someone else waits on you; the menu's Waiting on you section"`
	YourPRs      []PRItem `json:"your_prs" jsonschema:"your own PRs that wait on you; the menu's Your PRs section"`
	YourOtherPRs []PRItem `json:"your_other_prs" jsonschema:"your other open PRs, which wait on someone or something else"`
}

// ListPRsInput is the input of the list_prs tool.
type ListPRsInput struct {
	IncludeIdle bool `json:"include_idle,omitempty" jsonschema:"also list your PRs with no update for longer than the Skip PRs idle for setting; honk's menu hides them"`
}

func runMCP(ctx context.Context) error {
	s := mcp.NewServer(&mcp.Implementation{Name: "honk", Title: "honk", Version: "0.1.0"}, &mcp.ServerOptions{
		Instructions: "honk knows which open GitHub pull requests wait on the user. " +
			"Call list_prs to see them. It shows the same PRs as honk's menubar menu, plus the user's other open PRs.",
	})
	mcp.AddTool(s, &mcp.Tool{
		Name:  "list_prs",
		Title: "List my PRs",
		Description: "Poll GitHub now and list the user's open pull requests. " +
			"waiting_on_you holds PRs that others want the user to review or answer. " +
			"your_prs holds the user's own PRs that need the user: fix a conflict, fix tests, respond to a review, or merge. " +
			"your_other_prs holds the user's own open PRs that wait on reviewers or CI, and drafts. " +
			"PRs of one stack are next to each other, bottom of the stack first. " +
			"Like the menu, the list skips idle PRs, unless include_idle is true. " +
			"slow marks a PR that waited on the user for 3 days, or the user's PR open for 7 days.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: ptr(true)},
	}, listPRs)
	return s.Run(ctx, &mcp.StdioTransport{})
}

func listPRs(ctx context.Context, _ *mcp.CallToolRequest, in ListPRsInput) (*mcp.CallToolResult, PRList, error) {
	out, err := fetchPRList(ctx, in.IncludeIdle)
	if err != nil {
		return nil, PRList{}, err
	}
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: out.Text()}}}, out, nil
}

// fetchPRList polls GitHub now.
func fetchPRList(ctx context.Context, includeIdle bool) (PRList, error) {
	// Load the settings on each call, so a change in the menu works at once.
	settings, _ := LoadSettings()
	token, _, err := FindToken(ctx)
	if err != nil {
		return PRList{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	snap, err := NewClient(token).Fetch(ctx, settings.ExcludeOrgs)
	if err != nil {
		return PRList{}, err
	}
	// The menubar app keeps when it first saw each action. Without its state,
	// the list does not know the wait times.
	state, _ := LoadState()
	return buildPRList(snap, time.Now(), settings.Options(), includeIdle, state.Seen), nil
}

// buildPRList sorts the PRs of snap into the three lists. seen is when honk
// first saw each action, by Action.Key; it gives the wait times.
func buildPRList(snap *Snapshot, now time.Time, opt Options, includeIdle bool, seen map[string]time.Time) PRList {
	out := PRList{Me: snap.Me, WaitingOnYou: []PRItem{}, YourPRs: []PRItem{}, YourOtherPRs: []PRItem{}}
	acted := map[string]bool{}
	actions := Decide(snap, now, opt)
	SetWaits(actions, seen)
	for _, a := range actions {
		acted[a.URL] = true
		it := PRItem{Action: string(a.Kind), Icon: kindIcon[a.Kind], Repo: a.Repo, Number: a.Number,
			Title: a.Title, URL: a.URL, Reason: a.Reason, Sound: "chirp", Stack: prStack(a.Stack), UpdatedAt: a.UpdatedAt,
			CreatedAt: a.CreatedAt, Approved: a.Approved, Slow: a.Slow(now), CI: a.CI}
		if a.Incoming && !a.WaitSince.IsZero() {
			it.WaitSince = &a.WaitSince
		}
		if a.Honks(opt) {
			it.Sound = "honk"
		}
		if a.Incoming {
			out.WaitingOnYou = append(out.WaitingOnYou, it)
		} else {
			out.YourPRs = append(out.YourPRs, it)
		}
	}
	for _, p := range snap.Mine {
		if acted[p.URL] || (!includeIdle && opt.Idle(p.UpdatedAt, now)) {
			continue
		}
		out.YourOtherPRs = append(out.YourOtherPRs, PRItem{Repo: p.Repo, Number: p.Number, Title: p.Title,
			URL: p.URL, Reason: waitReason(p, now, opt), Stack: prStack(p.Stack), UpdatedAt: p.UpdatedAt,
			CreatedAt: p.CreatedAt, Approved: approved(p), Draft: p.IsDraft, CI: p.CI,
			Slow: !p.CreatedAt.IsZero() && now.Sub(p.CreatedAt) >= slowAge})
	}
	groupStacks(out.YourOtherPRs, func(it PRItem) (string, int) {
		if it.Stack == nil {
			return "", 0
		}
		return fmt.Sprintf("%s#%d", it.Repo, it.Stack.Number), it.Stack.Position
	})
	return out
}

// waitReason says why one of your PRs does not wait on you.
func waitReason(p PR, now time.Time, opt Options) string {
	var parts []string
	if p.IsDraft {
		parts = append(parts, "draft")
	}
	if opt.Idle(p.UpdatedAt, now) {
		parts = append(parts, fmt.Sprintf("idle for %d days, so honk skips it", int(now.Sub(p.UpdatedAt).Hours()/24)))
	}
	switch p.CI {
	case "PENDING", "EXPECTED":
		parts = append(parts, "CI is running")
	case "SUCCESS":
		parts = append(parts, "CI is green")
	}
	var who []string
	for _, u := range p.RequestedUsers {
		who = append(who, "@"+u)
	}
	for _, t := range p.RequestedTeams {
		who = append(who, "@"+t)
	}
	switch {
	case p.IsDraft:
		// A draft is not ready for review, so the review state does not matter.
	case len(who) > 0:
		parts = append(parts, "waits on review from "+strings.Join(who, ", "))
	case p.ReviewDecision == "REVIEW_REQUIRED":
		parts = append(parts, "needs a review, and no reviewer is requested")
	case p.ReviewDecision == "APPROVED":
		parts = append(parts, "approved")
	}
	if len(parts) == 0 {
		return "nothing waits on you"
	}
	return strings.Join(parts, "; ")
}

// Text is the same list as plain text, close to the lines in honk's menu.
func (l PRList) Text() string {
	var b strings.Builder
	fmt.Fprintf(&b, "@%s\n", l.Me)
	section := func(name string, items []PRItem) {
		fmt.Fprintf(&b, "\n%s (%d)\n", name, len(items))
		if len(items) == 0 {
			b.WriteString("  none\n")
		}
		for _, it := range items {
			head := it.Reason
			if it.Action != "" {
				head = it.Icon + " " + it.Action + " · " + it.Reason
			}
			if st := it.Stack; st != nil {
				head += fmt.Sprintf(" · stack #%d, %d of %d", st.Number, st.Position, st.Size)
			}
			if it.Approved && it.Action != string(KindMerge) {
				head += " · approved"
			}
			if it.Slow {
				head += " · slow"
			}
			fmt.Fprintf(&b, "  %s#%d  %s\n    %s\n    %s\n", it.Repo, it.Number, it.Title, head, it.URL)
		}
	}
	section("Waiting on you", l.WaitingOnYou)
	section("Your PRs", l.YourPRs)
	section("Your other open PRs", l.YourOtherPRs)
	return b.String()
}

func ptr[T any](v T) *T { return &v }
