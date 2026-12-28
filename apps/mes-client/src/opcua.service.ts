// OPC UA client for the laser gateway (gateway = server on the MES machine;
// MES app = local client; vendor integrator = remote client, client-only).
// Owns an explicit connect → subscribe → wait-for-loss → reconnect loop so the
// PoC behaves deterministically when the integrator link is dropped.
import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import {
  AttributeIds,
  ClientMonitoredItem,
  DataType,
  MessageSecurityMode,
  OPCUAClient,
  SecurityPolicy,
  Variant,
} from "node-opcua";
import {
  ALL_REGISTER_KEYS,
  INTEGRATOR_WRITTEN,
  NAMESPACE_URI,
  REGISTERS,
  installDnsGuard,
  nodeIdFor,
  type FlagValues,
  type RegisterKey,
} from "@laser/shared";
import { config } from "./config.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface OpcUaStatus {
  connected: boolean;
  endpoint: string;
  namespaceIndex: number | null;
  lastConnectedAt: number | null;
  connectedSince: number | null;
  lastError: string | null;
}

type ConnectionListener = (connected: boolean) => void;
type FlagListener = (key: RegisterKey, value: boolean | string | number) => void;
type SnapshotListener = (flags: FlagValues) => void;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

@Injectable()
export class OpcUaService implements OnModuleInit, OnModuleDestroy {
  private running = false;
  private client: OPCUAClient | null = null;
  private session: any = null;
  private subscription: any = null;
  private monitored: any[] = [];
  private nsIndex = 1;
  private connected = false;
  private lastConnectedAt: number | null = null;
  private connectedSince: number | null = null;
  private lastError: string | null = null;
  private wakeUp: (() => void) | null = null;

  private connectionListeners: ConnectionListener[] = [];
  private flagListeners: FlagListener[] = [];
  private snapshotListeners: SnapshotListener[] = [];

  onModuleInit(): void {
    installDnsGuard();
    this.running = true;
    void this.loop();
  }

  onModuleDestroy(): void {
    this.running = false;
    this.wakeUp?.();
    void this.teardown();
  }

  isConnected(): boolean {
    return this.connected;
  }

  getStatus(): OpcUaStatus {
    return {
      connected: this.connected,
      endpoint: config.opcuaEndpoint,
      namespaceIndex: this.connected ? this.nsIndex : null,
      lastConnectedAt: this.lastConnectedAt,
      connectedSince: this.connectedSince,
      lastError: this.lastError,
    };
  }

  onConnection(l: ConnectionListener): void {
    this.connectionListeners.push(l);
  }

  onFlag(l: FlagListener): void {
    this.flagListeners.push(l);
  }

  onSnapshot(l: SnapshotListener): void {
    this.snapshotListeners.push(l);
  }

  // ------------------------------------------------------------- connect loop

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.connectOnce();
      } catch (err) {
        this.lastError = errMessage(err);
        if (this.connected) this.markDisconnected();
        await this.teardown();
        if (!this.running) break;
        await sleep(config.retryMs);
      }
    }
  }

  private async connectOnce(): Promise<void> {
    const client = OPCUAClient.create({
      endpointMustExist: false,
      securityMode: MessageSecurityMode.None,
      securityPolicy: SecurityPolicy.None,
      connectionStrategy: { maxRetry: 0, initialDelay: 50 },
    });
    this.client = client;

    const lost = new Promise<void>((resolve) => {
      this.wakeUp = resolve;
    });
    client.on("connection_lost", () => this.wakeUp?.());
    client.on("close", () => this.wakeUp?.());

    await client.connect(config.opcuaEndpoint);
    const session = await client.createSession();
    this.session = session;
    session.on("session_closed", () => this.wakeUp?.());

    const namespaces: string[] = await session.readNamespaceArray();
    const idx = namespaces.indexOf(NAMESPACE_URI);
    this.nsIndex = idx >= 0 ? idx : 1;

    const subscription = await session.createSubscription2({
      requestedPublishingInterval: 100,
      requestedLifetimeCount: 100,
      requestedMaxKeepAliveCount: 10,
      maxNotificationsPerPublish: 1000,
      publishingEnabled: true,
      priority: 10,
    });
    this.subscription = subscription;

    this.monitored = [];
    for (const key of INTEGRATOR_WRITTEN) {
      const item = ClientMonitoredItem.create(
        subscription,
        { nodeId: nodeIdFor(key, this.nsIndex), attributeId: AttributeIds.Value },
        { samplingInterval: 50, discardOldest: true, queueSize: 100 },
      );
      item.on("changed", (dv: any) => {
        const v = dv?.value?.value;
        if (typeof v === "boolean" || typeof v === "string" || typeof v === "number") {
          this.emitFlag(key, v);
        }
      });
      this.monitored.push(item);
    }

    this.connected = true;
    this.connectedSince = Date.now();
    this.lastConnectedAt = this.connectedSince;
    this.lastError = null;
    for (const l of this.connectionListeners) {
      try {
        l(true);
      } catch {
        /* ignore */
      }
    }

    // Initial snapshot: drives handshake resume / reconciliation after a reconnect.
    try {
      const snapshot = await this.readAllFlags();
      for (const l of this.snapshotListeners) {
        try {
          l(snapshot);
        } catch {
          /* ignore */
        }
      }
      for (const key of ALL_REGISTER_KEYS) this.emitFlag(key, snapshot[key]);
    } catch (err) {
      this.lastError = errMessage(err);
    }

    await lost;
    this.markDisconnected();
    await this.teardown();
  }

  private markDisconnected(): void {
    if (!this.connected) return;
    this.connected = false;
    this.connectedSince = null;
    for (const l of this.connectionListeners) {
      try {
        l(false);
      } catch {
        /* ignore */
      }
    }
  }

  private async teardown(): Promise<void> {
    const sub = this.subscription;
    this.subscription = null;
    const sess = this.session;
    this.session = null;
    const cli = this.client;
    this.client = null;
    this.monitored = [];
    await this.withTimeout(sub?.terminate?.());
    await this.withTimeout(sess?.close?.());
    await this.withTimeout(cli?.disconnect?.());
    this.wakeUp = null;
  }

  private async withTimeout(p: unknown, ms = 1000): Promise<void> {
    if (!p || typeof (p as Promise<unknown>).then !== "function") return;
    await Promise.race([(p as Promise<unknown>).catch(() => undefined), sleep(ms)]);
  }

  private emitFlag(key: RegisterKey, value: boolean | string | number): void {
    for (const l of this.flagListeners) {
      try {
        l(key, value);
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------------- reads

  private assertConnected(): void {
    if (!this.connected || !this.session) throw new Error("OPC UA is not connected");
  }

  async readKey(key: RegisterKey): Promise<boolean | string | number> {
    this.assertConnected();
    const dv = await this.session.read({
      nodeId: nodeIdFor(key, this.nsIndex),
      attributeId: AttributeIds.Value,
    });
    const v = dv?.value?.value;
    const kind = REGISTERS[key].dataType;
    if (kind === "Boolean") return v === true;
    return v == null ? "" : String(v);
  }

  async readAllFlags(): Promise<FlagValues> {
    const out: Record<string, boolean | string | number> = {};
    for (const key of ALL_REGISTER_KEYS) {
      out[key] = await this.readKey(key);
    }
    return out as FlagValues;
  }

  // ------------------------------------------------------------------ writes

  private async writeValue(
    key: RegisterKey,
    dataType: "Boolean" | "String",
    value: boolean | string,
  ): Promise<void> {
    this.assertConnected();
    const dt = dataType === "Boolean" ? DataType.Boolean : DataType.String;
    const variant = new Variant({ dataType: dt, value });
    const status = await this.session.write({
      nodeId: nodeIdFor(key, this.nsIndex),
      attributeId: AttributeIds.Value,
      value: { value: variant },
    });
    if (status?.value !== 0) {
      throw new Error(`write ${key} failed: ${status?.name ?? String(status)}`);
    }
  }

  async writeBoolean(key: RegisterKey, value: boolean): Promise<void> {
    await this.writeValue(key, "Boolean", value);
  }

  async writeString(key: RegisterKey, value: string): Promise<void> {
    await this.writeValue(key, "String", value);
  }
}
