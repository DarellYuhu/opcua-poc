import { Body, Controller, Get, HttpException, Param, Post, Query } from "@nestjs/common";
import { simFetch } from "./sim-fetch.js";

/** Thin proxy to the simulator control API so the dashboard stays single-origin. */
@Controller("api/sim")
export class SimController {
  @Get("state")
  async state() {
    return this.forward("/state");
  }

  @Get("backup-log")
  async backup(@Query("since") since?: string) {
    const s = since === undefined ? "0" : String(Number(since) || 0);
    return this.forward(`/backup-log?since=${s}`);
  }

  @Get("events")
  async events() {
    return this.forward("/events");
  }

  @Post("scenario/:action")
  async scenario(@Param("action") action: string, @Body() body: any) {
    if (!/^[a-z0-9-]+$/.test(action)) {
      throw new HttpException({ error: "invalid scenario action" }, 400);
    }
    return this.forward(`/scenario/${action}`, { method: "POST", body: body ?? {} });
  }

  private async forward(path: string, init: { method?: string; body?: unknown } = {}) {
    try {
      const res = await simFetch(path, init);
      if (res.status >= 400) {
        throw new HttpException(res.body ?? { error: "sim error" }, res.status);
      }
      return res.body;
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new HttpException(
        { error: `simulator unreachable: ${err instanceof Error ? err.message : String(err)}` },
        502,
      );
    }
  }
}
