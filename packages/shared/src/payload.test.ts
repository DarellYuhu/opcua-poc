import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WIDTHS,
  PayloadValidationError,
  buildPayload,
  describeTimestamp12,
  formatTimestamp12,
  parsePayload,
  payloadLengthRange,
  replaceTimestamp,
  stripTimestamp,
  validatePayload,
} from "./payload";

// 2026-12-28 07:43:12 UTC = 2026-12-28 14:43:12 WIB (Asia/Jakarta, UTC+7)
const FIXED = new Date("2026-12-28T07:43:12Z");
const FIXED_TS = "261228144312";

describe("formatTimestamp12", () => {
  test("formats in WIB by default", () => {
    expect(formatTimestamp12(FIXED)).toBe(FIXED_TS);
  });

  test("respects an explicit time zone", () => {
    expect(formatTimestamp12(FIXED, "UTC")).toBe("261228074312");
  });

  test("rejects an invalid date", () => {
    expect(() => formatTimestamp12(new Date("nope"))).toThrow(PayloadValidationError);
  });
});

describe("buildPayload", () => {
  test("concatenates all fields with no separators", () => {
    const payload = buildPayload(
      { partNumber: "20010100", machineCode: "1", dieNumber: "2", cavity: "3", now: FIXED },
    );
    // part(8) + machine(2) + die(2) + cavity(2) + ts(12)
    expect(payload).toBe("20010100010203" + FIXED_TS);
    expect(payload.length).toBe(26);
    expect(payload).toMatch(/^\d+$/);
  });

  test("accepts a 10-digit part number → 28 digits", () => {
    const payload = buildPayload(
      { partNumber: "2001010099", machineCode: "12", dieNumber: "34", cavity: "56", now: FIXED },
    );
    expect(payload).toBe("2001010099123456" + FIXED_TS);
    expect(payload.length).toBe(28);
  });

  test("supports the 1-digit cavity width variant", () => {
    const widths = { cavity: 1 };
    const payload = buildPayload(
      { partNumber: "20010100", machineCode: "01", dieNumber: "02", cavity: "3", now: FIXED },
      { widths },
    );
    expect(payload).toBe("2001010001023" + FIXED_TS);
    expect(payload.length).toBe(25);
    expect(payloadLengthRange(widths)).toEqual({ min: 25, max: 27 });
  });

  test("rejects invalid inputs", () => {
    const ok = { partNumber: "20010100", machineCode: "01", dieNumber: "02", cavity: "03", now: FIXED };
    expect(() => buildPayload({ ...ok, partNumber: "2001010" })).toThrow(PayloadValidationError); // 7 digits
    expect(() => buildPayload({ ...ok, partNumber: "20010100000" })).toThrow(PayloadValidationError); // 11 digits
    expect(() => buildPayload({ ...ok, partNumber: "2001010A" })).toThrow(PayloadValidationError);
    expect(() => buildPayload({ ...ok, machineCode: "001" })).toThrow(PayloadValidationError);
    expect(() => buildPayload({ ...ok, cavity: "100" })).toThrow(PayloadValidationError);
    expect(() => buildPayload({ ...ok, now: new Date("bad") })).toThrow(PayloadValidationError);
  });
});

describe("parsePayload / validatePayload", () => {
  test("round-trips the built payload", () => {
    const payload = buildPayload(
      { partNumber: "20010100", machineCode: "1", dieNumber: "2", cavity: "3", now: FIXED },
    );
    expect(parsePayload(payload)).toEqual({
      partNumber: "20010100",
      machineCode: "01",
      dieNumber: "02",
      cavity: "03",
      timestamp: FIXED_TS,
    });
  });

  test("validatePayload reports failures without throwing", () => {
    for (const bad of ["", "12-34", "123", "2001010001020326122814431X", "2".repeat(29)]) {
      const r = validatePayload(bad);
      expect(r.ok).toBe(false);
    }
    const r = validatePayload("20010100010203261228144312");
    expect(r.ok).toBe(true);
  });

  test("rejects payloads with separators", () => {
    expect(() => parsePayload("20010100|01|02|03|261228144312")).toThrow(PayloadValidationError);
  });
});

describe("offline fallback: timestamp swap", () => {
  const MES_DATE = new Date("2026-12-28T07:43:12Z");
  const LASER_DATE = new Date("2026-12-28T08:05:30Z"); // 15:05:30 WIB

  test("stripTimestamp returns the stable body", () => {
    const payload = buildPayload(
      { partNumber: "20010100", machineCode: "01", dieNumber: "02", cavity: "03", now: MES_DATE },
    );
    expect(stripTimestamp(payload)).toBe("20010100010203");
  });

  test("replaceTimestamp swaps only the trailing 12 digits", () => {
    const payload = buildPayload(
      { partNumber: "20010100", machineCode: "01", dieNumber: "02", cavity: "03", now: MES_DATE },
    );
    const offline = replaceTimestamp(payload, LASER_DATE);
    expect(offline).toBe("20010100010203" + "261228150530");
    expect(parsePayload(offline)).toEqual({
      partNumber: "20010100",
      machineCode: "01",
      dieNumber: "02",
      cavity: "03",
      timestamp: "261228150530",
    });
    expect(offline).not.toBe(payload);
    expect(offline.slice(0, 14)).toBe(payload.slice(0, 14));
  });
});

describe("property: arbitrary valid field combos stay 26–28 digits", () => {
  test("200 random payloads", () => {
    const randDigits = (n: number) => {
      let s = "";
      for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 10);
      return s;
    };
    for (let iter = 0; iter < 200; iter++) {
      const partLen = 8 + Math.floor(Math.random() * 3); // 8..10
      const part = String(1 + Math.floor(Math.random() * 9)) + randDigits(partLen - 1);
      const machine = String(Math.floor(Math.random() * 100)).padStart(2, "0");
      const die = String(Math.floor(Math.random() * 100)).padStart(2, "0");
      const cavity = String(Math.floor(Math.random() * 100)).padStart(2, "0");
      const when = new Date(Date.UTC(2026, 0, 1) + Math.floor(Math.random() * 3.1e10));
      const payload = buildPayload(
        { partNumber: part, machineCode: machine, dieNumber: die, cavity, now: when },
        { widths: DEFAULT_WIDTHS },
      );
      expect(payload.length).toBeGreaterThanOrEqual(26);
      expect(payload.length).toBeLessThanOrEqual(28);
      expect(payload).toMatch(/^\d+$/);
      const parsed = parsePayload(payload);
      expect(parsed.partNumber).toBe(part);
      expect(parsed.machineCode).toBe(machine);
      expect(parsed.dieNumber).toBe(die);
      expect(parsed.cavity).toBe(cavity);
      expect(parsed.timestamp).toMatch(/^\d{12}$/);
    }
  });
});

describe("describeTimestamp12", () => {
  test("humanizes a valid timestamp", () => {
    expect(describeTimestamp12(FIXED_TS)).toBe("2026-12-28 14:43:12");
  });
  test("passes through invalid input", () => {
    expect(describeTimestamp12("abc")).toBe("abc");
  });
});
