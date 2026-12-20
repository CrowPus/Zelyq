import { describe, expect, it } from "vitest";
import { ConfigError, readConfig } from "../src/config.js";

describe("settings", () => {
  it("refuses to start, naming every setting that is missing", () => {
    expect(() => readConfig(["DATABASE_URL", "JOBS_DATABASE_URL"], {})).toThrow(ConfigError);
    expect(() => readConfig(["DATABASE_URL", "JOBS_DATABASE_URL"], {})).toThrow(
      /DATABASE_URL is not set; JOBS_DATABASE_URL is not set/,
    );
    // Empty is the same as missing.
    expect(() => readConfig(["DATABASE_URL"], { DATABASE_URL: "" })).toThrow(/is not set/);
  });

  it("says which one is wrong, without showing its value", () => {
    let message = "";
    try {
      readConfig(["DATABASE_URL"], { DATABASE_URL: "mysql://user:secret@db/app" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL is not valid/);
    expect(message).not.toContain("secret");
  });

  it("reads PORT and HOST, with defaults", () => {
    expect(readConfig(["PORT", "HOST"], {})).toEqual({ PORT: 3000, HOST: "0.0.0.0" });
    expect(readConfig(["PORT"], { PORT: "8080" })).toEqual({ PORT: 8080 });
    expect(() => readConfig(["PORT"], { PORT: "eighty" })).toThrow(/PORT is not valid/);
  });
});
