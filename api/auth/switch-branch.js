const { send, bodyOf, method } = require('../../lib/http');
const { requireUser, issueToken } = require('../../lib/auth');
const { getPool } = require('../../lib/db');

module.exports = async (req, res) => {
  if (!method(req, res, ['POST'])) return;
  try {
    const user = await requireUser(req);
    const b = bodyOf(req);
    const branchId = String(b.branchId || '');
    if (!branchId) return send(res, 400, { error: 'Choose a branch.' });
    const pool = getPool();
    const result = await pool.query(
      'select id,name,code from public.branches where organisation_id=$1 and id=$2 and active=true and ($3::boolean or exists (select 1 from public.branch_access a where a.organisation_id=$1 and a.user_id=$4 and a.branch_id=public.branches.id))',
      [user.organisation_id, branchId, user.role === 'owner', user.id]
    );
    if (!result.rowCount) return send(res, 403, { error: 'You do not have access to that branch.' });
    return send(res, 200, { token: issueToken(user, result.rows[0]), branch: result.rows[0] });
  } catch (e) {
    const status = /session|sign in|cloud user|branch access/i.test(e.message) ? 401 : 500;
    return send(res, status, { error: e.message || 'Could not switch branch.' });
  }
};
