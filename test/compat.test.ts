import { describe, expect, it } from "vitest";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWinlinkModes, MODEMS } from "../src/modes.js";
import { toWinlinkStatus, stringifyWinlink, rfc1123, patCacheFileName, compatChannel, feedServiceCodes } from "../src/compat/winlink-status.js";
import { filterGateways, publicGateway } from "../src/routes/public.js";
import { projectPublic } from "../src/data.js";
import type { GatewayView, ChannelView } from "../src/data.js";

const fixture = JSON.parse(gunzipSync(readFileSync(new URL("../fixtures/winlink-gateway-status.sample.json.gz", import.meta.url))).toString());

/** Same mapping the importer stores, built in memory. */
function fromWinlink(doc: any): GatewayView[] {
  return doc.Gateways.map((g: any, i: number): GatewayView => ({
    id: String(i), source: "winlink", callsign: g.Callsign, baseCallsign: g.BaseCallsign, ownerUserId: null, ownerVerified: false,
    latitude: g.Latitude, longitude: g.Longitude, gridsquare: g.GatewayChannels[0]?.Gridsquare ?? null, locationPrecision: "exact",
    comments: g.Comments, software: null, winlinkListed: true, club: null, alsoListedBy: [], unverifiedConflict: false, ownerComments: "", claimed: false, claimedAt: null, emcomm: {}, live: {}, declared: null, hidden: false,
    lastHeartbeatAt: null, confirmedAt: null, lastSeenAt: new Date(g.LastStatus).toISOString(), status: "online",
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    channels: g.GatewayChannels.map((c: any, j: number): ChannelView => {
      const { modem, variant } = parseWinlinkModes(c.SupportedModes, c.ServiceCode);
      return { id: `${i}-${j}`, frequencyHz: c.Frequency, band: null, modem, modemLabel: modem, variant, modemVersion: null,
        serviceCode: c.ServiceCode, extraServiceCodes: [], operatingHours: c.OperatingHours, antenna: c.Antenna, radioRange: c.RadioRange,
        gridsquare: c.Gridsquare, baud: c.Baud, notes: "", winlinkSupportedModes: c.SupportedModes, winlinkMode: c.Mode,
        compatSupportedModes: null };
    }),
  }));
}

const fixtureNow = new Date(Math.max(...fixture.Gateways.map((g: any) => new Date(g.LastStatus).getTime())));
const query = { mode: "AnyAll" as const, historyHours: 48, serviceCodes: ["PUBLIC"], extensions: false };

describe("Winlink mode parsing", () => {
  it("maps every SupportedModes string in the sample to a known modem", () => {
    const unknown = fixture.Gateways.flatMap((g: any) => g.GatewayChannels)
      .filter((c: any) => c.SupportedModes !== "Unknown")
      .filter((c: any) => parseWinlinkModes(c.SupportedModes, c.ServiceCode).modem === "other");
    expect(unknown).toEqual([]);
  });
  it("treats VARA + service code MERCURY as Mercury", () => {
    expect(parseWinlinkModes("VARA", "MERCURY")).toEqual({ modem: "mercury", variant: "2300" });
    expect(parseWinlinkModes("VARA 500", "MERCURY")).toEqual({ modem: "mercury", variant: "500" });
    expect(parseWinlinkModes("VARA 2750", "PUBLIC")).toEqual({ modem: "vara-hf", variant: "2750" });
    expect(parseWinlinkModes("VARA FM WIDE", "PUBLIC")).toEqual({ modem: "vara-fm", variant: "WIDE" });
  });
  it("treats VARA + service code XARA or DATA2G as XARA or Data2G", () => {
    expect(parseWinlinkModes("VARA", "XARA")).toEqual({ modem: "xara", variant: "2300" });
    expect(parseWinlinkModes("VARA 500", "xara")).toEqual({ modem: "xara", variant: "500" });
    expect(parseWinlinkModes("VARA FM WIDE", "XARA")).toEqual({ modem: "xara", variant: "FM WIDE" });
    expect(parseWinlinkModes("VARA", "DATA2G")).toEqual({ modem: "data2g", variant: "2400" });
    expect(parseWinlinkModes("VARA 500", "DATA2G")).toEqual({ modem: "data2g", variant: "500" });
    expect(parseWinlinkModes("VARA 2750", "DATA2G")).toEqual({ modem: "data2g", variant: "2400" });
    expect(parseWinlinkModes("VARA 2750", "AETHER")).toEqual({ modem: "aether-hf", variant: "2300" });
    expect(parseWinlinkModes("VARA 500", "aether")).toEqual({ modem: "aether-hf", variant: "500" });
  });
  it("native modems round-trip to Winlink's own strings and codes", () => {
    for (const c of fixture.Gateways.flatMap((g: any) => g.GatewayChannels)) {
      const { modem, variant } = parseWinlinkModes(c.SupportedModes, c.ServiceCode);
      const rule = MODEMS.find((m) => m.id === modem)!.compat(variant);
      if (modem === "other") continue;
      expect(rule, c.SupportedModes).toMatchObject({ supportedModes: c.SupportedModes, mode: c.Mode });
    }
  });
});

describe("compat feed", () => {
  it("formats LastStatus like Go's time.RFC1123 in UTC", () => {
    expect(rfc1123(new Date("2026-11-01T07:53:00Z"))).toBe("Sun, 01 Nov 2026 07:53:00 UTC");
  });

  it("re-serializes the Winlink sample field for field", () => {
    const out = JSON.parse(stringifyWinlink(toWinlinkStatus(fromWinlink(fixture), query, fixtureNow)));
    const inWindow = fixture.Gateways.filter((g: any) => g.HoursSinceStatus <= 48);
    expect(out.Gateways.length).toBe(inWindow.length);
    const byCall = new Map(out.Gateways.map((g: any) => [g.Callsign, g]));
    for (const g of inWindow) {
      const o: any = byCall.get(g.Callsign);
      expect(o, g.Callsign).toBeDefined();
      for (const k of ["Callsign", "BaseCallsign", "Latitude", "Longitude", "LastStatus", "Comments"]) expect(o[k], `${g.Callsign}.${k}`).toEqual(g[k]);
      // Winlink computes this against its own clock at generation time; ours uses fixtureNow.
      expect(Math.abs(o.HoursSinceStatus - g.HoursSinceStatus), `${g.Callsign}.HoursSinceStatus`).toBeLessThanOrEqual(1);
      expect(o.GatewayChannels.length).toBe(g.GatewayChannels.length);
      g.GatewayChannels.forEach((c: any, i: number) => {
        const oc = o.GatewayChannels[i];
        for (const k of ["SupportedModes", "Mode", "Gridsquare", "Frequency", "OperatingHours", "Baud", "RadioRange", "Antenna", "ServiceCode"]) expect(oc[k], `${g.Callsign}[${i}].${k}`).toEqual(c[k]);
      });
    }
  });

  it("escapes timestamps as \\/Date(ms)\\/ like Winlink", () => {
    const text = stringifyWinlink(toWinlinkStatus(fromWinlink(fixture).slice(0, 1), query, fixtureNow));
    expect(text).toMatch(/"Timestamp":"\\\/Date\(\d+\)\\\/"/);
  });

  it("never emits empty SupportedModes and hides non-dialable or borrowed-protocol modes from PUBLIC", () => {
    const gw = fromWinlink(fixture)[0]!;
    const mk = (modem: any, extra: Partial<ChannelView> = {}): ChannelView => ({ ...gw.channels[0]!, winlinkSupportedModes: null, modem, variant: null, serviceCode: "PUBLIC", ...extra });
    const own: GatewayView = { ...gw, source: "openrms", channels: [mk("mercury"), mk("data2g"), mk("ardop", { variant: "500" }), mk("other", { compatSupportedModes: "  " })] };
    const pub = toWinlinkStatus([own], query, fixtureNow).Gateways[0]!.GatewayChannels.map((c) => c.SupportedModes);
    expect(pub).toEqual(["ARDOP 500"]);
    const merc = toWinlinkStatus([own], { ...query, serviceCodes: ["PUBLIC", "MERCURY"] }, fixtureNow).Gateways[0]!.GatewayChannels;
    expect(merc.map((c) => [c.SupportedModes, c.ServiceCode])).toEqual([["VARA", "MERCURY"], ["ARDOP 500", "PUBLIC"]]);
    expect(compatChannel(own, mk("freedata"))).toBeNull();
    const xd: GatewayView = { ...own, channels: [mk("xara"), mk("xara", { variant: "FM WIDE" }), mk("data2g", { variant: "500" }), mk("data2g")] };
    expect(toWinlinkStatus([xd], query, fixtureNow).Gateways).toEqual([]);
    const both = toWinlinkStatus([xd], { ...query, serviceCodes: ["PUBLIC", "XARA", "DATA2G"] }, fixtureNow).Gateways[0]!.GatewayChannels;
    expect(both.map((c) => [c.SupportedModes, c.Mode, c.ServiceCode])).toEqual([
      ["VARA", 9006, "XARA"], ["VARA FM WIDE", 9006, "XARA"], ["VARA 500", 9002, "DATA2G"], ["VARA", 9002, "DATA2G"]]);
    const ae: GatewayView = { ...own, channels: [mk("aether-hf"), mk("aether-hf", { variant: "500" }), mk("whale")] };
    expect(toWinlinkStatus([ae], query, fixtureNow).Gateways).toEqual([]);
    expect(toWinlinkStatus([ae], { ...query, serviceCodes: ["AETHER"] }, fixtureNow).Gateways[0]!.GatewayChannels
      .map((c) => [c.SupportedModes, c.Mode, c.ServiceCode])).toEqual([["VARA", 9007, "AETHER"], ["VARA 500", 9007, "AETHER"]]);
    expect(compatChannel(own, mk("whale"))).toBeNull();
  });

  it("carries a Mercury channel's bandwidth into the feed", () => {
    const gw = fromWinlink(fixture)[0]!;
    const channels = [null, "500", "2300", "2750"].map((variant): ChannelView => ({ ...gw.channels[0]!, winlinkSupportedModes: null, modem: "mercury", variant, serviceCode: "PUBLIC" }));
    const out = toWinlinkStatus([{ ...gw, source: "openrms", channels }], { ...query, serviceCodes: ["MERCURY"] }, fixtureNow).Gateways[0]!.GatewayChannels;
    expect(out.map((c) => c.SupportedModes)).toEqual(["VARA", "VARA 500", "VARA", "VARA 2750"]);
  });

  it("passes Winlink-listed XARA and DATA2G channels through with their own codes", () => {
    const listed = { Gateways: [{ ...fixture.Gateways[0], GatewayChannels: [
      { ...fixture.Gateways[0].GatewayChannels[0], SupportedModes: "VARA", Mode: 50, ServiceCode: "XARA" },
      { ...fixture.Gateways[0].GatewayChannels[0], SupportedModes: "VARA 500", Mode: 53, ServiceCode: "DATA2G" }] }] };
    const views = fromWinlink(listed);
    expect(views[0]!.channels.map((c) => c.modem)).toEqual(["xara", "data2g"]);
    const out = toWinlinkStatus(views, { ...query, serviceCodes: ["XARA", "DATA2G"] }, fixtureNow).Gateways[0]!.GatewayChannels;
    expect(out.map((c) => [c.SupportedModes, c.Mode, c.ServiceCode])).toEqual([["VARA", 50, "XARA"], ["VARA 500", 53, "DATA2G"]]);
  });

  it("the service code names the modem: every live Winlink string (2026-12-09)", () => {
    const live: [string, string, string, string | null][] = [
      ["ARDOP 1000", "AETHER", "aether-hf", "2300"], ["VARA 500", "AETHER", "aether-hf", "500"],
      ["ARDOP 2000", "DATA2G", "data2g", "2400"], ["VARA 2750", "DATA2G", "data2g", "2400"], ["VARA 500", "DATA2G", "data2g", "500"],
      ["Packet 2400", "MODEM73", "modem73", "2400"], ["VARA", "IONHF", "ion-hf", null], ["VARA", "VARDEFM", "vardefm", "NARROW"],
      ["VARA", "MERCURY", "mercury", "2300"], ["VARA 500", "Mercury", "mercury", "500"], ["VARA", "XARA", "xara", "2300"],
      ["ARDOP 2000", "PUBLIC", "ardop", "2000"], ["Packet 2400", "EMCOMM", "packet", "2400"], ["VARA FM WIDE", "EMCOMM", "vara-fm", "WIDE"],
    ];
    for (const [modes, code, modem, variant] of live) expect([modes, code, parseWinlinkModes(modes, code)]).toEqual([modes, code, { modem, variant }]);
  });

  it("modem73, ION HF and VardeFM: owner listings in the strings Pat v1.1.0 accepts; Winlink listings pass through unchanged", () => {
    const gw = fromWinlink(fixture)[0]!;
    const mk = (modem: any, extra: Partial<ChannelView> = {}): ChannelView => ({ ...gw.channels[0]!, winlinkSupportedModes: null, modem, variant: null, serviceCode: "PUBLIC", extraServiceCodes: [], ...extra });
    const own: GatewayView = { ...gw, source: "openrms", channels: [mk("modem73"), mk("ion-hf"), mk("vardefm", { variant: "WIDE" }), mk("whale")] };
    expect(toWinlinkStatus([own], query, fixtureNow).Gateways).toEqual([]); // never under PUBLIC
    const out = toWinlinkStatus([own], { ...query, serviceCodes: ["MODEM73", "IONHF", "VARDEFM", "WHALE"] }, fixtureNow).Gateways[0]!.GatewayChannels;
    expect(out.map((c) => [c.SupportedModes, c.Mode, c.ServiceCode])).toEqual([["Packet 2400", 9003, "MODEM73"], ["VARA", 9004, "IONHF"], ["VARA", 9009, "VARDEFM"]]);
    // Pat v1.1.0 parity: KU0HN's "ARDOP 1000" under AETHER is stored as Aether HF but goes out exactly as Winlink lists it.
    const wl = { ...fixture, Gateways: [{ ...fixture.Gateways[0], GatewayChannels: [{ ...fixture.Gateways[0].GatewayChannels[0], SupportedModes: "ARDOP 1000", Mode: 42, ServiceCode: "AETHER" }] }] };
    const views = fromWinlink(wl);
    expect(views[0]!.channels.map((c) => [c.modem, c.variant])).toEqual([["aether-hf", "2300"]]);
    expect(toWinlinkStatus(views, { ...query, serviceCodes: ["AETHER"] }, fixtureNow).Gateways[0]!.GatewayChannels
      .map((c) => [c.SupportedModes, c.Mode, c.ServiceCode])).toEqual([["ARDOP 1000", 42, "AETHER"]]);
    expect(toWinlinkStatus(views, query, fixtureNow).Gateways).toEqual([]); // and never under PUBLIC
  });

  it("filters by the service code the feed publishes, not the one the sysop typed", () => {
    const gw = fromWinlink(fixture)[0]!;
    const mk = (modem: any, extra: Partial<ChannelView> = {}): ChannelView => ({ ...gw.channels[0]!, winlinkSupportedModes: null, modem, variant: null, serviceCode: "PUBLIC", ...extra });
    const own: GatewayView = { ...gw, source: "openrms", channels: [mk("mercury"), mk("xara"), mk("ardop", { variant: "500" }), mk("freedata")] };
    expect(own.channels.map((c) => feedServiceCodes(own, c))).toEqual([["MERCURY"], ["XARA"], ["PUBLIC"], ["PUBLIC"]]);
    const only = (sc: string) => filterGateways([own], { serviceCode: sc })[0]?.g.channels.map((c) => c.modem) ?? [];
    expect(only("xara")).toEqual(["xara"]);
    expect(only("PUBLIC")).toEqual(["ardop", "freedata"]);
    expect(only("MERCURY,DATA2G")).toEqual(["mercury"]);
    expect(only("DATA2G")).toEqual([]);
  });

  it("lists a channel under every code it carries; borrowed modes swap only the standard codes", () => {
    const gw = fromWinlink(fixture)[0]!;
    const mk = (modem: any, extra: Partial<ChannelView> = {}): ChannelView => ({ ...gw.channels[0]!, winlinkSupportedModes: null, modem, variant: null, serviceCode: "PUBLIC", extraServiceCodes: [], ...extra });
    const own: GatewayView = { ...gw, source: "openrms", channels: [
      mk("ardop", { variant: "500", extraServiceCodes: ["MYGRP"] }),
      mk("mercury", { extraServiceCodes: ["EMCOMM", "MYGRP"] }),
    ] };
    expect(feedServiceCodes(own, own.channels[1]!)).toEqual(["MERCURY", "MYGRP"]);
    const feed = (codes: string[]) => toWinlinkStatus([own], { ...query, serviceCodes: codes }, fixtureNow).Gateways[0]?.GatewayChannels.map((c) => [c.SupportedModes, c.ServiceCode]) ?? [];
    expect(feed(["PUBLIC"])).toEqual([["ARDOP 500", "PUBLIC"]]);
    expect(feed(["PUBLIC", "MYGRP"])).toEqual([["ARDOP 500", "PUBLIC"], ["ARDOP 500", "MYGRP"], ["VARA", "MYGRP"]]);
    expect(feed(["EMCOMM"])).toEqual([]); // a Mercury channel never lands under a standard code
  });

  it("never shows unlisted codes unless the request names them exactly", () => {
    const gw = fromWinlink(fixture)[0]!;
    const pub = new Set(["PUBLIC", "EMCOMM", "MERCURY", "XARA", "DATA2G", "AETHER"]);
    const mk = (extra: Partial<ChannelView>): ChannelView => ({ ...gw.channels[0]!, winlinkSupportedModes: null, modem: "ardop", variant: "500", serviceCode: "PUBLIC", extraServiceCodes: [], ...extra });
    const a: GatewayView = { ...gw, id: "a", callsign: "A1A", source: "openrms", channels: [
      mk({ id: "a1", serviceCode: "MYGRP", extraServiceCodes: ["PUBLIC"] }), mk({ id: "a2", serviceCode: "MYGRP" })] };
    const b: GatewayView = { ...gw, id: "b", callsign: "B1B", source: "openrms", channels: [mk({ id: "b1", serviceCode: "MYGRP" })] };

    const open = projectPublic([a, b], pub);
    expect(open.map((g) => g.callsign)).toEqual(["A1A"]);
    expect(open[0]!.channels.map((c) => [c.id, c.serviceCodes])).toEqual([["a1", ["PUBLIC"]]]);
    const out = publicGateway(open[0]!).channels[0]!;
    expect(out).toMatchObject({ serviceCode: "PUBLIC", feedServiceCode: "PUBLIC", serviceCodes: ["PUBLIC"] });
    expect(JSON.stringify(publicGateway(open[0]!))).not.toContain("MYGRP");

    const asked = projectPublic([a, b], pub, new Set(["MYGRP"]));
    expect(asked.map((g) => g.channels.map((c) => [c.id, c.serviceCodes]))).toEqual([[["a1", ["MYGRP", "PUBLIC"]], ["a2", ["MYGRP"]]], [["b1", ["MYGRP"]]]]);
    expect(filterGateways(asked, { serviceCode: "mygrp" }).map((r) => r.g.callsign)).toEqual(["A1A", "B1B"]);
    // An unknown code and an unlisted code nobody uses give the same answer.
    const none = (code: string) => JSON.stringify(filterGateways(projectPublic([a, b], pub, new Set([code])), { serviceCode: code }));
    expect(none("NOSUCH")).toBe(none("OTHERGRP"));
    expect(none("NOSUCH")).toBe("[]");
  });

  it("names cache files the way Pat does", () => {
    expect(patCacheFileName(["PUBLIC"])).toBe("rmslist.json");
    expect(patCacheFileName(["PUBLIC", "MERCURY"])).toBe("rmslist-PUBLIC-MERCURY.json");
  });

  const pat = spawnSync("pat", ["version"]).status === 0;
  it.skipIf(!pat)("the real Pat binary prints the same list for our feed as for Winlink's", () => {
    const run = (body: string) => {
      const dir = mkdtempSync(join(tmpdir(), "openrms-pat-"));
      for (const d of ["data/pat", "config/pat", "state/pat"]) mkdirSync(join(dir, d), { recursive: true });
      writeFileSync(join(dir, "config/pat/config.json"), JSON.stringify({ mycall: "N0CALL", locator: "DN16ra", service_codes: ["PUBLIC"] }));
      writeFileSync(join(dir, "data/pat/rmslist.json"), body);
      const env = { ...process.env, XDG_DATA_HOME: join(dir, "data"), XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state") };
      return execFileSync("pat", ["rmslist"], { env, encoding: "utf8" });
    };
    const ours = run(stringifyWinlink(toWinlinkStatus(fromWinlink(fixture), { ...query, historyHours: 10_000 }, fixtureNow)));
    const theirs = run(JSON.stringify(fixture));
    expect(ours.split("\n").length).toBeGreaterThan(fixture.Gateways.length);
    expect(ours).toBe(theirs);
  });
});

describe("trust rules in the compat feed", () => {
  const gw = fromWinlink(fixture)[0]!;
  const ch = (extra: Partial<ChannelView>): ChannelView => ({ ...gw.channels[0]!, winlinkSupportedModes: null, serviceCode: "PUBLIC", ...extra });
  const q = { ...query, historyHours: 10_000 };

  it("an owner override on a non-Winlink waveform never lands under PUBLIC", () => {
    const own: GatewayView = { ...gw, source: "openrms", channels: [ch({ modem: "data2g", variant: null, compatSupportedModes: "VARA 2750" })] };
    expect(toWinlinkStatus([own], q, fixtureNow).Gateways).toEqual([]);
    const d2g = toWinlinkStatus([own], { ...q, serviceCodes: ["DATA2G"] }, fixtureNow).Gateways[0]!.GatewayChannels[0]!;
    expect([d2g.SupportedModes, d2g.ServiceCode]).toEqual(["VARA 2750", "DATA2G"]);
  });

  it("an unverified listing that collides with a Winlink callsign stays out of the feed", () => {
    const own: GatewayView = { ...gw, id: "x", source: "openrms", unverifiedConflict: true, channels: [ch({ modem: "ardop", variant: "2000" })] };
    const out = toWinlinkStatus([gw, own], q, fixtureNow).Gateways;
    expect(out.map((g) => g.Callsign)).toEqual([gw.callsign]);
    expect(out[0]!.GatewayChannels[0]!.SupportedModes).toBe(gw.channels[0]!.winlinkSupportedModes);
  });

  it("requireVerified drops unverified owner listings", () => {
    const own: GatewayView = { ...gw, source: "openrms", ownerVerified: false, unverifiedConflict: false, channels: [ch({ modem: "ardop", variant: "2000" })] };
    expect(toWinlinkStatus([own], { ...q, requireVerified: true }, fixtureNow).Gateways).toEqual([]);
    expect(toWinlinkStatus([{ ...own, ownerVerified: true }], { ...q, requireVerified: true }, fixtureNow).Gateways.length).toBe(1);
  });
});

describe("Mercury callsign CRC16", () => {
  it("matches on-air vectors (openRMS-Watch src/crc.rs)", async () => {
    const { crcHex } = await import("../src/lib/crc.js");
    expect(crcHex("W1RMS-10")).toBe("3DEF");
    expect(crcHex("K7TEST")).toBe("C492");
    expect(crcHex("w1rms-10")).toBe("3DEF");
  });
});

describe("declared state in the compat feed", () => {
  it("a declared gateway leaves the feed and comes back when until passes; others are byte-identical", () => {
    const all = fromWinlink(fixture);
    const base = stringifyWinlink(toWinlinkStatus(all, query, fixtureNow));
    const target = all.find((g) => toWinlinkStatus([g], query, fixtureNow).Gateways.length)!;
    const until = new Date(fixtureNow.getTime() + 60_000);
    const declared = all.map((g) => g === target ? { ...g, claimed: true, ownerVerified: true, declared: { state: "maintenance" as const, note: "", until: until.toISOString(), at: fixtureNow.toISOString(), by: "owner" as const } } : g);
    const during = toWinlinkStatus(declared, query, fixtureNow);
    expect(during.Gateways.some((g) => g.Callsign === target.callsign)).toBe(false);
    const others = toWinlinkStatus(all.filter((g) => g !== target), query, fixtureNow);
    expect(stringifyWinlink(during)).toBe(stringifyWinlink(others));
    // At until the state has ended, even from a cached view: the feed is as before.
    expect(stringifyWinlink(toWinlinkStatus(declared, query, until))).toBe(stringifyWinlink(toWinlinkStatus(all, query, until)));
    expect(base.length).toBeGreaterThan(stringifyWinlink(during).length);
    // An unverified claimer's declaration never touches the feed (anyone can sign up with a callsign).
    const unverified = declared.map((g) => g.id === target.id ? { ...g, ownerVerified: false } : g);
    expect(stringifyWinlink(toWinlinkStatus(unverified, query, fixtureNow))).toBe(base);
    // An openRMS listing's own declaration counts without verification.
    const own = unverified.map((g) => g.id === target.id ? { ...g, source: "openrms" as const } : g);
    const has = (gs: GatewayView[]) => toWinlinkStatus(gs, query, fixtureNow).Gateways.some((g) => g.Callsign === target.callsign);
    expect(has(own.map((g) => g.id === target.id ? { ...g, declared: null } : g))).toBe(true);
    expect(has(own)).toBe(false);
  });
});
