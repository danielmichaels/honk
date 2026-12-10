package main

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"sync"
	"time"
	"unicode/utf8"

	"fyne.io/systray"
)

// rowCount is the size of the fixed pool of menu rows. The app shows or hides
// rows, and does not rebuild the menu, so an open menu does not flicker.
const rowCount = 40

type row struct {
	item *systray.MenuItem
	url  string
}

type tray struct {
	state  *State
	sounds *Sounds

	mu       sync.Mutex
	settings Settings
	rows     [rowCount]*row
	seenOrgs map[string]bool // every org seen since start, for the Skip orgs menu
	orgsSub  *systray.MenuItem
	orgRows  [orgSlots]*orgSlot

	status  *systray.MenuItem
	mute    *systray.MenuItem
	refresh chan struct{}
	uiURL   string // empty until the first click on Open UI or Open Graph

	// The web UI reads the result of the last poll, so it shows what the menu shows.
	snap    *Snapshot
	pollErr error
	polled  chan struct{} // closed at the end of each poll

	deps  *DepReader
	links *LinkReader
	edits *edgeStore
}

func runTray(s Settings) {
	t := &tray{settings: s, seenOrgs: map[string]bool{}, refresh: make(chan struct{}, 1), polled: make(chan struct{}), deps: NewDepReader(), links: NewLinkReader(), edits: newEdgeStore(edgesPath())}
	systray.Run(t.onReady, func() { slog.Info("quit") })
}

func (t *tray) onReady() {
	systray.SetTitle("🪿")
	systray.SetTooltip("honk: PRs that wait on you")
	initNotify()

	var err error
	if t.state, err = LoadState(); err != nil {
		slog.Warn("load state; start fresh", "err", err)
	}
	if t.sounds, err = WriteSounds(); err != nil {
		slog.Warn("write sounds", "err", err)
	}

	for i := range t.rows {
		r := &row{item: systray.AddMenuItem("", "")}
		r.item.Hide()
		t.rows[i] = r
		go func() {
			for range r.item.ClickedCh {
				t.mu.Lock()
				u := r.url
				t.mu.Unlock()
				if u != "" {
					OpenURL(u)
				}
			}
		}()
	}
	// Until the first poll ends, the menu says that honk checks GitHub.
	t.rows[0].item.SetTitle("Checking GitHub for your PRs…")
	t.rows[0].item.Disable()
	t.rows[0].item.Show()
	systray.AddSeparator()
	t.status = systray.AddMenuItem("Not checked yet", "")
	t.status.Disable()
	openUI := systray.AddMenuItem("Open UI", "Show your PRs in the browser")
	openGraph := systray.AddMenuItem("Open Graph", "Show how your PRs depend on each other")
	refresh := systray.AddMenuItem("Refresh now", "Poll GitHub now")
	t.mute = systray.AddMenuItemCheckbox("Mute", "No sounds and no notifications", t.state.Muted)
	t.buildSettings()
	quit := systray.AddMenuItem("Quit honk", "")

	go func() {
		for {
			select {
			case <-openUI.ClickedCh:
				t.openUI("")
			case <-openGraph.ClickedCh:
				t.openUI("graph")
			case <-refresh.ClickedCh:
				t.poke()
			case <-t.mute.ClickedCh:
				t.mu.Lock()
				t.state.Muted = !t.state.Muted
				muted := t.state.Muted
				t.mu.Unlock()
				if muted {
					t.mute.Check()
				} else {
					t.mute.Uncheck()
				}
				t.save()
			case <-quit.ClickedCh:
				systray.Quit()
				return
			}
		}
	}()

	go t.loop()
}

// openUI starts the web UI server on the first click, then opens the page
// at path. Both pages share the server, so they share one origin.
func (t *tray) openUI(path string) {
	if t.uiURL == "" {
		u, err := startUI(t.prList, t.graphInput, t.edits)
		if err != nil {
			slog.Warn("start ui", "err", err)
			return
		}
		t.uiURL = u
	}
	openBrowser(t.uiURL + path)
}

// prList is the PR list of the last poll. With refresh, it polls now and waits.
func (t *tray) prList(ctx context.Context, includeIdle, refresh bool) (PRList, error) {
	t.mu.Lock()
	snap, done := t.snap, t.polled
	t.mu.Unlock()
	if refresh || snap == nil {
		if refresh {
			t.poke()
		}
		select {
		case <-done:
		case <-ctx.Done():
			return PRList{}, ctx.Err()
		}
	}
	t.mu.Lock()
	snap, err := t.snap, t.pollErr
	seen := maps.Clone(t.state.Seen)
	t.mu.Unlock()
	if err != nil {
		return PRList{}, err
	}
	if snap == nil {
		return PRList{}, fmt.Errorf("honk did not poll GitHub yet")
	}
	return buildPRList(snap, time.Now(), t.settingsNow().Options(), includeIdle, seen), nil
}

// graphInput is what the graph page shows: the last snapshot and the
// dependency graph. It does not poll.
func (t *tray) graphInput() graphInput {
	t.mu.Lock()
	snap, pollErr, opt := t.snap, t.pollErr, t.settings.Options()
	t.mu.Unlock()
	return graphInput{Snap: snap, Err: pollErr, Deps: t.depGraph(), Opt: opt, Now: time.Now(), Reading: !t.deps.Ran() || !t.links.Ran()}
}

func (t *tray) poke() {
	select {
	case t.refresh <- struct{}{}:
	default:
	}
}

func (t *tray) loop() {
	ctx := context.Background()
	var client *Client
	for {
		if client == nil {
			// Get the token on each failure, so `gh auth login` fixes a running app.
			token, src, err := FindToken(ctx)
			if err != nil {
				t.fail(err)
			} else {
				slog.Info("token found", "source", src)
				client = NewClient(token)
			}
		}
		var err error
		if client != nil {
			if err = t.poll(ctx, client); err != nil {
				t.fail(err)
				client = nil // a bad token is the usual cause; get a new one
			}
		}
		t.mu.Lock()
		t.pollErr = err
		close(t.polled)
		t.polled = make(chan struct{})
		t.mu.Unlock()
		// A new timer each time, so a change of the poll interval works at once.
		timer := time.NewTimer(t.settingsNow().Interval())
		select {
		case <-timer.C:
		case <-t.refresh:
			timer.Stop()
		}
	}
}

func (t *tray) poll(ctx context.Context, c *Client) error {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	s := t.settingsNow()
	snap, err := c.Fetch(ctx, s.ExcludeOrgs)
	if err != nil {
		return err
	}
	t.mu.Lock()
	snap.KeepMentions(t.snap, s.ExcludeOrgs)
	t.mu.Unlock()
	now := time.Now()
	actions := Decide(snap, now, s.Options())

	t.mu.Lock()
	t.snap = snap
	for _, o := range snap.Orgs() {
		t.seenOrgs[o] = true
	}
	fresh := t.state.Update(actions, now)
	SetWaits(actions, t.state.Seen)
	if t.state.LastAlert.IsZero() {
		t.state.LastAlert = now // the first run after an upgrade does not remind at once
	}
	remind := len(fresh) == 0 && s.Reminder().Due(now, t.state.LastAlert, len(actions))
	if len(fresh) > 0 || remind {
		t.state.LastAlert = now
	}
	muted := t.state.Muted
	t.mu.Unlock()
	t.save()

	slog.Info("poll", "user", snap.Me, "actions", len(actions), "new", len(fresh), "remind", remind, "rate_left", snap.RateRemaining)
	t.render(actions, now)
	t.renderOrgs()
	t.status.SetTitle(fmt.Sprintf("@%s · checked %s", snap.Me, now.Format("15:04")))
	go t.readDeps(githubDeps{c}, snap)
	go t.readLinks(githubDeps{c}, snap)
	t.pruneEdits(snap, now)

	switch {
	case muted:
	case len(fresh) > 0:
		t.alert(fresh, false, s.Options())
	case remind:
		t.alert(actions, true, s.Options())
	}
	return nil
}

// pruneEdits drops the edits of PRs that are gone. A snapshot with no PRs
// can come from a fault, so it does not count. Before both readers end a
// run, the graph lacks the PRs that only an edge reaches, so it waits.
func (t *tray) pruneEdits(snap *Snapshot, now time.Time) {
	if len(snapshotPRs(snap)) == 0 || !t.deps.Ran() || !t.links.Ran() {
		return
	}
	if err := t.edits.Prune(presentIDs(t.graphInput()), now); err != nil {
		slog.Warn("prune edges", "err", err)
	}
}

// readDeps reads the dependencies of the PRs in snap. It has its own context
// and returns no error, so it never holds up the menu or fails the poll.
func (t *tray) readDeps(f depFetcher, snap *Snapshot) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	t.deps.Run(ctx, f, snap, t.depOrgs())
}

// readLinks reads the PR links in the bodies of the PRs in snap, as
// readDeps reads the dependencies.
func (t *tray) readLinks(f linkFetcher, snap *Snapshot) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	t.links.Run(ctx, f, snap, t.depOrgs())
}

// depOrgs are the orgs whose modules count as dependencies: the orgs seen
// since start, less the orgs that you skip.
func (t *tray) depOrgs() []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	var out []string
	for o := range t.seenOrgs {
		if !containsFold(t.settings.ExcludeOrgs, o) {
			out = append(out, o)
		}
	}
	return out
}

// depGraph is the dependency graph for the orgs that count now.
func (t *tray) depGraph() DepGraph {
	return t.deps.Graph().with(t.links.Graph()).ForOrgs(t.depOrgs())
}

// alert makes one sound and one notification for a batch of actions.
// A honk wins over a chirp.
func (t *tray) alert(as []Action, reminder bool, opt Options) {
	honk := false
	for _, a := range as {
		if a.Honks(opt) {
			honk = true
			break
		}
	}
	if t.sounds != nil {
		if honk {
			t.sounds.Honk()
		} else {
			t.sounds.Chirp()
		}
	}
	go Notify(as, reminder)
}

func (t *tray) fail(err error) {
	slog.Error("poll", "err", err)
	systray.SetTitle("🪿⚠️")
	msg := err.Error()
	if len(msg) > 80 {
		msg = msg[:80] + "…"
	}
	t.status.SetTitle("Error: " + msg)

	// Before the first poll, the top row still says that honk checks GitHub.
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.snap == nil {
		t.rows[0].item.SetTitle("honk cannot check GitHub. The error is below.")
	}
}

func (t *tray) save() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if err := t.state.Save(); err != nil {
		slog.Warn("save state", "err", err)
	}
}

type line struct{ title, url string }

func (t *tray) render(actions []Action, now time.Time) {
	var in, out []Action
	for _, a := range actions {
		if a.Incoming {
			in = append(in, a)
		} else {
			out = append(out, a)
		}
	}

	var lines []line
	section := func(name string, as []Action) {
		if len(as) == 0 {
			return
		}
		lines = append(lines, line{title: fmt.Sprintf("%s (%d)", name, len(as))})
		for i, a := range as {
			indent := ""
			if h := stackHeader(as, i); h != "" {
				lines = append(lines, line{title: h})
			}
			if a.Stack.Number != 0 {
				indent = stackIndent
			}
			lines = append(lines, line{
				title: fmt.Sprintf("%s%s %s · %s#%d%s  %s%s", indent, kindIcon[a.Kind], a.Kind, shortRepo(a.Repo), a.Number, stackTag(a.Stack), clip(a.Title, 50), marks(a, now)),
				url:   a.URL,
			})
		}
	}
	section("Waiting on you", in)
	section("Your PRs", out)
	if len(lines) == 0 {
		lines = append(lines, line{title: "Nothing waits on you 🪿💤"})
	}
	if len(lines) > rowCount {
		extra := len(lines) - rowCount + 1
		lines = append(lines[:rowCount-1], line{title: fmt.Sprintf("…and %d more", extra)})
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	for i, r := range t.rows {
		if i >= len(lines) {
			r.url = ""
			r.item.Hide()
			continue
		}
		l := lines[i]
		r.url = l.url
		r.item.SetTitle(l.title)
		if l.url == "" {
			r.item.Disable()
		} else {
			r.item.Enable()
		}
		r.item.Show()
	}

	switch {
	case len(in) > 0:
		systray.SetTitle(fmt.Sprintf("🪿 %d", len(in)))
	default:
		systray.SetTitle("🪿")
	}
}

// marks gives the signs at the end of a menu row: ✅ when the PR is
// approved, and a turtle with the days when it is slow.
func marks(a Action, now time.Time) string {
	m := ""
	if a.Approved && a.Kind != KindMerge {
		m += " ✅"
	}
	if a.Slow(now) {
		m += fmt.Sprintf(" 🐢%dd", int(a.Age(now).Hours()/24))
	}
	return m
}

// stackIndent moves the PRs of a stack to the right of their stack header.
// The menu font is proportional, so em spaces give a clear indent.
const stackIndent = "\u2003\u2003"

// stackHeader gives the header line for the stack that starts at as[i], or ""
// when as[i] is not the first PR of a stack.
func stackHeader(as []Action, i int) string {
	a := as[i]
	k := a.Stack.Key(a.Repo)
	if k == "" || (i > 0 && as[i-1].Stack.Key(as[i-1].Repo) == k) {
		return ""
	}
	return fmt.Sprintf("📚 %s stack · %d PRs", shortRepo(a.Repo), a.Stack.Size)
}

// stackTag shows the place of a PR in its stack, such as " (2/3)".
func stackTag(s Stack) string {
	if s.Number == 0 {
		return ""
	}
	return fmt.Sprintf(" (%d/%d)", s.Position, s.Size)
}

func clip(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)
	return string(r[:n-1]) + "…"
}
