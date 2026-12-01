import { getSql, ensureSchema } from '../lib/db.js';
import { PO_ACCOUNTS } from '../lib/po.js';
import { verifyPassword, hashPassword, dummyHash, signSession, readSession, sessionCookie, requireAuth, capsOf, MANAGEMENT } from '../lib/auth.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What the page needs to know about the signed-in person. */
const describe = (a) => ({
  code: a.login, role: a.role, central: a.viewAll, adjust: a.adjust, entry: a.entry, manage: a.manage,
  working: a.acct, po: a.entry && PO_ACCOUNTS.includes(a.acct),
});

/**
 *  GET  /api/auth?accounts=1                      -> active account codes for the sign-in dropdown (no sign-in needed)
 *  GET  /api/auth                                 -> who is signed in (401 if nobody)
 *  POST /api/auth { action: 'login', username, password }
 *  POST /api/auth { action: 'logout' }
 *  POST /api/auth { action: 'password', current, next }      change your own password
 *  POST /api/auth { action: 'assign', store }                Management only: choose the store to work in (Store Assignment)
 *  GET  /api/auth?stores=1                                   Management only: stores that can be assigned
 */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const sql = getSql();
    await ensureSchema(sql);

    if (req.method === 'GET' && req.query?.accounts) {
      const rows = await sql`select code from accounts where active order by code`;
      return res.status(200).json({ accounts: rows.map((r) => r.code) });
    }
    if (req.method === 'GET' && req.query?.stores) {
      const a = await requireAuth(req, res, sql);
      if (!a) return;
      if (!a.manage) return res.status(403).json({ error: 'Only Management can assign a store.', code: 'forbidden' });
      const rows = await sql`select code from accounts where role = 'outlet' and active order by code`;
      return res.status(200).json({ stores: [MANAGEMENT, ...rows.map((r) => r.code)], working: a.acct });
    }
    if (req.method === 'GET') {
      const a = await requireAuth(req, res, sql);
      if (!a) return;
      return res.status(200).json({ account: describe(a) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; }  }
    body = body || {};

    if (body.action === 'logout') {
      res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'password') {
      const a = await requireAuth(req, res, sql);
      if (!a) return;
      const next = String(body.next ?? '');
      if (next.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
      if (next.length > 100) return res.status(400).json({ error: 'New password is too long.' });
      const row = await sql`select password_hash from accounts where code = ${a.login}`;
      if (!verifyPassword(body.current, row[0].password_hash)) {
        await sleep(400);
        return res.status(400).json({ error: 'Current password is incorrect.' });
      }
      await sql`update accounts set password_hash = ${hashPassword(next)} where code = ${a.login}`;
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'assign') {
      const a = await requireAuth(req, res, sql);
      if (!a) return;
      if (!a.manage) return res.status(403).json({ error: 'Only Management can assign a store.', code: 'forbidden' });
      const store = String(body.store ?? '').toUpperCase();
      const ok = store === MANAGEMENT || (await sql`select 1 from accounts where code = ${store} and role = 'outlet' and active`).length > 0;
      if (!ok) return res.status(400).json({ error: 'Choose a store from the list.' });
      res.setHeader('Set-Cookie', sessionCookie(req, signSession(a.login, Date.now(), store === MANAGEMENT ? null : store)));
      return res.status(200).json({ ok: true, account: describe({ ...a, acct: store }) });
    }

    if (body.action !== 'login') return res.status(400).json({ error: 'Unknown action.' });

    const code = String(body.username ?? '').trim().toUpperCase();
    const rows = code ? await sql`select code, role, active, password_hash from accounts where code = ${code}` : [];
    // always run one password check, so timing doesn't reveal whether the account exists
    const ok = verifyPassword(body.password, rows[0]?.password_hash || dummyHash());
    if (!rows.length || !ok) {
      await sleep(400); // slows down password guessing
      return res.status(401).json({ error: 'Incorrect account or password.', code: 'login' });
    }
    if (!rows[0].active) return res.status(401).json({ error: 'This account has been deactivated. Please contact Management.', code: 'login' });
    await sql`update accounts set last_login = now() where code = ${code}`;
    res.setHeader('Set-Cookie', sessionCookie(req, signSession(rows[0].code)));
    const caps = capsOf(rows[0].role);
    return res.status(200).json({ ok: true, account: describe({ login: rows[0].code, role: rows[0].role, acct: rows[0].role === 'management' ? MANAGEMENT : rows[0].code, ...caps }) });
  } catch (err) {
    console.error('auth error', err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
