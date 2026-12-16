const { Pool } = require('pg');
let pool;
function getPool() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not configured on the server.');
  if (!pool) {
    const connectionUrl = new URL(process.env.DATABASE_URL);
    connectionUrl.searchParams.set('sslmode', 'verify-full');
    pool = new Pool({
      connectionString: connectionUrl.toString(),
      ssl: { rejectUnauthorized: true },
      max: 5,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000
    });
  }
  return pool;
}
module.exports = { getPool };
