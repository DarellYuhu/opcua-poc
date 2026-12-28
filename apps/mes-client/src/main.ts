import "./preload-dns.js";
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { NestExpressApplication } from "@nestjs/platform-express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { AppModule } from "./app.module.js";
import { config } from "./config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useStaticAssets(join(__dirname, "..", "public"));
  await app.listen(config.port);
  console.log(
    `[mes-client] dashboard + API on http://localhost:${config.port} — OPC UA endpoint ${config.opcuaEndpoint}`,
  );
  console.log(
    `[mes-client] feedback timeout ${config.feedbackTimeoutMs} ms, max resends ${config.maxResends}, sim ${config.simUrl}`,
  );
}
await bootstrap();
