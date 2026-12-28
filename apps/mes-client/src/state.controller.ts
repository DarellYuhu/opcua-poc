import { Controller, Get } from "@nestjs/common";
import { config } from "./config.js";
import { DbService } from "./db.service.js";
import { HandshakeService } from "./handshake.service.js";
import { OpcUaService } from "./opcua.service.js";
import { simFetch } from "./sim-fetch.js";

@Controller("api")
export class StateController {
  constructor(
    private db: DbService,
    private opcua: OpcUaService,
    private handshake: HandshakeService,
  ) {}

  /** Snapshot for the dashboard: connection, handshake state, outbox, records, events, sim state. */
  @Get("state")
  async state() {
    const [simState, simBackup] = await Promise.all([
      simFetch("/state", { timeoutMs: 800 }).catch(() => null),
      simFetch("/backup-log?since=0", { timeoutMs: 800 }).catch(() => null),
    ]);
    return {
      now: Date.now(),
      connection: this.opcua.getStatus(),
      handshake: this.handshake.getState(),
      config: {
        endpoint: config.opcuaEndpoint,
        simUrl: config.simUrl,
        feedbackTimeoutMs: config.feedbackTimeoutMs,
        maxResends: config.maxResends,
      },
      activeCycle: this.db.activeCycle(),
      outbox: this.db.recentOutbox(8),
      records: this.db.recentRecords(25),
      events: this.db.recentEvents(40),
      sim: simState ? simState.body : null,
      simBackup: simBackup ? simBackup.body : null,
    };
  }

  @Get("records")
  records() {
    return { records: this.db.recentRecords(100) };
  }
}
