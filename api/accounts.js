import { getSql, ensureSchema } from '../lib/db.js';
import { requireAuth, hashPassword, defaultPassword, LOGIN_ID, ROLES, MANAGEMENT } from '../lib/auth.js';

/**
 * Account administration - Management only (checked on the server from the signed session).
 *   POST { action: 'list' }
 *   POST { action: 'create', code, role }        password starts as <outlet short name>1234, e.g. SHBN1234
 *   POST { action: 'active', code, active }      deactivate / reactivate (takes effect immediately)
 *   POST { action: 'reset', code }               password back to <outlet short name>1234
 */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  body = body || {};
  try {
    const sql = getSql();
    await ensureSchema(sql);
    const a = await requireAuth(req, res, sql);
    if (!a) return;
    if (!a.manage) return res.status(403).json({ error: 'Only Management can manage accounts.', code: 'forbidden' });

    const code = String(body.code ?? '').trim().toUpperCase();
    // the built-in accounts and the signed-in Management account itself are protected from being switched off
    const protectedCode = code === MANAGEMENT || code === a.login;

    switch (body.action) {
      case 'list': {
        const rows = await sql`
          select code, role, active, (extract(epoch from last_login) * 1000)::float8 as "lastLogin"
          from accounts order by (role = 'management') desc, (role = 'central') desc, code`;
        return res.status(200).json({ accounts: rows, me: a.login });
      }
      case 'create': {
        const role = ROLES.includes(body.role) ? body.role : null;
        if (!LOGIN_ID.test(code)) return res.status(400).json({ error: 'Login ID must look like 1008-SHBN (store number, dash, outlet short name).' });
        if (!role) return res.status(400).json({ error: 'Choose an ID Access.' });
        const hash = hashPassword(defaultPassword(code));
        const ins = await sql`insert into accounts (code, password_hash, role) values (${code}, ${hash}, ${role}) on conflict (code) do nothing returning code`;
        if (!ins.length) return res.status(409).json({ error: `${code} already exists.` });
        return res.status(201).json({ ok: true, code, role, password: defaultPassword(code) });
      }
      case 'active': {
        if (protectedCode) return res.status(400).json({ error: 'This account cannot be deactivated.' });
        const on = body.active === true;
        const r = await sql`update accounts set active = ${on} where code = ${code} returning code`;
        if (!r.length) return res.status(404).json({ error: 'Account not found.' });
        return res.status(200).json({ ok: true, code, active: on });
      }
      case 'reset': {
        if (protectedCode) return res.status(400).json({ error: 'Use Change password for your own account.' });
        const r = await sql`update accounts set password_hash = ${hashPassword(defaultPassword(code))} where code = ${code} returning code`;
        if (!r.length) return res.status(404).json({ error: 'Account not found.' });
        return res.status(200).json({ ok: true, code, password: defaultPassword(code) });
      }
      default:
        return res.status(400).json({ error: 'Unknown action.' });
    }
  } catch (err) {
    console.error('accounts error', err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
