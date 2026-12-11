import type { z } from "zod";

/**
 * What a Server Action answers a form with: done, or what to show next to which field.
 * Pair it with `useActionState` in the form, so errors appear without a page reload and the
 * typed values stay.
 */
export type FormState<T = undefined> =
  | { ok: true; data: T; message?: string }
  | { ok: false; message?: string; fieldErrors?: Record<string, string[]> }
  | null;

/**
 * Reads a submitted form with a Zod schema. Always check on the server, even when the form
 * checks in the browser too: a request can come from anywhere.
 *
 *   const parsed = parseForm(signupSchema, formData);
 *   if (!parsed.ok) return parsed;
 *   // parsed.data is typed
 */
export function parseForm<S extends z.ZodType>(
  schema: S,
  formData: FormData,
): { ok: true; data: z.infer<S> } | { ok: false; message: string; fieldErrors: Record<string, string[]> } {
  const result = schema.safeParse(Object.fromEntries(formData));
  if (result.success) return { ok: true, data: result.data };
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join(".") || "form";
    (fieldErrors[key] ??= []).push(issue.message);
  }
  return { ok: false, message: "Check the highlighted fields.", fieldErrors };
}
