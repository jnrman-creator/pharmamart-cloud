function send(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.end(JSON.stringify(body));
}
function bodyOf(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch { return {}; }
}
function method(req, res, allowed) {
  if (!allowed.includes(req.method)) { send(res, 405, { error: 'Method not allowed.' }); return false; }
  return true;
}
module.exports = { send, bodyOf, method };
