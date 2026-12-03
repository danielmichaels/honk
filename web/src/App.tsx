import { useCallback, useEffect, useState } from "react";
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
};

type PRList = {
  me: string;
  waiting_on_you: PRItem[];
  your_prs: PRItem[];
  your_other_prs: PRItem[];
};

export default function App() {
  const [list, setList] = useState<PRList>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [idle, setIdle] = useState(false);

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

  return (
    <main>
      <header>
        <h1>🪿 honk</h1>
        {list && <span className="me">@{list.me}</span>}
        <a className="nav" href="/graph">
          Graph
        </a>
        <label>
          <input type="checkbox" checked={idle} onChange={(e) => setIdle(e.target.checked)} />
          Show idle PRs
        </label>
        <button onClick={() => load(true)} disabled={loading}>
          {loading ? "Checking…" : "Refresh"}
        </button>
      </header>
      {error && <p className="error">{error}</p>}
      {!list && !error && (
        <Loading title="Checking GitHub for your PRs…" note="The first check after honk starts can take a minute." />
      )}
      {list && (
        <>
          <Section title="Waiting on you" items={list.waiting_on_you} />
          <Section title="Your PRs" items={list.your_prs} />
          <Section title="Your other open PRs" items={list.your_other_prs} />
        </>
      )}
    </main>
  );
}

function Section({ title, items }: { title: string; items: PRItem[] }) {
  return (
    <section>
      <h2>
        {title} <span className="count">{items.length}</span>
      </h2>
      {items.length === 0 ? (
        <p className="none">Nothing here. 🪿💤</p>
      ) : (
        <ul>
          {items.map((it) => (
            <Row key={it.url} it={it} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Row({ it }: { it: PRItem }) {
  return (
    <li className={it.stack ? "stacked" : undefined}>
      <a href={it.url} target="_blank" rel="noreferrer">
        <span className="title">{it.title}</span>
        <span className="repo">
          {it.repo}#{it.number}
          {it.stack && ` (${it.stack.position}/${it.stack.size})`}
        </span>
      </a>
      <div className="reason">
        {it.action && (
          <span className={`action ${it.sound}`}>
            {it.icon} {it.action}
          </span>
        )}
        {it.reason}
      </div>
    </li>
  );
}
