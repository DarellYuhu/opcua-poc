// On every (re)connect, diff the MES records against the integrator's local
// backup log: link already-known markings by payload, and import markings made
// while the link was down (laser-clock timestamps) as reconciled records.
import { Injectable, OnModuleInit } from "@nestjs/common";
import { parsePayload } from "@laser/shared";
import { config } from "./config.js";
import { DbService } from "./db.service.js";
import { EventsService } from "./events.service.js";
import { OpcUaService } from "./opcua.service.js";

export interface ReconcileSummary {
  fetched: number;
  reconciled: number;
  linked: number;
  cursorBefore: number;
  cursorAfter: number;
}

interface SimBackupEntry {
  seq: number;
  cycleRef: string | null;
  payload: string;
  ts: string;
  tsSource: "MES" | "LASER";
  source: "online" | "offline";
  visionOk: boolean | null;
  markingAt: number;
  createdAt: number;
}

@Injectable()
export class ReconcileService implements OnModuleInit {
  private running = false;

  constructor(
    private db: DbService,
    private opcua: OpcUaService,
    private events: EventsService,
  ) {}

  onModuleInit(): void {
    if (!config.reconcileEnabled) return;
    this.opcua.onConnection((connected) => {
      if (connected) {
        void this.reconcile().catch((err) => {
          this.events.emit("reconcile_failed", { detail: errMessage(err) });
        });
      }
    });
  }

  async reconcile(): Promise<ReconcileSummary> {
    const cursorBefore = Number(this.db.getMeta("backup_cursor") ?? "0");
    let entries: SimBackupEntry[] = [];
    let maxSeq = cursorBefore;
    try {
      const res = await fetch(`${config.simUrl}/backup-log?since=${cursorBefore}`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) throw new Error(`sim backup-log returned ${res.status}`);
      const body = (await res.json()) as { entries: SimBackupEntry[]; maxSeq: number };
      entries = body.entries ?? [];
      maxSeq = Number(body.maxSeq ?? cursorBefore);
    } catch (err) {
      this.events.emit("reconcile_failed", { detail: errMessage(err) });
      throw err;
    }

    let reconciled = 0;
    let linked = 0;

    for (const entry of entries) {
      // Already imported this backup entry?
      if (this.db.findRecordByBackupSeq(entry.seq)) continue;

      // Known online marking → just link it to the integrator backup seq.
      const existing = this.db.findRecordByPayload(entry.payload);
      if (existing) {
        if (existing.backup_seq === null) {
          this.db.linkBackupSeq(existing.id, entry.seq);
          linked++;
        }
        continue;
      }

      // Unknown marking (e.g. offline fallback while MES was down) → import it.
      let fields;
      try {
        fields = parsePayload(entry.payload);
      } catch (err) {
        this.events.emit("reconcile_skipped", {
          detail: `seq=${entry.seq} ${errMessage(err)}`,
        });
        continue;
      }
      this.db.insertReconciledRecord({
        cycleId: entry.cycleRef ?? null,
        payload: entry.payload,
        fields,
        tsSource: entry.tsSource,
        visionOk: entry.visionOk,
        markingCompleteAt: entry.markingAt,
        backupSeq: entry.seq,
      });
      reconciled++;
      this.events.emit("reconciled_marking", {
        cycleId: entry.cycleRef ?? null,
        detail: `seq=${entry.seq} tsSource=${entry.tsSource} payload=${entry.payload}`,
      });
    }

    if (maxSeq > cursorBefore) this.db.setMeta("backup_cursor", String(maxSeq));
    const summary: ReconcileSummary = {
      fetched: entries.length,
      reconciled,
      linked,
      cursorBefore,
      cursorAfter: Math.max(maxSeq, cursorBefore),
    };
    this.events.emit("reconcile_done", {
      detail: `fetched=${summary.fetched} reconciled=${summary.reconciled} linked=${summary.linked}`,
    });
    return summary;
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
