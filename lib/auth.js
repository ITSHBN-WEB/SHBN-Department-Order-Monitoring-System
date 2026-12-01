import { scryptSync, randomBytes, timingSafeEqual, createHmac, createHash } from 'node:crypto';

/**
 * Sign-in helpers.
 *  - Passwords are never stored in plain text: only salted scrypt hashes ('scrypt$salt$hash').
 *  - A successful sign-in sets an HttpOnly, SameSite=Strict cookie holding a signed token (account + expiry).
 *    The signing key is derived from SESSION_SECRET, or from DATABASE_URL (already a secret in Vercel),
 *    so no extra setup is needed.
 */
const COOKIE = 'doms_session';
export const SESSION_HOURS = 12;
/** The read-only head-office viewer account: sees every branch account's data, has no entries or limits of its own. */
export const CENTRAL = 'CENTRAL-ADMIN';
export const isCentral = (code) => code === CENTRAL;
/** The Management account: has every outlet and Central Admin function. It also has its own practice ("test") data. */
export const MANAGEMENT = 'MANAGEMENT';
export const ROLES = ['outlet', 'central', 'management'];
/** What each kind of account may do. */
export const capsOf = (role) => ({
  viewAll: role !== 'outlet',     // dashboard filters across accounts
  adjust: role !== 'outlet',      // Record Adjustments (edit / delete any entry)
  entry: role !== 'central',      // New Entry, PO Entry and the other outlet functions
  manage: role === 'management', // Accounts + Store Assignment
});
/** Default password: outlet short name + 1234, e.g. 1008-SHBN -> SHBN1234 */
export const shortName = (code) => String(code).split('-').slice(1).join('-') || String(code);
export const defaultPassword = (code) => shortName(code).toUpperCase() + '1234';
/** Login ID rules for new accounts, e.g. 1008-SHBN */
export const LOGIN_ID = /^[0-9A-Z]{2,8}-[0-9A-Z]{2,12}$/;

export function hashPassword(pw) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(pw), salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(pw, stored) {
  try {
    const [, saltB64, hashB64] = String(stored).split('$');
    const expected = Buffer.from(hashB64, 'base64');
    const got = scryptSync(String(pw ?? ''), Buffer.from(saltB64, 'base64'), expected.length);
    return timingSafeEqual(got, expected);
  } catch {
    return false;
  }
}

let dummy;
/** A real hash to compare against for unknown accounts, so response time doesn't reveal which accounts exist. */
export const dummyHash = () => (dummy ??= hashPassword('not-a-real-password'));

function key() {
  const s = process.env.SESSION_SECRET || process.env.DATABASE_URL || (globalThis.__DOMS_SQL__ ? 'doms-local-dev-secret' : '');
  if (!s) throw new Error('Set SESSION_SECRET or DATABASE_URL');
  return createHash('sha256').update('doms-session|' + s).digest();
}
const mac = (body) => createHmac('sha256', key()).update(body).digest('base64url');

export function signSession(code, now = Date.now(), working = null) {
  const body = Buffer.from(JSON.stringify({ a: code, ...(working ? { w: working } : {}), e: Math.floor(now / 1000) + SESSION_HOURS * 3600 })).toString('base64url');
  return `${body}.${mac(body)}`;
}

/** Returns { code } for a valid, unexpired session cookie, otherwise null. */
export function readSession(req) {
  const raw = String(req.headers?.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return null;
  const [body, sig] = raw.slice(COOKIE.length + 1).split('.');
  if (!body || !sig) return null;
  const a = Buffer.from(sig), b = Buffer.from(mac(body));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const { a: code, w, e } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return typeof code === 'string' && e > Date.now() / 1000 ? { code, working: typeof w === 'string' ? w : null } : null;
  } catch {
    return null;
  }
}

export function sessionCookie(req, token, maxAge = SESSION_HOURS * 3600) {
  const secure = req.headers?.['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

/**
 * Who is signed in, or sends 401 and returns null.
 *   login   the account that signed in
 *   role    outlet | central | management
 *   acct    the account whose records outlet functions work on: the login itself, or - for Management - the store it is
 *           working in (its own test data by default, or an outlet chosen in Store Assignment)
 * Deactivated accounts are refused on every request, so deactivating takes effect immediately.
 */
export async function requireAuth(req, res, sql) {
  const s = readSession(req);
  const rows = s ? await sql`select code, role, active from accounts where code = ${s.code}` : [];
  if (!rows.length || rows[0].active === false) {
    res.status(401).json({ error: rows.length ? 'This account has been deactivated.' : 'Please sign in.', code: 'session' });
    return null;
  }
  const { code, role } = rows[0];
  let acct = code;
  if (role === 'management') {
    acct = MANAGEMENT;
    if (s.working && s.working !== MANAGEMENT) {
      const w = await sql`select 1 from accounts where code = ${s.working} and role = 'outlet' and active`;
      if (w.length) acct = s.working;
    }
  }
  return { login: code, role, acct, ...capsOf(role) };
}

/** The account whose records outlet functions work on (see requireAuth), or sends 401 and returns null. */
export async function requireAccount(req, res, sql) {
  const a = await requireAuth(req, res, sql);
  return a ? a.acct : null;
}
