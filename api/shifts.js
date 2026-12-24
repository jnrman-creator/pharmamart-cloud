const { getPool } = require('../lib/db');
const { send, bodyOf, method } = require('../lib/http');
const { requireUser } = require('../lib/auth');

module.exports = async (req, res) => {
  if (!method(req, res, ['GET', 'POST'])) return;
  try {
    const user = await requireUser(req);
    const pool = getPool();

    if (req.method === 'GET') {
      const ownerScope = user.role === 'owner';
      const result = await pool.query(
        `select s.id, s.branch_id as "branchId", b.name as "branchName",
                s.cashier_username as cashier, s.cashier_name as "cashierName",
                s.device_id as "deviceId", s.local_shift_key as "localShiftKey",
                s.status, s.opening_cash as "openingCash", s.cash_sales as "cashSales",
                s.non_cash_sales as "nonCashSales", s.expected_cash as "expectedCash",
                s.counted_cash as "countedCash", s.variance, s.sale_count as "saleCount",
                s.opened_at as "openedAt", s.closed_at as "closedAt",
                s.opened_by as "openedBy", s.closed_by as "closedBy",
                s.last_synced_at as "lastSyncedAt"
           from public.cashier_shifts s
           join public.branches b on b.organisation_id=s.organisation_id and b.id=s.branch_id
          where s.organisation_id=$1
            and ($2::boolean or s.branch_id=$3)
          order by s.opened_at desc
          limit 1000`,
        [user.organisation_id, ownerScope, user.branch_id]
      );
      return send(res, 200, { shifts: result.rows, scope: ownerScope ? 'organisation' : 'branch' });
    }

    const b = bodyOf(req);
    const key = String(b.localShiftKey || '').trim();
    const cashier = String(b.cashier || '').trim();
    const cashierName = String(b.cashierName || cashier).trim();
    const status = String(b.status || '');
    const openedAt = b.openedAt && !Number.isNaN(Date.parse(b.openedAt)) ? new Date(b.openedAt).toISOString() : null;
    const openingCash = Number(b.openingCash);

    if (!key || key.length > 180 || !cashier || cashier.length > 80 ||
        !cashierName || cashierName.length > 120 ||
        !['open', 'closed'].includes(status) || !openedAt ||
        !Number.isFinite(openingCash) || openingCash < 0) {
      return send(res, 400, { error: 'Shift details are incomplete or invalid.' });
    }
    if (!['owner', 'manager', 'cashier'].includes(user.role)) {
      return send(res, 403, { error: 'Your account cannot synchronise cashier shifts.' });
    }

    const closedAt = b.closedAt && !Number.isNaN(Date.parse(b.closedAt)) ? new Date(b.closedAt).toISOString() : null;
    const cashSales = Number.isFinite(Number(b.cashSales)) && Number(b.cashSales) >= 0 ? Number(b.cashSales) : 0;
    const expectedCash = b.expectedCash == null ? null : Number(b.expectedCash);
    const countedCash = b.countedCash == null ? null : Number(b.countedCash);
    const variance = b.variance == null ? null : Number(b.variance);
    const saleCount = Number.isSafeInteger(Number(b.saleCount)) && Number(b.saleCount) >= 0 ? Number(b.saleCount) : 0;
    const nonCash = b.nonCashSales && typeof b.nonCashSales === 'object' && !Array.isArray(b.nonCashSales) ? b.nonCashSales : {};
    const deviceId = String(b.deviceId || '').slice(0, 120);

    let targetBranchId = user.branch_id;
    if (user.role === 'owner' && b.branchId) {
      const branchCheck = await pool.query(
        'select id from public.branches where organisation_id=$1 and id=$2 and active=true',
        [user.organisation_id, b.branchId]
      );
      if (!branchCheck.rowCount) return send(res, 400, { error: 'Selected branch does not belong to this shop account.' });
      targetBranchId = branchCheck.rows[0].id;
    }
    if (user.role === 'cashier' && cashier.toLowerCase() !== user.username.toLowerCase()) {
      return send(res, 403, { error: 'Cashiers can only synchronise their own shifts.' });
    }

    const cashierUser = await pool.query(
      'select u.id from public.app_users u where u.organisation_id=$1 and lower(u.username)=lower($2) and u.active=true and (u.role=\'owner\' or exists (select 1 from public.branch_access a where a.organisation_id=u.organisation_id and a.user_id=u.id and a.branch_id=$3)) limit 1',
      [user.organisation_id, cashier, targetBranchId]
    );
    if (!cashierUser.rowCount) return send(res, 403, { error: 'This cashier does not have access to the selected branch. Create or assign the cloud staff account first.' });
    const result = await pool.query(
      `insert into public.cashier_shifts
        (organisation_id, branch_id, cashier_user_id, cashier_username, cashier_name, device_id, local_shift_key,
         status, opening_cash, cash_sales, non_cash_sales, expected_cash, counted_cash, variance,
         sale_count, opened_at, closed_at, opened_by, closed_by, last_synced_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,now())
       on conflict (organisation_id, branch_id, local_shift_key) do update set
         cashier_user_id=coalesce(excluded.cashier_user_id,public.cashier_shifts.cashier_user_id),
         cashier_name=excluded.cashier_name,
         device_id=coalesce(excluded.device_id,public.cashier_shifts.device_id),
         status=case when public.cashier_shifts.status='closed' then 'closed' else excluded.status end,
         cash_sales=case when public.cashier_shifts.status='closed' and excluded.status='open' then public.cashier_shifts.cash_sales else excluded.cash_sales end,
         non_cash_sales=case when public.cashier_shifts.status='closed' and excluded.status='open' then public.cashier_shifts.non_cash_sales else excluded.non_cash_sales end,
         expected_cash=coalesce(excluded.expected_cash,public.cashier_shifts.expected_cash),
         counted_cash=coalesce(excluded.counted_cash,public.cashier_shifts.counted_cash),
         variance=coalesce(excluded.variance,public.cashier_shifts.variance),
         sale_count=greatest(public.cashier_shifts.sale_count,excluded.sale_count),
         closed_at=coalesce(public.cashier_shifts.closed_at,excluded.closed_at),
         closed_by=coalesce(public.cashier_shifts.closed_by,excluded.closed_by),
         last_synced_at=now()
       returning id, branch_id as "branchId", cashier_username as cashier,
                 cashier_name as "cashierName", status, opened_at as "openedAt", closed_at as "closedAt"`,
      [user.organisation_id, targetBranchId, cashierUser.rows[0]?.id || null, cashier, cashierName,
       deviceId || null, key, status, openingCash, cashSales, JSON.stringify(nonCash),
       expectedCash, countedCash, variance, saleCount, openedAt, closedAt,
       String(b.openedBy || cashier).slice(0, 80), String(b.closedBy || '').slice(0, 80) || null]
    );
    return send(res, 200, { shift: result.rows[0] });
  } catch (e) {
    const status = /session|sign in|cloud user|branch access/i.test(e.message) ? 401 : 500;
    return send(res, status, { error: e.message || 'Cashier shift synchronisation failed.' });
  }
};
