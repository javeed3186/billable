import { UserError } from './util.js';

/** Turn a ZodError into one readable sentence, e.g. "items.0.description: Each line item needs a description". */
export function describeZodError(err) {
  return err.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

/** Validate input against a zod schema, throwing a UserError (safe to show to users and Claude). */
export function parseInput(schema, input) {
  const r = schema.safeParse(input);
  if (!r.success) throw new UserError(describeZodError(r.error));
  return r.data;
}
