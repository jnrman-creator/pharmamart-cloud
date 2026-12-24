const { getPool } = require('../lib/db');
const { send, bodyOf, method } = require('../lib/http');
const { requireUser } = require('../lib/auth');

module.exports = async (req, res) => {
  if (!method(req, res, ['GET', 'POST'])) return;
  try {
    const user = await requireUser(req);
    const pool = getPool();
    if (req.method === 'POST') {
      const b = bodyOf(req);
      const eventType = String(b.eventType || '').trim().slice(0, 120);
      if (!eventType) return send(res, 400, { error: 'An audit event type is required.' });
      const details = b.details && typeof b.details === 'object' && !Array.isArray(b.details) ? b.details : {};
      const entityType = String(b.entityType || '').trim().slice(0, 80) || null;
      const entityId = String(b.entityId || '').trim().slice(0, 120) || null;
      const saved = await pool.query(
        'insert into public.audit_events(organisation_id,branch_id,actor_id,event_type,entity_type,entity_id,details) values($1,$2,$3,$4,$5,$6,$7::jsonb) returning id,created_at as "createdAt"',
        [user.organisation_id, user.branch_id, user.id, eventType, entityType, entityId, JSON.stringify(details)]
      );
      return send(res, 201, { event: saved.rows[0] });
    }
    const ownerScope = user.role === 'owner';
    const rows = await pool.query(
      'select e.id,e.event_type as "eventType",e.entity_type as "entityType",e.entity_id as "entityId",e.details,e.created_at as "createdAt",u.username as actor,b.name as "branchName" from public.audit_events e left join public.app_users u on u.id=e.actor_id left join public.branches b on b.id=e.branch_id where e.organisation_id=$1 and ($2::boolean or e.branch_id=$3) order by e.created_at desc limit 500',
      [user.organisation_id, ownerScope, user.branch_id]
    );
    return send(res, 200, { events: rows.rows, scope: ownerScope ? 'organisation' : 'branch' });
  } catch (e) {
    const status = /session|sign in|cloud user|branch access/i.test(e.message) ? 401 : 500;
    return send(res, status, { error: e.message || 'Audit request failed.' });
  }
};
