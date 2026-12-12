import { db } from './index.js';
import { config } from '../config.js';
import { createUser, updateProfile } from '../services/users.js';
import { createInvoice, setStatus } from '../services/invoices.js';
import { today, addDays } from '../lib/util.js';

export const DEMO_EMAIL = 'demo@billable.app';
export const DEMO_PASSWORD = 'Demo@1234';

/**
 * Creates a demo account with realistic history so reviewers land on a
 * populated dashboard. Runs once: does nothing if the account exists.
 */
export async function seedDemo() {
  if (await db.one('SELECT 1 FROM users WHERE email = $1', [DEMO_EMAIL])) return false;

  let user = await createUser(
    { name: 'Shaik Mohammad Javeed', email: DEMO_EMAIL, password: DEMO_PASSWORD },
    { mcpToken: config.demoMcpToken || undefined },
  );
  user = await updateProfile(user, {
    business_name: 'Northstar Design Studio',
    business_email: 'hello@northstar.design',
    business_address: '4th Floor, Prestige Tower\nMG Road, Bengaluru 560001\nIndia',
    tax_id: 'GSTIN 29ABCDE1234F1Z5',
    default_currency: 'INR',
    default_due_days: 14,
    payment_instructions: 'UPI: northstardesign@okhdfc\nBank transfer: HDFC Bank, A/C 50100123456789, IFSC HDFC0000123',
  });

  const t = today();
  const make = async (input, status) => {
    const inv = await createInvoice(user, input);
    for (const s of status) await setStatus(user, inv.number, s);
    await backdate(user.id, inv.number, input.issue_date, status.includes('paid') ? addDays(t, -3) : null);
  };

  await make(
    {
      client: { name: 'Nimbus Fintech Pvt Ltd', email: 'accounts@nimbus.in', address: 'HSR Layout, Bengaluru' },
      issue_date: addDays(t, -40),
      due_date: addDays(t, -26),
      tax_label: 'GST',
      tax_rate: 18,
      items: [
        { description: 'Brand identity: logo, colour system, typography', quantity: 1, unit_price: 85000 },
        { description: 'Brand guidelines document (40 pages)', quantity: 1, unit_price: 25000 },
      ],
      notes: 'Thank you for the opportunity!',
    },
    ['sent', 'paid'],
  );

  await make(
    {
      client: { name: 'Kettle & Co Cafe', email: 'owner@kettleandco.in' },
      issue_date: addDays(t, -25),
      due_date: addDays(t, -11),
      tax_label: 'GST',
      tax_rate: 18,
      items: [
        { description: 'Menu redesign (print + digital)', quantity: 1, unit_price: 18000 },
        { description: 'Instagram post templates', quantity: 12, unit_price: 750 },
      ],
    },
    ['sent'],
  );

  await make(
    {
      client: { name: 'Orbit Labs Inc', email: 'ap@orbitlabs.io', address: '548 Market St, San Francisco, CA' },
      currency: 'USD',
      issue_date: addDays(t, -6),
      due_in_days: 30,
      items: [
        { description: 'Product UI design - onboarding flow', quantity: 22.5, unit_price: 45 },
        { description: 'Design QA and handoff', quantity: 6, unit_price: 45 },
      ],
    },
    ['sent'],
  );

  return true;
}

/**
 * Give seeded invoices a believable history (created and sent on the issue date, paid a few
 * days ago) instead of every timestamp being "just now".
 */
async function backdate(userId, number, issueDate, paidDate) {
  const inv = await db.one('SELECT id FROM invoices WHERE user_id = $1 AND number = $2', [userId, number]);
  const at = (date, time) => `${date}T${time}+05:30`;
  await db.query(
    `UPDATE invoices SET created_at = $2, sent_at = CASE WHEN sent_at IS NULL THEN NULL ELSE $3::timestamptz END,
            paid_at = $4, updated_at = COALESCE($4, $3::timestamptz) WHERE id = $1`,
    [inv.id, at(issueDate, '10:00:00'), at(issueDate, '10:30:00'), paidDate ? at(paidDate, '16:00:00') : null],
  );
  await db.query(
    `UPDATE invoice_events SET created_at = CASE kind WHEN 'created' THEN $2::timestamptz WHEN 'sent' THEN $3::timestamptz ELSE $4::timestamptz END
      WHERE invoice_id = $1`,
    [inv.id, at(issueDate, '10:00:00'), at(issueDate, '10:30:00'), paidDate ? at(paidDate, '16:00:00') : at(issueDate, '10:30:00')],
  );
}
