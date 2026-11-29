import type { z, ZodType } from "zod";

// A library input the caller must fix. The message is safe to show; status is the HTTP status an
// API route should answer with (400 bad input, 404 unknown id, 409 conflict).
export class InputError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "InputError";
  }
}

export function parseInput<T extends ZodType>(schema: T, input: unknown): z.output<T> {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new InputError(`${issue.path.join(".") || "input"}: ${issue.message}`);
}
