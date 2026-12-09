/** Heartbeat warnings (openapi.yaml, heartbeat): advice for the sysop, never a reason to refuse. */

/** Dial vs. listed frequency: covers the ~1.5 kHz dial-to-centre offset of USB data modes plus rig rounding. */
export const FREQUENCY_TOLERANCE_HZ = 3000;

export type HeartbeatWarning = "frequency_unlisted" | "modem_unlisted";

export function heartbeatWarnings(
  hb: { currentFrequencyHz?: number | null; currentModem?: string | null },
  channels: { frequency_hz: number; modem: string }[],
): HeartbeatWarning[] {
  const w: HeartbeatWarning[] = [];
  const f = hb.currentFrequencyHz;
  if (f != null && !channels.some((c) => Math.abs(c.frequency_hz - f) <= FREQUENCY_TOLERANCE_HZ)) w.push("frequency_unlisted");
  if (hb.currentModem != null && !channels.some((c) => c.modem === hb.currentModem)) w.push("modem_unlisted");
  return w;
}
