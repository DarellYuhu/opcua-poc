// Cycle orchestration: the 6-flag handshake as an explicit state machine,
// backed by a SQLite outbox so a resend / client restart / reconnect resumes
// the same cycle instead of losing it.
import { ConflictException, HttpException, HttpStatus, Injectable, OnModuleInit } from "@nestjs/common";
import {
  PayloadValidationError,
  buildPayload,
  nextHandshakeState,
  parsePayload,
  visionEvent,
  type FlagValues,
  type HandshakeState,
  type PayloadFields,
  type RegisterKey,
} from "@laser/shared";
import { config } from "./config.js";
import { DbService, type OutboxRow } from "./db.service.js";
import { EventsService } from "./events.service.js";
import { OpcUaService } from "./opcua.service.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface HandshakeView {
  state: HandshakeState;
  cycleId: string | null;
  pendingVision: boolean | null;
  finalizing: boolean;
}

@Injectable()
export class HandshakeService implements OnModuleInit {
  private state: HandshakeState = "IDLE";
  private currentCycleId: string | null = null;
  private pendingVision: boolean | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private finalizing = false;

  constructor(
    private db: DbService,
    private opcua: OpcUaService,
    private events: EventsService,
  ) {}

  onModuleInit(): void {
    this.opcua.onConnection((connected) => {
      if (!connected) {
        this.clearTimer();
        this.finalizing = false;
        this.events.emit("opcua_disconnected", { cycleId: this.currentCycleId });
      }
    });
    this.opcua.onSnapshot((flags) => {
      void this.handleSnapshot(flags);
    });
    this.opcua.onFlag((key, value) => {
      void this.handleFlag(key, value);
    });
  }

  getState(): HandshakeView {
    return {
      state: this.state,
      cycleId: this.currentCycleId,
      pendingVision: this.pendingVision,
      finalizing: this.finalizing,
    };
  }

  // ------------------------------------------------------------------- public

  async startCycle(input: {
    partNumber?: string | number;
    machineCode?: string | number;
    dieNumber?: string | number;
    cavity?: string | number;
  }): Promise<{ cycleId: string; payload: string; fields: PayloadFields }> {
    if (!this.opcua.isConnected()) {
      throw new ConflictException({ error: "OPC UA is not connected" });
    }
    if (this.state !== "IDLE" || this.db.activeCycle()) {
      throw new ConflictException({ error: `cycle already in progress (state=${this.state})` });
    }

    let payload: string;
    let fields: PayloadFields;
    try {
      payload = buildPayload({
        partNumber: input.partNumber ?? "20010100",
        machineCode: input.machineCode ?? "01",
        dieNumber: input.dieNumber ?? "02",
        cavity: input.cavity ?? "03",
        now: new Date(),
      });
      fields = parsePayload(payload);
    } catch (err) {
      if (err instanceof PayloadValidationError) {
        throw new HttpException({ error: err.message }, HttpStatus.BAD_REQUEST);
      }
      throw err;
    }

    const cycleId = `cyc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.db.createCycle(cycleId, payload, fields);
    this.currentCycleId = cycleId;
    this.pendingVision = null;
    this.events.emit("cycle_created", { cycleId, detail: payload });

    const cycle = this.db.getCycle(cycleId)!;
    await this.arm(cycle);
    this.startTimer();
    return { cycleId, payload, fields };
  }

  // ----------------------------------------------------------- connection resume

  private async handleSnapshot(flags: FlagValues): Promise<void> {
    const cycle = this.db.activeCycle();
    if (!cycle) {
      this.state = "IDLE";
      this.currentCycleId = null;
      return;
    }
    this.currentCycleId = cycle.cycle_id;
    this.events.emit("resume", {
      cycleId: cycle.cycle_id,
      detail: `status=${cycle.status} mc=${flags.markingComp} vo=${flags.visionOk} vn=${flags.visionNg} rr=${flags.readyRead}`,
    });

    if (flags.markingComp === true) {
      // Marking already happened on the integrator side while we were away.
      this.db.markMarked(cycle.cycle_id);
      this.db.saveRecordForCycle(cycle.cycle_id);
      this.state = "MARKED";
      if (cycle.vision_ok !== null) this.pendingVision = cycle.vision_ok === 1;

      if (flags.visionOk === true || flags.visionNg === true) {
        const ok = flags.visionOk === true;
        this.applyVision(ok, cycle.cycle_id);
        this.state = nextHandshakeState(this.state, visionEvent(ok)) ?? "RESULT";
        await this.sendSavedAckAndFinalize(cycle);
        return;
      }
      this.startTimer();
      return;
    }

    // Cycle not marked yet: (re)arm and (re)send the payload.
    this.state = "IDLE";
    if (cycle.vision_ok !== null) this.pendingVision = cycle.vision_ok === 1;
    await this.arm(cycle);
    // The ReadyRead flag handler may already have progressed the cycle while
    // arm() was awaiting its write (initial subscription notification on
    // reconnect). Only take over if we are still ARMED.
    const stateAfterArm = this.getState().state;
    if (stateAfterArm !== "ARMED") return;
    if (flags.readyRead === true) {
      this.state = nextHandshakeState(this.state, "SERVER_READY") ?? "READY";
      await this.sendPayload(cycle);
    } else {
      this.startTimer();
    }
  }

  // ----------------------------------------------------------------- flag events

  private async handleFlag(key: RegisterKey, value: boolean | string | number): Promise<void> {
    if (key === "readyRead" && value === true) {
      if (this.state !== "ARMED") return;
      const cycle = this.db.activeCycle();
      if (!cycle) return;
      this.state = nextHandshakeState(this.state, "SERVER_READY") ?? "READY";
      await this.sendPayload(cycle);
      return;
    }

    if (key === "cycleStart" && value === true) {
      // The robot starts the cycle (2026-12-08 meeting) — informational only.
      const cycle = this.db.activeCycle();
      if (cycle) this.events.emit("cycle_started", { cycleId: cycle.cycle_id });
      return;
    }

    if (key === "readyToMark" && value === true) {
      const cycle = this.db.activeCycle();
      if (cycle) this.events.emit("ready_to_mark", { cycleId: cycle.cycle_id });
      return;
    }

    if (key === "markingComp" && value === true) {
      if (this.state !== "SENT") return;
      await this.onMarkingComplete();
      return;
    }

    if ((key === "visionOk" || key === "visionNg") && value === true) {
      if (this.state !== "MARKED" && this.state !== "SENT") return;
      await this.onVision(key === "visionOk");
    }
  }

  // ------------------------------------------------------------------ flow steps

  private async arm(cycle: OutboxRow): Promise<void> {
    this.state = nextHandshakeState(this.state, "START_CYCLE") ?? "ARMED";
    this.currentCycleId = cycle.cycle_id;
    try {
      await this.opcua.writeBoolean("markingMode", true);
      this.events.emit("marking_mode_set", { cycleId: cycle.cycle_id });
    } catch (err) {
      this.noteError(cycle.cycle_id, err);
    }
  }

  private async sendPayload(cycle: OutboxRow): Promise<void> {
    // Re-entry guard: snapshot resume and the ServerReady flag can race on
    // reconnect; only one payload push per transition out of READY.
    if (this.state === "SENT" || this.state === "MARKED" || this.finalizing) return;
    const next = nextHandshakeState(this.state, "PAYLOAD_SENT");
    this.state = next ?? "SENT";
    this.currentCycleId = cycle.cycle_id;
    try {
      await this.pushPayload(cycle);
      this.db.markSent(cycle.cycle_id);
      this.events.emit("payload_sent", {
        cycleId: cycle.cycle_id,
        detail: `attempt=${cycle.attempts + 1} ${cycle.payload}`,
      });
    } catch (err) {
      this.noteError(cycle.cycle_id, err);
    }
    this.startTimer();
  }

  /**
   * Write the payload string. The vendor's register map has no sequence node,
   * and OPC UA subscriptions only fire on value change — so a re-sent identical
   * payload is made visible by clearing the node, letting a sampling interval
   * pass, and writing it again (verified: a clear + rewrite with a delay
   * produces two notifications; without the delay they are coalesced).
   */
  private async pushPayload(cycle: OutboxRow): Promise<void> {
    await this.opcua.writeString("partName", cycle.part_no);
    await this.opcua.writeString("serialNumber", "");
    await sleep(config.payloadClearMs);
    await this.opcua.writeString("serialNumber", cycle.payload);
  }

  private async onMarkingComplete(): Promise<void> {
    const cycle = this.db.activeCycle();
    if (!cycle) return;
    this.state = nextHandshakeState(this.state, "MARKING_COMPLETE") ?? "MARKED";
    this.db.markMarked(cycle.cycle_id);
    // Meeting: marking-complete is the MES's trigger to save the record.
    this.db.saveRecordForCycle(cycle.cycle_id);
    this.events.emit("marking_complete", { cycleId: cycle.cycle_id });

    if (this.pendingVision !== null) {
      const ok = this.pendingVision;
      this.applyVision(ok, cycle.cycle_id);
      this.state = nextHandshakeState(this.state, visionEvent(ok)) ?? "RESULT";
      await this.sendSavedAckAndFinalize(cycle);
      return;
    }
    this.startTimer();
  }

  private async onVision(ok: boolean): Promise<void> {
    const cycle = this.db.activeCycle();
    if (!cycle) return;
    this.applyVision(ok, cycle.cycle_id);

    if (this.state === "SENT") {
      // Verdict arrived before marking-complete (out of order) — keep it pending.
      this.events.emit("vision_early", { cycleId: cycle.cycle_id, detail: ok ? "OK" : "NG" });
      this.startTimer();
      return;
    }
    this.state = nextHandshakeState(this.state, visionEvent(ok)) ?? "RESULT";
    await this.sendSavedAckAndFinalize(cycle);
  }

  private applyVision(ok: boolean, cycleId: string): void {
    this.pendingVision = ok;
    this.db.markVision(cycleId, ok);
    this.db.updateRecordVision(cycleId, ok);
    this.events.emit("vision_result", { cycleId, detail: ok ? "OK" : "NG" });
  }

  private async sendSavedAckAndFinalize(cycle: OutboxRow): Promise<void> {
    if (this.finalizing) return;
    this.finalizing = true;
    this.clearTimer();
    const cycleId = cycle.cycle_id;
    try {
      await this.opcua.writeBoolean("saveAck", true);
      this.db.markSavedAck(cycleId);
      this.state = nextHandshakeState(this.state, "SAVED_ACK_SENT") ?? this.state;
      this.events.emit("saved_ack_sent", { cycleId });

      // Give the integrator a beat to see the ACK, then pulse Reg Reset so the
      // integrator clears its own flags, and reset the MES-written registers.
      await sleep(config.finalizeDelayMs);
      await this.opcua.writeBoolean("regReset", true);
      this.events.emit("reg_reset_sent", { cycleId });
      await sleep(config.finalizeDelayMs);
      await this.opcua.writeBoolean("regReset", false);
      await this.opcua.writeString("serialNumber", "");
      await this.opcua.writeString("partName", "");
      await this.opcua.writeBoolean("markingMode", false);
      await this.opcua.writeBoolean("saveAck", false);

      this.db.finishCycle(cycleId);
      this.state = nextHandshakeState(this.state, "RESET_DONE") ?? "IDLE";
      this.currentCycleId = null;
      this.pendingVision = null;
      this.events.emit("cycle_done", { cycleId });
    } catch (err) {
      this.noteError(cycleId, err);
    } finally {
      this.finalizing = false;
    }
  }

  // -------------------------------------------------------------------- timers

  private startTimer(): void {
    this.clearTimer();
    if (!this.opcua.isConnected()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.onTimeout();
    }, config.feedbackTimeoutMs);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async onTimeout(): Promise<void> {
    const cycle = this.db.activeCycle();
    if (!cycle || !this.opcua.isConnected()) return;
    const cycleId = cycle.cycle_id;

    if (this.state === "ARMED") {
      this.events.emit("arm_retry", { cycleId });
      try {
        await this.opcua.writeBoolean("markingMode", true);
      } catch (err) {
        this.noteError(cycleId, err);
        return;
      }
      this.startTimer();
      return;
    }

    if (this.state === "SENT" || this.state === "MARKED") {
      if (cycle.attempts >= config.maxResends) {
        this.db.setLastError(cycleId, `no feedback after ${cycle.attempts} attempts`);
        this.events.emit("resend_limit", { cycleId, detail: `attempts=${cycle.attempts}` });
        this.startTimer();
        return;
      }
      this.db.bumpAttempts(cycleId);
      this.events.emit("resend", { cycleId, detail: `attempt=${cycle.attempts + 1}` });
      try {
        await this.pushPayload(cycle);
      } catch (err) {
        this.noteError(cycleId, err);
        return;
      }
      this.startTimer();
      return;
    }

    if (this.state === "READY") this.startTimer();
  }

  private noteError(cycleId: string | null, err: unknown): void {
    const msg = errMessage(err);
    if (cycleId) this.db.setLastError(cycleId, msg);
    this.events.emit("error", { cycleId, detail: msg });
  }
}
