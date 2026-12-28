// Handshake state machine for one marking cycle (2026-12-08 meeting, steps 1–6),
// mapped onto the vendor's real register map (`register-map.ts`).
//
//   IDLE ──START_CYCLE──▶ ARMED ──SERVER_READY──▶ READY ──PAYLOAD_SENT──▶ SENT
//   SENT ──MARKING_COMPLETE──▶ MARKED ──VISION_OK|VISION_NG──▶ RESULT
//   RESULT ──SAVED_ACK_SENT──▶ (RESULT) ──RESET_DONE──▶ IDLE
//
// Notes:
// - MARKING_COMPLETE arrives BEFORE the vision result; vision arriving early
//   (while still SENT) is accepted and stored as pending by the caller.
// - The vendor's register map has no receipt-ACK node, so the meeting's
//   "immediate data-received ACK" option is not expressible; feedback is
//   after-marking (Marking Comp + Vision OK/NG).
// - FEEDBACK_TIMEOUT and RESEND are accepted in place (no state change).
// - RESET_DONE is allowed from any state so the client can always recover a cycle.

export type HandshakeState = "IDLE" | "ARMED" | "READY" | "SENT" | "MARKED" | "RESULT";

export type HandshakeEvent =
  | "START_CYCLE"
  | "SERVER_READY"
  | "PAYLOAD_SENT"
  | "MARKING_COMPLETE"
  | "VISION_OK"
  | "VISION_NG"
  | "SAVED_ACK_SENT"
  | "FEEDBACK_TIMEOUT"
  | "RESEND"
  | "RESET_DONE";

const TRANSITIONS: Record<HandshakeState, Partial<Record<HandshakeEvent, HandshakeState>>> = {
  IDLE: {
    START_CYCLE: "ARMED",
    RESET_DONE: "IDLE",
  },
  ARMED: {
    SERVER_READY: "READY",
    RESET_DONE: "IDLE",
  },
  READY: {
    PAYLOAD_SENT: "SENT",
    RESET_DONE: "IDLE",
  },
  SENT: {
    MARKING_COMPLETE: "MARKED",
    // Vision arriving before marking-complete (out of order): caller stores it pending.
    VISION_OK: "SENT",
    VISION_NG: "SENT",
    FEEDBACK_TIMEOUT: "SENT",
    RESEND: "SENT",
    RESET_DONE: "IDLE",
  },
  MARKED: {
    VISION_OK: "RESULT",
    VISION_NG: "RESULT",
    FEEDBACK_TIMEOUT: "MARKED",
    RESEND: "MARKED",
    RESET_DONE: "IDLE",
  },
  RESULT: {
    SAVED_ACK_SENT: "RESULT",
    RESET_DONE: "IDLE",
  },
};

/** Returns the next state, or null when the event is invalid for the current state. */
export function nextHandshakeState(
  state: HandshakeState,
  event: HandshakeEvent,
): HandshakeState | null {
  return TRANSITIONS[state][event] ?? null;
}

export function visionEvent(ok: boolean): HandshakeEvent {
  return ok ? "VISION_OK" : "VISION_NG";
}

/** Events of a normal cycle with the vision result carrying a verdict. */
export function happyPathEvents(ok = true): HandshakeEvent[] {
  return [
    "START_CYCLE",
    "SERVER_READY",
    "PAYLOAD_SENT",
    "MARKING_COMPLETE",
    visionEvent(ok),
    "SAVED_ACK_SENT",
    "RESET_DONE",
  ];
}

/** Reduce a sequence of events; throws on the first invalid transition. */
export function runHandshake(
  events: HandshakeEvent[],
  start: HandshakeState = "IDLE",
): HandshakeState {
  let state = start;
  for (const event of events) {
    const next = nextHandshakeState(state, event);
    if (next === null) {
      throw new Error(`invalid handshake transition: ${state} --${event}-->`);
    }
    state = next;
  }
  return state;
}
