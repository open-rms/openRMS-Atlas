// Sysop-declared state (Spec openapi.yaml Declared, winlink-compat.md): the sysop's word that a
// gateway is down for repair or off the air. Active while until > now; checked on every read, so a
// forgotten "down" ends by itself without a job. While active the gateway leaves the compat feed.
import { z } from "zod";

export const DECLARED_STATES = ["maintenance", "offline"] as const;
export const DEFAULT_HOURS = 72;
export const MAX_DAYS = 30;

export interface Declared {
  state: (typeof DECLARED_STATES)[number];
  note: string;
  until: string;
  at: string;
  by: "owner" | "club";
}

const body = z
  .object({
    state: z.enum(DECLARED_STATES),
    // Plain text, one line: no control characters (newlines included). The Site renders it as text.
    note: z.string().trim().max(200).regex(/^[^\p{Cc}]*$/u, "note must be one line of plain text").default(""),
    until: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

/** Validate a PUT body; until defaults to 72 h and must fall within (now, now + 30 days]. */
export function parseDeclared(input: unknown, now = Date.now()):
  | { ok: true; value: { state: Declared["state"]; note: string; until: Date } }
  | { ok: false; error: string } {
  const r = body.safeParse(input);
  if (!r.success) return { ok: false, error: r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") };
  const until = r.data.until ? new Date(r.data.until) : new Date(now + DEFAULT_HOURS * 3.6e6);
  if (until.getTime() <= now) return { ok: false, error: "until must be in the future" };
  if (until.getTime() > now + MAX_DAYS * 86.4e6) return { ok: false, error: `until may be at most ${MAX_DAYS} days ahead` };
  return { ok: true, value: { state: r.data.state, note: r.data.note, until } };
}

/** The public view of a row's declared state, or null when none is active. */
export function declaredOf(
  r: { declared_state: string | null; declared_note: string; declared_until: Date | null; declared_at: Date | null; owner_club_id: string | null },
  now = Date.now(),
): Declared | null {
  if (!r.declared_state || !r.declared_until || r.declared_until.getTime() <= now) return null;
  return {
    state: r.declared_state as Declared["state"],
    note: r.declared_note,
    until: r.declared_until.toISOString(),
    at: (r.declared_at ?? r.declared_until).toISOString(),
    by: r.owner_club_id ? "club" : "owner",
  };
}

/** Still in force at `now` (a cached view may outlive its until). */
export const declaredActive = (d: Declared | null, now = Date.now()) => !!d && Date.parse(d.until) > now;

/** SET list that clears a declared state. */
export const CLEAR_DECLARED = "declared_state = NULL, declared_note = '', declared_until = NULL, declared_at = NULL";
