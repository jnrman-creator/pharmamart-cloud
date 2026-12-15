const crypto = require('crypto');
const { getPool } = require('../../lib/db');
const { send, bodyOf, method } = require('../../lib/http');
const { passwordHash, issueToken } = require('../../lib/auth');
function slugify(s) { return String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36); }
module.exports = async (req, res) => {
  if (!method(req, res, ['POST'])) return;
  const b = bodyOf(req);
  const organisationName = String(b.organisationName || '').trim();
  const branchName = String(b.branchName || 'Main Branch').trim();
  const fullName = String(b.fullName || '').trim();
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  if (organisationName.length < 2 || fullName.length < 2 || username.length < 3 || password.length < 12) return send(res, 400, { error: 'Enter a business name, owner name, username (at least 3 characters) and password (at least 12 characters).' });
  if (organisationName.length > 120 || fullName.length > 120 || username.length > 60 || branchName.length > 100) return send(res, 400, { error: 'One or more fields are too long.' });
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('begin');
    const slug = (slugify(organisationName) || 'pharmamart') + '-' + crypto.randomBytes(3).toString('hex');
    const org = await client.query(
      `insert into public.organisations(name,slug,country_code,currency_code) values($1,$2,'GH','GHS') returning id,name,slug,currency_code`,
      [organisationName, slug]
    );
    const branch = await client.query(
      `insert into public.branches(organisation_id,code,name) values($1,'MAIN',$2) returning id,name,code`,
      [org.rows[0].id, branchName]
    );
    const salt = crypto.randomBytes(16).toString('hex');
    const user = await client.query(
      `insert into public.app_users(organisation_id,username,full_name,password_salt,password_hash,role)
       values($1,$2,$3,$4,$5,'owner') returning id,organisation_id,username,full_name,role`,
      [org.rows[0].id, username, fullName, salt, passwordHash(password, salt)]
    );
    await client.query(
      `insert into public.branch_access(organisation_id,branch_id,user_id) values($1,$2,$3)`,
      [org.rows[0].id, branch.rows[0].id, user.rows[0].id]
    );
    await client.query('commit');
    const token = issueToken(user.rows[0], branch.rows[0]);
    return send(res, 201, { token, organisation: org.rows[0], branch: branch.rows[0], user: { id: user.rows[0].id, username: user.rows[0].username, fullName: user.rows[0].full_name, role: user.rows[0].role } });
  } catch (e) {
    await client.query('rollback');
    const duplicate = e.code === '23505';
    return send(res, duplicate ? 409 : 500, { error: duplicate ? 'A shop with this generated account code or username already exists. Try again with a different username.' : 'Could not create the shop account.' });
  } finally { client.release(); }
};
