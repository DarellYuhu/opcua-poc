// LaserGateway — the thin OPC UA server ("shared blackboard") hosted on the MES
// machine. Architecture (corrected 2026-12-28, see docs/plans):
//
//   gateway (this)                = OPC UA server on the MES machine — just the register board
//   apps/mes-client               = local OPC UA client (NestJS MES core)
//   apps/vendor-sim / the real    = remote OPC UA client (vendor is client-only
//   vendor integrator               by their own requirement)
//
// The gateway owns no business logic: every register is a get/set variable.
// Whoever writes it changes the board, and the other side sees the change via
// its subscription. Reset semantics are driven by the MES client (the
// integrator clears its own flags when it sees DataSavedAck=true).
import * as os from "node:os";
import {
  DataType,
  MessageSecurityMode,
  OPCUAServer,
  SecurityPolicy,
  StatusCodes,
  Variant,
} from "node-opcua";
import {
  ALL_REGISTER_KEYS,
  NAMESPACE_PAD_URI,
  NAMESPACE_URI,
  OBJECT_FOLDER,
  REGISTERS,
  VENDOR_NAMESPACE_INDEX,
  defaultFlagValues,
  nodeIdFor,
  type FlagValues,
  type RegisterKey,
} from "@laser/shared";

export interface GatewayEvent {
  id: number;
  ts: number;
  type: string;
  detail: string | null;
}

export interface GatewaySnapshot {
  online: boolean;
  flags: FlagValues;
  writes: number;
  events: GatewayEvent[];
  startedAt: number;
  downUntil: number | null;
  hostnames: string[];
}

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

const MAX_EVENTS = 200;

function dataTypeFor(key: RegisterKey): DataType {
  return REGISTERS[key].dataType === "Boolean" ? DataType.Boolean : DataType.String;
}

export class LaserGateway {
  private flags: FlagValues = defaultFlagValues();
  private server: OPCUAServer | null = null;
  private nsIndex = 1;
  private online = false;
  private switching = false;
  private writes = 0;
  private events: GatewayEvent[] = [];
  private eventSeq = 0;
  private downUntil: number | null = null;
  private upTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly startedAt = Date.now();

  constructor(
    private readonly opts: {
      port: number;
      /** Extra hostnames/IPs the OPC UA server advertises (endpoint URLs + cert SAN). */
      hostnames?: string[];
    },
  ) {}

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    await this.startServer();
    this.online = true;
    this.addEvent("gateway_started", `port=${this.opts.port} hostnames=${this.hostnames().join(",") || "-"}`);
  }

  async shutdown(): Promise<void> {
    if (this.upTimer) {
      clearTimeout(this.upTimer);
      this.upTimer = null;
    }
    await this.stopServer();
    this.addEvent("gateway_stopped", null);
  }

  snapshot(): GatewaySnapshot {
    return {
      online: this.online,
      flags: { ...this.flags },
      writes: this.writes,
      events: this.recentEvents(30),
      startedAt: this.startedAt,
      downUntil: this.downUntil,
      hostnames: this.hostnames(),
    };
  }

  recentEvents(limit = 50): GatewayEvent[] {
    return this.events.slice(0, limit);
  }

  // ------------------------------------------------------------ address space

  /**
   * Hostnames/IPs the server advertises: GATEWAY_HOSTNAMES env (comma list)
   * or every non-internal IPv4 of this machine. Without this the server only
   * advertises opc.tcp://<os-hostname>:4840, so a client connecting by IP
   * (e.g. opc.tcp://192.168.1.88:4840) triggers NODE-OPCUA-W27 and
   * "Cannot find suitable endpoints" — and a strict client may reject us.
   */
  private hostnames(): string[] {
    if (this.opts.hostnames && this.opts.hostnames.length > 0) return this.opts.hostnames;
    const out: string[] = [];
    for (const ifaces of Object.values(os.networkInterfaces())) {
      for (const iface of ifaces ?? []) {
        if (!iface.internal && iface.family === "IPv4") out.push(iface.address);
      }
    }
    return out;
  }

  private async startServer(): Promise<void> {
    const server = new OPCUAServer({
      port: this.opts.port,
      resourcePath: "",
      securityModes: [MessageSecurityMode.None],
      securityPolicies: [SecurityPolicy.None],
      alternateHostname: this.hostnames(),
    });
    await server.initialize();
    this.instrumentServer(server);

    // The self-signed certificate is cached in ~/.config/node-opcua-default-nodejs
    // and keeps the IP addresses of the day it was first created. If a
    // hostname/IP we now advertise is missing from its SAN, strict clients
    // (Bad_CertificateHostNameInvalid) reject the connection — regenerate it.
    try {
      const missing = (server as any).checkCertificateSAN?.() as string[] | undefined;
      if (missing && missing.length > 0) {
        await (server as any).regenerateSelfSignedCertificate();
        this.addEvent("cert_regenerated", `missing SAN entries: ${missing.join(",")}`);
      }
    } catch (err) {
      this.addEvent(
        "cert_regen_failed",
        err instanceof Error ? err.message : String(err),
      );
    }

    const addressSpace = server.engine.addressSpace!;
    // The vendor's node list addresses every node as ns=3;i=1001…1014. A fresh
    // node-opcua address space has ns=0 (OPC UA) and ns=1 (server URI), so we
    // pad with a filler namespace to make our namespace land on index 3 — the
    // vendor's client config then works against this gateway unchanged.
    while (addressSpace.getNamespaceArray().length < VENDOR_NAMESPACE_INDEX) {
      addressSpace.registerNamespace(NAMESPACE_PAD_URI);
    }
    const ns = addressSpace.registerNamespace(NAMESPACE_URI);
    this.nsIndex = ns.index;

    const folder = ns.addFolder(addressSpace.rootFolder.objects as any, {
      browseName: OBJECT_FOLDER,
    });

    for (const key of ALL_REGISTER_KEYS) {
      const def = REGISTERS[key];
      const dataType = dataTypeFor(key);
      ns.addVariable({
        componentOf: folder,
        browseName: def.browseName,
        nodeId: nodeIdFor(key, ns.index),
        dataType: def.dataType,
        minimumSamplingInterval: 50,
        // Every register is readable and writable: this is a shared blackboard.
        // The client-side ownership table says who *should* write what; the
        // gateway deliberately does not enforce it (it is a dumb board).
        value: {
          get: () => new Variant({ dataType, value: this.flags[key] }),
          set: (variant: Variant) => this.handleWrite(key, variant),
        },
      } as any);
    }

    await server.start();
    this.server = server;
  }

  /**
   * Diagnostics for vendor test sessions: who connected (peer IP, session
   * name, application URI), and every WRITE ATTEMPT — including the ones the
   * engine rejects (unknown node, wrong type, read-only) which never reach
   * the register setter and were previously invisible.
   */
  private instrumentServer(server: OPCUAServer): void {
    server.on("session_activated", (session: any) => {
      const ch = session?.channel;
      this.addEvent(
        "session_activated",
        `peer=${ch?.remoteAddress ?? "?"}:${ch?.remotePort ?? "?"} ` +
          `name=${JSON.stringify(session?.sessionName ?? "?")} ` +
          `app=${session?.clientDescription?.applicationUri ?? "?"}`,
      );
    });
    server.on("session_closed", (session: any) => {
      const ch = session?.channel;
      this.addEvent(
        "session_closed",
        `peer=${ch?.remoteAddress ?? "?"} name=${JSON.stringify(session?.sessionName ?? "?")}`,
      );
    });

    // Wrap the engine's write so rejected attempts are logged. The register
    // setter below only sees writes that resolve to a known node, so errors
    // like BadNodeIdUnknown / BadAttributeIdInvalid would otherwise be silent.
    const engine = server.engine as any;
    const originalWrite = engine.write.bind(engine);
    engine.write = async (context: unknown, nodesToWrite: any[]) => {
      const results: any[] = await originalWrite(context, nodesToWrite);
      for (let i = 0; i < nodesToWrite.length; i++) {
        const res = results[i];
        if (res && res.value !== 0) {
          const n = nodesToWrite[i];
          this.addEvent(
            "write_rejected",
            `node=${n.nodeId?.toString() ?? "?"} attr=${n.attributeId} status=${res.name ?? String(res)}`,
          );
        }
      }
      return results;
    };
  }

  private async stopServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.online = false;
    try {
      await server?.shutdown(0);
    } catch {
      /* ignore */
    }
  }

  private handleWrite(key: RegisterKey, variant: Variant) {
    try {
      const kind = REGISTERS[key].dataType;
      if (kind === "Boolean") {
        if (typeof variant.value !== "boolean") {
          this.addEvent(
            "write_rejected",
            `node=${nodeIdFor(key, this.nsIndex)} status=BadTypeMismatch value=${JSON.stringify(variant.value)}`,
          );
          return StatusCodes.BadTypeMismatch;
        }
        this.flags[key] = variant.value;
      } else {
        if (variant.value === null || variant.value === undefined) this.flags[key] = "";
        else if (typeof variant.value !== "string") {
          this.addEvent(
            "write_rejected",
            `node=${nodeIdFor(key, this.nsIndex)} status=BadTypeMismatch value=${JSON.stringify(variant.value)}`,
          );
          return StatusCodes.BadTypeMismatch;
        }
        else this.flags[key] = variant.value;
      }
      this.writes++;
      this.addEvent("write", `${key}=${JSON.stringify(this.flags[key])}`);
      return StatusCodes.Good;
    } catch (err) {
      this.addEvent("write_error", `${key}: ${err instanceof Error ? err.message : String(err)}`);
      return StatusCodes.BadInternalError;
    }
  }

  // ------------------------------------------------------------------ controls

  /** Take the whole OPC UA board down for N seconds (network/link outage scenario). */
  async dropLink(seconds: number): Promise<{ seconds: number }> {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new GatewayError(400, "seconds must be >= 0");
    }
    if (this.switching || !this.online) {
      throw new GatewayError(409, "gateway is already down or switching");
    }
    this.switching = true;
    this.downUntil = Date.now() + seconds * 1000;
    this.addEvent("link_down", `seconds=${seconds}`);
    await this.stopServer();
    this.upTimer = setTimeout(() => {
      this.upTimer = null;
      void this.bringLinkBack();
    }, seconds * 1000);
    return { seconds };
  }

  private async bringLinkBack(): Promise<void> {
    try {
      await this.startServer();
      this.online = true;
      this.switching = false;
      this.downUntil = null;
      this.addEvent("link_up", null);
    } catch (err) {
      this.addEvent("link_up_failed", err instanceof Error ? err.message : String(err));
      this.upTimer = setTimeout(() => {
        this.upTimer = null;
        void this.bringLinkBack();
      }, 1000);
    }
  }

  /** Reset every register to its default value (clears a stuck cycle). */
  reset(): void {
    this.flags = defaultFlagValues();
    this.writes = 0;
    this.addEvent("gateway_reset", null);
  }

  private addEvent(type: string, detail: string | null): void {
    this.events.unshift({ id: ++this.eventSeq, ts: Date.now(), type, detail });
    if (this.events.length > MAX_EVENTS) this.events.length = MAX_EVENTS;
  }
}
