import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseForm } from "./forms";
import { absoluteUrl, cn } from "./utils";

describe("cn", () => {
  it("lets a later utility win", () => {
    expect(cn("px-2", "px-4")).toBe("px-4");
  });
});

describe("absoluteUrl", () => {
  it("joins the site address and a path", () => {
    expect(absoluteUrl("/about")).toMatch(/\/about$/);
    expect(absoluteUrl("about")).toMatch(/\/about$/);
  });
});

describe("parseForm", () => {
  const schema = z.object({ email: z.email("Enter an email address.") });
  it("returns typed data", () => {
    const form = new FormData();
    form.set("email", "ada@example.com");
    expect(parseForm(schema, form)).toEqual({ ok: true, data: { email: "ada@example.com" } });
  });
  it("returns what is wrong, by field", () => {
    const form = new FormData();
    form.set("email", "nope");
    const parsed = parseForm(schema, form);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.fieldErrors.email).toEqual(["Enter an email address."]);
  });
});
