// Full exports for offline use and mirroring. Signing (minisign/ed25519) is a
// planned follow-up; ETags let mirrors poll cheaply today.
import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import { directoryFor, filterGateways, noteMisses, publicGateway, requestedCodes } from "./public.js";
import { declaredActive } from "../lib/declared.js";

export const dumpRoutes = new Hono();

/**
 * The dump's gateways, filtered by ?serviceCode= / ?serviceCodes= and ?source= like /gateways
 * (an unlisted code only when named: rate-limited, never cached publicly). Unfiltered: public codes, all sources.
 */
async function dumpGateways(c: Context) {
  const p = { serviceCode: requestedCodes(c), source: c.req.query("source") };
  const r = await directoryFor(c, p.serviceCode);
  if (r.limited) return { limited: r.limited };
  const gateways = filterGateways(r.dir, p).map((x) => x.g);
  noteMisses(c, r.hidden, gateways);
  return { gateways, privateCache: r.hidden.length > 0 };
}

function etagged(c: Context, body: string, type: string, filename: string, privateCache: boolean) {
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
  const ifNoneMatch = c.req.header("if-none-match");
  const headers: Record<string, string> = {
    ETag: etag,
    "Cache-Control": privateCache ? "private, no-store" : "public, max-age=300",
    "Access-Control-Allow-Origin": "*",
    "Content-Type": type,
    "Content-Disposition": `inline; filename="${filename}"`,
  };
  if (ifNoneMatch === etag) return new Response(null, { status: 304, headers });
  return new Response(body, { status: 200, headers });
}

dumpRoutes.get("/latest.json", async (c) => {
  const r = await dumpGateways(c);
  if ("limited" in r) return r.limited;
  const gws = r.gateways.map((g) => publicGateway(g));
  const body = JSON.stringify({ format: "openrms-atlas-dump", version: 1, generatedAt: new Date().toISOString(), gateways: gws });
  return etagged(c, body, "application/json; charset=utf-8", "openrms-gateways.json", r.privateCache);
});

dumpRoutes.get("/latest.geojson", async (c) => {
  const r = await dumpGateways(c);
  if ("limited" in r) return r.limited;
  const features = r.gateways
    .filter((g) => g.latitude != null && g.longitude != null)
    .map((g) => {
      const { channels, latitude, longitude, ...props } = publicGateway(g);
      return {
        type: "Feature",
        geometry: { type: "Point", coordinates: [longitude, latitude] },
        properties: { ...props, modems: [...new Set(channels.map((ch) => ch.modem))], channels },
      };
    });
  return etagged(c, JSON.stringify({ type: "FeatureCollection", features }), "application/geo+json", "openrms-gateways.geojson", r.privateCache);
});

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

dumpRoutes.get("/latest.csv", async (c) => {
  const cols = ["callsign", "base_callsign", "source", "status", "latitude", "longitude", "gridsquare", "frequency_hz", "band",
    "modem", "variant", "service_code", "operating_hours", "last_seen_at", "owner_verified", "declared_state", "declared_until"];
  const r = await dumpGateways(c);
  if ("limited" in r) return r.limited;
  const lines = [cols.join(",")];
  for (const g of r.gateways) {
    const d = declaredActive(g.declared) ? g.declared : null;
    for (const ch of g.channels) {
      lines.push([g.callsign, g.baseCallsign, g.source, g.status, g.latitude, g.longitude, ch.gridsquare ?? g.gridsquare, ch.frequencyHz,
        ch.band, ch.modem, ch.variant, (ch.serviceCodes ?? []).join(" "), ch.operatingHours, g.lastSeenAt, g.ownerVerified,
        d?.state, d?.until].map(csvCell).join(","));
    }
  }
  return etagged(c, lines.join("\n") + "\n", "text/csv; charset=utf-8", "openrms-channels.csv", r.privateCache);
});
