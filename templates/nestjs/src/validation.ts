import { BadRequestException } from "@nestjs/common";
import type { z } from "zod";

/** The value as `schema` reads it, or a 400 that says what is wrong with it. */
export function parse<S extends z.ZodType>(schema: S, value: unknown, name?: string): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new BadRequestException({
    message: "The request is not valid.",
    issues: result.error.issues.map((issue) => ({
      path: [...(name ? [name] : []), ...issue.path.map(String)].join("."),
      message: issue.message,
    })),
  });
}
