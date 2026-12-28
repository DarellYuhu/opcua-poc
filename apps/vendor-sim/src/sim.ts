// Vendor integrator simulator — stand-in for the vendor's VB integrator app.
//
// It is an OPC UA CLIENT (the vendor's requirement is client-only): it connects
// to the gateway on the MES machine, subscribes to the MES-written registers
// and writes the integrator-written ones. It owns the marking / vision timers,
// the local SQLite backup log and the scenario knobs used by the PoC checklist.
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
  INTEGRATOR_WRITTEN,
  MES_WRITTEN,
  NAMESPACE_URI,
  PAYLOAD_TZ,
  REGISTERS,
  defaultFlagValues,
  nodeIdFor,
  replaceTimestamp,
  validatePayload,
  type FlagValues,
  type RegisterKey,
} from "@laser/shared";
import { BackupLog } from "./backup-log";

export interface SimScenario {
  /** vision verdict for the next marking */
  vision: "ok" | "ng";
  /** time from payload acceptance to marking complete */
  markingMs: number;
  /** time from marking complete to the vision verdict (slow-vision scenario) */
  visionDelayMs: number;
  /** drop the next received payload once (timeout/resend scenario) */
  swallowNextPayload: boolean;
  /** interval between offline fallback markings while the link is down */
  offlineMarkIntervalMs: number;
  /** delay before the integrator raises Ready Read after Marking Mode=true */
  readyReadDelayMs: number;
}

export interface SimSnapshot {
  online: boolean;
  switching: boolean;
  endpoint: string;
  flags: FlagValues;
  scenario: SimScenario;
  lastPayload: string | null;
  acceptedPayload: string | null;
  acceptedAt: number | null;
  currentBackupSeq: number | null;
  backupCount: number;
  maxSeq: number;
  events: { id: number; ts: number; type: string; detail: string | null }[];
  startedAt: number;
  lastError: string | null;
}

export class SimError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SimError";
  }
}

const DEFAULT_SCENARIO: SimScenario = {
  vision: "ok",
  markingMs: 800,
  visionDelayMs: 400,
  swallowNextPayload: false,
  offlineMarkIntervalMs: 1000,
  readyReadDelayMs: 120,
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class VendorSim {
  flags: FlagValues = defaultFlagValues();
  scenario: SimScenario;
  online = false;
  switching = false;
  lastPayload: string | null = null;
  acceptedPayload: string | null = null;
  acceptedAt: number | null = null;
  currentBackupSeq: number | null = null;
  lastError: string | null = null;
  readonly backup: BackupLog;

  private running = false;
  private client: OPCUAClient | null = null;
  private session: any = null;
  private subscription: any = null;
  private monitored: any[] = [];
  private nsIndex = 1;
  private wakeUp: (() => void) | null = null;
  /** Serial Number subscription baseline: the initial notification is not a push. */
  private serialBaselinePending = true;
  private serialLastSeen = "";
  private markingTimer: ReturnType<typeof setTimeout> | null = null;
  private visionTimer: ReturnType<typeof setTimeout> | null = null;
  private readyReadTimer: ReturnType<typeof setTimeout> | null = null;
  private offlineTimer: ReturnType<typeof setInterval> | null = null;
  private readonly defaults: SimScenario;
  private readonly startedAt = Date.now();
  private readonly retryMs: number;

  constructor(
    private readonly opts: {
      endpoint: string;
      gatewayUrl: string;
      dbPath: string;
      scenario?: Partial<SimScenario>;
      retryMs?: number;
    },
  ) {
    this.defaults = { ...DEFAULT_SCENARIO, ...opts.scenario };
    this.scenario = { ...this.defaults };
    this.retryMs = opts.retryMs ?? 500;
    this.backup = new BackupLog(opts.dbPath);
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    this.running = true;
    this.backup.addEvent("sim_started", `endpoint=${this.opts.endpoint}`);
    void this.loop();
    // Be forgiving about boot order: give the gateway a moment to come up.
    const deadline = Date.now() + 3000;
    while (!this.online && Date.now() < deadline) await sleep(50);
  }

  async shutdown(): Promise<void> {
    this.running = false;
    this.wakeUp?.();
    this.clearCycleTimers();
    if (this.readyReadTimer) clearTimeout(this.readyReadTimer);
    this.stopOfflineMarking();
    await this.teardown();
    this.backup.close();
  }

  snapshot(): SimSnapshot {
    return {
      online: this.online,
      switching: this.switching,
      endpoint: this.opts.endpoint,
      flags: { ...this.flags },
      scenario: { ...this.scenario },
      lastPayload: this.lastPayload,
      acceptedPayload: this.acceptedPayload,
      acceptedAt: this.acceptedAt,
      currentBackupSeq: this.currentBackupSeq,
      backupCount: this.backup.count(),
      maxSeq: this.backup.maxSeq(),
      events: this.backup.recentEvents(20),
      startedAt: this.startedAt,
      lastError: this.lastError,
    };
  }

  // ------------------------------------------------------------- connect loop

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.connectOnce();
      } catch (err) {
        this.lastError = errMessage(err);
        if (this.online) this.markOffline();
        await this.teardown();
        if (!this.running) break;
        await sleep(this.retryMs);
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

    await client.connect(this.opts.endpoint);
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
    // Watch every MES-written register. Serial Number is the payload carrier:
    // a non-empty change is a payload push, the "" write is the clear pulse
    // that makes an identical re-send visible (no sequence node in the vendor
    // register map). The initial notification after (re)connect is a baseline.
    this.serialBaselinePending = true;
    for (const key of MES_WRITTEN) {
      const item = ClientMonitoredItem.create(
        subscription,
        { nodeId: nodeIdFor(key, this.nsIndex), attributeId: AttributeIds.Value },
        { samplingInterval: 50, discardOldest: true, queueSize: 100 },
      );
      item.on("changed", (dv: any) => {
        const v = dv?.value?.value;
        if (typeof v === "boolean" || typeof v === "string" || typeof v === "number") {
          this.handleMesWrite(key, v);
        }
      });
      this.monitored.push(item);
    }

    this.online = true;
    this.lastError = null;
    this.stopOfflineMarking();
    this.backup.addEvent("link_up", this.opts.endpoint);

    // Machine ready as soon as the link is up; re-publish our integrator-owned
    // flags: after a gateway restart or a link outage the blackboard may be at
    // defaults, and the MES must see our state.
    this.flags.readyToMark = true;
    for (const key of INTEGRATOR_WRITTEN) {
      try {
        await this.writeRemote(key, this.flags[key]);
      } catch (err) {
        this.backup.addEvent("write_error", `${key}: ${errMessage(err)}`);
      }
    }

    await lost;
    this.markOffline();
    await this.teardown();
  }

  private markOffline(): void {
    if (!this.online) return;
    this.online = false;
    if (this.readyReadTimer) {
      clearTimeout(this.readyReadTimer);
      this.readyReadTimer = null;
    }
    this.backup.addEvent("link_down", null);
    // The laser keeps marking offline from the previous task (timestamp from the
    // laser's own clock) — only once there is a previous payload to fall back on.
    if (this.lastPayload) this.startOfflineMarking();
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

  // ------------------------------------------------------------- MES writes

  private handleMesWrite(key: RegisterKey, value: boolean | string | number): void {
    try {
      this.flags[key] = value as never;
      if (key === "markingMode") {
        const v = value === true;
        this.backup.addEvent("mes_write_marking_mode", String(v));
        if (v) this.scheduleReadyRead();
        else this.setFlag("readyRead", false);
      } else if (key === "saveAck") {
        const v = value === true;
        this.backup.addEvent("mes_write_save_ack", String(v));
      } else if (key === "regReset") {
        const v = value === true;
        this.backup.addEvent("mes_write_reg_reset", String(v));
        if (v) this.onRegReset();
      } else if (key === "serialNumber") {
        this.handleSerialNumber(String(value ?? ""));
      }
    } catch (err) {
      this.backup.addEvent("mes_write_error", errMessage(err));
    }
  }

  /**
   * Serial Number is the payload carrier. The initial notification after
   * (re)connect is a baseline, not a push. A "" write is the MES's clear pulse
   * (so an identical re-send is a visible value change) — ignored.
   */
  private handleSerialNumber(value: string): void {
    if (this.serialBaselinePending) {
      this.serialBaselinePending = false;
      this.serialLastSeen = value;
      return;
    }
    if (value === this.serialLastSeen) return;
    this.serialLastSeen = value;
    if (value === "") {
      this.backup.addEvent("mes_write_payload", "(empty)");
      return;
    }
    this.backup.addEvent("mes_write_payload", value);
    this.onPayloadReceived(value);
  }

  /** Update an integrator-written flag locally and push it to the blackboard. */
  private setFlag(key: RegisterKey, value: boolean | string): void {
    this.flags[key] = value;
    if (!this.session) return;
    void this.writeRemote(key, value).catch((err) => {
      this.backup.addEvent("write_error", `${key}: ${errMessage(err)}`);
    });
  }

  private async writeRemote(key: RegisterKey, value: boolean | string | number): Promise<void> {
    const session = this.session;
    if (!session) throw new Error("not connected to gateway");
    const kind = REGISTERS[key].dataType;
    const dataType = kind === "Boolean" ? DataType.Boolean : DataType.String;
    const status = await session.write({
      nodeId: nodeIdFor(key, this.nsIndex),
      attributeId: AttributeIds.Value,
      value: { value: new Variant({ dataType, value }) },
    });
    if (status?.value !== 0) {
      throw new Error(`write ${key} failed: ${status?.name ?? String(status)}`);
    }
  }

  private async readRemote(key: RegisterKey): Promise<boolean | string> {
    const session = this.session;
    if (!session) throw new Error("not connected to gateway");
    const dv = await session.read({
      nodeId: nodeIdFor(key, this.nsIndex),
      attributeId: AttributeIds.Value,
    });
    const v = dv?.value?.value;
    const kind = REGISTERS[key].dataType;
    if (kind === "Boolean") return v === true;
    return v == null ? "" : String(v);
  }

  private scheduleReadyRead(): void {
    if (this.readyReadTimer || this.flags.readyRead || !this.online) return;
    this.readyReadTimer = setTimeout(() => {
      this.readyReadTimer = null;
      if (this.online && this.flags.markingMode === true) {
        this.setFlag("readyRead", true);
        this.backup.addEvent("ready_read", null);
      }
    }, this.scenario.readyReadDelayMs);
  }

  // ------------------------------------------------------------- marking flow

  private onPayloadReceived(payload: string): void {
    const check = validatePayload(payload);
    if (!check.ok) {
      this.backup.addEvent("payload_rejected", check.error);
      return;
    }

    if (this.scenario.swallowNextPayload) {
      this.scenario.swallowNextPayload = false;
      this.backup.addEvent("payload_swallowed", payload);
      return;
    }

    if (this.acceptedPayload === payload) {
      this.backup.addEvent("duplicate_payload_ignored", payload);
      return;
    }

    this.clearCycleTimers();
    this.acceptedPayload = payload;
    this.acceptedAt = Date.now();
    this.lastPayload = payload;
    this.currentBackupSeq = null;

    this.setFlag("markingComp", false);
    this.setFlag("visionOk", false);
    this.setFlag("visionNg", false);
    this.setFlag("readyToMark", false);
    this.setFlag("cycleStart", true);

    this.backup.addEvent("payload_accepted", payload);

    const waitingFor = payload;
    this.markingTimer = setTimeout(() => this.onMarkingComplete(waitingFor), this.scenario.markingMs);
  }

  private onMarkingComplete(payload: string): void {
    this.markingTimer = null;
    if (this.acceptedPayload !== payload) return;

    this.setFlag("markingComp", true);
    this.setFlag("cycleStart", false);
    const seq = this.backup.append({
      payload,
      tsSource: "MES",
      source: "online",
      visionOk: null,
      markingAt: Date.now(),
    });
    this.currentBackupSeq = seq;
    this.backup.addEvent("marking_complete", `seq=${seq}`);

    const waitingFor = payload;
    this.visionTimer = setTimeout(() => this.onVisionResult(waitingFor), this.scenario.visionDelayMs);
  }

  private onVisionResult(payload: string): void {
    this.visionTimer = null;
    if (this.acceptedPayload !== payload) return;

    const ok = this.scenario.vision === "ok";
    // Vendor register map: Vision OK / Vision NG are a pair; both false = pending.
    this.setFlag("visionOk", ok);
    this.setFlag("visionNg", !ok);
    if (this.currentBackupSeq !== null) this.backup.setVision(this.currentBackupSeq, ok);
    this.backup.addEvent("vision_result", ok ? "OK" : "NG");
  }

  /** MES pulsed Reg Reset=true → integrator clears its own flags and waits for the next cycle. */
  private onRegReset(): void {
    this.clearCycleTimers();
    this.acceptedPayload = null;
    this.acceptedAt = null;
    this.currentBackupSeq = null;
    this.setFlag("readyRead", false);
    this.setFlag("markingComp", false);
    this.setFlag("visionOk", false);
    this.setFlag("visionNg", false);
    this.setFlag("cycleStart", false);
    this.setFlag("readyToMark", true);
    this.backup.addEvent("cycle_reset", "after Reg Reset");
  }

  private clearCycleTimers(): void {
    if (this.markingTimer) {
      clearTimeout(this.markingTimer);
      this.markingTimer = null;
    }
    if (this.visionTimer) {
      clearTimeout(this.visionTimer);
      this.visionTimer = null;
    }
  }

  // --------------------------------------------------------- offline fallback

  private startOfflineMarking(): void {
    if (this.offlineTimer) return;
    this.offlineTimer = setInterval(
      () => this.recordOfflineMarking(),
      Math.max(50, this.scenario.offlineMarkIntervalMs),
    );
  }

  private stopOfflineMarking(): void {
    if (this.offlineTimer) {
      clearInterval(this.offlineTimer);
      this.offlineTimer = null;
    }
  }

  private recordOfflineMarking(): void {
    if (!this.lastPayload) {
      this.backup.addEvent("offline_marking_skipped", "no previous payload");
      return;
    }
    const payload = replaceTimestamp(this.lastPayload, new Date(), { timeZone: PAYLOAD_TZ });
    const seq = this.backup.append({
      payload,
      tsSource: "LASER",
      source: "offline",
      visionOk: true,
      markingAt: Date.now(),
    });
    this.backup.addEvent("offline_marking", `seq=${seq} payload=${payload}`);
  }

  // ------------------------------------------------------------- scenarios

  /** Drop the gateway link for N seconds; offline markings use the previous payload + laser clock. */
  async dropLink(seconds = 3): Promise<{ seconds: number }> {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new SimError(400, "seconds must be >= 0");
    }
    if (this.switching || !this.online) {
      throw new SimError(409, "link is already down or switching");
    }
    this.switching = true;
    try {
      this.backup.addEvent("link_down_requested", `seconds=${seconds}`);
      const res = await fetch(`${this.opts.gatewayUrl}/down`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seconds }),
        signal: AbortSignal.timeout(2000),
      });
      const body = (await res.json().catch(() => ({}))) as any;
      if (res.status >= 400) {
        throw new SimError(res.status, body?.error ?? `gateway returned ${res.status}`);
      }
      return { seconds: Number(body?.downForSeconds ?? seconds) };
    } catch (err) {
      if (err instanceof SimError) throw err;
      throw new SimError(502, `gateway unreachable: ${errMessage(err)}`);
    } finally {
      this.switching = false;
    }
  }

  setVision(result: unknown): void {
    if (result !== "ok" && result !== "ng") {
      throw new SimError(400, "result must be 'ok' | 'ng'");
    }
    this.scenario.vision = result;
    this.backup.addEvent("scenario_vision", result);
  }

  setTiming(partial: {
    markingMs?: number;
    visionDelayMs?: number;
    offlineMarkIntervalMs?: number;
    readyReadDelayMs?: number;
  }): void {
    const keys = ["markingMs", "visionDelayMs", "offlineMarkIntervalMs", "readyReadDelayMs"] as const;
    for (const k of keys) {
      const v = partial[k];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw new SimError(400, `${k} must be a non-negative number`);
      }
      this.scenario[k] = v;
    }
    this.backup.addEvent("scenario_timing", JSON.stringify(partial));
  }

  swallowNext(): void {
    this.scenario.swallowNextPayload = true;
    this.backup.addEvent("scenario_swallow_next", null);
  }

  async reset(options: { clearBackup?: boolean } = {}): Promise<void> {
    this.clearCycleTimers();
    if (this.readyReadTimer) {
      clearTimeout(this.readyReadTimer);
      this.readyReadTimer = null;
    }
    this.acceptedPayload = null;
    this.acceptedAt = null;
    this.currentBackupSeq = null;
    this.lastPayload = null;
    this.scenario = { ...this.defaults };
    this.flags = defaultFlagValues();
    this.flags.readyToMark = true;

    // Push the cleared integrator-owned flags to the blackboard.
    if (this.session) {
      for (const key of INTEGRATOR_WRITTEN) {
        try {
          await this.writeRemote(key, this.flags[key]);
        } catch {
          /* ignore */
        }
      }
    }
    if (options.clearBackup) this.backup.clear();
    this.backup.addEvent("sim_reset", options.clearBackup ? "clearBackup" : null);
  }
}
