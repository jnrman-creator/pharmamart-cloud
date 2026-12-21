const { getPool } = require('../../lib/db');
const { send, bodyOf, method } = require('../../lib/http');
const { verifyPassword, issueToken } = require('../../lib/auth');

module.exports = async (req, res) => {
  if (!method(req, res, ['POST'])) return;
  const b = bodyOf(req);
  const orgSlug = String(b.organisationSlug || '').trim().toLowerCase();
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  if (!orgSlug || !username || !password) return send(res, 400, { error: 'Enter your shop account code, username and password.' });

  try {
    const pool = getPool();
    const found = await pool.query(
      `select u.id,u.organisation_id,u.username,u.full_name,u.password_salt,u.password_hash,u.role,u.active,
              o.name as organisation_name,o.slug as organisation_slug
         from public.app_users u join public.organisations o on o.id=u.organisation_id
        where lower(o.slug)=lower($1) and lower(u.username)=lower($2) limit 1`,
      [orgSlug, username]
    );
    const user = found.rows[0];
    if (!user || !user.active || !verifyPassword(password, user.password_salt, user.password_hash)) {
      return send(res, 401, { error: 'Incorrect shop code, username or password.' });
    }

    const branchResult = user.role === 'owner'
      ? await pool.query(
          'select id,name,code from public.branches where organisation_id=$1 and active=true order by created_at asc',
          [user.organisation_id]
        )
      : await pool.query(
          `select b.id,b.name,b.code from public.branch_access a
             join public.branches b on b.organisation_id=a.organisation_id and b.id=a.branch_id
            where a.organisation_id=$1 and a.user_id=$2 and b.active=true
            order by b.created_at asc`,
          [user.organisation_id, user.id]
        );

    const branches = branchResult.rows;
    if (!branches.length) return send(res, 403, { error: 'No active branch access is assigned to this account.' });
    const branch = branches.find(x => x.id === String(b.branchId || '')) || branches[0];
    await pool.query('update public.app_users set last_login_at=now() where id=$1', [user.id]);
    const token = issueToken(user, branch);
    return send(res, 200, {
      token,
      organisation: { id: user.organisation_id, name: user.organisation_name, slug: user.organisation_slug },
      branch,
      branches,
      user: { id: user.id, username: user.username, fullName: user.full_name, role: user.role }
    });
  } catch (e) {
    return send(res, 500, { error: e.message || 'Could not sign in.' });
  }
};
