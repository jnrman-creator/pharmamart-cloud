const crypto = require('crypto');
const { getPool } = require('../lib/db');
const { send, bodyOf, method } = require('../lib/http');
const { requireUser, passwordHash } = require('../lib/auth');
const ROLES = new Set(['manager','pharmacist','technician','cashier','mart_attendant','storekeeper','accountant']);

module.exports = async (req, res) => {
  if (!method(req, res, ['GET', 'POST'])) return;
  try {
    const user = await requireUser(req);
    if (!['owner','manager'].includes(user.role)) return send(res, 403, { error: 'You do not have permission to manage staff.' });
    const pool = getPool();
    if (req.method === 'GET') {
      const result = await pool.query(
        'select u.id,u.username,u.full_name as "fullName",u.role,u.active, coalesce(json_agg(json_build_object(\'id\',b.id,\'name\',b.name,\'code\',b.code)) filter (where b.id is not null),\'[]\'::json) as branches from public.app_users u left join public.branch_access a on a.organisation_id=u.organisation_id and a.user_id=u.id left join public.branches b on b.organisation_id=a.organisation_id and b.id=a.branch_id where u.organisation_id=$1 and u.role<>\'owner\' and ($2::boolean or exists (select 1 from public.branch_access own where own.organisation_id=u.organisation_id and own.user_id=$3 and own.branch_id=a.branch_id)) group by u.id order by u.created_at desc',
        [user.organisation_id, user.role === 'owner', user.id]
      );
      return send(res, 200, { users: result.rows });
    }
    const b = bodyOf(req);
    const fullName = String(b.fullName || '').trim();
    const username = String(b.username || '').trim();
    const password = String(b.password || '');
    const role = String(b.role || '').trim().toLowerCase();
    const branchIds = Array.isArray(b.branchIds) ? [...new Set(b.branchIds.map(String))] : [];
    if (fullName.length < 2 || fullName.length > 120 || username.length < 3 || username.length > 60 || password.length < 12 || password.length > 200 || !ROLES.has(role) || !branchIds.length) return send(res, 400, { error: 'Enter a name, username, password of at least 12 characters, valid role and at least one branch.' });
    if (user.role === 'manager') {
      const allowed = await pool.query('select branch_id from public.branch_access where organisation_id=$1 and user_id=$2', [user.organisation_id, user.id]);
      const allowedIds = new Set(allowed.rows.map(x => x.branch_id));
      if (branchIds.some(id => !allowedIds.has(id))) return send(res, 403, { error: 'Managers can assign staff only to their own branches.' });
    }
    const valid = await pool.query('select id from public.branches where organisation_id=$1 and active=true and id=any($2::uuid[])', [user.organisation_id, branchIds]);
    if (valid.rowCount !== branchIds.length) return send(res, 400, { error: 'One or more selected branches are invalid.' });
    const client = await pool.connect();
    try {
      await client.query('begin');
      const salt = crypto.randomBytes(16).toString('hex');
      const created = await client.query('insert into public.app_users(organisation_id,username,full_name,password_salt,password_hash,role) values($1,$2,$3,$4,$5,$6) returning id,username,full_name as "fullName",role,active', [user.organisation_id, username, fullName, salt, passwordHash(password, salt), role]);
      for (const branchId of branchIds) await client.query('insert into public.branch_access(organisation_id,branch_id,user_id) values($1,$2,$3)', [user.organisation_id, branchId, created.rows[0].id]);
      await client.query('commit');
      return send(res, 201, { user: { ...created.rows[0], branches: valid.rows } });
    } catch (e) {
      await client.query('rollback');
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    const status = /session|sign in|cloud user|branch access/i.test(e.message) ? 401 : e.code === '23505' ? 409 : 500;
    return send(res, status, { error: e.code === '23505' ? 'That username is already in use in this shop.' : e.message || 'Staff operation failed.' });
  }
};
