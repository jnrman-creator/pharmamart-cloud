const { getPool } = require('../lib/db');
const { send, method } = require('../lib/http');
const { requireUser } = require('../lib/auth');

module.exports = async (req, res) => {
  if (!method(req, res, ['GET'])) return;
  try {
    const user = await requireUser(req);
    const pool = getPool();
    const ownerScope = user.role === 'owner';
    const branches = await pool.query(
      `select b.id,b.code,b.name,
              count(sr.record_key) filter (where coalesce(sr.payload->>'status','completed')='completed')::integer as "salesCount",
              coalesce(sum(case when coalesce(sr.payload->>'status','completed')='completed' then coalesce(nullif(sr.payload->>'total','')::numeric,0) else 0 end),0) as revenue,
              coalesce(sum(case when coalesce(sr.payload->>'status','completed')='completed' then coalesce(nullif(sr.payload->>'profit','')::numeric,0) else 0 end),0) as "grossProfit",
              (select count(*)::integer from public.cashier_shifts cs where cs.organisation_id=b.organisation_id and cs.branch_id=b.id and cs.status='open') as "openShifts"
         from public.branches b
         left join public.sync_records sr on sr.organisation_id=b.organisation_id and sr.branch_id=b.id and sr.store_name='sales' and sr.deleted_at is null
        where b.organisation_id=$1 and b.active=true and ($2::boolean or b.id=$3)
        group by b.id,b.code,b.name,b.organisation_id
        order by b.created_at asc`,
      [user.organisation_id, ownerScope, user.branch_id]
    );
    const totals = branches.rows.reduce((a, b) => ({
      salesCount: a.salesCount + Number(b.salesCount || 0),
      revenue: a.revenue + Number(b.revenue || 0),
      grossProfit: a.grossProfit + Number(b.grossProfit || 0),
      openShifts: a.openShifts + Number(b.openShifts || 0)
    }), { salesCount: 0, revenue: 0, grossProfit: 0, openShifts: 0 });
    return send(res, 200, { scope: ownerScope ? 'organisation' : 'branch', branches: branches.rows, totals });
  } catch (e) {
    const status = /session|sign in|cloud user|branch access/i.test(e.message) ? 401 : 500;
    return send(res, status, { error: e.message || 'Business overview unavailable.' });
  }
};
