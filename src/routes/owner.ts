// Authenticated routes. A caller (Accounts access token) manages gateways under their own
// callsign and under every club callsign they belong to (lib/access.ts).
import { Hono, type Context } from "hono";
import type { PoolClient } from "pg";
import { z } from "zod";
import { q, tx } from "../db/pool.js";
import { invalidateDirectory, loadDirectory } from "../data.js";
import { splitGatewayCallsign } from "../lib/callsign.js";
import { canManageGateway, managedCallsigns, type ManagedCallsign } from "../lib/access.js";
import { optionalViewer, requireKey, requireSignedIn, requireViewer, type Viewer, type ViewerVars } from "../lib/identity.js";
import { accountsKeys, keysConfigured, keysManageUrl, rateLimit, type KeyScope } from "../lib/apikeys.js";
import { CLEAR_DECLARED, declaredActive, declaredOf, parseDeclared } from "../lib/declared.js";
import { can, permissionsOf, roleOf } from "../rbac.js";
import { heartbeatWarnings } from "../lib/heartbeat.js";
import { channelsInput, claimDetailsInput, gatewayInput, heartbeatInput, type GatewayInput } from "./validation.js";
import { duplicateKey, planChannelSync, type ChannelRow, type ChannelValues } from "../lib/channelsync.js";

export const ownerRoutes = new Hono<ViewerVars>();

// Staff whose role grants gateway:edit-any may manage any listing (src/rbac.ts).
const isStaffEditor = (v: Viewer) => can(v.role, { gateway: ["edit-any"] });

/**
 * Which API-key scopes may call a /me route (identity.md §5.2). Everything not listed takes
 * sign-in only: claims, releases, watchers, the key list.
 */
export function meKeyScopes(method: string, path: string): KeyScope[] {
  const p = path.replace(/^.*?\/me(?=\/|$)/, "/me");
  if (p === "/me/gateways") return method === "GET" ? ["gateways:read"] : method === "POST" ? ["gateways:write"] : [];
  if (/^\/me\/gateways\/[^/]+$/.test(p)) return method === "PUT" || method === "DELETE" ? ["gateways:write"] : [];
  if (/^\/me\/gateways\/[^/]+\/details$/.test(p)) return method === "PUT" ? ["gateways:write"] : [];
  if (/^\/me\/gateways\/[^/]+\/channels$/.test(p)) return method === "PUT" ? ["gateways:write"] : [];
  if (/^\/me\/gateways\/[^/]+\/state$/.test(p)) return method === "PUT" || method === "DELETE" ? ["gateways:write"] : [];
  if (/^\/me\/gateways\/[^/]+\/confirm$/.test(p)) return method === "POST" ? ["heartbeat", "gateways:write"] : [];
  return [];
}

ownerRoutes.use("/me/*", (c, next) => requireViewer({ keyScopes: meKeyScopes(c.req.method, c.req.path) })(c, next));

ownerRoutes.get("/me", async (c) => {
  const v = await optionalViewer(c);
  if (!v) return c.json({ user: null, callsigns: [], permissions: {} });
  return c.json({
    user: { id: v.sub, name: v.name, callsign: v.callsign, callsignVerified: v.callsignVerified, role: roleOf(v.role) },
    permissions: permissionsOf(v.role),
    callsigns: await managedCallsigns(v),
  });
});

/** Resolve the callsign a gateway is listed under to its owner (the caller, or a club). */
async function resolveOwner(v: Viewer, input: GatewayInput) {
  const parts = splitGatewayCallsign(input.callsign);
  if (!parts) return { error: "invalid gateway callsign (expected e.g. W1AW or W1AW-10)", status: 400 } as const;
  const managed = await managedCallsigns(v);
  const m = managed.find((x) => x.callsign === parts.base);
  if (m) return { parts, clubId: m.clubId } as const;
  if (isStaffEditor(v)) {
    const { rows } = await q<{ id: string }>(`SELECT id FROM account_club WHERE callsign = $1`, [parts.base]);
    return { parts, clubId: rows[0]?.id ?? null } as const;
  }
  const yours = managed.map((x) => x.callsign).join(", ");
  return { error: `you can list gateways under ${yours}, not ${parts.base}. Club callsigns are managed in your openRMS account.`, status: 403 } as const;
}

/** Winlink listings under any callsign the caller manages (any SSID), claimed or not. */
ownerRoutes.get("/me/claimable", async (c) => {
  const v = c.get("viewer");
  const managed = await managedCallsigns(v);
  const myClubs = new Set(managed.map((m) => m.clubId).filter(Boolean));
  const { rows } = await q<{ id: string; owner_sub: string | null; owner_club_id: string | null }>(
    `SELECT id, owner_sub, owner_club_id FROM gateway
      WHERE source = 'winlink' AND removed_at IS NULL AND base_callsign = ANY($1) ORDER BY callsign`,
    [managed.map((m) => m.callsign)],
  );
  const all = new Map((await loadDirectory()).map((g) => [g.id, g]));
  return c.json({
    gateways: rows
      .map((r) => {
        const mine = r.owner_club_id ? myClubs.has(r.owner_club_id) : r.owner_sub === v.sub;
        const owned = r.owner_club_id != null || r.owner_sub != null;
        return { ...all.get(r.id), claimedByMe: owned && mine, claimedByOther: owned && !mine };
      })
      .filter((g) => g.id),
  });
});

async function winlinkRow(id: string) {
  const { rows } = await q(`SELECT * FROM gateway WHERE id = $1 AND source = 'winlink' AND removed_at IS NULL`, [id]);
  return rows[0] ?? null;
}

ownerRoutes.post("/me/gateways/:id/claim", async (c) => {
  const v = c.get("viewer");
  const g = await winlinkRow(c.req.param("id"));
  if (!g) return c.json({ error: "not found" }, 404);
  const m: ManagedCallsign | undefined = (await managedCallsigns(v)).find((x) => x.callsign === g.base_callsign);
  if (!m && !isStaffEditor(v)) {
    return c.json({ error: `${g.callsign} belongs to ${g.base_callsign}, which is not one of your callsigns or clubs` }, 403);
  }
  const clubId = m?.clubId ?? null;
  // Never take a claim held by someone else. A club claim is "ours" for every member.
  const { rowCount } = await q(
    `UPDATE gateway SET owner_sub = $2, owner_club_id = $3, claimed_at = COALESCE(claimed_at, now())
      WHERE id = $1 AND (
        (owner_sub IS NULL AND owner_club_id IS NULL)
        OR ($3::text IS NULL AND owner_club_id IS NULL AND owner_sub = $2)
        OR ($3::text IS NOT NULL AND owner_club_id = $3))`,
    [g.id, v.sub, clubId],
  );
  if (!rowCount) return c.json({ error: "already claimed by another account; ask a moderator" }, 409);
  invalidateDirectory();
  return c.json({ ok: true });
});

const claimedByCaller = async (v: Viewer, g: { owner_sub: string | null; owner_club_id: string | null } | null) =>
  !!g && (g.owner_sub != null || g.owner_club_id != null) && ((await canManageGateway(v, g)) || isStaffEditor(v));

ownerRoutes.put("/me/gateways/:id/details", async (c) => {
  const v = c.get("viewer");
  const g = await winlinkRow(c.req.param("id"));
  if (!(await claimedByCaller(v, g))) return c.json({ error: "not found" }, 404);
  const parsed = claimDetailsInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid details", issues: parsed.error.issues }, 400);
  const d = parsed.data;
  await q(`UPDATE gateway SET owner_comments = $2, software = $3, emcomm = $4, updated_at = now() WHERE id = $1`, [
    g.id, d.comments, d.software ?? null, JSON.stringify(d.emcomm),
  ]);
  invalidateDirectory();
  return c.json({ ok: true });
});

/** Give up a claim. The added details are removed with it; the Winlink listing stays. */
ownerRoutes.post("/me/gateways/:id/release", async (c) => {
  const v = c.get("viewer");
  const g = await winlinkRow(c.req.param("id"));
  if (!(await claimedByCaller(v, g))) return c.json({ error: "not found" }, 404);
  await q(
    `UPDATE gateway SET owner_sub = NULL, owner_club_id = NULL, claimed_at = NULL, owner_comments = '', software = NULL, live = '{}'::jsonb, last_heartbeat_at = NULL, emcomm = '{}'::jsonb, declared_state = NULL, declared_note = '', declared_until = NULL, declared_at = NULL
      WHERE id = $1`,
    [g.id],
  );
  invalidateDirectory();
  return c.json({ ok: true });
});

/**
 * The caller's own and its clubs' listings, then the Winlink listings it (or a club) has claimed,
 * so gateway software with a gateways:read key can find the id to heartbeat. A claimed Winlink row
 * replaced by a verified owner listing of the same callsign is not repeated (loadDirectory).
 */
ownerRoutes.get("/me/gateways", async (c) => {
  const v = c.get("viewer");
  const clubIds = (await managedCallsigns(v)).map((m) => m.clubId).filter((x): x is string => !!x);
  const { rows } = await q<{ id: string }>(
    `SELECT id FROM gateway WHERE (source = 'openrms' OR (source = 'winlink' AND removed_at IS NULL))
        AND ((owner_club_id IS NULL AND owner_sub = $1) OR owner_club_id = ANY($2))`,
    [v.sub, clubIds],
  );
  const ids = new Set(rows.map((r) => r.id));
  const mine = (await loadDirectory()).filter((g) => ids.has(g.id));
  const rank = (g: { source: string }) => (g.source === "openrms" ? 0 : 1);
  return c.json({ gateways: mine.sort((a, b) => rank(a) - rank(b)).map((g) => ({ ...g, declared: declaredActive(g.declared) ? g.declared : null, channelsReadOnly: g.source === "winlink" })) });
});

async function writeChannels(cl: PoolClient, gatewayId: string, input: GatewayInput) {
  await cl.query(`DELETE FROM channel WHERE gateway_id = $1`, [gatewayId]);
  for (const ch of input.channels) {
    await cl.query(
      `INSERT INTO channel (gateway_id, frequency_hz, modem, variant, modem_version, service_code, extra_service_codes, operating_hours,
                            antenna, radio_range, gridsquare, baud, notes, compat_supported_modes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [gatewayId, ch.frequencyHz, ch.modem, ch.variant ?? null, ch.modemVersion ?? null, ch.serviceCode, ch.extraServiceCodes,
       ch.operatingHours, ch.antenna, ch.radioRange, ch.gridsquare ?? input.gridsquare, ch.baud, ch.notes, ch.compatSupportedModes ?? null],
    );
  }
  // A code nobody has used yet is registered as unlisted: it works at once, but is never
  // enumerated until staff make it public.
  const codes = [...new Set(input.channels.flatMap((ch) => [ch.serviceCode, ...ch.extraServiceCodes]))];
  await cl.query(`INSERT INTO service_code (code) SELECT unnest($1::text[]) ON CONFLICT (code) DO NOTHING`, [codes]);
}

ownerRoutes.post("/me/gateways", async (c) => {
  const v = c.get("viewer");
  const parsed = gatewayInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid gateway", issues: parsed.error.issues }, 400);
  const input = parsed.data;
  const own = await resolveOwner(v, input);
  if ("error" in own) return c.json({ error: own.error }, own.status);
  const exists = await q(`SELECT 1 FROM gateway WHERE source = 'openrms' AND callsign = $1`, [own.parts.callsign]);
  if (exists.rowCount) return c.json({ error: `${own.parts.callsign} is already listed` }, 409);
  const id = await tx(async (cl) => {
    const { rows } = await cl.query<{ id: string }>(
      `INSERT INTO gateway (source, callsign, base_callsign, owner_sub, owner_club_id, latitude, longitude, gridsquare,
                            location_precision, comments, software, winlink_listed, emcomm, confirmed_at)
       VALUES ('openrms',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now()) RETURNING id`,
      [own.parts.callsign, own.parts.base, v.sub, own.clubId, input.latitude ?? null, input.longitude ?? null, input.gridsquare,
       input.locationPrecision, input.comments, input.software ?? null, input.winlinkListed, JSON.stringify(input.emcomm)],
    );
    await writeChannels(cl, rows[0]!.id, input);
    return rows[0]!.id;
  });
  invalidateDirectory();
  return c.json({ id }, 201);
});

async function ownedGateway(v: Viewer, id: string) {
  const { rows } = await q(`SELECT * FROM gateway WHERE id = $1 AND source = 'openrms'`, [id]);
  const g = rows[0];
  if (!g) return null;
  if (!isStaffEditor(v) && !(await canManageGateway(v, g))) return null;
  return g;
}

/**
 * Sync a listing's channels without replacing the gateway (gateway software such as
 * openrms-beacon). Matches on (frequency, modem, variant) and keeps ids; nothing else on the
 * gateway changes, confirmed_at included. A repeat of the same body writes nothing.
 */
ownerRoutes.put("/me/gateways/:id/channels", async (c) => {
  const v = c.get("viewer");
  const wl = await winlinkRow(c.req.param("id"));
  if (wl && (await claimedByCaller(v, wl))) {
    return c.json({ error: "This is a Winlink listing: its channels come from Winlink's own list, so they can't be changed here. Change them in Winlink; they update here at the next import." }, 409);
  }
  const g = await ownedGateway(v, c.req.param("id"));
  if (!g) return c.json({ error: "not found" }, 404);
  const parsed = channelsInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid channels", issues: parsed.error.issues }, 400);
  const wanted: ChannelValues[] = parsed.data.channels.map((ch) => ({
    frequency_hz: ch.frequencyHz, modem: ch.modem, variant: ch.variant ?? null, modem_version: ch.modemVersion ?? null,
    service_code: ch.serviceCode, extra_service_codes: ch.extraServiceCodes, operating_hours: ch.operatingHours, antenna: ch.antenna,
    radio_range: ch.radioRange, gridsquare: ch.gridsquare ?? g.gridsquare, baud: ch.baud, notes: ch.notes,
    compat_supported_modes: ch.compatSupportedModes ?? null,
  }));
  const dup = duplicateKey(wanted);
  if (dup) return c.json({ error: `channel ${dup.replace(/\|$/, "").replaceAll("|", " ")} is listed twice (frequency, modem and variant must differ)` }, 400);
  const plan = await tx(async (cl) => {
    const { rows } = await cl.query<ChannelRow>(`SELECT * FROM channel WHERE gateway_id = $1 FOR UPDATE`, [g.id]);
    const plan = planChannelSync(rows, wanted);
    if (plan.remove.length) await cl.query(`DELETE FROM channel WHERE id = ANY($1::uuid[])`, [plan.remove]);
    const cols = (w: ChannelValues) => [w.frequency_hz, w.modem, w.variant, w.modem_version, w.service_code, w.extra_service_codes,
      w.operating_hours, w.antenna, w.radio_range, w.gridsquare, w.baud, w.notes, w.compat_supported_modes];
    for (const u of plan.update) {
      await cl.query(
        `UPDATE channel SET frequency_hz=$2, modem=$3, variant=$4, modem_version=$5, service_code=$6, extra_service_codes=$7, operating_hours=$8,
                antenna=$9, radio_range=$10, gridsquare=$11, baud=$12, notes=$13, compat_supported_modes=$14, updated_at=now() WHERE id=$1`,
        [u.id, ...cols(u.values)],
      );
    }
    for (const a of plan.add) {
      await cl.query(
        `INSERT INTO channel (gateway_id, frequency_hz, modem, variant, modem_version, service_code, extra_service_codes, operating_hours,
                              antenna, radio_range, gridsquare, baud, notes, compat_supported_modes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [g.id, ...cols(a)],
      );
    }
    if (plan.add.length || plan.update.length || plan.remove.length) {
      await cl.query(`UPDATE gateway SET updated_at = now() WHERE id = $1`, [g.id]);
      // New codes are registered unlisted, as on create (writeChannels).
      const codes = [...new Set(wanted.flatMap((w) => [w.service_code, ...w.extra_service_codes]))];
      await cl.query(`INSERT INTO service_code (code) SELECT unnest($1::text[]) ON CONFLICT (code) DO NOTHING`, [codes]);
    }
    return plan;
  });
  invalidateDirectory();
  const view = (await loadDirectory()).find((x) => x.id === g.id);
  return c.json({ added: plan.add.length, updated: plan.update.length, removed: plan.remove.length, unchanged: plan.unchanged, channels: view?.channels ?? [] });
});

ownerRoutes.put("/me/gateways/:id", async (c) => {
  const v = c.get("viewer");
  const g = await ownedGateway(v, c.req.param("id"));
  if (!g) return c.json({ error: "not found" }, 404);
  const parsed = gatewayInput.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid gateway", issues: parsed.error.issues }, 400);
  const input = parsed.data;
  const own = await resolveOwner(v, input);
  if ("error" in own) return c.json({ error: own.error }, own.status);
  try {
    await tx(async (cl) => {
      await cl.query(
        `UPDATE gateway SET callsign=$2, base_callsign=$3, owner_club_id=$4, latitude=$5, longitude=$6, gridsquare=$7, location_precision=$8,
                comments=$9, software=$10, winlink_listed=$11, emcomm=$12,
                hidden = CASE WHEN hidden_reason = 'owner callsign changed' THEN false ELSE hidden END,
                hidden_reason = CASE WHEN hidden_reason = 'owner callsign changed' THEN NULL ELSE hidden_reason END,
                confirmed_at=now(), updated_at=now() WHERE id=$1`,
        [g.id, own.parts.callsign, own.parts.base, own.clubId, input.latitude ?? null, input.longitude ?? null, input.gridsquare,
         input.locationPrecision, input.comments, input.software ?? null, input.winlinkListed, JSON.stringify(input.emcomm)],
      );
      await writeChannels(cl, g.id, input);
    });
  } catch (e: any) {
    if (e?.code === "23505") return c.json({ error: `${own.parts.callsign} is already listed` }, 409);
    throw e;
  }
  invalidateDirectory();
  return c.json({ id: g.id });
});

/** "Still on the air": keeps a hand-maintained listing current without a heartbeat client. */
ownerRoutes.post("/me/gateways/:id/confirm", async (c) => {
  const g = await ownedGateway(c.get("viewer"), c.req.param("id"));
  if (!g) return c.json({ error: "not found" }, 404);
  await q(`UPDATE gateway SET confirmed_at = now() WHERE id = $1`, [g.id]);
  invalidateDirectory();
  return c.json({ ok: true });
});

ownerRoutes.delete("/me/gateways/:id", async (c) => {
  const g = await ownedGateway(c.get("viewer"), c.req.param("id"));
  if (!g) return c.json({ error: "not found" }, 404);
  await q(`DELETE FROM gateway WHERE id = $1`, [g.id]);
  invalidateDirectory();
  return c.body(null, 204);
});

/**
 * The sysop's declared state (lib/declared.ts): owner or club members only, on openRMS listings and
 * claimed Winlink listings. Staff can only clear one (admin route). While active the gateway is out
 * of the compat feed. Audited without the note.
 */
async function stateTarget(c: Context<ViewerVars>) {
  const key = c.get("key");
  const wait = key ? rateLimit(key.jti, "state") : 0;
  if (wait) return c.json({ error: "rate limit reached for this key", code: "rate_limited" }, 429, { "Retry-After": String(wait) });
  const { rows } = await q(
    `SELECT id, owner_sub, owner_club_id FROM gateway WHERE id = $1
        AND (source = 'openrms' OR (source = 'winlink' AND removed_at IS NULL AND (owner_sub IS NOT NULL OR owner_club_id IS NOT NULL)))`,
    [c.req.param("id")],
  );
  const g = rows[0];
  if (!g || !(await canManageGateway(c.get("viewer"), g))) return c.json({ error: "not found" }, 404);
  return g as { id: string; owner_sub: string | null; owner_club_id: string | null };
}

const auditState = (sub: string, action: string, id: string, detail: unknown) =>
  q(`INSERT INTO audit_log (actor_sub, action, target, detail) VALUES ($1, $2, $3, $4)`, [sub, action, id, JSON.stringify(detail)]);

ownerRoutes.put("/me/gateways/:id/state", async (c) => {
  const g = await stateTarget(c);
  if (g instanceof Response) return g;
  const parsed = parseDeclared(await c.req.json().catch(() => null));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const { state, note, until } = parsed.value;
  const sub = c.get("viewer").sub;
  const { rows } = await q(
    `UPDATE gateway SET declared_state = $2, declared_note = $3, declared_until = $4, declared_at = now()
      WHERE id = $1 RETURNING declared_state, declared_note, declared_until, declared_at, owner_club_id`,
    [g.id, state, note, until],
  );
  await auditState(sub, "gateway.state.set", g.id, { state, until: until.toISOString() });
  invalidateDirectory();
  return c.json({ declared: declaredOf(rows[0]) });
});

ownerRoutes.delete("/me/gateways/:id/state", async (c) => {
  const g = await stateTarget(c);
  if (g instanceof Response) return g;
  await q(`UPDATE gateway SET ${CLEAR_DECLARED} WHERE id = $1`, [g.id]);
  await auditState(c.get("viewer").sub, "gateway.state.clear", g.id, {});
  invalidateDirectory();
  return c.json({ declared: null });
});

// ── API keys: minted and managed at Accounts (identity.md §5.3) ────────────────

/** The caller's Atlas keys, listed by Accounts, with the page that manages them. */
ownerRoutes.get("/me/keys", async (c) => {
  if (!keysConfigured()) return c.json({ keys: [], manage: keysManageUrl(), error: "key list unavailable (Atlas has no Accounts client)" });
  try {
    return c.json(await accountsKeys(c.get("viewer").sub));
  } catch (e) {
    console.error(`[keys] list failed: ${e}`);
    return c.json({ keys: [], manage: keysManageUrl(), error: "Accounts didn't answer; try again shortly" }, 502);
  }
});

const minted = (c: import("hono").Context) =>
  c.json({ error: `API keys are made at openRMS Accounts now: ${keysManageUrl()} (pick Atlas and the scopes you need)`, manage: keysManageUrl() }, 410);
ownerRoutes.post("/me/keys", minted);
ownerRoutes.delete("/me/keys/:id", minted);

ownerRoutes.post("/gateways/:id/report", requireSignedIn, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
  const reason = String(body.reason ?? "").trim().slice(0, 1000);
  if (!reason) return c.json({ error: "reason is required" }, 400);
  const { rowCount } = await q(
    `INSERT INTO abuse_report (gateway_id, reporter_sub, reason) SELECT id, $2, $3 FROM gateway WHERE id = $1`,
    [c.req.param("id"), c.get("viewer").sub, reason],
  );
  if (!rowCount) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true }, 201);
});

/**
 * Heartbeat from gateway software, with an Accounts API key holding `heartbeat`
 * (Authorization: Bearer ormk_…, or x-api-key). The key's owner must be able to manage the
 * gateway (own listing, or a member of its club). A claimed Winlink listing takes heartbeats from
 * its claimer too: only live, software and last_heartbeat_at change; its status stays Winlink's
 * (computeStatus), so the compat feed never moves (winlink-compat.md).
 */
ownerRoutes.post("/gateways/:id/heartbeat", requireKey("heartbeat"), async (c) => {
  const { rows } = await q(
    `SELECT id, owner_sub, owner_club_id, declared_state, declared_note, declared_until, declared_at FROM gateway WHERE id = $1
        AND (source = 'openrms' OR (source = 'winlink' AND removed_at IS NULL AND (owner_sub IS NOT NULL OR owner_club_id IS NOT NULL)))`,
    [c.req.param("id")],
  );
  const g = rows[0];
  if (!g || !(await canManageGateway({ sub: c.get("viewer").sub }, g))) return c.json({ error: "not found" }, 404);
  const parsed = heartbeatInput.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid heartbeat", issues: parsed.error.issues }, 400);
  const hb = parsed.data;
  const live = {
    currentFrequencyHz: hb.currentFrequencyHz ?? null, currentModem: hb.currentModem ?? null, busy: hb.busy ?? null,
    mode: hb.mode ?? null, detected: hb.detected ?? [],
  };
  await q(`UPDATE gateway SET last_heartbeat_at = now(), live = $2, software = COALESCE($3, software) WHERE id = $1`, [
    g.id, JSON.stringify(live), hb.software ?? null,
  ]);
  const channels = await q<{ frequency_hz: number; modem: string }>(`SELECT frequency_hz, modem FROM channel WHERE gateway_id = $1`, [g.id]);
  invalidateDirectory();
  const warnings: string[] = heartbeatWarnings(hb, channels.rows);
  if (declaredActive(declaredOf(g))) warnings.push("declared_state_active");
  return c.json({ ok: true, at: new Date().toISOString(), warnings });
});
