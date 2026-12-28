// Local SQLite "integrator backup log" — mimics the vendor's own SQL store.
// Every marking is stored here independent of MES; the MES reads it back over
// the sim's HTTP API to reconcile markings made while OPC UA was disconnected.
import { DatabaseSync } from "node:sqlite";

export interface BackupEntry {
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

export interface BackupEntryInput {
  cycleRef?: string | null;
  payload: string;
  tsSource: "MES" | "LASER";
  source: "online" | "offline";
  visionOk?: boolean | null;
  markingAt?: number;
}

export interface SimEvent {
  id: number;
  ts: number;
  type: string;
  detail: string | null;
}

function mapEntry(row: any): BackupEntry {
  return {
    seq: Number(row.seq),
    cycleRef: row.cycle_ref ?? null,
    payload: String(row.payload),
    ts: String(row.ts),
    tsSource: row.ts_source,
    source: row.source,
    visionOk: row.vision_ok === null || row.vision_ok === undefined ? null : Boolean(row.vision_ok),
    markingAt: Number(row.marking_at),
    createdAt: Number(row.created_at),
  };
}

export class BackupLog {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS backup_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        cycle_ref TEXT,
        payload TEXT NOT NULL,
        ts TEXT NOT NULL,
        ts_source TEXT NOT NULL,
        source TEXT NOT NULL,
        vision_ok INTEGER,
        marking_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sim_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        detail TEXT
      );
    `);
  }

  append(input: BackupEntryInput): number {
    const now = Date.now();
    const ts = input.payload.slice(-12);
    const res = this.db
      .prepare(
        `INSERT INTO backup_log (cycle_ref, payload, ts, ts_source, source, vision_ok, marking_at, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.cycleRef ?? null,
        input.payload,
        ts,
        input.tsSource,
        input.source,
        input.visionOk === null || input.visionOk === undefined ? null : input.visionOk ? 1 : 0,
        input.markingAt ?? now,
        now,
      );
    return Number(res.lastInsertRowid);
  }

  setVision(seq: number, ok: boolean): void {
    this.db.prepare("UPDATE backup_log SET vision_ok = ? WHERE seq = ?").run(ok ? 1 : 0, seq);
  }

  since(seq: number): BackupEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM backup_log WHERE seq > ? ORDER BY seq ASC")
      .all(seq) as any[];
    return rows.map(mapEntry);
  }

  maxSeq(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM backup_log").get() as {
      n: number;
    };
    return Number(row.n);
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM backup_log").get() as { n: number };
    return Number(row.n);
  }

  addEvent(type: string, detail?: string | null): void {
    this.db
      .prepare("INSERT INTO sim_events (ts, type, detail) VALUES (?,?,?)")
      .run(Date.now(), type, detail ?? null);
  }

  recentEvents(limit = 50): SimEvent[] {
    return (
      this.db
        .prepare("SELECT * FROM sim_events ORDER BY id DESC LIMIT ?")
        .all(limit) as any[]
    ).map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      type: String(r.type),
      detail: r.detail ?? null,
    }));
  }

  clear(): void {
    this.db.exec("DELETE FROM backup_log; DELETE FROM sim_events;");
  }

  close(): void {
    this.db.close();
  }
}
