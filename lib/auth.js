const crypto = require('crypto');
const { getPool } = require('./db');
const TOKEN_TTL_SECONDS = 60 * 60 * 12;
function b64(value) { return Buffer.from(value).toString('base64url'); }
function sign(payload) {
  if (!process.env.AUTH_SECRET) throw new Error('AUTH_SECRET is not configured on the server.');
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const data = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS }));
  const input = head + '.' + data;
  const sig = crypto.createHmac('sha256', process.env.AUTH_SECRET).update(input).digest('base64url');
  return input + '.' + sig;
}
function verify(token) {
  if (!process.env.AUTH_SECRET) throw new Error('AUTH_SECRET is not configured on the server.');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Sign in to your PharmaMart cloud account.');
  const input = parts[0] + '.' + parts[1];
  const expected = crypto.createHmac('sha256', process.env.AUTH_SECRET).update(input).digest();
  let actual;
  try { actual = Buffer.from(parts[2], 'base64url'); } catch { throw new Error('Invalid cloud session. Sign in again.'); }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw new Error('Invalid cloud session. Sign in again.');
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { throw new Error('Invalid cloud session. Sign in again.'); }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) throw new Error('Your cloud session has expired. Sign in again.');
  return payload;
}
async function requireUser(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const claims = verify(token);
  const pool = getPool();
  const result = await pool.query(
    `select u.id, u.organisation_id, u.username, u.full_name, u.role, u.active,
            b.id as branch_id, b.name as branch_name
       from public.app_users u
       join public.branches b on b.organisation_id=u.organisation_id
      where u.id=$1 and u.organisation_id=$2 and b.id=$3
        and u.active=true and b.active=true
        and (u.role='owner' or exists (
          select 1 from public.branch_access a
           where a.organisation_id=u.organisation_id and a.user_id=u.id and a.branch_id=b.id
        ))
      limit 1`,
    [claims.sub, claims.org, claims.branch]
  );
  if (!result.rowCount) throw new Error('Cloud user or branch access is no longer active. Sign in again.');
  return result.rows[0];
}
function passwordHash(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function verifyPassword(password, salt, expectedHex) {
  const actual = Buffer.from(passwordHash(password, salt), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function issueToken(user, branch) {
  return sign({ sub: user.id, org: user.organisation_id, branch: branch.id, role: user.role });
}
module.exports = { sign, verify, requireUser, passwordHash, verifyPassword, issueToken };
