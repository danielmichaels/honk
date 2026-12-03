import { useCallback, useEffect, useState } from "react";
import { age, clock } from "./age.ts";
import { Loading } from "./Loading.tsx";

// The JSON of GET /api/prs. It matches PRList in mcp.go.
type PRItem = {
  action?: string;
  icon?: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  reason: string;
  sound?: "honk" | "chirp";
  stack?: { number: number; position: number; size: number };
  updated_at: string;
  created_at?: string;
  waiting_since?: string;
  approved?: boolean;
  draft?: boolean;
  slow?: boolean;
  ci?: string;
};

type PRList = {
  me: string;
  waiting_on_you: PRItem[];
  your_prs: PRItem[];
  your_other_prs: PRItem[];
};

type Group = {
  id: string;
  icon: string;
  title: string;
  hint: string;
  items: PRItem[];
  incoming?: boolean;
  closed?: boolean; // the group starts closed
  approvedTitle?: boolean; // the title already says that each PR is approved
};

// groups puts the PRs in the order of urgency: first what waits on you, then
// your own PRs from the closest to merge to the farthest.
function groups(l: PRList): Group[] {
  const other = l.your_other_prs;
  return [
    { id: "waiting", icon: "🪿", title: "Waiting on you", hint: "Someone waits on your review or answer", items: l.waiting_on_you, incoming: true },
    { id: "yours", icon: "🐣", title: "Your PRs", hint: "You must act before they can merge", items: l.your_prs },
    { id: "approved", icon: "✅", title: "Approved", hint: "Waits on CI or the merge", items: other.filter((it) => !it.draft && it.approved), approvedTitle: true },
    { id: "review", icon: "⏳", title: "In review", hint: "Waits on reviewers", items: other.filter((it) => !it.draft && !it.approved) },
    { id: "drafts", icon: "📝", title: "Drafts", hint: "Not ready for review", items: other.filter((it) => it.draft), closed: true },
  ];
}

export default function App() {
  const [list, setList] = useState<PRList>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [idle, setIdle] = useState(false);
  // The rail shows one section at a time. The hash keeps it across reloads.
  const [only, setOnly] = useState(() => location.hash.slice(1));
  const pick = (id: string) => {
    setOnly(id);
    history.replaceState(null, "", id ? `#${id}` : location.pathname);
  };

  // With refresh, honk polls GitHub now. Without it, honk gives its last poll.
  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (idle) q.set("idle", "1");
      if (refresh) q.set("refresh", "1");
      const res = await fetch(`/api/prs?${q}`);
      if (!res.ok) throw new Error(await res.text());
      setList(await res.json());
      setError(undefined);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [idle]);

  useEffect(() => {
    load();
    const id = setInterval(() => load(), 60_000);
    return () => clearInterval(id);
  }, [load]);

  const gs = list ? groups(list) : [];
  const shown = gs.filter((g) => !only || g.id === only);
  const total = gs.reduce((n, g) => n + g.items.length, 0);
  return (
    <div className="app">
      <header className="top">
        <h1>🪿 honk</h1>
        {list && <span className="me">@{list.me}</span>}
        <nav className="tabs">
          <a className="tab on" href="/">
            Inbox
          </a>
          <a className="tab" href="/graph">
            Graph
          </a>
        </nav>
        <label className="toggle">
          <input type="checkbox" checked={idle} onChange={(e) => setIdle(e.target.checked)} />
          Show idle PRs
        </label>
        <button className="refresh" onClick={() => load(true)} disabled={loading}>
          {loading ? "Checking…" : "Refresh"}
        </button>
      </header>
      {error && <p className="error">{error}</p>}
      {!list && !error && (
        <Loading title="Checking GitHub for your PRs…" note="The first check after honk starts can take a minute." />
      )}
      {list && (
        <div className="body">
          <aside className="rail">
            <button className={only ? "rail-item" : "rail-item on"} onClick={() => pick("")}>
              <span>All PRs</span>
              <span className="rail-count">{total}</span>
            </button>
            {gs.map((g) => (
              <button
                key={g.id}
                className={["rail-item", only === g.id && "on", !g.items.length && "none"].filter(Boolean).join(" ")}
                onClick={() => pick(only === g.id ? "" : g.id)}
              >
                <span>
                  {g.icon} {g.title}
                </span>
                <span className="rail-count">{g.items.length}</span>
              </button>
            ))}
          </aside>
          <main>
            {/* The key remounts a section when the filter changes, so a picked section opens. */}
            {shown.map((g) => (
              <Section key={`${g.id}-${only}`} g={g} picked={only === g.id} />
            ))}
          </main>
        </div>
      )}
    </div>
  );
}

function Section({ g, picked }: { g: Group; picked: boolean }) {
  const [open, setOpen] = useState(picked || !g.closed);
  const empty = g.items.length === 0;
  const slow = g.items.filter((it) => it.slow).length;
  return (
    <section id={g.id} className={empty ? "card empty" : "card"}>
      <button className="card-head" onClick={() => setOpen(!open)} disabled={empty} aria-expanded={!empty && open}>
        <span className={open && !empty ? "chevron open" : "chevron"}>›</span>
        <span className="card-count">{g.items.length}</span>
        <span className="card-title">
          {g.icon} {g.title}
        </span>
        <span className="card-hint">{g.hint}</span>
        {slow > 0 && <span className="card-slow">🐢 {slow} slow</span>}
      </button>
      {open && !empty && (
        <ul>
          {g.items.map((it) => (
            <Row key={it.url} it={it} g={g} />
          ))}
        </ul>
      )}
    </section>
  );
}

const ciText: Record<string, string> = {
  SUCCESS: "CI passed",
  FAILURE: "CI failed",
  ERROR: "CI failed",
  PENDING: "CI is running",
  EXPECTED: "CI is running",
};

function Row({ it, g }: { it: PRItem; g: Group }) {
  const now = Date.now();
  const a = age(it, !!g.incoming, now);
  const cls = ["row", it.stack && "stacked", it.sound === "honk" && "honk"].filter(Boolean).join(" ");
  return (
    <li className={cls}>
      <a href={it.url} target="_blank" rel="noreferrer">
        {/* Only an action gets an icon, so the eye goes to what needs you. */}
        <span className="kind" title={it.action}>
          {it.icon}
        </span>
        <span className="main">
          <span className="title">{it.title}</span>
          <span className="sub">
            {it.action && <span className="action">{it.action}</span>}
            <span className="repo">
              {it.repo}#{it.number}
              {it.stack && ` · stack ${it.stack.position}/${it.stack.size}`}
            </span>
            <span className="reason">{it.reason}</span>
          </span>
        </span>
        <span className="marks">
          {it.approved && !g.approvedTitle && it.action !== "merge" && <span className="pill ok">✓ Approved</span>}
          {it.ci && <span className={`ci ${it.ci.toLowerCase()}`} title={ciText[it.ci] ?? it.ci} />}
        </span>
        <span className={it.slow ? "age slow" : "age"} title={clock(it, !!g.incoming, now)}>
          {a && (it.slow ? `🐢 ${a}` : a)}
        </span>
      </a>
    </li>
  );
}
