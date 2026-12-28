// Vendor simulator HTTP control plane (Hono) + OPC UA client bootstrap.
// The OPC UA side stands in for the laser vendor's integrator laptop — a
// client-only integrator connecting to the gateway on the MES machine; this
// HTTP side is the scenario/chaos API used by the MES dashboard and tests.
import "./preload-dns.js";

import { DEFAULT_OPCUA_ENDPOINT } from "@laser/shared";

import { Hono } from "hono";
import { cors } from "hono/cors";
import { SimError, VendorSim, type SimScenario } from "./sim";

const SIM_PORT = Number(process.env.SIM_PORT ?? 4001);
const OPCUA_ENDPOINT = process.env.OPCUA_ENDPOINT ?? DEFAULT_OPCUA_ENDPOINT;
const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:4002";
const DB_PATH = process.env.DB_PATH ?? "vendor-sim.sqlite";

const envScenario: Partial<SimScenario> = {
  markingMs: process.env.MARK_MS ? Number(process.env.MARK_MS) : undefined,
  visionDelayMs: process.env.VISION_MS ? Number(process.env.VISION_MS) : undefined,
  offlineMarkIntervalMs: process.env.OFFLINE_MARK_MS
    ? Number(process.env.OFFLINE_MARK_MS)
    : undefined,
  readyReadDelayMs: process.env.READY_READ_MS ? Number(process.env.READY_READ_MS) : undefined,
};
for (const k of Object.keys(envScenario) as (keyof SimScenario)[]) {
  if (envScenario[k] === undefined) delete envScenario[k];
}

const sim = new VendorSim({
  endpoint: OPCUA_ENDPOINT,
  gatewayUrl: GATEWAY_URL,
  dbPath: DB_PATH,
  scenario: envScenario,
});
await sim.start();

const app = new Hono();
app.use("*", cors());

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<any> {
  try {
    return (await c.req.json()) ?? {};
  } catch {
    return {};
  }
}

function fail(c: any, err: unknown) {
  if (err instanceof SimError) return c.json({ error: err.message }, err.status as any);
  return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
}

app.get("/", (c) =>
  c.text(
    `vendor-sim — OPC UA client → ${OPCUA_ENDPOINT} (gateway ${GATEWAY_URL}; HTTP control :${SIM_PORT})`,
  ),
);

app.get("/state", (c) => c.json(sim.snapshot()));

app.get("/backup-log", (c) => {
  const raw = c.req.query("since");
  const since = raw === undefined ? 0 : Number(raw);
  if (!Number.isFinite(since)) return c.json({ error: "since must be a number" }, 400);
  return c.json({ entries: sim.backup.since(since), maxSeq: sim.backup.maxSeq() });
});

app.get("/events", (c) => c.json({ events: sim.backup.recentEvents(100) }));

app.post("/scenario/vision", async (c) => {
  const body = await readJson(c);
  try {
    sim.setVision(body.result);
    return c.json({ ok: true, scenario: sim.snapshot().scenario });
  } catch (err) {
    return fail(c, err);
  }
});

app.post("/scenario/timing", async (c) => {
  const body = await readJson(c);
  try {
    sim.setTiming(body);
    return c.json({ ok: true, scenario: sim.snapshot().scenario });
  } catch (err) {
    return fail(c, err);
  }
});

app.post("/scenario/swallow-next", (c) => {
  sim.swallowNext();
  return c.json({ ok: true, swallowNextPayload: sim.scenario.swallowNextPayload });
});

app.post("/scenario/drop-link", async (c) => {
  const body = await readJson(c);
  const seconds = body.seconds === undefined ? 3 : Number(body.seconds);
  if (!Number.isFinite(seconds) || seconds < 0) return c.json({ error: "seconds must be >= 0" }, 400);
  try {
    const r = await sim.dropLink(seconds);
    return c.json({ ok: true, downForSeconds: r.seconds });
  } catch (err) {
    return fail(c, err);
  }
});

app.post("/scenario/reset", async (c) => {
  const body = await readJson(c);
  try {
    await sim.reset({ clearBackup: body.clearBackup === true });
    return c.json({ ok: true, state: sim.snapshot() });
  } catch (err) {
    return fail(c, err);
  }
});

// Export sim for tests / tooling.
export { sim };

Bun.serve({ port: SIM_PORT, fetch: app.fetch });
console.log(
  `[sim] OPC UA client → ${OPCUA_ENDPOINT} (gateway ${GATEWAY_URL}) — HTTP control on :${SIM_PORT}`,
);
