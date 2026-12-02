package main

import (
	"bytes"
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// The link reader finds the PRs that a PR body names, such as "Needs
// example-org/plugin-sdk#21". Each open PR that a body names gives a
// body edge to the PR whose body names it.

// bodyLink is one PR that a body names.
type bodyLink struct {
	Repo   string // owner/name as the body spells it
	Number int
	Waits  bool   // a word such as "needs" comes before the link in its sentence
	Quote  string // the sentence
}

func (l bodyLink) id() string { return prID(l.Repo, l.Number) }

// maxLinks is how many links honk keeps of one body. A long list, such as
// release notes, is not a list of PRs that the PR waits on.
const maxLinks = 50

// maxQuote is how many characters of a sentence an edge keeps.
const maxQuote = 200

var (
	// A GitHub owner has only letters, digits and hyphens.
	linkURLRe  = regexp.MustCompile(`(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9][A-Za-z0-9-]*/[\w.-]+)/pull/([1-9][0-9]{0,8})\b`)
	linkFullRe = regexp.MustCompile(`([A-Za-z0-9][A-Za-z0-9-]*/[\w.-]+)#([1-9][0-9]{0,8})\b`)
	linkBareRe = regexp.MustCompile(`#([1-9][0-9]{0,8})\b`)
	// closeRe matches a closing keyword at the end of the text before a
	// link. GitHub closes the issue that such a link names.
	closeRe = regexp.MustCompile(`(?i)\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\s*:)?\s*$`)
	waitRe  = regexp.MustCompile(`(?i)\b(?:needs?|needed|depends? on|dependent on|depending on|requires?|required|blocked (?:by|on)|on top of|wait(?:s|ing)? (?:on|for)|builds? on|built on|stacked on|based on|pinned to (?:the )?commit of)\b`)
	// "after" says that the PR waits only when the link follows it.
	afterRe   = regexp.MustCompile(`(?i)\bafter[\s(*_]*$`)
	listRe    = regexp.MustCompile(`^\s*(?:[-*+]|[0-9]+[.)])\s`)
	markerRe  = regexp.MustCompile(`^(?:[-*+]|[0-9]+[.)]|#{1,6})\s+`)
	commentRe = regexp.MustCompile(`(?s)<!--.*?(?:-->|$)`)
	// mdLinkRe matches a markdown link to a PR. Group 1 is its text.
	mdLinkRe = regexp.MustCompile(`\[([^\]\n]*)\]\(` + linkURLRe.String() + `[^)\s]*\)`)
	abbrevs  = []string{"e.g.", "i.e.", "etc.", "vs."}
)

// closeTail is how far before a link closeRe looks.
const closeTail = 32

// waitTail is how far before a link in its sentence waitRe looks.
const waitTail = 400

// parseLinks finds the PRs that the body of PR repo#self names. It skips
// code, quoted replies, HTML comments and links after a closing keyword.
// When the body names a PR twice, the link that waits wins. It looks at
// the first maxLinks references only, so a long body costs little.
func parseLinks(body, repo string, self int) []bodyLink {
	body = strings.ReplaceAll(body, "\r\n", "\n")
	text := maskBody(body)

	// before reports whether the byte before i lets a link start at i.
	before := func(i int, bad string) bool {
		if i == 0 {
			return true
		}
		c := text[i-1]
		return !isWord(c) && !strings.ContainsRune(bad, rune(c))
	}
	type found struct {
		start, end int
		repo, num  string
	}
	var all []found
	scan := func(re *regexp.Regexp, bad string, bare bool) {
		for _, m := range re.FindAllStringSubmatchIndex(text, maxLinks) {
			if !before(m[0], bad) {
				continue
			}
			f := found{start: m[0], end: m[1]}
			if bare {
				f.repo, f.num = repo, text[m[2]:m[3]]
			} else {
				f.repo, f.num = text[m[2]:m[3]], text[m[4]:m[5]]
			}
			all = append(all, f)
		}
	}
	scan(linkURLRe, "/.-@", false)
	scan(linkFullRe, "/.-:@", false)
	scan(linkBareRe, "/&#", true)
	// Each scan keeps its first maxLinks matches, so the first maxLinks of
	// all of them, by place, are right.
	slices.SortFunc(all, func(a, b found) int { return cmp.Or(a.start-b.start, b.end-a.end) })
	var refs []found
	for _, f := range all {
		if len(refs) > 0 && f.start < refs[len(refs)-1].end {
			continue
		}
		if refs = append(refs, f); len(refs) == maxLinks {
			break
		}
	}

	sentences := sentenceSpans(text)
	carry := listCarry(text, sentences)
	selfID := prID(repo, self)
	var out []bodyLink
	at := map[string]int{}
	for _, f := range refs {
		n, err := strconv.Atoi(f.num)
		if err != nil || !validRepo(f.repo) {
			continue
		}
		tail := max(0, f.start-closeTail)
		if m := closeRe.FindStringIndex(text[tail:f.start]); m != nil && (tail+m[0] == 0 || !isWord(text[tail+m[0]-1])) {
			continue
		}
		s := sentenceAt(sentences, f.start)
		prefix := text[max(s[0], f.start-waitTail):f.start]
		l := bodyLink{Repo: f.repo, Number: n, Waits: waitRe.MatchString(prefix) || afterRe.MatchString(prefix)}
		l.Quote = quoteOf(body[max(s[0], f.start-waitTail):min(s[1], f.end+waitTail)])
		if h, ok := carry[lineStart(text, f.start)]; ok && !l.Waits {
			l.Waits, l.Quote = true, quoteOf(h+" "+l.Quote)
		}
		id := l.id()
		if id == selfID {
			continue
		}
		if j, ok := at[id]; ok {
			if l.Waits && !out[j].Waits {
				out[j] = l
			}
			continue
		}
		at[id] = len(out)
		out = append(out, l)
	}
	return out
}

func isWord(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_'
}

// sentenceAt gives the sentence that holds the byte at p.
func sentenceAt(sentences [][2]int, p int) [2]int {
	i, _ := slices.BinarySearchFunc(sentences, p, func(s [2]int, p int) int {
		if s[1] <= p {
			return -1
		}
		if s[0] > p {
			return 1
		}
		return 0
	})
	return sentences[min(i, len(sentences)-1)]
}

func lineStart(text string, i int) int { return strings.LastIndexByte(text[:i], '\n') + 1 }

// listCarry finds the list items under a header line that has a wait word
// and ends with ":", such as "Depends on:". It maps the start of each such
// item's line to the header's last sentence. Blank lines do not end the list.
func listCarry(text string, sentences [][2]int) map[int]string {
	out := map[int]string{}
	header := ""
	for start := 0; start < len(text); {
		end := strings.IndexByte(text[start:], '\n')
		if end < 0 {
			end = len(text)
		} else {
			end += start
		}
		line := strings.TrimSpace(text[start:end])
		switch {
		case header != "" && line == "":
		case header != "" && listRe.MatchString(text[start:end]):
			out[start] = header
		default:
			header = ""
			if strings.HasSuffix(line, ":") {
				// The header is the sentence that ends the line.
				s0 := max(start, sentenceAt(sentences, end-1)[0])
				if waitRe.MatchString(text[s0:end]) {
					header = quoteOf(text[s0:end])
				}
			}
		}
		start = end + 1
	}
	return out
}

// maskBody turns the text that holds no links into spaces: fenced code,
// inline code, quoted replies, HTML comments, and the text of a markdown
// link to a PR. It keeps the line breaks, so each byte of the result is at
// its place in body. Indented code stays, as list items are often indented.
func maskBody(body string) string {
	b := []byte(body)
	blank := func(s, e int) {
		for i := s; i < e; i++ {
			if b[i] != '\n' {
				b[i] = ' '
			}
		}
	}
	for _, m := range commentRe.FindAllStringIndex(body, -1) {
		blank(m[0], m[1])
	}

	fence := ""
	for start := 0; start < len(b); {
		end := start + bytes.IndexByte(b[start:], '\n')
		if end < start {
			end = len(b)
		}
		line := strings.TrimLeft(string(b[start:end]), " \t")
		switch {
		case fence != "":
			if strings.HasPrefix(line, fence) && strings.Trim(line, fence[:1]+" \t") == "" {
				fence = ""
			}
			blank(start, end)
		case strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~"):
			fence = line[:len(line)-len(strings.TrimLeft(line, line[:1]))]
			blank(start, end)
		case strings.HasPrefix(line, ">"):
			blank(start, end)
		}
		start = end + 1
	}

	// Inline code runs from a run of backticks to the next run of the same length.
	for i := 0; i < len(b); {
		if b[i] != '`' {
			i++
			continue
		}
		n := 0
		for i+n < len(b) && b[i+n] == '`' {
			n++
		}
		end := -1
		for j := i + n; j < len(b); {
			if b[j] != '`' {
				j++
				continue
			}
			k := 0
			for j+k < len(b) && b[j+k] == '`' {
				k++
			}
			if k == n {
				end = j + k
				break
			}
			j += k
		}
		if end < 0 {
			i += n
			continue
		}
		blank(i, end)
		i = end
	}

	for _, m := range mdLinkRe.FindAllSubmatchIndex(b, -1) {
		blank(m[2], m[3])
	}
	return string(b)
}

// sentenceSpans cuts text into sentences, as [start, end) pairs that cover
// all of text. A sentence ends at each line break, and after ".", "!" or "?"
// and a space, but not after an abbreviation such as "e.g.".
func sentenceSpans(text string) [][2]int {
	var out [][2]int
	start := 0
	cut := func(end int) {
		out = append(out, [2]int{start, end})
		start = end
	}
	for i := 0; i < len(text); i++ {
		switch c := text[i]; {
		case c == '.' || c == '!' || c == '?':
			if (i+1 == len(text) || text[i+1] == ' ' || text[i+1] == '\n' || text[i+1] == '\t') && !abbrevAt(text, i+1) {
				cut(i + 1)
			}
		case c == '\n':
			cut(i + 1)
		}
	}
	if start < len(text) || len(out) == 0 {
		cut(len(text))
	}
	return out
}

// abbrevAt reports whether text[:end] ends with an abbreviation.
func abbrevAt(text string, end int) bool {
	for _, a := range abbrevs {
		s := end - len(a)
		if s >= 0 && strings.EqualFold(text[s:end], a) && (s == 0 || !isWord(text[s-1])) {
			return true
		}
	}
	return false
}

// quoteOf gives a sentence on one line, without a list or heading marker,
// and clipped to maxQuote characters.
func quoteOf(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	s = markerRe.ReplaceAllString(s, "")
	if utf8.RuneCountInString(s) > maxQuote {
		s = string([]rune(s)[:maxQuote-1]) + "…"
	}
	return s
}

// refResult is what GitHub has at owner/repo#N.
type refResult struct {
	IsPR bool // false for an issue, or a repo or number that honk cannot read
	Open bool
	Card PR // the card fields of an open PR
}

// linkFetcher is the part of GitHub that the link reader uses. Tests use a fake.
type linkFetcher interface {
	// resolveRefs looks up refs. The first result maps the prID of a ref to
	// what GitHub has. The second maps the prID of each ref that failed to
	// its error.
	resolveRefs(ctx context.Context, refs []pullRef) (map[string]refResult, map[string]error)
}

type linksEntry struct {
	updatedAt time.Time
	links     []bodyLink
}

type refEntry struct {
	refResult
	failed  bool
	expires time.Time
}

// LinkReader keeps the links of each PR body and what GitHub has at each
// link. It keeps every link. The org filter applies when the graph is served.
type LinkReader struct {
	now     func() time.Time
	running atomic.Bool
	ran     atomic.Bool // a run since start ended with its context alive

	mu      sync.Mutex
	bodies  map[string]linksEntry // PR URL
	refs    map[string]refEntry   // prID of the link
	edges   []DepEdge
	reached map[string]PR
	warned  map[string]bool // prID of a failed ref that logged; a success clears it
}

// Ran says if a run since start ended before its context did.
func (r *LinkReader) Ran() bool { return r.ran.Load() }

func NewLinkReader() *LinkReader {
	return &LinkReader{now: time.Now, bodies: map[string]linksEntry{}, refs: map[string]refEntry{}, reached: map[string]PR{}, warned: map[string]bool{}}
}

// Run parses the bodies that changed since the last run. It looks up the
// links that are not in the snapshot, only for repos whose owner is one of
// orgs, and only when the cached answer is older than depRetry. Then it
// builds the edges again. A failure only logs. When a run is still busy,
// Run does nothing.
func (r *LinkReader) Run(ctx context.Context, f linkFetcher, snap *Snapshot, orgs []string) {
	if !r.running.CompareAndSwap(false, true) {
		return
	}
	defer r.running.Store(false)
	defer func() {
		if ctx.Err() == nil {
			r.ran.Store(true)
		}
	}()

	now := r.now()
	prs := snapshotPRs(snap)
	inSnap := map[string]PR{}
	for _, p := range prs {
		inSnap[prID(p.Repo, p.Number)] = p
	}

	// Only Run writes r.bodies, and one Run goes at a time, so it parses
	// outside the lock.
	r.mu.Lock()
	var stale []PR
	for _, p := range prs {
		if e, ok := r.bodies[p.URL]; !ok || !e.updatedAt.Equal(p.UpdatedAt) {
			stale = append(stale, p)
		}
	}
	r.mu.Unlock()
	parsed := map[string]linksEntry{}
	for _, p := range stale {
		parsed[p.URL] = linksEntry{updatedAt: p.UpdatedAt, links: parseLinks(p.Body, p.Repo, p.Number)}
	}

	r.mu.Lock()
	maps.Copy(r.bodies, parsed)
	var todo []pullRef
	asked := map[string]bool{}
	for _, p := range prs {
		for _, l := range r.bodies[p.URL].links {
			id := l.id()
			if _, ok := inSnap[id]; ok || asked[id] || !containsFold(orgs, repoOwner(l.Repo)) {
				continue
			}
			if c, ok := r.refs[id]; ok && now.Before(c.expires) {
				continue
			}
			asked[id] = true
			todo = append(todo, pullRef{Repo: l.Repo, Number: l.Number})
		}
	}
	r.mu.Unlock()

	var got map[string]refResult
	var errs map[string]error
	if len(todo) > 0 {
		got, errs = f.resolveRefs(ctx, todo)
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	for _, ref := range todo {
		id := prID(ref.Repo, ref.Number)
		res, ok := got[id]
		if !ok {
			// Keep the last answer, so an edge does not flicker.
			c := r.refs[id]
			c.failed, c.expires = true, now.Add(depRetry)
			r.refs[id] = c
			if !r.warned[id] {
				r.warned[id] = true
				slog.Warn("resolve body link", "ref", id, "err", errs[id])
			}
			continue
		}
		delete(r.warned, id)
		r.refs[id] = refEntry{refResult: res, expires: now.Add(depRetry)}
	}

	r.edges, r.reached = r.buildEdges(prs, inSnap)
	r.prune(prs)
}

// buildEdges makes one body edge for each open PR that a body names. Its
// caller holds r.mu.
func (r *LinkReader) buildEdges(prs []PR, inSnap map[string]PR) ([]DepEdge, map[string]PR) {
	var edges []DepEdge
	reached := map[string]PR{}
	for _, p := range prs {
		for _, l := range r.bodies[p.URL].links {
			id := l.id()
			from, ok := inSnap[id]
			if !ok {
				c := r.refs[id]
				if !c.IsPR || !c.Open {
					continue
				}
				from = c.Card
				reached[from.URL] = from
			}
			if from.URL == p.URL {
				continue
			}
			edges = append(edges, DepEdge{Kind: EdgeBody, FromRepo: from.Repo, FromPR: from.URL, ToRepo: p.Repo, ToPR: p.URL, Waits: l.Waits, Quote: l.Quote})
		}
	}
	return edges, reached
}

// prune drops the bodies of PRs that left the snapshot, and the answers for
// links that no body names now. Its caller holds r.mu.
func (r *LinkReader) prune(prs []PR) {
	keep := map[string]bool{}
	used := map[string]bool{}
	for _, p := range prs {
		keep[p.URL] = true
		for _, l := range r.bodies[p.URL].links {
			used[l.id()] = true
		}
	}
	maps.DeleteFunc(r.bodies, func(u string, _ linksEntry) bool { return !keep[u] })
	maps.DeleteFunc(r.refs, func(id string, _ refEntry) bool { return !used[id] })
	maps.DeleteFunc(r.warned, func(id string, _ bool) bool { return !used[id] })
}

// Graph gives a copy of the edges and the reached PRs of the last run. A nil
// reader gives an empty graph.
func (r *LinkReader) Graph() DepGraph {
	if r == nil {
		return DepGraph{}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return DepGraph{Edges: slices.Clone(r.edges), Reached: maps.Clone(r.reached)}
}

// with gives g with the edges and the reached PRs of o added.
func (g DepGraph) with(o DepGraph) DepGraph {
	g.Edges = append(slices.Clip(g.Edges), o.Edges...)
	if len(o.Reached) > 0 {
		reached := maps.Clone(g.Reached)
		if reached == nil {
			reached = map[string]PR{}
		}
		for u, p := range o.Reached {
			if _, ok := reached[u]; !ok {
				reached[u] = p
			}
		}
		g.Reached = reached
	}
	return g
}

func (g githubDeps) resolveRefs(ctx context.Context, refs []pullRef) (map[string]refResult, map[string]error) {
	out := map[string]refResult{}
	errs := map[string]error{}
	for batch := range slices.Chunk(refs, depBatch) {
		var q strings.Builder
		vars := map[string]any{}
		q.WriteString("query(")
		for i, ref := range batch {
			owner, name, _ := strings.Cut(ref.Repo, "/")
			vars[fmt.Sprintf("o%d", i)], vars[fmt.Sprintf("n%d", i)], vars[fmt.Sprintf("x%d", i)] = owner, name, ref.Number
			fmt.Fprintf(&q, "$o%d: String!, $n%d: String!, $x%d: Int!, ", i, i, i)
		}
		q.WriteString(") {")
		for i := range batch {
			fmt.Fprintf(&q, " p%d: repository(owner: $o%d, name: $n%d) { issueOrPullRequest(number: $x%d) { __typename ... on PullRequest { state ...pr } } }", i, i, i, i)
		}
		q.WriteString(" }")
		q.WriteString(prFields)

		var data map[string]*struct {
			Item *struct {
				Typename string `json:"__typename"`
				State    string `json:"state"`
				gqlPR
			} `json:"issueOrPullRequest"`
		}
		partial, err := g.c.graphqlPartial(ctx, q.String(), vars, &data)
		if err != nil {
			for _, ref := range batch {
				errs[prID(ref.Repo, ref.Number)] = err
			}
			continue
		}
		// A repo or a number that the token cannot read gives null and a
		// partial error, such as NOT_FOUND. The ref then counts as failed.
		failed := map[string]error{}
		for _, e := range partial {
			if len(e.Path) > 0 {
				if alias, ok := e.Path[0].(string); ok {
					failed[alias] = e
				}
			}
		}
		for i, ref := range batch {
			id, alias := prID(ref.Repo, ref.Number), fmt.Sprintf("p%d", i)
			if e, ok := failed[alias]; ok {
				errs[id] = e
				continue
			}
			var res refResult
			if repo := data[alias]; repo != nil && repo.Item != nil && repo.Item.Typename == "PullRequest" {
				res = refResult{IsPR: true, Open: repo.Item.State == "OPEN", Card: repo.Item.gqlPR.toPR()}
			}
			out[id] = res
		}
	}
	return out, errs
}
