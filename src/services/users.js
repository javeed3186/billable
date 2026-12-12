import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { newMcpToken, UserError } from '../lib/util.js';
import { parseInput } from '../lib/validation.js';
import { currencyInput } from './invoices.js';

const BCRYPT_COST = 11;
// Compared against when the email doesn't exist, so response time doesn't reveal which emails are registered.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', BCRYPT_COST);

const email = (msg) => z.string().trim().toLowerCase().max(254).email(msg);

const signupInput = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  email: email('Enter a valid email'),
  // bcrypt only uses the first 72 bytes, so longer passwords would be silently truncated.
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .refine((p) => Buffer.byteLength(p) <= 72, 'Password must be at most 72 bytes'),
});

export const profileInput = z.object({
  name: z.string().trim().max(120).optional(),
  business_name: z.string().trim().max(200).optional(),
  business_email: z.union([z.literal(''), email('Business email looks invalid')]).optional(),
  business_address: z.string().trim().max(1000).optional(),
  tax_id: z.string().trim().max(60).optional(),
  default_currency: currencyInput.optional(),
  default_due_days: z.coerce.number().int().min(0).max(365).optional(),
  payment_instructions: z.string().trim().max(2000).optional(),
});

// Column names for the dynamic UPDATE below come only from this fixed list, never from input.
const PROFILE_COLUMNS = Object.keys(profileInput.shape);

export async function createUser(input, { mcpToken } = {}) {
  const { name, email: address, password } = parseInput(signupInput, input);
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  try {
    return await db.one(
      `INSERT INTO users (email, password_hash, name, business_name, business_email, mcp_token)
       VALUES ($1, $2, $3, $3, $1, $4) RETURNING *`,
      [address, hash, name, mcpToken || newMcpToken()],
    );
  } catch (err) {
    // Unique violation: covers two sign-ups racing with the same email.
    if (err.code === '23505') throw new UserError('An account with that email already exists');
    throw err;
  }
}

export async function authenticate(email, password) {
  const user = await db.one('SELECT * FROM users WHERE email = $1', [
    String(email || '')
      .trim()
      .toLowerCase()
      .slice(0, 254),
  ]);
  const ok = await bcrypt.compare(String(password || '').slice(0, 200), user?.password_hash || DUMMY_HASH);
  return ok && user ? user : null;
}

export const getUserById = (id) => db.one('SELECT * FROM users WHERE id = $1', [id]);
export const getUserByMcpToken = (token) => db.one('SELECT * FROM users WHERE mcp_token = $1', [String(token || '').slice(0, 100)]);

export async function updateProfile(user, input) {
  const data = parseInput(profileInput, input);
  const fields = PROFILE_COLUMNS.filter((k) => data[k] !== undefined);
  if (!fields.length) return user;
  const sets = fields.map((k, i) => `${k} = $${i + 2}`).join(', ');
  return db.one(`UPDATE users SET ${sets} WHERE id = $1 RETURNING *`, [user.id, ...fields.map((k) => data[k])]);
}

export async function rotateMcpToken(user) {
  return db.one('UPDATE users SET mcp_token = $2 WHERE id = $1 RETURNING *', [user.id, newMcpToken()]);
}

/** Business profile as Claude sees it (no secrets, no ids). */
export function publicProfile(user) {
  return {
    name: user.name,
    business_name: user.business_name,
    business_email: user.business_email,
    business_address: user.business_address,
    tax_id: user.tax_id,
    default_currency: user.default_currency,
    default_due_days: user.default_due_days,
    payment_instructions: user.payment_instructions,
  };
}
