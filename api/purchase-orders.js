const { getPool } = require('../lib/db');
const { send, bodyOf, method } = require('../lib/http');
const { requireUser } = require('../lib/auth');

const WRITE_ROLES = new Set(['owner', 'manager', 'storekeeper', 'accountant']);
const READ_ROLES = new Set([...WRITE_ROLES, 'pharmacist']);
const STATUSES = new Set(['draft', 'ordered', 'partially_received', 'received', 'cancelled']);

async function ensureTable(pool) {
  await pool.query(`
    create table if not exists public.purchase_orders (
      id bigserial primary key,
      organisation_id uuid not null references public.organisations(id) on delete cascade,
      branch_id uuid not null,
      supplier_key text not null,
      supplier_name text not null,
      supplier_reference text,
      external_key text not null,
      status text not null default 'draft' check (status in ('draft','ordered','partially_received','received','cancelled')),
      currency_code text not null default 'GHS',
      notes text not null default '',
      lines jsonb not null default '[]'::jsonb,
      subtotal numeric(14,2) not null default 0,
      tax_total numeric(14,2) not null default 0,
      total numeric(14,2) not null default 0,
      received_at timestamptz,
      created_by uuid,
      updated_by uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (organisation_id, branch_id, external_key),
      foreign key (organisation_id, branch_id) references public.branches(organisation_id,id) on delete cascade
    )
  `);
  await pool.query('create index if not exists purchase_orders_branch_updated_idx on public.purchase_orders(organisation_id,branch_id,updated_at desc)');
}

function cleanLines(lines) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 300) throw Object.assign(new Error('Add between 1 and 300 purchase order lines.'), { statusCode: 400 });
  return lines.map((line, index) => {
    const name = String(line.name || line.productName || '').trim().slice(0,160);
    const sku = String(line.sku || '').trim().slice(0,80);
    const quantity = Number(line.quantity);
    const unitCost = Number(line.unitCost ?? line.cost);
    const taxRate = Number(line.taxRate || 0);
    if (!name || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unitCost) || unitCost < 0 ||
        !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
      throw Object.assign(new Error('Purchase line ' + (index + 1) + ' has invalid product, quantity, cost or tax.'), { statusCode: 400 });
    }
    const receivedQuantity = Number(line.receivedQuantity || 0);
    if (!Number.isFinite(receivedQuantity) || receivedQuantity < 0 || receivedQuantity > quantity) {
      throw Object.assign(new Error('Purchase line ' + (index + 1) + ' has an invalid received quantity.'), { statusCode: 400 });
    }
    const lineSubtotal = quantity * unitCost;
    const tax = lineSubtotal * taxRate / 100;
    return { id: String(line.id || sku || (index + 1)).slice(0,100), name, sku, quantity, unitCost, taxRate, receivedQuantity, subtotal: Number(lineSubtotal.toFixed(2)), tax: Number(tax.toFixed(2)), total: Number((lineSubtotal + tax).toFixed(2)) };
  });
}

module.exports = async (req, res) => {
  if (!method(req, res, ['GET','POST','PATCH'])) return;
  try {
    const user = await requireUser(req);
    if (req.method === 'GET' && !READ_ROLES.has(user.role)) return send(res, 403, { error: 'Your role cannot view purchase orders.' });
    if (req.method !== 'GET' && !WRITE_ROLES.has(user.role)) return send(res, 403, { error: 'Your role cannot manage purchase orders.' });
    const pool = getPool();
    await ensureTable(pool);

    if (req.method === 'GET') {
      const status = String(req.query?.status || '');
      const args = [user.organisation_id, user.branch_id];
      let filter = '';
      if (status && STATUSES.has(status)) { args.push(status); filter = ' and status=$3'; }
      const result = await pool.query(
        `select id,supplier_key as "supplierKey",supplier_name as "supplierName",supplier_reference as "supplierReference",
                external_key as "externalKey",status,currency_code as "currencyCode",notes,lines,
                subtotal,tax_total as "taxTotal",total,received_at as "receivedAt",
                created_at as "createdAt",updated_at as "updatedAt"
           from public.purchase_orders where organisation_id=$1 and branch_id=$2${filter}
          order by updated_at desc limit 500`, args
      );
      return send(res, 200, { purchaseOrders: result.rows });
    }

    const body = bodyOf(req);
    const client = await pool.connect();
    try {
      await client.query('begin');
      if (req.method === 'POST') {
        const supplierKey = String(body.supplierKey || body.supplierId || '').trim().slice(0,120);
        const supplierName = String(body.supplierName || '').trim().slice(0,160);
        const externalKey = String(body.externalKey || '').trim().slice(0,180);
        if (!supplierKey || !supplierName || !externalKey) throw Object.assign(new Error('Supplier and a unique purchase order reference are required.'), { statusCode: 400 });
        const lines = cleanLines(body.lines);
        const subtotal = Number(lines.reduce((sum, line) => sum + line.subtotal, 0).toFixed(2));
        const taxTotal = Number(lines.reduce((sum, line) => sum + line.tax, 0).toFixed(2));
        const total = Number((subtotal + taxTotal).toFixed(2));
        const status = body.status === 'ordered' ? 'ordered' : 'draft';
        const saved = await client.query(
          `insert into public.purchase_orders
            (organisation_id,branch_id,supplier_key,supplier_name,supplier_reference,external_key,status,currency_code,notes,lines,subtotal,tax_total,total,created_by,updated_by)
           values($1,$2,$3,$4,$5,$6,$7,'GHS',$8,$9::jsonb,$10,$11,$12,$13,$13)
           on conflict(organisation_id,branch_id,external_key) do nothing
           returning id,external_key as "externalKey",status,total,created_at as "createdAt"`,
          [user.organisation_id,user.branch_id,supplierKey,supplierName,String(body.supplierReference || '').slice(0,120),externalKey,status,String(body.notes || '').slice(0,2000),JSON.stringify(lines),subtotal,taxTotal,total,user.id]
        );
        if (!saved.rowCount) throw Object.assign(new Error('That purchase order reference already exists. Refresh the list before trying again.'), { statusCode: 409 });
        await client.query(
          `insert into public.audit_events(organisation_id,branch_id,actor_id,event_type,entity_type,entity_id,details)
           values($1,$2,$3,'purchase_order_created','purchase_order',$4,$5::jsonb)`,
          [user.organisation_id,user.branch_id,user.id,String(saved.rows[0].id),JSON.stringify({status,total,supplierName})]
        );
        await client.query('commit');
        return send(res, 201, { purchaseOrder: saved.rows[0] });
      }

      const id = Number(body.id);
      if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('A valid purchase order ID is required.'), { statusCode: 400 });
      const found = await client.query('select * from public.purchase_orders where id=$1 and organisation_id=$2 and branch_id=$3 for update', [id,user.organisation_id,user.branch_id]);
      if (!found.rowCount) throw Object.assign(new Error('Purchase order not found for this branch.'), { statusCode: 404 });
      const order = found.rows[0];
      const action = String(body.action || '');
      let nextStatus = order.status;
      let lines = order.lines;
      if (action === 'mark_ordered') {
        if (order.status !== 'draft') throw Object.assign(new Error('Only draft purchase orders can be marked as ordered.'), { statusCode: 409 });
        nextStatus = 'ordered';
      } else if (action === 'receive') {
        if (!['ordered','partially_received'].includes(order.status)) throw Object.assign(new Error('Only ordered purchase orders can receive goods.'), { statusCode: 409 });
        const received = body.received;
        if (!Array.isArray(received) || !received.length) throw Object.assign(new Error('Enter the quantities received for this delivery.'), { statusCode: 400 });
        const quantities = new Map(received.map(x => [String(x.lineId), Number(x.quantity)]));
        lines = order.lines.map(line => {
          if (!quantities.has(String(line.id))) return line;
          const quantity = quantities.get(String(line.id));
          if (!Number.isFinite(quantity) || quantity < 0 || line.receivedQuantity + quantity > line.quantity) throw Object.assign(new Error('Received quantity exceeds the outstanding quantity for ' + line.name + '.'), { statusCode: 400 });
          return { ...line, receivedQuantity: line.receivedQuantity + quantity };
        });
        const complete = lines.every(line => line.receivedQuantity >= line.quantity);
        nextStatus = complete ? 'received' : 'partially_received';
      } else if (action === 'cancel') {
        if (!['draft','ordered'].includes(order.status) || order.lines.some(line => line.receivedQuantity > 0)) throw Object.assign(new Error('This purchase order cannot be cancelled after goods have been received.'), { statusCode: 409 });
        nextStatus = 'cancelled';
      } else {
        throw Object.assign(new Error('Choose mark_ordered, receive or cancel.'), { statusCode: 400 });
      }
      const updated = await client.query(
        `update public.purchase_orders set status=$1,lines=$2::jsonb,
           received_at=case when $1='received' then coalesce(received_at,now()) else received_at end,
           updated_by=$3,updated_at=now() where id=$4
         returning id,status,lines,received_at as "receivedAt",updated_at as "updatedAt"`,
        [nextStatus,JSON.stringify(lines),user.id,id]
      );
      await client.query(
        `insert into public.audit_events(organisation_id,branch_id,actor_id,event_type,entity_type,entity_id,details)
         values($1,$2,$3,$4,'purchase_order',$5,$6::jsonb)`,
        [user.organisation_id,user.branch_id,user.id,'purchase_order_'+action,String(id),JSON.stringify({status:nextStatus})]
      );
      await client.query('commit');
      return send(res, 200, { purchaseOrder: updated.rows[0] });
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally { client.release(); }
  } catch (error) {
    const status = error.statusCode || (/session|sign in|cloud user|branch access/i.test(error.message) ? 401 : 500);
    return send(res, status, { error: error.message || 'Purchase order request failed.' });
  }
};
