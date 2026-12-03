package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The graph page joins three things: the menubar's last snapshot, the
// dependency cache, and the user's edits in edges.json. It never polls GitHub.

// graphInput is what the menubar holds when the page asks for the graph.
type graphInput struct {
	Snap *Snapshot // nil before the first poll
	Err  error     // the error of the last poll, or nil
	Deps DepGraph  // already filtered by org
	Opt  Options
	Now  time.Time
	// Reading is true until the dependency and link readers each end a
	// first run, so the edges can still be incomplete.
	Reading bool
}

// graphSource gives what the menubar holds now.
type graphSource func() graphInput

// Graph is the answer of GET /api/graph.
type Graph struct {
	Me     string      `json:"me"`
	Repos  []RepoNode  `json:"repos"`
	Stacks []StackNode `json:"stacks"`
	PRs    []PRNode    `json:"prs"`
	Edges  []AutoEdge  `json:"edges"`
	Edits  EdgeEdits   `json:"edits"`
	// Reading is true while honk has not yet read the dependencies once
	// since it started. The page then says that the graph is not final.
	Reading bool `json:"reading"`
}

type RepoNode struct {
	ID   string `json:"id"`   // owner/repo in lower case
	Name string `json:"name"` // owner/repo as GitHub spells it
}

type StackNode struct {
	ID     string `json:"id"` // owner/repo#stack-N
	Repo   string `json:"repo"`
	Number int    `json:"number"`
	Size   int    `json:"size"`
}

// Scopes of a PR node, for the page's scope toggle.
const (
	ScopeMine     = "mine"     // your own PR
	ScopeSnapshot = "snapshot" // in the menubar's snapshot, and not yours
	ScopeReached  = "reached"  // only an edge reaches it
)

type PRNode struct {
	ID        string     `json:"id"` // owner/repo#N
	Repo      string     `json:"repo"`
	Number    int        `json:"number"`
	Title     string     `json:"title"`
	URL       string     `json:"url"`
	Author    string     `json:"author,omitempty"`
	Draft     bool       `json:"draft"`
	CI        string     `json:"ci,omitempty"`
	Action    string     `json:"action,omitempty"` // empty when nothing waits on you
	Icon      string     `json:"icon,omitempty"`
	Reason    string     `json:"reason,omitempty"`
	Scope     string     `json:"scope"`
	Idle      bool       `json:"idle"` // the menu hides it, as no one updated it for too long
	Stack     *PRStackAt `json:"stack,omitempty"`
	UpdatedAt *time.Time `json:"updated_at,omitempty"`
}

// PRStackAt is the place of a PR in its stack.
type PRStackAt struct {
	ID       string `json:"id"`
	Position int    `json:"position"`
	Size     int    `json:"size"`
}

// AutoEdge is an edge that the dependency reader found. It points from the
// dependency, a repo or a PR, to the PR that depends on it.
type AutoEdge struct {
	From    string   `json:"from"`
	To      string   `json:"to"`
	Kind    EdgeKind `json:"kind"`
	Module  string   `json:"module"`
	Version string   `json:"version"`
	Bumped  bool     `json:"bumped,omitempty"` // the dependent PR adds the module or moves its version up
	Waits   bool     `json:"waits,omitempty"`  // a body edge whose sentence says that the PR waits
	Quote   string   `json:"quote,omitempty"`  // the sentence of a body edge
}

func repoID(repo string) string { return strings.ToLower(repo) }

func stackID(repo string, n int) string { return fmt.Sprintf("%s#stack-%d", repoID(repo), n) }

func prID(repo string, n int) string { return fmt.Sprintf("%s#%d", repoID(repo), n) }

// prURLRe matches a GitHub PR URL. Its groups are the repo and the number.
var prURLRe = regexp.MustCompile(`^https://github\.com/([^/]+/[^/]+)/pull/([1-9][0-9]*)$`)

func parsePRURL(u string) (repo string, n int, ok bool) {
	m := prURLRe.FindStringSubmatch(u)
	if m == nil || !validRepo(m[1]) {
		return "", 0, false
	}
	n, err := strconv.Atoi(m[2])
	return m[1], n, err == nil
}

// buildGraph joins the snapshot and the dependency graph. The caller adds the edits.
func buildGraph(in graphInput) Graph {
	g := Graph{Me: in.Snap.Me, Repos: []RepoNode{}, Stacks: []StackNode{}, PRs: []PRNode{}, Edges: []AutoEdge{}, Reading: in.Reading}
	repos := map[string]RepoNode{}
	stacks := map[string]StackNode{}
	prs := map[string]PRNode{}
	byURL := map[string]string{}

	addRepo := func(repo string) string {
		id := repoID(repo)
		if _, ok := repos[id]; !ok {
			repos[id] = RepoNode{ID: id, Name: repo}
		}
		return id
	}
	addPR := func(n PRNode, s Stack) {
		if _, ok := prs[n.ID]; ok {
			return
		}
		if s.Number != 0 {
			sid := stackID(n.Repo, s.Number)
			if _, ok := stacks[sid]; !ok {
				stacks[sid] = StackNode{ID: sid, Repo: n.Repo, Number: s.Number, Size: s.Size}
			}
			n.Stack = &PRStackAt{ID: sid, Position: s.Position, Size: s.Size}
		}
		prs[n.ID] = n
		byURL[n.URL] = n.ID
	}
	card := func(p PR, scope string) PRNode {
		n := PRNode{ID: prID(p.Repo, p.Number), Repo: addRepo(p.Repo), Number: p.Number, Title: p.Title, URL: p.URL,
			Author: p.Author, Draft: p.IsDraft, CI: p.CI, Scope: scope}
		if !p.UpdatedAt.IsZero() {
			n.UpdatedAt = &p.UpdatedAt
		}
		return n
	}

	actions := map[string]Action{}
	for _, a := range Decide(in.Snap, in.Now, in.Opt) {
		actions[a.URL] = a
	}
	mine := map[string]bool{}
	for _, p := range in.Snap.Mine {
		mine[p.URL] = true
	}
	for _, p := range snapshotPRs(in.Snap) {
		scope := ScopeSnapshot
		if mine[p.URL] {
			scope = ScopeMine
		}
		n := card(p, scope)
		a, acted := actions[p.URL]
		n.Idle = !acted && in.Opt.Idle(p.UpdatedAt, in.Now)
		if acted {
			n.Action, n.Icon, n.Reason = string(a.Kind), kindIcon[a.Kind], a.Reason
		}
		addPR(n, p.Stack)
	}
	reached := map[string]PR{}
	for _, p := range in.Deps.Reached {
		reached[p.URL] = p
	}

	// urlID gives the node ID of a PR URL, with case folded.
	urlID := func(u string) (string, bool) {
		if id, ok := byURL[u]; ok {
			return id, true
		}
		repo, num, ok := parsePRURL(u)
		if !ok {
			return "", false
		}
		return prID(repo, num), true
	}
	// fromNode gives the node of the PR that an edge starts at, and adds the
	// node when the snapshot does not hold it. A reached PR whose card honk
	// could not get still gets a node, so its edge does not hang.
	fromNode := func(u string) (string, bool) {
		id, ok := urlID(u)
		if !ok {
			return "", false
		}
		if _, ok := prs[id]; !ok {
			if p, ok := reached[u]; ok {
				addPR(card(p, ScopeReached), p.Stack)
			} else {
				repo, num, _ := parsePRURL(u)
				addPR(PRNode{ID: id, Repo: addRepo(repo), Number: num, URL: u, Scope: ScopeReached}, Stack{})
			}
		}
		byURL[u] = id
		return id, true
	}

	seen := map[AutoEdge]int{} // edge → index in g.Edges
	for _, e := range in.Deps.Edges {
		// The edges come from the last dependency run, which can be older
		// than the snapshot. Drop an edge to a PR that the snapshot lost.
		to, ok := urlID(e.ToPR)
		if n, has := prs[to]; !ok || !has || n.Scope == ScopeReached {
			continue
		}
		var from string
		if e.Kind == EdgeRepo {
			if !validRepo(e.FromRepo) {
				continue
			}
			from = addRepo(e.FromRepo)
		} else if from, ok = fromNode(e.FromPR); !ok {
			continue
		}
		k := AutoEdge{From: from, To: to, Kind: e.Kind}
		if from == to {
			continue
		}
		if i, ok := seen[k]; ok {
			g.Edges[i].Bumped = g.Edges[i].Bumped || e.Bumped
			if e.Waits && !g.Edges[i].Waits {
				g.Edges[i].Waits, g.Edges[i].Quote = true, e.Quote
			}
			continue
		}
		seen[k] = len(g.Edges)
		g.Edges = append(g.Edges, AutoEdge{From: from, To: to, Kind: e.Kind, Module: e.Module, Version: e.Version, Bumped: e.Bumped, Waits: e.Waits, Quote: e.Quote})
	}

	for _, r := range repos {
		g.Repos = append(g.Repos, r)
	}
	for _, s := range stacks {
		g.Stacks = append(g.Stacks, s)
	}
	for _, p := range prs {
		g.PRs = append(g.PRs, p)
	}
	slices.SortFunc(g.Repos, func(a, b RepoNode) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(g.Stacks, func(a, b StackNode) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(g.PRs, func(a, b PRNode) int {
		return cmp.Or(cmp.Compare(a.Repo, b.Repo), cmp.Compare(a.Number, b.Number))
	})
	return g
}

// EdgeEdits are the user's changes to the graph, kept in edges.json.
type EdgeEdits struct {
	Manual []ManualEdge     `json:"manual"`
	Hidden []HiddenEdge     `json:"hidden"`
	Places map[string]Place `json:"places"` // node ID → place
	// Seen holds when honk last saw each PR or stack that an edit names.
	// Prune drops the edits of a node that honk did not see for editTTL.
	Seen map[string]time.Time `json:"seen,omitempty"`
	// Pruned is when a prune last ran, to within seenStep. A larger gap
	// means that honk was not running, and that time does not count.
	Pruned time.Time `json:"pruned,omitzero"`
}

// ManualEdge points from repo to repo, or from PR to PR.
type ManualEdge struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// HiddenEdge is an auto edge that the user hid.
type HiddenEdge struct {
	From string   `json:"from"`
	To   string   `json:"to"`
	Kind EdgeKind `json:"kind"`
}

// Place is where the user put a node. Parent is the ID of the container that
// held the node then, so a place does not apply in a new container.
type Place struct {
	Parent string  `json:"parent"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
}

func emptyEdits() EdgeEdits {
	return EdgeEdits{Manual: []ManualEdge{}, Hidden: []HiddenEdge{}, Places: map[string]Place{}}
}

// GraphEdit is one change in a POST /api/graph/edits body.
type GraphEdit struct {
	Op     string   `json:"op"`
	From   string   `json:"from,omitempty"`
	To     string   `json:"to,omitempty"`
	Kind   EdgeKind `json:"kind,omitempty"`
	ID     string   `json:"id,omitempty"`
	Parent string   `json:"parent,omitempty"`
	X      *float64 `json:"x,omitempty"`
	Y      *float64 `json:"y,omitempty"`
}

const (
	OpAddEdge     = "add_edge"
	OpDeleteEdge  = "delete_edge"
	OpHideEdge    = "hide_edge"
	OpUnhideEdge  = "unhide_edge"
	OpMove        = "move"
	OpResetPlaces = "reset_places"
)

type idKind int

const (
	badID idKind = iota
	repoIDKind
	stackIDKind
	prIDKind
)

var (
	stackIDRe = regexp.MustCompile(`^(.+)#stack-([1-9][0-9]{0,8})$`)
	prIDRe    = regexp.MustCompile(`^(.+)#([1-9][0-9]{0,8})$`)
)

// kindOf says which form a node ID has. IDs are in lower case.
func kindOf(id string) idKind {
	if id != strings.ToLower(id) {
		return badID
	}
	if m := stackIDRe.FindStringSubmatch(id); m != nil {
		if validRepo(m[1]) {
			return stackIDKind
		}
		return badID
	}
	if m := prIDRe.FindStringSubmatch(id); m != nil {
		if validRepo(m[1]) {
			return prIDKind
		}
		return badID
	}
	if validRepo(id) {
		return repoIDKind
	}
	return badID
}

// check folds the case of the IDs and checks the shape of the edit.
func (e *GraphEdit) check() error {
	e.From, e.To = strings.ToLower(e.From), strings.ToLower(e.To)
	e.ID, e.Parent = strings.ToLower(e.ID), strings.ToLower(e.Parent)
	none := func(fields ...bool) error {
		if slices.Contains(fields, true) {
			return errors.New("field not used by " + e.Op)
		}
		return nil
	}
	switch e.Op {
	case OpAddEdge, OpDeleteEdge:
		f, t := kindOf(e.From), kindOf(e.To)
		if f != t || (f != repoIDKind && f != prIDKind) {
			return errors.New("a manual edge goes from repo to repo, or from PR to PR")
		}
		if e.From == e.To {
			return errors.New("an edge cannot point to its own node")
		}
		return none(e.Kind != "", e.ID != "", e.Parent != "", e.X != nil, e.Y != nil)
	case OpHideEdge, OpUnhideEdge:
		f := kindOf(e.From)
		if kindOf(e.To) != prIDKind || (f != repoIDKind && f != prIDKind) {
			return errors.New("an auto edge goes from a repo or a PR to a PR")
		}
		switch e.Kind {
		case EdgeRepo, EdgeExact, EdgeLikely, EdgeBody:
		default:
			return errors.New("unknown edge kind")
		}
		return none(e.ID != "", e.Parent != "", e.X != nil, e.Y != nil)
	case OpMove:
		if kindOf(e.ID) == badID {
			return errors.New("bad node ID")
		}
		if e.Parent != "" {
			if p := kindOf(e.Parent); p != repoIDKind && p != stackIDKind {
				return errors.New("a parent is a repo or a stack")
			}
		}
		// JSON has no NaN or Inf, and the decoder refuses a number out of range.
		if e.X == nil || e.Y == nil {
			return errors.New("a place needs x and y")
		}
		return none(e.From != "", e.To != "", e.Kind != "")
	case OpResetPlaces:
		return none(e.From != "", e.To != "", e.Kind != "", e.ID != "", e.Parent != "", e.X != nil, e.Y != nil)
	}
	return errors.New("unknown op")
}

// apply changes edits by one checked edit.
func (e GraphEdit) apply(ed *EdgeEdits) {
	switch e.Op {
	case OpAddEdge:
		m := ManualEdge{From: e.From, To: e.To}
		if !slices.Contains(ed.Manual, m) {
			ed.Manual = append(ed.Manual, m)
		}
	case OpDeleteEdge:
		ed.Manual = slices.DeleteFunc(ed.Manual, func(m ManualEdge) bool { return m == ManualEdge{From: e.From, To: e.To} })
	case OpHideEdge:
		h := HiddenEdge{From: e.From, To: e.To, Kind: e.Kind}
		if !slices.Contains(ed.Hidden, h) {
			ed.Hidden = append(ed.Hidden, h)
		}
	case OpUnhideEdge:
		ed.Hidden = slices.DeleteFunc(ed.Hidden, func(h HiddenEdge) bool { return h == HiddenEdge{From: e.From, To: e.To, Kind: e.Kind} })
	case OpMove:
		ed.Places[e.ID] = Place{Parent: e.Parent, X: *e.X, Y: *e.Y}
	case OpResetPlaces:
		ed.Places = map[string]Place{}
	}
}

// edgeStore keeps the edits in one file. The mutex makes each change a
// read-modify-write that no other change splits.
type edgeStore struct {
	path string
	mu   sync.Mutex
}

func newEdgeStore(path string) *edgeStore { return &edgeStore{path: path} }

func edgesPath() string { return filepath.Join(stateDir(), "edges.json") }

func (s *edgeStore) Load() (EdgeEdits, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.load()
}

func (s *edgeStore) load() (EdgeEdits, error) {
	ed := emptyEdits()
	raw, err := os.ReadFile(s.path)
	if errors.Is(err, fs.ErrNotExist) {
		return ed, nil
	}
	if err != nil {
		return ed, err
	}
	if err := json.Unmarshal(raw, &ed); err != nil {
		return emptyEdits(), fmt.Errorf("read %s: %w", s.path, err)
	}
	if ed.Manual == nil {
		ed.Manual = []ManualEdge{}
	}
	if ed.Hidden == nil {
		ed.Hidden = []HiddenEdge{}
	}
	if ed.Places == nil {
		ed.Places = map[string]Place{}
	}
	return ed, nil
}

// Apply makes one checked edit and gives the edits after it. A file that
// honk cannot parse stays as it is, so the user does not lose it.
func (s *edgeStore) Apply(e GraphEdit) (EdgeEdits, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ed, err := s.load()
	if err != nil {
		return ed, err
	}
	e.apply(&ed)
	return ed, s.save(ed)
}

// save writes the file as Settings.Save writes config.json.
func (s *edgeStore) save(ed EdgeEdits) error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	raw, _ := json.MarshalIndent(ed, "", "  ")
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

// editTTL is how long the edits of a PR or a stack outlive the node.
const editTTL = 30 * 24 * time.Hour

// seenStep is how old a seen time gets before honk moves it to now. It
// stops a write of edges.json on each poll.
const seenStep = 24 * time.Hour

// gone says if an ID names a PR or a stack, which closes. A repo stays.
func gone(id string) bool {
	k := kindOf(id)
	return k == prIDKind || k == stackIDKind
}

// awayGap is the gap since the last prune that means honk was not running.
// A running honk moves Pruned at least each seenStep.
const awayGap = 2 * seenStep

// pruneEdits drops the edits of the PRs and stacks that are not in present
// and that honk did not see for editTTL. The clock of a node starts when
// honk first sees an edit name it, so an old file does not lose its edits at
// once. The clock stops while honk does not run: after a gap, the seen times
// move forward by the gap, and that run drops nothing. Changed is false when
// ed did not change.
func pruneEdits(ed EdgeEdits, present map[string]bool, now time.Time) (out EdgeEdits, changed bool) {
	pruned, gap := ed.Pruned, time.Duration(0)
	if !pruned.IsZero() {
		gap = now.Sub(pruned)
	}
	away := gap > awayGap
	if pruned.IsZero() || gap >= seenStep {
		pruned, changed = now, true
	}

	refs := editRefs(ed)
	seen := map[string]time.Time{}
	dead := map[string]bool{}
	for id := range refs {
		t, ok := ed.Seen[id]
		switch {
		case present[id]:
			if !ok || now.Sub(t) >= seenStep {
				t, changed = now, true
			}
		case !ok:
			t, changed = now, true
		case away:
			t = t.Add(gap)
		case now.Sub(t) > editTTL:
			dead[id], changed = true, true
			continue
		}
		seen[id] = t
	}
	if len(seen) != len(ed.Seen) {
		changed = true
	}
	if !changed {
		return ed, false
	}

	out = EdgeEdits{Manual: []ManualEdge{}, Hidden: []HiddenEdge{}, Places: map[string]Place{}, Seen: seen, Pruned: pruned}
	for _, m := range ed.Manual {
		if !dead[m.From] && !dead[m.To] {
			out.Manual = append(out.Manual, m)
		}
	}
	for _, h := range ed.Hidden {
		if !dead[h.From] && !dead[h.To] {
			out.Hidden = append(out.Hidden, h)
		}
	}
	for id, p := range ed.Places {
		if !dead[id] && !dead[p.Parent] {
			out.Places[id] = p
		}
	}
	// An edit that named a dropped node can name a live one too.
	live := editRefs(out)
	maps.DeleteFunc(out.Seen, func(id string, _ time.Time) bool { return !live[id] })
	if len(out.Seen) == 0 {
		out.Seen = nil
	}
	return out, true
}

// editRefs gives the IDs of the PRs and stacks that the edits name.
func editRefs(ed EdgeEdits) map[string]bool {
	refs := map[string]bool{}
	ref := func(ids ...string) {
		for _, id := range ids {
			if gone(id) {
				refs[id] = true
			}
		}
	}
	for _, m := range ed.Manual {
		ref(m.From, m.To)
	}
	for _, h := range ed.Hidden {
		ref(h.From, h.To)
	}
	for id, p := range ed.Places {
		ref(id, p.Parent)
	}
	return refs
}

// Prune runs pruneEdits on the file under the lock of Apply, and writes
// the file only when the edits change.
func (s *edgeStore) Prune(present map[string]bool, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	ed, err := s.load()
	if err != nil {
		return err
	}
	if out, changed := pruneEdits(ed, present, now); changed {
		return s.save(out)
	}
	return nil
}

// presentIDs gives the IDs of the PRs and stacks in the graph of in, in all
// scopes.
func presentIDs(in graphInput) map[string]bool {
	g := buildGraph(in)
	ids := map[string]bool{}
	for _, p := range g.PRs {
		ids[p.ID] = true
	}
	for _, s := range g.Stacks {
		ids[s.ID] = true
	}
	return ids
}
