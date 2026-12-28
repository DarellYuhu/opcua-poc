import { describe, expect, test } from "bun:test";
import {
  happyPathEvents,
  nextHandshakeState,
  runHandshake,
  visionEvent,
  type HandshakeEvent,
  type HandshakeState,
} from "./handshake";

describe("handshake state machine", () => {
  test("happy path settles back at IDLE", () => {
    expect(runHandshake(happyPathEvents(true))).toBe("IDLE");
    expect(runHandshake(happyPathEvents(false))).toBe("IDLE");
  });

  test("normal ordering walks IDLE → ARMED → READY → SENT → MARKED → RESULT → IDLE", () => {
    const seen: HandshakeState[] = ["IDLE"];
    let state: HandshakeState = "IDLE";
    for (const ev of ["START_CYCLE", "SERVER_READY", "PAYLOAD_SENT", "MARKING_COMPLETE", "VISION_OK", "SAVED_ACK_SENT", "RESET_DONE"] as HandshakeEvent[]) {
      state = runHandshake([ev], state);
      seen.push(state);
    }
    expect(seen).toEqual([
      "IDLE",
      "ARMED",
      "READY",
      "SENT",
      "MARKED",
      "RESULT",
      "RESULT",
      "IDLE",
    ]);
  });

  test("NG verdict reaches RESULT", () => {
    expect(
      runHandshake([
        "START_CYCLE",
        "SERVER_READY",
        "PAYLOAD_SENT",
        "MARKING_COMPLETE",
        "VISION_NG",
        "SAVED_ACK_SENT",
        "RESET_DONE",
      ]),
    ).toBe("IDLE");
  });

  test("vision arriving before marking-complete is accepted (stored pending by caller)", () => {
    const s = runHandshake(["START_CYCLE", "SERVER_READY", "PAYLOAD_SENT", "VISION_OK"]);
    expect(s).toBe("SENT");
    expect(runHandshake(["MARKING_COMPLETE"], s)).toBe("MARKED");
    expect(runHandshake(["VISION_OK"], "MARKED")).toBe("RESULT");
  });

  test("marking complete arrives before vision: MARKED waits for verdict", () => {
    const s = runHandshake(["START_CYCLE", "SERVER_READY", "PAYLOAD_SENT", "MARKING_COMPLETE"]);
    expect(s).toBe("MARKED");
    expect(nextHandshakeState(s, "SAVED_ACK_SENT")).toBeNull(); // cannot ACK before a verdict
    expect(nextHandshakeState(s, visionEvent(true))).toBe("RESULT");
  });

  test("timeout and resend keep the state in place", () => {
    expect(nextHandshakeState("SENT", "FEEDBACK_TIMEOUT")).toBe("SENT");
    expect(nextHandshakeState("SENT", "RESEND")).toBe("SENT");
    expect(nextHandshakeState("MARKED", "FEEDBACK_TIMEOUT")).toBe("MARKED");
    expect(nextHandshakeState("MARKED", "RESEND")).toBe("MARKED");
  });

  test("RESET_DONE recovers from every state", () => {
    for (const state of ["IDLE", "ARMED", "READY", "SENT", "MARKED", "RESULT"] as HandshakeState[]) {
      expect(nextHandshakeState(state, "RESET_DONE")).toBe("IDLE");
    }
  });

  test("invalid transitions return null", () => {
    expect(nextHandshakeState("IDLE", "SERVER_READY")).toBeNull();
    expect(nextHandshakeState("IDLE", "PAYLOAD_SENT")).toBeNull();
    expect(nextHandshakeState("ARMED", "PAYLOAD_SENT")).toBeNull();
    expect(nextHandshakeState("ARMED", "VISION_OK")).toBeNull();
    expect(nextHandshakeState("SENT", "SAVED_ACK_SENT")).toBeNull();
    expect(nextHandshakeState("READY", "MARKING_COMPLETE")).toBeNull();
  });

  test("runHandshake throws on an invalid sequence", () => {
    expect(() => runHandshake(["SERVER_READY"])).toThrow(/invalid handshake transition/);
  });
});
