import { Injectable } from "@nestjs/common";
// node:sqlite is built into Node >=22.5 — zero native deps for the POC.
import { DatabaseSync } from "node:sqlite";
import type { PayloadFields } from "@laser/shared";
import { config } from "./config.js";

export type OutboxStatus = "pending" | "sent" | "marked" | "result" | "done";

export interface OutboxRow {
  id: number;
  cycle_id: string;
  payload: string;
  part_no: string;
  machine_code: string;
  die_number: string;
  cavity: string;
  status: OutboxStatus;
  attempts: number;
  created_at: number;
  sent_at: number | null;
  receipt_ack_at: number | null;
  marking_complete_at: number | null;
  vision_ok: number | null;
  vision_done_at: number | null;
  saved_ack_at: number | null;
  saved_at: number | null;
  last_error: string | null;
}

export interface RecordRow {
  id: number;
  cycle_id: string | null;
  payload: string;
  part_no: string;
  machine_code: string;
  die_number: string;
  cavity: string;
  marked_ts: string;
  ts_source: "MES" | "LASER";
  vision_ok: number | null;
  marking_complete_at: number | null;
  saved_at: number;
  reconciled: number;
  backup_seq: number | null;
}

export interface EventRow {
  id: number;
  ts: number;
  type: string;
  cycle_id: string | null;
  detail: string | null;
}

@Injectable()
export class DbService {
  private db: DatabaseSync;

  constructor() {
    this.db = new DatabaseSync(config.dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cycle_id TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL,
        part_no TEXT NOT NULL,
        machine_code TEXT NOT NULL,
        die_number TEXT NOT NULL,
        cavity TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        sent_at INTEGER,
        receipt_ack_at INTEGER,
        marking_complete_at INTEGER,
        vision_ok INTEGER,
        vision_done_at INTEGER,
        saved_ack_at INTEGER,
        saved_at INTEGER,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cycle_id TEXT,
        payload TEXT NOT NULL,
        part_no TEXT NOT NULL,
        machine_code TEXT NOT NULL,
        die_number TEXT NOT NULL,
        cavity TEXT NOT NULL,
        marked_ts TEXT NOT NULL,
        ts_source TEXT NOT NULL DEFAULT 'MES',
        vision_ok INTEGER,
        marking_complete_at INTEGER,
        saved_at INTEGER NOT NULL,
        reconciled INTEGER NOT NULL DEFAULT 0,
        backup_seq INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_records_backup_seq
        ON records(backup_seq) WHERE backup_seq IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_records_payload ON records(payload);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        cycle_id TEXT,
        detail TEXT
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  // ------------------------------------------------------------------ outbox

  createCycle(cycleId: string, payload: string, fields: PayloadFields): OutboxRow {
    this.db
      .prepare(
        `INSERT INTO outbox (cycle_id, payload, part_no, machine_code, die_number, cavity, status, attempts, created_at)
         VALUES (?,?,?,?,?,?, 'pending', 0, ?)`,
      )
      .run(
        cycleId,
        payload,
        fields.partNumber,
        fields.machineCode,
        fields.dieNumber,
        fields.cavity,
        Date.now(),
      );
    return this.getCycle(cycleId)!;
  }

  getCycle(cycleId: string): OutboxRow | null {
    const row = this.db.prepare("SELECT * FROM outbox WHERE cycle_id = ?").get(cycleId);
    return (row as OutboxRow | undefined) ?? null;
  }

  activeCycle(): OutboxRow | null {
    const row = this.db
      .prepare("SELECT * FROM outbox WHERE status != 'done' ORDER BY id DESC LIMIT 1")
      .get();
    return (row as OutboxRow | undefined) ?? null;
  }

  recentOutbox(limit = 10): OutboxRow[] {
    return this.db.prepare("SELECT * FROM outbox ORDER BY id DESC LIMIT ?").all(limit) as unknown as OutboxRow[];
  }

  markSent(cycleId: string): void {
    this.db
      .prepare(
        "UPDATE outbox SET status = 'sent', sent_at = ?, attempts = attempts + 1 WHERE cycle_id = ?",
      )
      .run(Date.now(), cycleId);
  }

  bumpAttempts(cycleId: string): void {
    this.db
      .prepare("UPDATE outbox SET attempts = attempts + 1, sent_at = ? WHERE cycle_id = ?")
      .run(Date.now(), cycleId);
  }

  markReceiptAck(cycleId: string): void {
    this.db
      .prepare("UPDATE outbox SET receipt_ack_at = COALESCE(receipt_ack_at, ?) WHERE cycle_id = ?")
      .run(Date.now(), cycleId);
  }

  markMarked(cycleId: string): void {
    this.db
      .prepare(
        "UPDATE outbox SET status = 'marked', marking_complete_at = COALESCE(marking_complete_at, ?) WHERE cycle_id = ?",
      )
      .run(Date.now(), cycleId);
  }

  markVision(cycleId: string, ok: boolean): void {
    this.db
      .prepare(
        "UPDATE outbox SET vision_ok = ?, vision_done_at = COALESCE(vision_done_at, ?) WHERE cycle_id = ?",
      )
      .run(ok ? 1 : 0, Date.now(), cycleId);
  }

  markSavedAck(cycleId: string): void {
    this.db
      .prepare("UPDATE outbox SET status = 'result', saved_ack_at = COALESCE(saved_ack_at, ?) WHERE cycle_id = ?")
      .run(Date.now(), cycleId);
  }

  finishCycle(cycleId: string): void {
    this.db
      .prepare("UPDATE outbox SET status = 'done', saved_at = ? WHERE cycle_id = ?")
      .run(Date.now(), cycleId);
  }

  setLastError(cycleId: string, message: string): void {
    this.db.prepare("UPDATE outbox SET last_error = ? WHERE cycle_id = ?").run(message, cycleId);
  }

  // ----------------------------------------------------------------- records

  /** Insert the cycle's record if missing (marking-complete is the MES save trigger). */
  saveRecordForCycle(cycleId: string): void {
    const c = this.getCycle(cycleId);
    if (!c) return;
    const existing = this.db
      .prepare("SELECT id FROM records WHERE cycle_id = ? LIMIT 1")
      .get(cycleId) as { id: number } | undefined;
    if (existing) {
      this.db
        .prepare(
          "UPDATE records SET vision_ok = COALESCE(?, vision_ok), marking_complete_at = COALESCE(marking_complete_at, ?) WHERE id = ?",
        )
        .run(c.vision_ok, c.marking_complete_at, existing.id);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO records (cycle_id, payload, part_no, machine_code, die_number, cavity, marked_ts, ts_source, vision_ok, marking_complete_at, saved_at, reconciled, backup_seq)
         VALUES (?,?,?,?,?,?,?, 'MES', ?, ?, ?, 0, NULL)`,
      )
      .run(
        cycleId,
        c.payload,
        c.part_no,
        c.machine_code,
        c.die_number,
        c.cavity,
        c.payload.slice(-12),
        c.vision_ok,
        c.marking_complete_at ?? Date.now(),
        Date.now(),
      );
  }

  updateRecordVision(cycleId: string, ok: boolean): void {
    this.db.prepare("UPDATE records SET vision_ok = ? WHERE cycle_id = ?").run(ok ? 1 : 0, cycleId);
  }

  findRecordByPayload(payload: string): RecordRow | null {
    const row = this.db
      .prepare("SELECT * FROM records WHERE payload = ? ORDER BY id ASC LIMIT 1")
      .get(payload);
    return (row as unknown as RecordRow | undefined) ?? null;
  }

  findRecordByBackupSeq(seq: number): RecordRow | null {
    const row = this.db.prepare("SELECT * FROM records WHERE backup_seq = ? LIMIT 1").get(seq);
    return (row as unknown as RecordRow | undefined) ?? null;
  }

  linkBackupSeq(recordId: number, seq: number): void {
    this.db.prepare("UPDATE records SET backup_seq = ? WHERE id = ?").run(seq, recordId);
  }

  insertReconciledRecord(input: {
    cycleId: string | null;
    payload: string;
    fields: PayloadFields;
    tsSource: "MES" | "LASER";
    visionOk: boolean | null;
    markingCompleteAt: number | null;
    backupSeq: number;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO records (cycle_id, payload, part_no, machine_code, die_number, cavity, marked_ts, ts_source, vision_ok, marking_complete_at, saved_at, reconciled, backup_seq)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?)`,
      )
      .run(
        input.cycleId,
        input.payload,
        input.fields.partNumber,
        input.fields.machineCode,
        input.fields.dieNumber,
        input.fields.cavity,
        input.fields.timestamp,
        input.tsSource,
        input.visionOk === null ? null : input.visionOk ? 1 : 0,
        input.markingCompleteAt,
        Date.now(),
        input.backupSeq,
      );
    return Number(res.lastInsertRowid);
  }

  recentRecords(limit = 30): RecordRow[] {
    return this.db.prepare("SELECT * FROM records ORDER BY id DESC LIMIT ?").all(limit) as unknown as RecordRow[];
  }

  // ------------------------------------------------------------------ events

  addEvent(type: string, cycleId?: string | null, detail?: string | null): void {
    this.db
      .prepare("INSERT INTO events (ts, type, cycle_id, detail) VALUES (?,?,?,?)")
      .run(Date.now(), type, cycleId ?? null, detail ?? null);
  }

  recentEvents(limit = 50): EventRow[] {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as unknown as EventRow[];
  }

  // -------------------------------------------------------------------- meta

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }
}
