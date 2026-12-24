const { getPool } = require('../lib/db');
const { send, bodyOf, method } = require('../lib/http');
const { requireUser } = require('../lib/auth');
const crypto = require('crypto');

const STORES = ['products','sales','customers','expenses','suppliers','batches','purchases','journals','journalEntries','prescriptions','controlled','adr','branches','customerPayments','supplierPayments','supplierInvoices','supplierAllocations','supplierReconciliations','claims','returns','stockMovements'];
async function ensureTable(pool) {
  await pool.query(`
    create table if not exists public.cloud_backups (
      id bigserial primary key,
      organisation_id uuid not null,
      branch_id uuid not null,
      created_by uuid,
      label varchar(120) not null default 'Cloud backup',
      record_count integer not null default 0,
      payload jsonb not null,
      created_at timestamptz not null default now()
    )
  `);
  await pool.query('create index if not exists cloud_backups_scope_created_idx on public.cloud_backups(organisation_id, branch_id, created_at desc)');
  await pool.query('alter table public.cloud_backups add column if not exists checksum text');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function checksum(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

module.exports = async (req, res) => {
  if (!method(req, res, ['GET','POST'])) return;
  try {
    const user = await requireUser(req);
    if (!['owner','manager'].includes(String(user.role).toLowerCase())) return send(res, 403, { error: 'Only the shop owner or a manager can manage cloud backups.' });
    const pool = getPool();
    await ensureTable(pool);
    if (req.method === 'POST') {
      const body = bodyOf(req);
      const label = String(body.label || 'Cloud backup').trim().slice(0,120) || 'Cloud backup';
      const result = await pool.query(
        `select store_name, payload from public.sync_records where organisation_id=$1 and branch_id=$2 and deleted_at is null order by store_name, updated_at asc`,
        [user.organisation_id, user.branch_id]
      );
      const stores = Object.fromEntries(STORES.map(name => [name, []]));
      for (const row of result.rows) if (Object.prototype.hasOwnProperty.call(stores, row.store_name)) stores[row.store_name].push(row.payload);
      const shiftsResult = await pool.query('select * from public.cashier_shifts where organisation_id=$1 and branch_id=$2 order by opened_at asc', [user.organisation_id, user.branch_id]);
      const cashierShifts = shiftsResult.rows;
      const recordCount = Object.values(stores).reduce((n, rows) => n + rows.length, 0) + cashierShifts.length;
      const snapshot = { app: 'PharmaMart', version: 2, createdAt: new Date().toISOString(), organisationId: user.organisation_id, branchId: user.branch_id, stores, cashierShifts };
      const digest = checksum(snapshot);
      const saved = await pool.query(
        `insert into public.cloud_backups(organisation_id,branch_id,created_by,label,record_count,payload,checksum) values($1,$2,$3,$4,$5,$6::jsonb,$7) returning id,created_at,record_count,label`,
        [user.organisation_id,user.branch_id,user.id,label,recordCount,JSON.stringify(snapshot),digest]
      );
      await pool.query('delete from public.cloud_backups where organisation_id=$1 and branch_id=$2 and id not in (select id from public.cloud_backups where organisation_id=$1 and branch_id=$2 order by created_at desc limit 30)', [user.organisation_id,user.branch_id]);
      return send(res, 201, { backup: saved.rows[0], recordCount, integrity: 'sha256' });
    }
    const id = req.query?.id ? Number(req.query.id) : 0;
    if (id) {
      if (!Number.isSafeInteger(id) || id < 1) return send(res, 400, { error: 'Invalid backup ID.' });
      const result = await pool.query(
        `select id,created_at,record_count,label,payload,checksum from public.cloud_backups where id=$1 and organisation_id=$2 and branch_id=$3 limit 1`,
        [id,user.organisation_id,user.branch_id]
      );
      if (!result.rowCount) return send(res, 404, { error: 'Cloud backup not found for this branch.' });
      const row = result.rows[0];
      if (!row.payload || row.payload.app !== 'PharmaMart' || !row.payload.stores || typeof row.payload.stores !== 'object' || Array.isArray(row.payload.stores)) return send(res, 422, { error: 'The selected cloud backup is incomplete or invalid.' });
      for (const name of STORES) if (!Array.isArray(row.payload.stores[name] || [])) return send(res, 422, { error: 'The selected cloud backup contains an invalid ' + name + ' section.' });
      const integrity = row.checksum ? (checksum(row.payload) === row.checksum ? 'verified' : 'failed') : 'legacy-unverified';
      if (integrity === 'failed') return send(res, 422, { error: 'Cloud backup integrity verification failed. The backup was not returned for restore.' });
      return send(res, 200, { backup: { id: row.id, createdAt: row.created_at, recordCount: row.record_count, label: row.label, stores: row.payload.stores, cashierShifts: row.payload.cashierShifts || [], integrity } });
    }
    const result = await pool.query(
      `select id,created_at,record_count,label from public.cloud_backups where organisation_id=$1 and branch_id=$2 order by created_at desc limit 20`,
      [user.organisation_id,user.branch_id]
    );
    return send(res, 200, { backups: result.rows.map(row => ({ id: row.id, createdAt: row.created_at, recordCount: row.record_count, label: row.label })) });
  } catch (e) {
    const status = /session|sign in|cloud user|branch access/i.test(e.message) ? 401 : 500;
    return send(res, status, { error: e.message || 'Cloud backup request failed.' });
  }
};
