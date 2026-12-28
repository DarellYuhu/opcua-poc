import { Controller, Get, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import { DbService } from "./db.service.js";
import { EventsService } from "./events.service.js";
import { ReconcileService } from "./reconcile.service.js";

@Controller("api")
export class EventsController {
  constructor(
    private events: EventsService,
    private db: DbService,
    private reconcile: ReconcileService,
  ) {}

  @Get("events")
  recent() {
    return { events: this.db.recentEvents(100) };
  }

  /** Live feed over SSE — WebSockets only if we later need duplex. */
  @Get("events/stream")
  stream(@Res() res: Response) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const listener = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    this.events.listeners.push(listener);
    res.on("close", () => {
      this.events.listeners = this.events.listeners.filter((l) => l !== listener);
    });
  }

  @Post("reconcile")
  async runReconcile() {
    return this.reconcile.reconcile();
  }
}
