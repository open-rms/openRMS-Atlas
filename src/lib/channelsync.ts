/**
 * Channel merge for PUT /me/gateways/{id}/channels: channels match on (frequency, modem, variant),
 * so gateway software can resend its whole list and ids stay put.
 */

/** A channel row as stored, and the stored form of an input channel (same column names). */
export type ChannelRow = {
  id: string; frequency_hz: number; modem: string; variant: string | null; modem_version: string | null; service_code: string;
  extra_service_codes: string[]; operating_hours: string; antenna: string; radio_range: string; gridsquare: string | null;
  baud: string; notes: string; compat_supported_modes: string | null;
};
export type ChannelValues = Omit<ChannelRow, "id">;

export const channelKey = (c: { frequency_hz: number; modem: string; variant: string | null }) => `${c.frequency_hz}|${c.modem}|${c.variant ?? ""}`;

const FIELDS = ["modem_version", "service_code", "extra_service_codes", "operating_hours", "antenna", "radio_range", "gridsquare", "baud", "notes", "compat_supported_modes"] as const;
const same = (a: ChannelValues, b: ChannelValues) =>
  FIELDS.every((f) => (f === "extra_service_codes" ? [...a[f]].sort().join() === [...b[f]].sort().join() : (a[f] ?? null) === (b[f] ?? null)));

export function planChannelSync(existing: ChannelRow[], wanted: ChannelValues[]) {
  const byKey = new Map<string, ChannelRow>();
  const remove: string[] = [];
  // A key stored twice (possible from older full replaces): keep the first, drop the rest.
  for (const r of existing) byKey.has(channelKey(r)) ? remove.push(r.id) : byKey.set(channelKey(r), r);
  const add: ChannelValues[] = [];
  const update: { id: string; values: ChannelValues }[] = [];
  let unchanged = 0;
  const seen = new Set<string>();
  for (const w of wanted) {
    const k = channelKey(w);
    if (seen.has(k)) throw new Error(`duplicate channel ${k}`);
    seen.add(k);
    const cur = byKey.get(k);
    if (!cur) add.push(w);
    else if (same(cur, w)) unchanged++;
    else update.push({ id: cur.id, values: w });
  }
  for (const [k, r] of byKey) if (!seen.has(k)) remove.push(r.id);
  return { add, update, remove, unchanged };
}

/** First duplicate (frequency, modem, variant) in a request, if any. */
export function duplicateKey(wanted: ChannelValues[]): string | null {
  const seen = new Set<string>();
  for (const w of wanted) {
    const k = channelKey(w);
    if (seen.has(k)) return k;
    seen.add(k);
  }
  return null;
}
