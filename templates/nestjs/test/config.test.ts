import { describe, expect, it } from "vitest";
import { ConfigError, readConfig } from "../src/config.js";

describe("settings", () => {
  it("starts with nothing set: no database, docs on", () => {
    expect(readConfig({})).toEqual({
      port: 3000,
      host: "0.0.0.0",
      databaseUrl: null,
      apiDocs: true,
    });
    // Empty is the same as not set.
    expect(readConfig({ DATABASE_URL: "" }).databaseUrl).toBeNull();
  });

  it("reads PORT, HOST and DATABASE_URL", () => {
    const config = readConfig({
      PORT: "8080",
      HOST: "127.0.0.1",
      DATABASE_URL: "postgresql://me:pw@db.example.com:5432/app",
    });
    expect(config.port).toBe(8080);
    expect(config.host).toBe("127.0.0.1");
    expect(config.databaseUrl).toBe("postgresql://me:pw@db.example.com:5432/app");
  });

  it("refuses a wrong setting, naming it without showing its value", () => {
    expect(() => readConfig({ PORT: "eighty" })).toThrow(ConfigError);
    let message = "";
    try {
      readConfig({ DATABASE_URL: "mysql://user:secret@db/app", PORT: "eighty" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL is not valid \(a postgres:\/\/ or postgresql:\/\/ URL\)/);
    expect(message).toMatch(/PORT is not valid/);
    expect(message).not.toContain("secret");
  });

  it("keeps the API docs off in production unless asked for", () => {
    expect(readConfig({ NODE_ENV: "production" }).apiDocs).toBe(false);
    expect(readConfig({ NODE_ENV: "production", API_DOCS: "on" }).apiDocs).toBe(true);
    expect(readConfig({ API_DOCS: "off" }).apiDocs).toBe(false);
  });
});
