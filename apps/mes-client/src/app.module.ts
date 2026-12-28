import { Module } from "@nestjs/common";
import { DbService } from "./db.service.js";
import { EventsController } from "./events.controller.js";
import { EventsService } from "./events.service.js";
import { HandshakeService } from "./handshake.service.js";
import { OpcUaService } from "./opcua.service.js";
import { ReconcileService } from "./reconcile.service.js";
import { ShotsController } from "./shots.controller.js";
import { SimController } from "./sim.controller.js";
import { StateController } from "./state.controller.js";

@Module({
  controllers: [StateController, ShotsController, EventsController, SimController],
  providers: [DbService, EventsService, OpcUaService, HandshakeService, ReconcileService],
})
export class AppModule {}
