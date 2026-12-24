const { getPool } = require('../lib/db');
const { send, bodyOf, method } = require('../lib/http');
const { requireUser } = require('../lib/auth');

module.exports = async (req, res) => {
  if (!method(req, res, ['GET', 'POST'])) return;
  try {
    const user = await requireUser(req);
    const pool = getPool();
    if (req.method === 'GET') {
      const result = user.role === 'owner'
        ? await pool.query('select id,code,name,address,phone,active,created_at as "createdAt" from public.branches where organisation_id=$1 order by created_at asc', [user.organisation_id])
        : await pool.query('select b.id,b.code,b.name,b.address,b.phone,b.active,b.created_at as "createdAt" from public.branch_access a join public.branches b on b.organisation_id=a.organisation_id and b.id=a.branch_id where a.organisation_id=$1 and a.user_id=$2 order by b.created_at asc', [user.organisation_id, user.id]);
      return send(res, 200, { branches: result.rows });
    }
    if (user.role !== 'owner') return send(res, 403, { error: 'Only the shop owner can create branches.' });
    const b = bodyOf(req);
    const name = String(b.name || '').trim();
    const code = String(b.code || '').trim().toUpperCase();
    const address = String(b.address || '').trim();
    const phone = String(b.phone || '').trim();
    if (name.length < 2 || name.length > 100 || !/^[A-Z0-9_-]{2,16}$/.test(code)) return send(res, 400, { error: 'Enter a branch name and a branch code containing 2–16 letters or numbers.' });
    const result = await pool.query('insert into public.branches(organisation_id,code,name,address,phone) values($1,$2,$3,$4,$5) returning id,code,name,address,phone,active,created_at as "createdAt"', [user.organisation_id, code, name, address || null, phone || null]);
    return send(res, 201, { branch: result.rows[0] });
  } catch (e) {
    const status = /session|sign in|cloud user|branch access/i.test(e.message) ? 401 : e.code === '23505' ? 409 : 500;
    return send(res, status, { error: e.code === '23505' ? 'That branch code is already in use.' : e.message || 'Branch operation failed.' });
  }
};
