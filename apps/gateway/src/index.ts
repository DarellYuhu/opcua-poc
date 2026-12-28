// OPC UA gateway bootstrap: thin node-opcua server + HTTP control plane (Hono).
// The gateway is the shared register board hosted on the MES machine; both the
// MES local client and the vendor integrator (client-only) connect to it.
import "./preload-dns.js";

import { Hono } from "hono";
import { cors } from "hono/cors";
import { GatewayError, LaserGateway } from "./gateway";

const HTTP_PORT = Number(process.env.GATEWAY_PORT ?? 4002);
const OPCUA_PORT = Number(process.env.OPCUA_PORT ?? 4840);
// Comma-separated hostnames/IPs to advertise (defaults to this machine's IPv4s).
const GATEWAY_HOSTNAMES = (process.env.GATEWAY_HOSTNAMES ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const gateway = new LaserGateway({ port: OPCUA_PORT, hostnames: GATEWAY_HOSTNAMES });
await gateway.start();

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
  if (err instanceof GatewayError) return c.json({ error: err.message }, err.status as any);
  return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
}

app.get("/", (c) =>
  c.text(
    `laser-gateway — OPC UA server on opc.tcp://localhost:${OPCUA_PORT} (HTTP control :${HTTP_PORT})`,
  ),
);

app.get("/state", (c) => c.json(gateway.snapshot()));

app.get("/events", (c) => c.json({ events: gateway.recentEvents(100) }));

app.post("/reset", (c) => {
  gateway.reset();
  return c.json({ ok: true, state: gateway.snapshot() });
});

// Chaos: take the whole register board down for N seconds (link outage).
app.post("/down", async (c) => {
  const body = await readJson(c);
  const seconds = body.seconds === undefined ? 3 : Number(body.seconds);
  try {
    const r = await gateway.dropLink(seconds);
    return c.json({ ok: true, downForSeconds: r.seconds });
  } catch (err) {
    return fail(c, err);
  }
});

export { gateway };

Bun.serve({ port: HTTP_PORT, fetch: app.fetch });
console.log(
  `[gateway] OPC UA server on opc.tcp://localhost:${OPCUA_PORT} — HTTP control on :${HTTP_PORT}`,
);
