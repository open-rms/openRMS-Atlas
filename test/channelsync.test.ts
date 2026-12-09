import { describe, it, expect } from "vitest";
import { planChannelSync, duplicateKey, type ChannelRow, type ChannelValues } from "../src/lib/channelsync.js";

const v = (f: number, modem: string, variant: string | null = null, extra: Partial<ChannelValues> = {}): ChannelValues => ({
  frequency_hz: f, modem, variant, modem_version: null, service_code: "PUBLIC", extra_service_codes: [], operating_hours: "00-23",
  antenna: "", radio_range: "", gridsquare: "DN16", baud: "0", notes: "", compat_supported_modes: null, ...extra,
});
const row = (id: string, x: ChannelValues): ChannelRow => ({ id, ...x });
const stored = [row("a", v(7101500, "mercury")), row("b", v(3590000, "ardop", "2000")), row("c", v(10145000, "vara-hf", "500"))];

describe("channel sync plan", () => {
  it("same list: nothing to do (idempotent)", () =>
    expect(planChannelSync(stored, stored.map(({ id: _, ...x }) => x))).toEqual({ add: [], update: [], remove: [], unchanged: 3 }));
  it("adds, removes, keeps ids of matches", () => {
    const p = planChannelSync(stored, [v(7101500, "mercury"), v(14105000, "data2g")]);
    expect(p.add.map((x) => x.frequency_hz)).toEqual([14105000]);
    expect(p.remove.sort()).toEqual(["b", "c"]);
    expect(p.unchanged).toBe(1);
  });
  it("a field change on a match is an update of the same id", () => {
    const p = planChannelSync(stored, [v(7101500, "mercury", null, { notes: "new antenna" }), v(3590000, "ardop", "2000"), v(10145000, "vara-hf", "500")]);
    expect(p.update.map((u) => u.id)).toEqual(["a"]);
    expect(p.unchanged).toBe(2);
  });
  it("another variant is another channel", () => {
    const p = planChannelSync(stored, [v(10145000, "vara-hf", "2300")]);
    expect(p.add).toHaveLength(1);
    expect(p.remove.sort()).toEqual(["a", "b", "c"]);
  });
  it("extra service code order doesn't count as a change", () => {
    const s = [row("x", v(1, "packet", null, { extra_service_codes: ["A", "B"] }))];
    expect(planChannelSync(s, [v(1, "packet", null, { extra_service_codes: ["B", "A"] })]).unchanged).toBe(1);
  });
  it("a key stored twice keeps the first and removes the rest", () => {
    const p = planChannelSync([row("a", v(1, "packet")), row("a2", v(1, "packet"))], [v(1, "packet")]);
    expect(p).toMatchObject({ remove: ["a2"], unchanged: 1 });
  });
  it("finds duplicate keys in a request", () => {
    expect(duplicateKey([v(1, "packet"), v(1, "packet", "1200")])).toBeNull();
    expect(duplicateKey([v(1, "packet"), v(1, "packet")])).toBe("1|packet|");
  });
});
