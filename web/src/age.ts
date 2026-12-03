type Dated = { waiting_since?: string; created_at?: string };

// short gives a duration as one short unit, such as "22m", "5h", "4d" or "2mo".
export function short(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 60) return `${d}d`;
  return `${Math.floor(d / 30)}mo`;
}

// age is how long a PR waited on you, or how long your own PR is open.
// It is undefined when honk does not know.
export function age(it: Dated, incoming: boolean, now: number): string | undefined {
  const start = incoming ? it.waiting_since : it.created_at;
  return start ? short(now - Date.parse(start)) : undefined;
}

// clock is the age with the words that say which clock it is.
export function clock(it: Dated, incoming: boolean, now: number): string | undefined {
  const a = age(it, incoming, now);
  return a && `${incoming ? "waited" : "open"} ${a}`;
}
