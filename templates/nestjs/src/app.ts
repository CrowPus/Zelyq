import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { AppModule } from "./app.module.js";

/** The API, ready to listen: used by `main` and by the tests. */
export async function createApp(
  databaseUrl: string,
  options: { logger?: false } = {},
): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule.forDatabase(databaseUrl), {
    logger: options.logger ?? ["error", "warn", "log"],
  });
  app.enableShutdownHooks();
  const docs = new DocumentBuilder()
    .setTitle("{{projectName}}")
    .setDescription("The API. GET /health says whether it and its database answer.")
    .setVersion("1.0")
    .build();
  SwaggerModule.setup("docs", app, () => SwaggerModule.createDocument(app, docs));
  return app;
}
