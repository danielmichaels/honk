package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"path"
	"slices"
	"strings"
	"time"

	"golang.org/x/mod/semver"
)

// A repo can keep its Go modules in folders, such as go/cp-server/go.mod, and
// can pin other repos with git submodules. honk walks each commit's tree a
// few levels deep to find the manifests and the gitlinks. A tree is kept by
// its OID, so the head and the base of a PR read a shared folder only once.

const (
	// walkDepth is how many folders deep a manifest can be.
	walkDepth = 4
	// walkTrees is how many trees honk reads for one commit.
	walkTrees = 400
	// walkFiles is how many manifests honk keeps for one commit.
	walkFiles = 20
)

const gitmodulesFile = ".gitmodules"

// treeEntry is one entry of a git tree.
type treeEntry struct {
	Name string
	Type string // blob, tree, or commit for the gitlink of a submodule
	OID  string
}

// treeResult is the entries of one tree.
type treeResult struct {
	Entries []treeEntry
	Err     error
}

// skipDir reports whether honk does not look for manifests in a folder. Go
// ignores a folder whose name starts with "." or "_", and testdata. vendor
// holds copies of other modules, and node_modules holds JavaScript.
func skipDir(name string) bool {
	return name == "vendor" || name == "testdata" || name == "node_modules" || strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_")
}

// modFile is one manifest in a commit's tree.
type modFile struct {
	Dir  string // the folder, as "go/cp-server/"; the root is ""
	File string // the parser's file name
	OID  string // the blob
}

// gitlink is the commit that a submodule points at.
type gitlink struct {
	Path string
	OID  string
}

// listing is what the walk found in one commit's tree.
type listing struct {
	repo    string
	files   []modFile
	links   []gitlink
	modules string   // the blob OID of .gitmodules, or ""
	trees   []string // the tree OIDs that the walk read
	cut     bool     // the walk hit a limit, so a file or a gitlink can be missing
	failed  bool
	retryAt time.Time
}

type walkNode struct {
	dir, oid string
	depth    int
}

type walk struct {
	at     fileAt
	front  []walkNode
	l      listing
	queued int // the trees that the walk read or will read
	err    error
}

// readListings walks the trees of the heads and the bases that it did not
// walk yet. Each level of the walk is one batched call for all commits.
func (r *DepReader) readListings(ctx context.Context, f depFetcher, prs []PR) {
	now := r.now()
	var walks []*walk
	r.mu.Lock()
	seen := map[string]bool{}
	for _, p := range prs {
		for _, oid := range []string{p.HeadOID, p.BaseOID} {
			if oid == "" || seen[oid] {
				continue
			}
			seen[oid] = true
			e, ok := r.listings[oid]
			if !ok || (e.failed && !e.retryAt.IsZero() && !now.Before(e.retryAt)) {
				walks = append(walks, &walk{at: fileAt{Repo: p.Repo, OID: oid, PR: p.URL}, front: []walkNode{{oid: oid}}, queued: 1, l: listing{repo: p.Repo}})
			}
		}
	}
	r.mu.Unlock()
	if len(walks) == 0 {
		return
	}

	var errs []error
	failed := 0
	for len(walks) > 0 {
		var need []fileAt
		asked := map[string]bool{}
		r.mu.Lock()
		for _, w := range walks {
			for _, n := range w.front {
				k := strings.ToLower(w.at.Repo) + "@" + n.oid
				if _, ok := r.trees[n.oid]; !ok && !asked[k] {
					asked[k] = true
					need = append(need, fileAt{Repo: w.at.Repo, OID: n.oid, PR: w.at.PR})
				}
			}
		}
		r.mu.Unlock()

		var res map[string]treeResult
		if len(need) > 0 {
			var err error
			res, err = f.readTrees(ctx, need)
			if err != nil {
				errs = append(errs, err)
			}
		}

		r.mu.Lock()
		for oid, t := range res {
			if t.Err == nil {
				r.trees[oid] = t.Entries
			}
		}
		var busy []*walk
		for _, w := range walks {
			if r.step(w, res) {
				busy = append(busy, w)
			} else if r.endWalk(w, now) {
				failed++
			}
		}
		r.mu.Unlock()
		walks = busy
	}
	if failed > 0 {
		slog.Warn("read manifests", "commits", failed, "err", errors.Join(errs...))
	}
}

// step reads one level of a walk from r.trees. It reports whether the walk
// goes on. Its caller holds r.mu.
func (r *DepReader) step(w *walk, res map[string]treeResult) bool {
	var next []walkNode
	for _, n := range w.front {
		entries, ok := r.trees[n.oid]
		if !ok {
			if t, has := res[n.oid]; has && t.Err != nil {
				w.err = t.Err
			}
			w.l.failed = true
			return false
		}
		w.l.trees = append(w.l.trees, n.oid)
		for _, e := range entries {
			p := n.dir + e.Name
			switch e.Type {
			case "commit":
				w.l.links = append(w.l.links, gitlink{Path: p, OID: e.OID})
			case "tree":
				if n.depth >= walkDepth || skipDir(e.Name) {
					continue
				}
				if w.queued >= walkTrees {
					w.l.cut = true
					continue
				}
				w.queued++
				next = append(next, walkNode{dir: p + "/", oid: e.OID, depth: n.depth + 1})
			case "blob":
				if n.dir == "" && e.Name == gitmodulesFile {
					w.l.modules = e.OID
				}
				if r.parser(e.Name) == nil {
					continue
				}
				if len(w.l.files) >= walkFiles {
					w.l.cut = true
					continue
				}
				w.l.files = append(w.l.files, modFile{Dir: n.dir, File: e.Name, OID: e.OID})
			}
		}
	}
	w.front = next
	return len(next) > 0
}

// endWalk keeps what a walk found. It reports a failure that honk tries
// again and did not log yet. Its caller holds r.mu.
func (r *DepReader) endWalk(w *walk, now time.Time) (fresh bool) {
	k := manifestKey(w.at.OID, "tree")
	switch {
	case w.err != nil:
		r.listings[w.at.OID] = listing{failed: true, retryAt: now.Add(depRetry)}
		r.warnOnce(k, "read manifest", "pr", w.at.PR, "oid", w.at.OID, "err", w.err)
	case w.l.failed:
		r.listings[w.at.OID] = listing{failed: true, retryAt: now.Add(depRetry)}
		fresh = !r.warned[k]
		r.warned[k] = true
	default:
		if w.l.cut {
			slog.Warn("manifest search cut short", "pr", w.at.PR, "oid", w.at.OID, "files", len(w.l.files), "trees", len(w.l.trees))
		}
		delete(r.warned, k)
		r.listings[w.at.OID] = w.l
	}
	return fresh
}

// parser gives the parser of a file name, or nil.
func (r *DepReader) parser(name string) manifestParser {
	for _, p := range r.parsers {
		if p.File() == name {
			return p
		}
	}
	return nil
}

// parseGitmodules gives the url of each submodule path in a .gitmodules file.
func parseGitmodules(text string) map[string]string {
	type sub struct{ path, url string }
	var subs []*sub
	var cur *sub
	sc := bufio.NewScanner(strings.NewReader(text))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || line[0] == '#' || line[0] == ';' {
			continue
		}
		if line[0] == '[' {
			cur = nil
			if strings.HasPrefix(line, "[submodule") {
				cur = &sub{}
				subs = append(subs, cur)
			}
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || cur == nil {
			continue
		}
		v = strings.Trim(strings.TrimSpace(v), `"`)
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "path":
			cur.path = strings.Trim(v, "/")
		case "url":
			cur.url = v
		}
	}
	out := map[string]string{}
	for _, s := range subs {
		if s.path != "" && s.url != "" {
			out[s.path] = s.url
		}
	}
	return out
}

// submoduleRepo maps the url of a submodule to owner/name. It knows GitHub
// in https, ssh and scp forms, and a relative url, which git resolves against
// the url of repo. Other urls give "".
func submoduleRepo(u, repo string) string {
	u = strings.TrimSpace(u)
	var rest string
	if strings.HasPrefix(u, "./") || strings.HasPrefix(u, "../") {
		parts := strings.Split(repo, "/")
		for _, s := range strings.Split(u, "/") {
			switch s {
			case "", ".":
			case "..":
				if len(parts) == 0 {
					return ""
				}
				parts = parts[:len(parts)-1]
			default:
				parts = append(parts, s)
			}
		}
		rest = strings.Join(parts, "/")
	} else {
		host, scheme := u, false
		if i := strings.Index(u, "://"); i >= 0 {
			host, scheme = u[i+3:], true
		}
		cut := strings.IndexAny(host, "/:")
		if i := strings.Index(host, "@"); i >= 0 && (cut < 0 || i < cut) {
			host = host[i+1:]
			cut = strings.IndexAny(host, "/:")
		}
		if cut < 0 || (!scheme && host[cut] != ':') {
			return ""
		}
		name := strings.TrimPrefix(strings.ToLower(host[:cut]), "www.")
		if name != "github.com" {
			return ""
		}
		rest = strings.TrimPrefix(host[cut+1:], "/")
	}
	rest = strings.TrimSuffix(strings.TrimSuffix(rest, "/"), ".git")
	if !validRepo(rest) || strings.Count(rest, "/") != 1 {
		return ""
	}
	return rest
}

// localDir gives the folder in the repo that a local replace in dir points
// to. A path that leaves the repo gives "".
func localDir(dir, local string) string {
	if strings.HasPrefix(local, "/") || strings.Contains(local, "\\") {
		return ""
	}
	p := path.Join(dir, local)
	if p == ".." || strings.HasPrefix(p, "../") {
		return ""
	}
	return p
}

// commitDeps is what honk knows of the manifests at one commit.
type commitDeps struct {
	mods    map[string][]Dep // a manifest's folder + file → its deps; a manifest honk could not parse is absent
	files   map[string]bool  // every manifest's folder + file
	links   []Dep            // one dep for each submodule in a GitHub repo
	modules map[string]bool  // the lower-case module lines
	cut     bool             // the walk hit a limit
	// linksKnown is false when honk could not read .gitmodules, so the
	// submodules and the replaces into them are not known.
	linksKnown bool
}

// shortSHA is the length of a SHA in a pseudo-version.
const shortSHA = 12

// depsAt gives the deps at a commit of repo. ok is false when honk did not
// walk the commit. A local replace that points into a submodule pins the
// submodule's commit. Its caller holds r.mu.
func (r *DepReader) depsAt(oid, repo string) (c commitDeps, ok bool) {
	l, read := r.listings[oid]
	if oid == "" || !read || l.failed {
		return c, false
	}
	c = commitDeps{mods: map[string][]Dep{}, files: map[string]bool{}, modules: map[string]bool{}, cut: l.cut, linksKnown: true}
	subs := map[string]string{}
	if l.modules != "" {
		e, ok := r.manifests[manifestKey(l.modules, gitmodulesFile)]
		subs, c.linksKnown = e.submodules, ok && !e.failed
	}
	type link struct {
		gitlink
		repo string
	}
	var links []link
	for _, g := range l.links {
		sub := submoduleRepo(subs[g.Path], repo)
		if sub == "" {
			continue
		}
		links = append(links, link{g, sub})
		c.links = append(c.links, Dep{Module: g.Path, Version: g.Version(), SHA: g.OID, Repo: sub, Submodule: g.Path})
	}
	for _, mf := range l.files {
		key := mf.Dir + mf.File
		c.files[key] = true
		e, ok := r.manifests[manifestKey(mf.OID, mf.File)]
		if !ok || e.failed {
			continue
		}
		if e.Module != "" {
			c.modules[strings.ToLower(e.Module)] = true
		}
		deps := make([]Dep, 0, len(e.Deps))
		for _, d := range e.Deps {
			if target := localDir(mf.Dir, d.Local); target != "" {
				for _, ln := range links {
					if rest, ok := strings.CutPrefix(target, ln.Path); ok && (rest == "" || rest[0] == '/') {
						d.Version, d.SHA, d.Repo, d.Submodule = ln.Version(), ln.OID, ln.repo, ln.Path
						d.Dir = strings.TrimPrefix(rest, "/")
						if d.Dir != "" {
							d.Dir += "/"
						}
						break
					}
				}
			}
			deps = append(deps, d)
		}
		c.mods[key] = deps
	}
	return c, true
}

func (g gitlink) Version() string { return g.OID[:min(len(g.OID), shortSHA)] }

// merged gives the deps of all manifests, each module once. Of the same
// module in two manifests, a direct dep wins over an indirect one, a
// submodule's commit wins over a version, and then the higher version wins.
func (c commitDeps) merged() []Dep {
	keys := slices.Sorted(func(yield func(string) bool) {
		for k := range c.mods {
			if !yield(k) {
				return
			}
		}
	})
	var out []Dep
	at := map[string]int{}
	for _, k := range keys {
		for _, d := range c.mods[k] {
			i, ok := at[d.Module]
			if !ok {
				at[d.Module] = len(out)
				out = append(out, d)
				continue
			}
			if better(d, out[i]) {
				out[i] = d
			}
		}
	}
	return append(out, c.links...)
}

// localOnly reports whether a replace points d to a folder of its own repo.
func (d Dep) localOnly() bool { return d.Local != "" && d.Submodule == "" }

func better(d, old Dep) bool {
	if d.localOnly() != old.localOnly() {
		return !d.localOnly()
	}
	if d.Indirect != old.Indirect {
		return !d.Indirect
	}
	if (d.Submodule != "") != (old.Submodule != "") {
		return d.Submodule != ""
	}
	return semver.Compare(d.Version, old.Version) > 0
}

// pinKey names one pin of a module.
func pinKey(d Dep) string { return d.Module + "@" + d.Version + "@" + d.SHA }

// bumps gives the pinKeys of the direct deps that head adds or moves up.
// honk compares each manifest with the one at the same path in base. A
// manifest that base does not have adds all its deps, unless a walk hit a
// limit, as then the manifest can be one that the walk missed. A manifest
// that honk could not parse in base moves nothing. When honk could not read
// .gitmodules in base, no submodule moves.
func bumps(head, base commitDeps) map[string]bool {
	out := map[string]bool{}
	cut := head.cut || base.cut
	for k, deps := range head.mods {
		b, has := base.mods[k]
		if !has && (base.files[k] || cut) {
			continue
		}
		for _, d := range deps {
			if d.Indirect || d.localOnly() {
				continue
			}
			if moved, known := bumped(d, b, base.linksKnown); known && moved {
				out[pinKey(d)] = true
			}
		}
	}
	if !base.linksKnown {
		return out
	}
	for _, d := range head.links {
		if !slices.ContainsFunc(base.links, func(b Dep) bool { return b.Module == d.Module }) && cut {
			continue
		}
		if moved, _ := bumped(d, base.links, true); moved {
			out[pinKey(d)] = true
		}
	}
	return out
}

// bumped reports whether d, a dep at a PR's head, is new or moved up since
// base. A version moves up when it is higher. The base is the tip of the base
// branch, so a base that moved past the head does not count as a bump. A
// submodule's commit moves when it is a different commit. known is false
// when the base dep is a replace that honk cannot resolve, as linksKnown is
// false.
func bumped(d Dep, base []Dep, linksKnown bool) (moved, known bool) {
	for _, b := range base {
		if b.Module != d.Module {
			continue
		}
		if !linksKnown && b.localOnly() {
			return false, false
		}
		if d.Submodule != "" || b.Submodule != "" {
			return d.SHA != b.SHA, true
		}
		return semver.Compare(d.Version, b.Version) > 0, true
	}
	return true, true
}

// learn maps the module line of each manifest in the snapshot's commits to
// its repo and folder, and forgets the rest. When commits differ, a base wins
// over a head, and then the smallest repo and folder win, so the answer does
// not depend on the order of the PRs. Its caller holds r.mu.
func (r *DepReader) learn(prs []PR) {
	type cand struct {
		head bool
		modHome
	}
	less := func(a, b cand) bool {
		if a.head != b.head {
			return !a.head
		}
		if a.repo != b.repo {
			return a.repo < b.repo
		}
		return a.dir < b.dir
	}
	best := map[string]cand{}
	for _, p := range prs {
		for i, oid := range []string{p.BaseOID, p.HeadOID} {
			l, ok := r.listings[oid]
			if oid == "" || !ok || l.failed {
				continue
			}
			for _, mf := range l.files {
				e, ok := r.manifests[manifestKey(mf.OID, mf.File)]
				if !ok || e.failed || e.Module == "" {
					continue
				}
				k := strings.ToLower(e.Module)
				c := cand{head: i == 1, modHome: modHome{repo: l.repo, dir: mf.Dir}}
				if old, ok := best[k]; !ok || less(c, old) {
					best[k] = c
				}
			}
		}
	}
	r.modRepos = make(map[string]modHome, len(best))
	for k, c := range best {
		r.modRepos[k] = c.modHome
	}
}

// readTrees lists trees with GraphQL, one batch of OIDs per call.
func (g githubDeps) readTrees(ctx context.Context, ats []fileAt) (map[string]treeResult, error) {
	type entry struct {
		Name string `json:"name"`
		Type string `json:"type"`
		Mode int    `json:"mode"`
		OID  string `json:"oid"`
	}
	const fields = "entries { name type mode oid }"
	out := map[string]treeResult{}
	var errs []error
	for batch := range slices.Chunk(ats, depBatch) {
		q, vars := objectQuery(batch, "... on Commit { tree { "+fields+" } } ... on Tree { "+fields+" }")
		var data map[string]*struct {
			Object *struct {
				Tree *struct {
					Entries []entry `json:"entries"`
				} `json:"tree"`
				Entries []entry `json:"entries"`
			} `json:"object"`
		}
		if err := g.c.graphql(ctx, q, vars, &data); err != nil {
			errs = append(errs, err)
			continue
		}
		for i, p := range batch {
			repo := data[fmt.Sprintf("p%d", i)]
			var res treeResult
			switch {
			case repo == nil:
				res.Err = fmt.Errorf("cannot read repo %s", p.Repo)
			case repo.Object == nil:
				res.Err = fmt.Errorf("cannot find tree %s", p.OID)
			default:
				entries := repo.Object.Entries
				if repo.Object.Tree != nil {
					entries = repo.Object.Tree.Entries
				}
				res.Entries = []treeEntry{}
				for _, e := range entries {
					if e.Mode == 0o160000 {
						e.Type = "commit"
					}
					res.Entries = append(res.Entries, treeEntry{Name: e.Name, Type: e.Type, OID: e.OID})
				}
			}
			if old, ok := out[p.OID]; !ok || old.Err != nil {
				out[p.OID] = res
			}
		}
	}
	return out, errors.Join(errs...)
}

// readBlobs reads the text of blobs with GraphQL, one batch of OIDs per call.
func (g githubDeps) readBlobs(ctx context.Context, ats []fileAt) (map[string]fileResult, error) {
	out := map[string]fileResult{}
	var errs []error
	for batch := range slices.Chunk(ats, depBatch) {
		q, vars := objectQuery(batch, "... on Blob { text isTruncated }")
		var data map[string]*struct {
			Object *struct {
				Text        *string `json:"text"`
				IsTruncated bool    `json:"isTruncated"`
			} `json:"object"`
		}
		if err := g.c.graphql(ctx, q, vars, &data); err != nil {
			errs = append(errs, err)
			continue
		}
		for i, p := range batch {
			repo := data[fmt.Sprintf("p%d", i)]
			var res fileResult
			switch {
			case repo == nil:
				res.Err = fmt.Errorf("cannot read repo %s", p.Repo)
			case repo.Object == nil || repo.Object.Text == nil:
				res.Err = fmt.Errorf("blob %s is not a text file", p.OID)
			case repo.Object.IsTruncated:
				res.Err = fmt.Errorf("blob %s is too large", p.OID)
			default:
				res.Text = *repo.Object.Text
			}
			if old, ok := out[p.OID]; !ok || old.Err != nil {
				out[p.OID] = res
			}
		}
	}
	return out, errors.Join(errs...)
}

// objectQuery asks for one object of each repo by OID, as aliases p0, p1, ….
func objectQuery(batch []fileAt, fragment string) (string, map[string]any) {
	var q strings.Builder
	vars := map[string]any{}
	q.WriteString("query(")
	for i, p := range batch {
		owner, name, _ := strings.Cut(p.Repo, "/")
		vars[fmt.Sprintf("o%d", i)], vars[fmt.Sprintf("n%d", i)], vars[fmt.Sprintf("s%d", i)] = owner, name, p.OID
		fmt.Fprintf(&q, "$o%d: String!, $n%d: String!, $s%d: GitObjectID!, ", i, i, i)
	}
	q.WriteString(") {")
	for i := range batch {
		fmt.Fprintf(&q, " p%d: repository(owner: $o%d, name: $n%d) { object(oid: $s%d) { %s } }", i, i, i, i, fragment)
	}
	q.WriteString(" }")
	return q.String(), vars
}
