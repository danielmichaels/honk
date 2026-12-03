import assert from "node:assert/strict";
import { test } from "node:test";
import { age, clock, short } from "./age.ts";

test("short picks one unit", () => {
  const m = 60_000;
  assert.equal(short(22 * m), "22m");
  assert.equal(short(5 * 60 * m), "5h");
  assert.equal(short(4 * 24 * 60 * m), "4d");
  assert.equal(short(75 * 24 * 60 * m), "2mo");
  assert.equal(short(-m), "0m");
});

test("clock uses the wait for incoming PRs and the age for yours", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const it = { waiting_since: "2026-11-29T12:00:00Z", created_at: "2026-11-01T12:00:00Z" };
  assert.equal(clock(it, true, now), "waited 4d");
  assert.equal(clock(it, false, now), "open 32d");
  assert.equal(age(it, true, now), "4d");
  assert.equal(clock({ created_at: it.created_at }, true, now), undefined);
});
