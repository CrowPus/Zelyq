import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { AppModule } from "./app.module.js";
import type { Config } from "./config.js";

/** The API, ready to listen: used by `main` and by the tests. */
export async function createApp(
  config: Pick<Config, "databaseUrl" | "apiDocs">,
  options: { logger?: false } = {},
): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule.forDatabase(config.databaseUrl), {
    logger: options.logger ?? ["error", "warn", "log"],
  });
  app.enableShutdownHooks();
  if (config.apiDocs) {
    const docs = new DocumentBuilder()
      .setTitle("{{projectName}}")
      .setDescription("The API. GET /health says whether it, and its database, answer.")
      .setVersion("1.0")
      .build();
    SwaggerModule.setup("docs", app, () => SwaggerModule.createDocument(app, docs));
  }
  return app;
}
