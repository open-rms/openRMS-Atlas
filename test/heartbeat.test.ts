import { describe, it, expect } from "vitest";
import { heartbeatWarnings, FREQUENCY_TOLERANCE_HZ } from "../src/lib/heartbeat.js";
import { heartbeatInput } from "../src/routes/validation.js";

const ch = [{ frequency_hz: 7_103_500, modem: "vara-hf" }, { frequency_hz: 145_050_000, modem: "packet" }];

describe("heartbeat warnings", () => {
  it("none for an old-style empty heartbeat", () => expect(heartbeatWarnings({}, ch)).toEqual([]));
  it("dial 1.5 kHz below a listed centre is on the channel", () => expect(heartbeatWarnings({ currentFrequencyHz: 7_102_000, currentModem: "vara-hf" }, ch)).toEqual([]));
  it("exactly at the tolerance is on the channel", () => expect(heartbeatWarnings({ currentFrequencyHz: 7_103_500 + FREQUENCY_TOLERANCE_HZ }, ch)).toEqual([]));
  it("one hertz past it is not", () => expect(heartbeatWarnings({ currentFrequencyHz: 7_103_500 + FREQUENCY_TOLERANCE_HZ + 1 }, ch)).toEqual(["frequency_unlisted"]));
  it("an unlisted modem", () => expect(heartbeatWarnings({ currentFrequencyHz: 145_050_000, currentModem: "ardop" }, ch)).toEqual(["modem_unlisted"]));
  it("no channels: both", () => expect(heartbeatWarnings({ currentFrequencyHz: 1, currentModem: "ardop" }, [])).toEqual(["frequency_unlisted", "modem_unlisted"]));
});

describe("heartbeat input", () => {
  it("still accepts an empty body", () => expect(heartbeatInput.safeParse(undefined).success).toBe(true));
  it("accepts mode and detected", () =>
    expect(heartbeatInput.parse({ mode: "PKTUSB", detected: [{ modem: "vara-hf", confirmed: true }] })).toMatchObject({ mode: "PKTUSB" }));
  it("refuses an unknown detected modem", () => expect(heartbeatInput.safeParse({ detected: [{ modem: "nope", confirmed: true }] }).success).toBe(false));
  it("refuses more than 16 detected", () =>
    expect(heartbeatInput.safeParse({ detected: Array(17).fill({ modem: "ardop", confirmed: false }) }).success).toBe(false));
  it("refuses a long mode", () => expect(heartbeatInput.safeParse({ mode: "X".repeat(17) }).success).toBe(false));
});
