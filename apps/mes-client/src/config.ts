import { DEFAULT_OPCUA_ENDPOINT } from "@laser/shared";

export const config = {
  port: Number(process.env.PORT ?? 4000),
  opcuaEndpoint: process.env.OPCUA_ENDPOINT ?? DEFAULT_OPCUA_ENDPOINT,
  simUrl: process.env.SIM_URL ?? "http://localhost:4001",
  dbPath: process.env.DB_PATH ?? "mes-client.sqlite",
  /** ~1–1.5 min feedback timeout agreed in the 2026-12-08 meeting. Override for demos/tests. */
  feedbackTimeoutMs: Number(process.env.FEEDBACK_TIMEOUT_MS ?? 90_000),
  maxResends: Number(process.env.MAX_RESENDS ?? 10),
  retryMs: Number(process.env.OPCUA_RETRY_MS ?? 1000),
  finalizeDelayMs: Number(process.env.FINALIZE_DELAY_MS ?? 200),
  /** Clear→rewrite pulse gap so a re-sent identical payload is a visible value change. */
  payloadClearMs: Number(process.env.PAYLOAD_CLEAR_MS ?? 150),
  /** Reconcile against the vendor-sim backup log. Set RECONCILE=off when the sim
   *  is not running (e.g. live vendor tests) to silence reconcile_failed noise. */
  reconcileEnabled: process.env.RECONCILE !== "off",
};
