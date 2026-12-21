const { getPool } = require('../lib/db');
const { send, bodyOf, method } = require('../lib/http');
const { requireUser } = require('../lib/auth');

const WRITE_ROLES = new Set(['owner','manager','storekeeper','accountant']);

async function ensureTable(pool) {
  await pool.query(`
    create table if not exists public.purchase_order_receipts (
      id uuid primary key default gen_random_uuid(),
      organisation_id uuid not null references public.organisations(id) on delete cascade,
      branch_id uuid not null,
      purchase_order_id bigint not null references public.purchase_orders(id) on delete restrict,
      idempotency_key text not null,
      receipt_number text not null,
      receipt_date date not null,
      supplier_invoice text not null default '',
      supplier_name text not null,
      subtotal numeric(14,2) not null,
      tax_total numeric(14,2) not null,
      total numeric(14,2) not null,
      lines jsonb not null,
      created_by uuid,
      created_at timestamptz not null default now(),
      unique (organisation_id, branch_id, idempotency_key),
      unique (organisation_id, branch_id, receipt_number),
      foreign key (organisation_id, branch_id) references public.branches(organisation_id,id) on delete cascade
    )
  `);
  await pool.query('create index if not exists po_receipts_order_idx on public.purchase_order_receipts(organisation_id,branch_id,purchase_order_id,created_at desc)');
}

function bad(message, statusCode=400) { return Object.assign(new Error(message), { statusCode }); }

module.exports = async (req,res) => {
  if (!method(req,res,['GET','POST'])) return;
  try {
    const user = await requireUser(req);
    if (!WRITE_ROLES.has(user.role)) return send(res,403,{error:'Your role cannot receive purchase orders.'});
    const pool = getPool();
    await ensureTable(pool);
    if (req.method === 'GET') {
      const key = String(req.query?.idempotencyKey || '').trim();
      if (!/^[A-Za-z0-9._:-]{8,180}$/.test(key)) throw bad('A valid receipt idempotency key is required.');
      const found = await pool.query(
        `select id,receipt_number as "receiptNumber",purchase_order_id as "purchaseOrderId",receipt_date as "receiptDate",
                supplier_invoice as "supplierInvoice",supplier_name as "supplierName",subtotal,tax_total as "taxTotal",total,lines,created_at as "createdAt"
           from public.purchase_order_receipts where organisation_id=$1 and branch_id=$2 and idempotency_key=$3`,
        [user.organisation_id,user.branch_id,key]
      );
      if (!found.rowCount) return send(res,404,{error:'No posted goods receipt exists for that pending key.'});
      return send(res,200,{receipt:found.rows[0],alreadyProcessed:true});
    }
    const body = bodyOf(req);
    const purchaseOrderId = Number(body.purchaseOrderId);
    const idempotencyKey = String(body.idempotencyKey || '').trim();
    const receiptDate = String(body.receiptDate || '');
    const supplierInvoice = String(body.supplierInvoice || '').trim().slice(0,120);
    if (!Number.isSafeInteger(purchaseOrderId) || purchaseOrderId < 1) throw bad('A valid purchase order is required.');
    if (!/^[A-Za-z0-9._:-]{8,180}$/.test(idempotencyKey)) throw bad('A valid receipt idempotency key is required.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(receiptDate) || Number.isNaN(Date.parse(receiptDate+'T00:00:00'))) throw bad('Enter a valid goods-received date.');
    if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 300) throw bad('Enter at least one received purchase-order line.');
    const seen = new Set();
    const client = await pool.connect();
    try {
      await client.query('begin');
      const prior = await client.query(
        `select id,receipt_number as "receiptNumber",purchase_order_id as "purchaseOrderId",receipt_date as "receiptDate",
                supplier_invoice as "supplierInvoice",supplier_name as "supplierName",subtotal,tax_total as "taxTotal",total,lines,created_at as "createdAt"
           from public.purchase_order_receipts where organisation_id=$1 and branch_id=$2 and idempotency_key=$3`,
        [user.organisation_id,user.branch_id,idempotencyKey]
      );
      if (prior.rowCount) {
        await client.query('commit');
        return send(res,200,{receipt:prior.rows[0],alreadyProcessed:true});
      }
      const found = await client.query(
        'select * from public.purchase_orders where id=$1 and organisation_id=$2 and branch_id=$3 for update',
        [purchaseOrderId,user.organisation_id,user.branch_id]
      );
      if (!found.rowCount) throw bad('Purchase order not found for this branch.',404);
      const duplicateAfterLock = await client.query(
        `select id,receipt_number as "receiptNumber",purchase_order_id as "purchaseOrderId",receipt_date as "receiptDate",
                supplier_invoice as "supplierInvoice",supplier_name as "supplierName",subtotal,tax_total as "taxTotal",total,lines,created_at as "createdAt"
           from public.purchase_order_receipts where organisation_id=$1 and branch_id=$2 and idempotency_key=$3`,
        [user.organisation_id,user.branch_id,idempotencyKey]
      );
      if (duplicateAfterLock.rowCount) { await client.query('commit'); return send(res,200,{receipt:duplicateAfterLock.rows[0],alreadyProcessed:true}); }
      const order = found.rows[0];
      if (!['ordered','partially_received'].includes(order.status)) throw bad('Only an ordered purchase order can receive stock. Draft, cancelled or fully received orders cannot be posted.',409);
      const orderLines = Array.isArray(order.lines) ? order.lines : [];
      const receiptLines = body.lines.map((input,index) => {
        const lineId = String(input.lineId || '').trim();
        if (!lineId || seen.has(lineId)) throw bad('Receipt line '+(index+1)+' is missing a unique purchase-order line reference.');
        seen.add(lineId);
        const source = orderLines.find(line => String(line.id) === lineId);
        if (!source) throw bad('Receipt line '+(index+1)+' does not belong to this purchase order.');
        const quantity = Number(input.quantity);
        const outstanding = Number(source.quantity) - Number(source.receivedQuantity || 0);
        const batchNo = String(input.batchNo || '').trim().slice(0,120);
        const expiry = String(input.expiry || '').trim();
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > outstanding) throw bad('Received quantity for '+source.name+' must be a whole number not exceeding '+outstanding+'.');
        if (!batchNo) throw bad('Enter a supplier batch / lot number for '+source.name+'.');
        if (expiry && (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || Number.isNaN(Date.parse(expiry+'T00:00:00')) || expiry < receiptDate)) throw bad('Enter a valid expiry date on or after the receipt date for '+source.name+'.');
        const unitCost = Number(source.unitCost);
        const taxRate = Number(source.taxRate || 0);
        const subtotal = Number((quantity * unitCost).toFixed(2));
        const tax = Number((subtotal * taxRate / 100).toFixed(2));
        return { lineId, productId:String(source.id), sku:String(source.sku || ''), name:String(source.name), quantity, batchNo, expiry, unitCost, taxRate, subtotal, tax, total:Number((subtotal+tax).toFixed(2)) };
      });
      for (const line of receiptLines) {
        const productRows = await client.query(
          `select record_key,payload from public.sync_records
            where organisation_id=$1 and branch_id=$2 and store_name='products'
              and (($3 <> '' and lower(coalesce(payload->>'sku',''))=lower($3))
                or ($3 = '' and lower(coalesce(payload->>'name',''))=lower($4)))
            order by updated_at desc limit 2 for update`,
          [user.organisation_id,user.branch_id,line.sku,line.name]
        );
        if (productRows.rowCount !== 1) throw bad(productRows.rowCount ? 'More than one cloud product matches '+line.name+'. Resolve duplicate SKUs before receiving.' : 'Product '+line.name+' is not synchronised to the cloud yet. Sync the product catalogue and retry.',409);
        const productRow = productRows.rows[0], product = productRow.payload || {};
        const oldStock = Math.max(0,Number(product.stock || 0)), oldCost = Math.max(0,Number(product.cost || 0));
        const stockAfter = oldStock + line.quantity;
        const averageCostAfter = stockAfter > 0 ? Number(((oldStock*oldCost+line.subtotal)/stockAfter).toFixed(4)) : line.unitCost;
        const stamp = new Date().toISOString();
        const updatedProduct = {...product,stock:stockAfter,cost:averageCostAfter,_syncUpdatedAt:stamp};
        await client.query(
          `update public.sync_records set payload=$1::jsonb,updated_at=$2
            where organisation_id=$3 and branch_id=$4 and store_name='products' and record_key=$5`,
          [JSON.stringify(updatedProduct),stamp,user.organisation_id,user.branch_id,productRow.record_key]
        );
        line.stockAfter = stockAfter;
        line.averageCostAfter = averageCostAfter;
      }
      const subtotal = Number(receiptLines.reduce((sum,line)=>sum+line.subtotal,0).toFixed(2));
      const taxTotal = Number(receiptLines.reduce((sum,line)=>sum+line.tax,0).toFixed(2));
      const total = Number((subtotal+taxTotal).toFixed(2));
      const nextLines = orderLines.map(line => {
        const received = receiptLines.find(x => x.lineId === String(line.id));
        return received ? {...line,receivedQuantity:Number(line.receivedQuantity||0)+received.quantity} : line;
      });
      const complete = nextLines.every(line => Number(line.receivedQuantity||0) >= Number(line.quantity));
      const nextStatus = complete ? 'received' : 'partially_received';
      const id = (await client.query('select gen_random_uuid() as id')).rows[0].id;
      const receiptNumber = 'GRN-' + String(id).replace(/-/g,'').slice(0,12).toUpperCase();
      const saved = await client.query(
        `insert into public.purchase_order_receipts
          (id,organisation_id,branch_id,purchase_order_id,idempotency_key,receipt_number,receipt_date,supplier_invoice,supplier_name,subtotal,tax_total,total,lines,created_by)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14)
         returning id,receipt_number as "receiptNumber",purchase_order_id as "purchaseOrderId",receipt_date as "receiptDate",
                   supplier_invoice as "supplierInvoice",supplier_name as "supplierName",subtotal,tax_total as "taxTotal",total,lines,created_at as "createdAt"`,
        [id,user.organisation_id,user.branch_id,purchaseOrderId,idempotencyKey,receiptNumber,receiptDate,supplierInvoice,order.supplier_name,subtotal,taxTotal,total,JSON.stringify(receiptLines),user.id]
      );
      await client.query(
        `update public.purchase_orders set status=$1,lines=$2::jsonb,
           received_at=case when $1='received' then coalesce(received_at,now()) else received_at end,
           updated_by=$3,updated_at=now() where id=$4`,
        [nextStatus,JSON.stringify(nextLines),user.id,purchaseOrderId]
      );
      await client.query(
        `insert into public.audit_events(organisation_id,branch_id,actor_id,event_type,entity_type,entity_id,details)
         values($1,$2,$3,'purchase_order_goods_received','purchase_order_receipt',$4,$5::jsonb)`,
        [user.organisation_id,user.branch_id,user.id,String(id),JSON.stringify({receiptNumber,purchaseOrderId,status:nextStatus,total,lineCount:receiptLines.length})]
      );
      await client.query('commit');
      return send(res,201,{receipt:saved.rows[0],alreadyProcessed:false});
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally { client.release(); }
  } catch (error) {
    const status = error.statusCode || (/session|sign in|cloud user|branch access/i.test(error.message) ? 401 : 500);
    return send(res,status,{error:error.message || 'Goods receipt could not be posted.'});
  }
};
