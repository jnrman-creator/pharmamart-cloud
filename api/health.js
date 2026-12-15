const { getPool } = require('../lib/db');
const { send, method } = require('../lib/http');
module.exports = async (req, res) => {
  if (!method(req, res, ['GET'])) return;
  try {
    const r = await getPool().query('select now() as server_time, current_database() as database_name');
    return send(res, 200, { ok: true, service: 'PharmaMart API', database: r.rows[0].database_name, serverTime: r.rows[0].server_time });
  } catch (e) {
    return send(res, 503, { ok: false, error: e.message || 'Database unavailable.' });
  }
};
