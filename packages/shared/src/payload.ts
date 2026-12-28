// Payload contract for the STI laser-marking integration (meeting 2026-12-08).
//
// Composition (concatenated, NO separators):
//   part number (8–10 digits) + machine code (2) + die number (2) + cavity (2)
//   + timestamp (12 digits: yy mm dd hh mm ss)
//
// NOTE: the meeting notes say the payload is "≈40–48 digits", but the agreed
// field widths add up to 26–28 digits. We implement the agreed composition and
// expose the derived range; the 40–48 figure is logged as an open question for
// the vendor (see README / design doc).
//
// Timestamp is decided to come from MES (at data pickup / shot time) in WIB.
// Offline fallback: the laser keeps the previous task's payload and only swaps
// the trailing timestamp for its own clock (`replaceTimestamp`).

export interface PayloadWidths {
  partMin: number;
  partMax: number;
  machine: number;
  die: number;
  cavity: number;
  timestamp: number;
}

export const DEFAULT_WIDTHS: PayloadWidths = {
  partMin: 8,
  partMax: 10,
  machine: 2,
  die: 2,
  cavity: 2,
  timestamp: 12,
};

export const PAYLOAD_TZ = "Asia/Jakarta";

export interface PayloadFields {
  partNumber: string;
  machineCode: string;
  dieNumber: string;
  cavity: string;
  timestamp: string;
}

export type PayloadInputValue = string | number;

export interface PayloadInput {
  partNumber: PayloadInputValue;
  machineCode: PayloadInputValue;
  dieNumber: PayloadInputValue;
  cavity: PayloadInputValue;
  /** defaults to now */
  now?: Date;
}

export interface BuildOptions {
  widths?: Partial<PayloadWidths>;
  timeZone?: string;
}

export class PayloadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadValidationError";
  }
}

function resolveWidths(overrides?: Partial<PayloadWidths>): PayloadWidths {
  return { ...DEFAULT_WIDTHS, ...overrides };
}

function asDigits(name: string, value: PayloadInputValue): string {
  const s = String(value).trim();
  if (!/^\d+$/.test(s)) {
    throw new PayloadValidationError(`${name} must contain digits only (got "${s}")`);
  }
  return s;
}

function padField(name: string, value: PayloadInputValue, width: number): string {
  const s = asDigits(name, value);
  if (s.length > width) {
    throw new PayloadValidationError(`${name} is ${s.length} digits, max ${width}`);
  }
  return s.padStart(width, "0");
}

const TS_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function timestampFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = TS_FORMATTERS.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "2-digit",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    TS_FORMATTERS.set(timeZone, f);
  }
  return f;
}

/** Format a Date as the 12-digit `yymmddhhmmss` timestamp in the given time zone (WIB default). */
export function formatTimestamp12(date: Date, timeZone = PAYLOAD_TZ): string {
  if (Number.isNaN(date.getTime())) {
    throw new PayloadValidationError("timestamp date is invalid");
  }
  const parts = timestampFormatter(timeZone).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}${get("second")}`;
}

/** Total payload length range derived from the field widths (26–28 with defaults). */
export function payloadLengthRange(widths?: Partial<PayloadWidths>): { min: number; max: number } {
  const w = resolveWidths(widths);
  const rest = w.machine + w.die + w.cavity + w.timestamp;
  return { min: w.partMin + rest, max: w.partMax + rest };
}

export function buildPayload(input: PayloadInput, opts: BuildOptions = {}): string {
  const widths = resolveWidths(opts.widths);
  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) {
    throw new PayloadValidationError("now must be a valid Date");
  }

  const part = asDigits("partNumber", input.partNumber);
  if (part.length < widths.partMin || part.length > widths.partMax) {
    throw new PayloadValidationError(
      `partNumber must be ${widths.partMin}–${widths.partMax} digits (got ${part.length})`,
    );
  }
  const machine = padField("machineCode", input.machineCode, widths.machine);
  const die = padField("dieNumber", input.dieNumber, widths.die);
  const cavity = padField("cavity", input.cavity, widths.cavity);
  const timestamp = formatTimestamp12(now, opts.timeZone ?? PAYLOAD_TZ);
  return `${part}${machine}${die}${cavity}${timestamp}`;
}

export interface ParseOptions {
  widths?: Partial<PayloadWidths>;
}

export function parsePayload(payload: string, opts: ParseOptions = {}): PayloadFields {
  const widths = resolveWidths(opts.widths);
  if (typeof payload !== "string" || payload.length === 0) {
    throw new PayloadValidationError("payload is empty");
  }
  if (!/^\d+$/.test(payload)) {
    throw new PayloadValidationError("payload must contain digits only (no separators)");
  }
  const { min, max } = payloadLengthRange(widths);
  if (payload.length < min || payload.length > max) {
    throw new PayloadValidationError(
      `payload length ${payload.length} outside expected ${min}–${max}`,
    );
  }
  const tail = widths.machine + widths.die + widths.cavity + widths.timestamp;
  const partLength = payload.length - tail;
  if (partLength < widths.partMin || partLength > widths.partMax) {
    throw new PayloadValidationError(
      `derived part number length ${partLength} outside ${widths.partMin}–${widths.partMax}`,
    );
  }
  let i = partLength;
  const take = (n: number) => {
    const s = payload.slice(i, i + n);
    i += n;
    return s;
  };
  return {
    partNumber: payload.slice(0, partLength),
    machineCode: take(widths.machine),
    dieNumber: take(widths.die),
    cavity: take(widths.cavity),
    timestamp: take(widths.timestamp),
  };
}

export type ValidationResult =
  | { ok: true; fields: PayloadFields; length: number }
  | { ok: false; error: string };

export function validatePayload(payload: string, opts: ParseOptions = {}): ValidationResult {
  try {
    const fields = parsePayload(payload, opts);
    return { ok: true, fields, length: payload.length };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Remove the trailing 12-digit timestamp (offline fallback keeps everything else unchanged). */
export function stripTimestamp(payload: string, opts: ParseOptions = {}): string {
  parsePayload(payload, opts); // validate shape first
  const widths = resolveWidths(opts.widths);
  return payload.slice(0, payload.length - widths.timestamp);
}

/** Replace the trailing timestamp with a new one, e.g. the laser clock during offline fallback. */
export function replaceTimestamp(payload: string, date: Date, opts: BuildOptions = {}): string {
  const body = stripTimestamp(payload, opts);
  return `${body}${formatTimestamp12(date, opts.timeZone ?? PAYLOAD_TZ)}`;
}

/** Format a 12-digit timestamp for display: "261228144312" → "2026-12-28 14:43:12". */
export function describeTimestamp12(ts: string): string {
  if (!/^\d{12}$/.test(ts)) return ts;
  return `20${ts.slice(0, 2)}-${ts.slice(2, 4)}-${ts.slice(4, 6)} ${ts.slice(6, 8)}:${ts.slice(8, 10)}:${ts.slice(10, 12)}`;
}
