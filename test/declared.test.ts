import { describe, it, expect } from "vitest";
import { parseDeclared, declaredOf, declaredActive, DEFAULT_HOURS, MAX_DAYS } from "../src/lib/declared.js";

const now = Date.parse("2026-12-09T12:00:00Z");
const err = (b: unknown) => { const r = parseDeclared(b, now); return r.ok ? null : r.error; };
const ok = (b: unknown) => { const r = parseDeclared(b, now); if (!r.ok) throw new Error(r.error); return r.value; };

describe("parseDeclared", () => {
  it("defaults until to 72 h and note to empty", () => {
    const v = ok({ state: "maintenance" });
    expect(v.until.getTime()).toBe(now + DEFAULT_HOURS * 3.6e6);
    expect(v.note).toBe("");
  });
  it("keeps a trimmed note and an offset until", () => {
    const v = ok({ state: "offline", note: "  PA replacement ", until: "2026-12-12T10:00:00-08:00" });
    expect(v.note).toBe("PA replacement");
    expect(v.until.toISOString()).toBe("2026-12-12T18:00:00.000Z");
  });
  it("exactly 30 days is allowed, one second more is not", () => {
    expect(err({ state: "offline", until: new Date(now + MAX_DAYS * 86.4e6).toISOString() })).toBeNull();
    expect(err({ state: "offline", until: new Date(now + MAX_DAYS * 86.4e6 + 1000).toISOString() })).toMatch(/30 days/);
  });
  it("refuses a past or present until", () => {
    expect(err({ state: "offline", until: new Date(now).toISOString() })).toMatch(/future/);
    expect(err({ state: "offline", until: "2026-01-01T00:00:00Z" })).toMatch(/future/);
  });
  it("refuses an until without an offset, or a bare date", () => {
    expect(err({ state: "offline", until: "2026-12-12T18:00:00" })).toMatch(/until/);
    expect(err({ state: "offline", until: "2026-12-12" })).toMatch(/until/);
  });
  it("refuses unknown states, extra fields, long or multi-line notes", () => {
    expect(err({ state: "open" })).toMatch(/state/);
    expect(err({ state: "offline", hidden: true })).not.toBeNull();
    expect(err({ state: "offline", note: "x".repeat(201) })).toMatch(/note/);
    expect(err({ state: "offline", note: "line\nbreak" })).toMatch(/one line/);
    expect(err({ state: "offline", note: "bell\u0007" })).toMatch(/one line/);
    expect(err(null)).not.toBeNull();
  });
  it("a note with <b>tags</b> is plain text, kept as sent (rendered as text)", () => expect(ok({ state: "offline", note: "<b>x</b>" }).note).toBe("<b>x</b>"));
});

describe("declaredOf", () => {
  const row = { declared_state: "maintenance", declared_note: "n", declared_until: new Date(now + 1000), declared_at: new Date(now - 1000), owner_club_id: null };
  it("active row", () => expect(declaredOf(row, now)).toEqual({ state: "maintenance", note: "n", until: new Date(now + 1000).toISOString(), at: new Date(now - 1000).toISOString(), by: "owner" }));
  it("club gateway says by club", () => expect(declaredOf({ ...row, owner_club_id: "c1" }, now)?.by).toBe("club"));
  it("expired or empty is null", () => {
    expect(declaredOf(row, now + 1000)).toBeNull();
    expect(declaredOf({ ...row, declared_state: null }, now)).toBeNull();
  });
  it("declaredActive re-checks until", () => {
    const d = declaredOf(row, now);
    expect(declaredActive(d, now)).toBe(true);
    expect(declaredActive(d, now + 1000)).toBe(false);
    expect(declaredActive(null, now)).toBe(false);
  });
});
