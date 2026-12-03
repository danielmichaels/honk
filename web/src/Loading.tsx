import type { ReactNode } from "react";
import "./loading.css";

export type Step = { label: string; state: "done" | "now" | "todo" };

// Loading tells what honk does while a page has nothing to show yet.
export function Loading({ title, note, steps, children }: { title: string; note?: ReactNode; steps?: Step[]; children?: ReactNode }) {
  return (
    <div className="loading" role="status" aria-live="polite">
      <div className="loading-goose" aria-hidden="true">
        🪿
      </div>
      <p className="loading-title">{title}</p>
      {note && <p className="loading-note">{note}</p>}
      {steps && (
        <ol className="loading-steps">
          {steps.map((s) => (
            <li key={s.label} className={s.state}>
              {s.state === "now" ? <Spinner /> : <span className="mark" aria-hidden="true">{s.state === "done" ? "✓" : "○"}</span>}
              {s.label}
            </li>
          ))}
        </ol>
      )}
      {children}
    </div>
  );
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}
