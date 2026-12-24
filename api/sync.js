const { getPool } = require('../lib/db');
const { send, bodyOf, method } = require('../lib/http');
const { requireUser } = require('../lib/auth');
const STORES = new Set(['products','sales','customers','expenses','suppliers','batches','purchases','journals','journalEntries','prescriptions','controlled','adr','branches','customerPayments','supplierPayments','supplierInvoices','supplierAllocations','supplierReconciliations','claims','returns','stockMovements']);
const ROLE_STORES = {
  owner: new Set([...STORES]), manager: new Set([...STORES]),
  pharmacist: new Set(['products','sales','customers','batches','prescriptions','controlled','adr','claims','returns','stockMovements']),
  technician: new Set(['products','sales','customers','batches','prescriptions','returns']),
  cashier: new Set(['products','sales','customers','batches','customerPayments','returns']),
  mart_attendant: new Set(['products','sales','customers','batches','returns']),
  storekeeper: new Set(['products','batches','purchases','suppliers','stockMovements']),
  accountant: new Set(['products','batches','sales','customers','expenses','suppliers','purchases','journals','journalEntries','customerPayments','supplierPayments','supplierInvoices','supplierAllocations','supplierReconciliations','claims','stockMovements'])
};
let storeConstraintReady;
async function ensureStockMovementStoreConstraint(pool) {
  if (!storeConstraintReady) {
    storeConstraintReady = pool.query(`DO $m$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.sync_records'::regclass AND conname='sync_records_store_name_check' AND (pg_get_constraintdef(oid) NOT LIKE '%stockMovements%' OR pg_get_constraintdef(oid) NOT LIKE '%supplierInvoices%' OR pg_get_constraintdef(oid) NOT LIKE '%supplierAllocations%' OR pg_get_constraintdef(oid) NOT LIKE '%supplierReconciliations%')) THEN
        ALTER TABLE public.sync_records DROP CONSTRAINT sync_records_store_name_check;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.sync_records'::regclass AND conname='sync_records_store_name_check') THEN
        ALTER TABLE public.sync_records ADD CONSTRAINT sync_records_store_name_check CHECK (store_name IN ('products','sales','customers','expenses','suppliers','batches','purchases','journals','journalEntries','prescriptions','controlled','adr','branches','customerPayments','supplierPayments','supplierInvoices','supplierAllocations','supplierReconciliations','claims','returns','stockMovements'));
      END IF;
    END $m$`).catch(error => { storeConstraintReady = null; throw error; });
  }
  return storeConstraintReady;
}
const READ_ROLE_STORES = {
  owner: new Set([...STORES]), manager: new Set([...STORES]),
  pharmacist: new Set(['products','sales','customers','batches','prescriptions','controlled','adr','claims','returns','stockMovements']),
  technician: new Set(['products','sales','customers','batches','prescriptions','returns']),
  cashier: new Set(['products','sales','customers','batches','customerPayments','returns']),
  mart_attendant: new Set(['products','sales','customers','batches','returns']),
  storekeeper: new Set(['products','batches','purchases','suppliers','sales','stockMovements']),
  accountant: new Set(['products','batches','sales','customers','expenses','suppliers','purchases','journals','journalEntries','customerPayments','supplierPayments','supplierInvoices','supplierAllocations','supplierReconciliations','claims','stockMovements'])
};
function roleKey(user) {
  return String(user.role || '').toLowerCase().replace(/[ -]+/g, '_');
}
function canReadStore(user, store) {
  return Boolean(READ_ROLE_STORES[roleKey(user)]?.has(store));
}
module.exports = async (req, res) => {
  if (!method(req, res, ['GET','POST'])) return;
  try {
    const user = await requireUser(req);
    const pool = getPool();
    await ensureStockMovementStoreConstraint(pool);
    if (req.method === 'GET') {
      const store = String(req.query?.store || '');
      if (!STORES.has(store)) return send(res, 400, { error: 'Unknown or unsupported data store.' });
      if (!canReadStore(user, store)) return send(res, 403, { error: 'Your account role cannot read this data section.' });
      const since = req.query?.since ? new Date(String(req.query.since)) : null;
      const rawOffset = Number(req.query?.offset || 0);
      const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
      const args = [user.organisation_id, user.branch_id, store];
      let filter = '';
      if (since && !Number.isNaN(since.getTime())) { args.push(since.toISOString()); filter = ' and updated_at > $4'; }
      const limitParam = args.length + 1, offsetParam = args.length + 2;
      const r = await pool.query(
        `select record_key,payload,updated_at,deleted_at from public.sync_records
          where organisation_id=$1 and branch_id=$2 and store_name=$3${filter}
          order by updated_at asc,record_key asc limit ${limitParam} offset ${offsetParam}`, [...args,1000,offset]
      );
      return send(res, 200, { records: r.rows, nextOffset: r.rows.length === 1000 ? offset + 1000 : null, branch: { id: user.branch_id, name: user.branch_name }, organisationId: user.organisation_id });
    }
    const b = bodyOf(req);
    if (!Array.isArray(b.records) || b.records.length > 500) return send(res, 400, { error: 'Send a records array containing no more than 500 items per request.' });
    const allowedStores = ROLE_STORES[roleKey(user)] || new Set();
    for (const row of b.records) {
      const store = String(row?.store_name || '');
      if (STORES.has(store) && !allowedStores.has(store)) return send(res, 403, { error: 'Your account role cannot write to the ' + store + ' data section.' });
    }
    const client = await pool.connect();
    let saved = 0;
    try {
      await client.query('begin');
      for (const row of b.records) {
        const store = String(row.store_name || '');
        const key = String(row.record_key || '');
        if (!STORES.has(store) || !key || key.length > 200 || !row.payload || typeof row.payload !== 'object' || Array.isArray(row.payload)) continue;
        const stamp = row.updated_at && !Number.isNaN(new Date(row.updated_at).getTime()) ? new Date(row.updated_at).toISOString() : new Date().toISOString();
        const deleted = row.deleted_at && !Number.isNaN(new Date(row.deleted_at).getTime()) ? new Date(row.deleted_at).toISOString() : null;
        const serialized = JSON.stringify(row.payload);
        if (!serialized || Buffer.byteLength(serialized, 'utf8') > 512 * 1024) { const error = new Error('A synchronised record exceeds the 512 KB safety limit.'); error.statusCode = 413; throw error; }
        const r = await client.query(
          `insert into public.sync_records(organisation_id,branch_id,store_name,record_key,payload,updated_at,deleted_at)
           values($1,$2,$3,$4,$5::jsonb,$6,$7)
           on conflict(organisation_id,branch_id,store_name,record_key) do update
             set payload=excluded.payload,updated_at=excluded.updated_at,deleted_at=excluded.deleted_at
           where excluded.updated_at >= public.sync_records.updated_at`,
          [user.organisation_id, user.branch_id, store, key, JSON.stringify(row.payload), stamp, deleted]
        );
        if (r.rowCount) saved++;
      }
      await client.query('commit');
    } catch (e) { await client.query('rollback'); throw e; }
    finally { client.release(); }
    return send(res, 200, { saved, branchId: user.branch_id });
  } catch (e) {
    const status = e.statusCode || (/session|sign in|cloud user|branch access/i.test(e.message) ? 401 : 500);
    return send(res, status, { error: e.message || 'Cloud synchronisation failed.' });
  }
};
