import { Injectable } from "@nestjs/common";
import { DbService } from "./db.service.js";

export interface ClientEvent {
  type: string;
  ts: number;
  cycleId: string | null;
  detail: string | null;
}

@Injectable()
export class EventsService {
  listeners: ((ev: ClientEvent) => void)[] = [];

  constructor(private db: DbService) {}

  emit(type: string, opts: { cycleId?: string | null; detail?: string | null } = {}): ClientEvent {
    const ev: ClientEvent = {
      type,
      ts: Date.now(),
      cycleId: opts.cycleId ?? null,
      detail: opts.detail ?? null,
    };
    this.db.addEvent(type, ev.cycleId, ev.detail);
    for (const l of this.listeners) {
      try {
        l(ev);
      } catch {
        /* ignore */
      }
    }
    return ev;
  }
}
