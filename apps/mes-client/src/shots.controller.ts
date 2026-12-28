import { Body, Controller, Get, Post, Query } from "@nestjs/common";
import { PayloadValidationError, buildPayload, parsePayload, payloadLengthRange } from "@laser/shared";
import { HandshakeService } from "./handshake.service.js";

@Controller("api")
export class ShotsController {
  constructor(private handshake: HandshakeService) {}

  /** Simulates a casting shot: MES builds the payload and starts the handshake cycle. */
  @Post("shots")
  async shot(@Body() body: any) {
    return this.handshake.startCycle(body ?? {});
  }

  /** Preview the payload the given fields would produce (used by the dashboard). */
  @Get("payload/preview")
  preview(@Query() q: Record<string, string>) {
    try {
      const payload = buildPayload({
        partNumber: q.partNumber ?? "20010100",
        machineCode: q.machineCode ?? "01",
        dieNumber: q.dieNumber ?? "02",
        cavity: q.cavity ?? "03",
      });
      return {
        ok: true,
        payload,
        length: payload.length,
        range: payloadLengthRange(),
        fields: parsePayload(payload),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof PayloadValidationError ? err.message : String(err),
        range: payloadLengthRange(),
      };
    }
  }
}
