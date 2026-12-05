/**
 * Vetiko browser test preview — an in-browser stand-in for Supabase.
 *
 * Runs the REAL migrations in PGlite (Postgres compiled to WebAssembly) and
 * answers the small subset of the PostgREST + GoTrue HTTP API the app uses.
 * Every query runs as the `anon` or `authenticated` role with the user's id set,
 * so the real Row Level Security policies and booking functions decide everything.
 *
 * TEST PREVIEW ONLY. Sign-in accepts any 6-digit code. Never ship this.
 */

const json = (status, body, extra = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extra },
  });

const b64url = (o) =>
  btoa(unescape(encodeURIComponent(JSON.stringify(o)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => JSON.parse(decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/')))));
async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const makeToken = (claims) => `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(claims)}.preview`;

function splitTop(s, sep = ',') {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** "id, shop:shops!inner(id, name), barber_services(x)" → tree */
function parseSelect(sel) {
  const node = { star: false, cols: [], embeds: [] };
  for (const item of splitTop(sel.replace(/\s+/g, ' '))) {
    const m = item.match(/^(?:([\w]+):)?([\w]+)(!inner)?\((.*)\)$/s);
    if (m) {
      node.embeds.push({ alias: m[1] || m[2], table: m[2], inner: !!m[3], node: parseSelect(m[4]) });
    } else if (item === '*') node.star = true;
    else {
      const [a, c] = item.includes(':') ? item.split(':') : [item, item];
      node.cols.push({ alias: a.trim(), col: c.trim() });
    }
  }
  return node;
}

const q = (id) => `"${id.replace(/"/g, '""')}"`;

export async function createBackend({ PGlite, btree_gist, sql, dataDir }) {
  let db;
  try {
    const opts = btree_gist ? { extensions: { btree_gist } } : {};
    db = dataDir ? await PGlite.create(dataDir, opts) : await PGlite.create(opts);
  } catch {
    db = await PGlite.create(btree_gist ? { extensions: { btree_gist } } : {}); // storage blocked → in-memory
  }
  await db.exec(`set timezone = 'UTC'`);
  const installed = (await db.query(`select to_regclass('public.shops') is not null as ok`)).rows[0].ok;
  if (!installed) for (const chunk of sql) await db.exec(chunk);

  // Relationship + function metadata from the catalog
  const fks = (
    await db.query(`
      select c.relname as tbl, a.attname as col, rc.relname as ref, ra.attname as refcol
        from pg_constraint k
        join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
        join pg_class rc on rc.oid = k.confrelid
        join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
        join pg_attribute ra on ra.attrelid = k.confrelid and ra.attnum = k.confkey[1]
       where k.contype = 'f' and n.nspname = 'public' and cardinality(k.conkey) = 1`)
  ).rows;
  const fns = Object.fromEntries(
    (
      await db.query(`
        select p.proname as name, p.proretset as setof, t.typtype as kind, t.typname as rettype,
               coalesce(p.proargnames, '{}') as argnames,
               array(select format_type(x, null) from unnest(p.proargtypes) x) as argtypes
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_type t on t.oid = p.prorettype
         where n.nspname = 'public'`)
    ).rows.map((r) => [r.name, r]),
  );

  function relation(parent, child) {
    const many2one = fks.find((f) => f.tbl === parent && f.ref === child);
    if (many2one) return { kind: 'one', parentCol: many2one.col, childCol: many2one.refcol };
    const one2many = fks.find((f) => f.tbl === child && f.ref === parent);
    if (one2many) return { kind: 'many', parentCol: one2many.refcol, childCol: one2many.col };
    throw Object.assign(new Error(`Could not find a relationship between '${parent}' and '${child}'`), { code: 'PGRST200' });
  }

  function condition(alias, key, raw, params) {
    let neg = false;
    let v = raw;
    if (v.startsWith('not.')) {
      neg = true;
      v = v.slice(4);
    }
    const dot = v.indexOf('.');
    const op = v.slice(0, dot);
    const val = v.slice(dot + 1);
    const col = `${alias}.${q(key)}`;
    const p = (x) => {
      params.push(x);
      return `$${params.length}`;
    };
    let sqlc;
    switch (op) {
      case 'eq': sqlc = `${col}::text = ${p(val)}`; break;
      case 'neq': sqlc = `${col}::text <> ${p(val)}`; break;
      case 'gt': sqlc = `${col} > ${p(val)}`; break;
      case 'gte': sqlc = `${col} >= ${p(val)}`; break;
      case 'lt': sqlc = `${col} < ${p(val)}`; break;
      case 'lte': sqlc = `${col} <= ${p(val)}`; break;
      case 'like': sqlc = `${col}::text like ${p(val.replace(/\*/g, '%'))}`; break;
      case 'ilike': sqlc = `${col}::text ilike ${p(val.replace(/\*/g, '%'))}`; break;
      case 'is': sqlc = `${col} is ${val === 'null' ? 'null' : val === 'true' ? 'true' : 'false'}`; break;
      case 'in': {
        const items = splitTop(val.replace(/^\(|\)$/g, '')).map((x) => x.replace(/^"|"$/g, ''));
        sqlc = items.length ? `${col}::text in (${items.map(p).join(',')})` : 'false';
        break;
      }
      default:
        throw Object.assign(new Error(`Unsupported operator ${op}`), { code: 'PGRST100' });
    }
    return neg ? `not (${sqlc})` : sqlc;
  }

  function orGroup(alias, raw, params) {
    const parts = splitTop(raw.replace(/^\(|\)$/g, '')).map((part) => {
      const dot = part.indexOf('.');
      return condition(alias, part.slice(0, dot), part.slice(dot + 1), params);
    });
    return `(${parts.join(' or ')})`;
  }

  let n = 0;
  /** jsonb object for one row of `table` aliased `alias`, with embeds */
  function objectExpr(table, alias, node, filters, params, path) {
    const pairs = [];
    for (const c of node.cols) pairs.push(`'${c.alias}', ${alias}.${q(c.col)}`);
    const inners = [];
    for (const e of node.embeds) {
      const rel = relation(table, e.table);
      const ca = `t${++n}`;
      const sub = path ? `${path}.${e.alias}` : e.alias;
      const where = [`${ca}.${q(rel.childCol)} = ${alias}.${q(rel.parentCol)}`];
      for (const [k, v] of filters) {
        if (k.startsWith(sub + '.') && !k.slice(sub.length + 1).includes('.')) {
          where.push(condition(ca, k.slice(sub.length + 1), v, params));
        }
      }
      const inner = objectExpr(e.table, ca, e.node, filters, params, sub);
      const from = `from public.${q(e.table)} ${ca} where ${where.join(' and ')}`;
      pairs.push(
        rel.kind === 'one'
          ? `'${e.alias}', (select ${inner} ${from} limit 1)`
          : `'${e.alias}', coalesce((select jsonb_agg(${inner}) ${from}), '[]'::jsonb)`,
      );
      if (e.inner) inners.push(`exists (select 1 ${from})`);
    }
    const base = node.star ? `to_jsonb(${alias})` : `'{}'::jsonb`;
    const obj = pairs.length ? `${base} || jsonb_build_object(${pairs.join(', ')})` : base;
    return Object.assign(new String(obj), { inners });
  }

  function whereFor(alias, filters, params) {
    const w = [];
    for (const [k, v] of filters) {
      if (k === 'or') w.push(orGroup(alias, v, params));
      else if (!k.includes('.')) w.push(condition(alias, k, v, params));
    }
    return w;
  }

  async function asUser(token, fn) {
    let claims = { role: 'anon' };
    try {
      claims = unb64url(token.split('.')[1]);
    } catch {}
    return db.transaction(async (tx) => {
      if (claims.sub) {
        // Recreate the preview user if the in-memory database was reset.
        await tx.query(
          `insert into auth.users (id, email) select $1::uuid, $2 where not exists (select 1 from auth.users where id = $1::uuid)`,
          [claims.sub, claims.email ?? null],
        );
      }
      await tx.exec(`set local role ${claims.role === 'authenticated' && claims.sub ? 'authenticated' : 'anon'}`);
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [claims.sub ?? '']);
      return fn(tx);
    });
  }

  const pgError = (e) => {
    const status = e.code === '42501' ? 403 : e.code === '28000' ? 401 : e.code === 'PGRST200' ? 400 : 400;
    return json(status, { code: e.code ?? 'PGRST000', message: e.message, details: e.detail ?? null, hint: e.hint ?? null });
  };

  async function rest(method, table, url, headers, body) {
    const token = (headers.get('authorization') || '').replace(/^Bearer /i, '');
    const sp = url.searchParams;
    const filters = [...sp.entries()].filter(([k]) => !['select', 'order', 'limit', 'offset', 'columns', 'on_conflict'].includes(k));
    const wantObject = (headers.get('accept') || '').includes('vnd.pgrst.object');
    const prefer = headers.get('prefer') || '';

    if (table.startsWith('rpc/')) {
      const fname = table.slice(4);
      const f = fns[fname];
      if (!f) return json(404, { code: 'PGRST202', message: `Could not find the function public.${fname}` });
      const args = body ? JSON.parse(body) : Object.fromEntries(sp.entries());
      const params = [];
      const named = Object.entries(args)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => {
          const i = f.argnames.indexOf(k);
          if (i < 0) throw Object.assign(new Error(`Unknown argument ${k} for ${fname}`), { code: 'PGRST202' });
          params.push(v === null ? null : Array.isArray(v) ? `{${v.join(',')}}` : typeof v === 'object' ? JSON.stringify(v) : String(v));
          return `${q(k)} => $${params.length}::${f.argtypes[i]}`;
        })
        .join(', ');
      const call = `public.${q(fname)}(${named})`;
      return asUser(token, async (tx) => {
        if (f.rettype === 'void') {
          await tx.query(`select ${call}`, params);
          return new Response(null, { status: 204 });
        }
        const sqlText = f.setof
          ? `select coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb) as j from ${call} r`
          : f.kind === 'c'
            ? `select to_jsonb(r) as j from ${call} r`
            : `select to_jsonb(${call}) as j`;
        const r = await tx.query(sqlText, params);
        return json(200, r.rows[0]?.j ?? null);
      });
    }

    if (method === 'GET' || method === 'HEAD') {
      const params = [];
      n = 0;
      const node = parseSelect(sp.get('select') || '*');
      const obj = objectExpr(table, 't0', node, filters, params, '');
      const where = [...whereFor('t0', filters, params), ...obj.inners];
      const order = (sp.get('order') || '')
        .split(',')
        .filter(Boolean)
        .map((o) => {
          const [c, dir, nulls] = o.split('.');
          return `t0.${q(c)} ${dir === 'desc' ? 'desc' : 'asc'}${nulls === 'nullslast' ? ' nulls last' : nulls === 'nullsfirst' ? ' nulls first' : ''}`;
        });
      const lim = sp.get('limit') ? ` limit ${parseInt(sp.get('limit'), 10)}` : '';
      const off = sp.get('offset') ? ` offset ${parseInt(sp.get('offset'), 10)}` : '';
      const text = `select ${obj} as j from public.${q(table)} t0${where.length ? ' where ' + where.join(' and ') : ''}${
        order.length ? ' order by ' + order.join(', ') : ''
      }${lim}${off}`;
      return asUser(token, async (tx) => {
        const rows = (await tx.query(text, params)).rows.map((r) => r.j);
        if (wantObject) {
          if (rows.length !== 1)
            return json(406, {
              code: 'PGRST116',
              message: 'JSON object requested, multiple (or no) rows returned',
              details: `The result contains ${rows.length} rows`,
              hint: null,
            });
          return json(200, rows[0]);
        }
        return json(200, rows);
      });
    }

    if (method === 'PATCH' || method === 'POST' || method === 'DELETE') {
      const params = [];
      const payload = body ? JSON.parse(body) : {};
      const returning = prefer.includes('return=representation') ? ' returning to_jsonb(t0) as j' : '';
      let text;
      if (method === 'PATCH') {
        const sets = Object.entries(payload).map(([k, v]) => {
          params.push(v === null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));
          return `${q(k)} = $${params.length}`;
        });
        const where = whereFor('t0', filters, params);
        text = `update public.${q(table)} as t0 set ${sets.join(', ')}${where.length ? ' where ' + where.join(' and ') : ''}${returning}`;
      } else if (method === 'DELETE') {
        const where = whereFor('t0', filters, params);
        text = `delete from public.${q(table)} as t0${where.length ? ' where ' + where.join(' and ') : ''}${returning}`;
      } else {
        const rows = Array.isArray(payload) ? payload : [payload];
        const cols = Object.keys(rows[0] || {});
        const values = rows.map(
          (r) =>
            `(${cols
              .map((c) => {
                const v = r[c];
                params.push(v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));
                return `$${params.length}`;
              })
              .join(', ')})`,
        );
        text = `insert into public.${q(table)} as t0 (${cols.map(q).join(', ')}) values ${values.join(', ')}${returning}`;
      }
      return asUser(token, async (tx) => {
        const r = await tx.query(text, params);
        if (!returning) return new Response(null, { status: method === 'POST' ? 201 : 204 });
        const rows = r.rows.map((x) => x.j);
        return json(method === 'POST' ? 201 : 200, wantObject ? rows[0] ?? null : rows);
      });
    }
    return json(405, { message: 'Method not allowed in preview' });
  }

  async function auth(path, url, init) {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (path === 'otp') {
      if (!body.email && !body.phone) return json(400, { msg: 'Email or phone required' });
      const staff = (
        await db.query(`select 1 from auth.users where lower(email) = lower($1) and encrypted_password is not null`, [body.email ?? ''])
      ).rows[0];
      if (staff) return json(400, { msg: 'This is a staff account. Please use Barber login.', error_code: 'staff_account' });
      return json(200, {});
    }
    if (path === 'verify') {
      if (!/^\d{6}$/.test(String(body.token || ''))) return json(400, { msg: 'Enter the 6-digit code', error_code: 'otp_expired' });
      const email = (body.email || '').toLowerCase() || null;
      const phone = body.phone || null;
      const existing = (
        await db.query(`select id, encrypted_password from auth.users where (lower(email) = $1 and $1 is not null) or (phone = $2 and $2 is not null) limit 1`, [
          email,
          phone,
        ])
      ).rows[0];
      if (existing?.encrypted_password) return json(400, { msg: 'This is a staff account. Please use Barber login.', error_code: 'staff_account' });
      const id = existing?.id ?? (await db.query(`insert into auth.users (email, phone) values ($1, $2) returning id`, [email, phone])).rows[0].id;
      return json(200, await session({ id, email, phone }));
    }
    if (path === 'token' && url.searchParams.get('grant_type') === 'password') {
      const row = (
        await db.query(`select id, email, phone, encrypted_password from auth.users where lower(email) = lower($1)`, [body.email ?? ''])
      ).rows[0];
      const hash = `sha256:${await sha256(String(body.password ?? ''))}`;
      if (!row || !row.encrypted_password || row.encrypted_password !== hash) {
        return json(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
      }
      return json(200, await session(row));
    }
    if (path === 'token') {
      const rt = body.refresh_token || '';
      try {
        const u = unb64url(rt.split('.')[1]);
        return json(200, await session({ id: u.sub, email: u.email, phone: u.phone }));
      } catch {
        return json(400, { msg: 'Invalid refresh token', error_code: 'refresh_token_not_found' });
      }
    }
    if (path === 'logout') return new Response(null, { status: 204 });
    if (path === 'user') {
      const token = (new Headers(init?.headers).get('authorization') || '').replace(/^Bearer /i, '');
      try {
        const u = unb64url(token.split('.')[1]);
        if ((init?.method || 'GET').toUpperCase() === 'PUT' && body.data) {
          await db.query(`update auth.users set raw_user_meta_data = raw_user_meta_data || $2::jsonb where id = $1::uuid`, [u.sub, JSON.stringify(body.data)]);
        }
        return json(200, await userObj({ id: u.sub, email: u.email, phone: u.phone }));
      } catch {
        return json(401, { msg: 'Not signed in' });
      }
    }
    return json(404, { msg: `Auth endpoint ${path} is not available in the test preview` });
  }

  async function userObj(u) {
    const meta = (await db.query(`select raw_user_meta_data as m from auth.users where id = $1::uuid`, [u.id])).rows[0]?.m ?? {};
    return {
      id: u.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: u.email ?? undefined,
      phone: u.phone ?? undefined,
      app_metadata: { provider: u.phone ? 'phone' : 'email' },
      user_metadata: meta,
      created_at: new Date().toISOString(),
    };
  }

  async function session(u) {
    const exp = Math.floor(Date.now() / 1000) + 3600 * 24;
    const claims = { sub: u.id, email: u.email, phone: u.phone, role: 'authenticated', aud: 'authenticated', exp };
    return {
      access_token: makeToken(claims),
      refresh_token: makeToken({ ...claims, typ: 'refresh' }),
      token_type: 'bearer',
      expires_in: 3600 * 24,
      expires_at: exp,
      user: await userObj(u),
    };
  }

  // Edge Functions. Payments run in Razorpay *test mode*: no money moves.
  async function fn(name, headers, rawBody) {
    const token = (headers.get('authorization') || '').replace(/^Bearer /i, '');
    const body = rawBody ? JSON.parse(rawBody) : {};
    if (name === 'payments-create' && body.gift_id) {
      return asUser(token, async (tx) => {
        const r = await tx.query(`select to_jsonb(d) as j from public.gift_payment_due($1::uuid) d`, [body.gift_id]);
        return json(200, { mode: 'test', ...r.rows[0].j });
      });
    }
    if (name === 'payments-test-pay' && body.gift_id) {
      const due = await asUser(token, async (tx) =>
        (await tx.query(`select to_jsonb(d) as j from public.gift_payment_due($1::uuid) d`, [body.gift_id])).rows[0].j);
      const id = Math.random().toString(36).slice(2, 12);
      const r = await db.query(`select to_jsonb(public.confirm_gift_payment($1::uuid, $2, $3, $4::int)) as j`,
        [body.gift_id, 'plink_test_' + id, 'pay_test_' + id, due.amount_paise]);
      return json(200, { gift: r.rows[0].j });
    }
    if (name === 'payments-create') {
      return asUser(token, async (tx) => {
        const r = await tx.query(`select to_jsonb(d) as j from public.booking_payment_due($1::uuid) d`, [body.booking_id]);
        return json(200, { mode: 'test', ...r.rows[0].j });
      });
    }
    if (name === 'payments-test-pay') {
      const due = await asUser(token, async (tx) =>
        (await tx.query(`select to_jsonb(d) as j from public.booking_payment_due($1::uuid) d`, [body.booking_id])).rows[0].j);
      const id = Math.random().toString(36).slice(2, 12);
      const r = await db.query(
        `select to_jsonb(public.confirm_booking_payment($1::uuid, 'razorpay', $2, $3, $4::int, '{"mode":"test"}'::jsonb)) as j`,
        [body.booking_id, 'plink_test_' + id, 'pay_test_' + id, due.amount_paise]);
      return json(200, { booking: r.rows[0].j });
    }
    if (name === 'admin-create-staff') {
      // Mirrors supabase/functions/admin-create-staff (service-role steps run as the database owner here).
      const isAdmin = await asUser(token, async (tx) => (await tx.query(`select public.is_admin() as a`)).rows[0].a);
      if (!isAdmin) return json(403, { error: 'Only admins can create staff accounts' });
      const email = String(body.email ?? '').trim().toLowerCase();
      const password = String(body.password ?? '');
      if (body.action === 'reset_password') {
        if (!email || password.length < 8) return json(400, { error: 'Password must be at least 8 characters' });
        const u = (await db.query(`select id from auth.users where lower(email) = $1`, [email])).rows[0];
        if (!u) return json(404, { error: 'No login with that email' });
        const roles = (await db.query(`select role::text as r from public.user_roles where user_id = $1`, [u.id])).rows.map((x) => x.r);
        if (!roles.includes('barber') || roles.includes('admin')) return json(403, { error: 'Only barber logins can be reset here' });
        await db.query(`update auth.users set encrypted_password = $2 where id = $1`, [u.id, `sha256:${await sha256(password)}`]);
        return json(200, { ok: true });
      }
      if (!email || !password || !body.shop_id || !body.display_name) return json(400, { error: 'email, password, shop_id, display_name required' });
      if (password.length < 8) return json(400, { error: 'Password must be at least 8 characters' });
      const existing = (await db.query(`select id from auth.users where lower(email) = $1`, [email])).rows[0];
      if (!existing) {
        await db.query(`insert into auth.users (email, encrypted_password, raw_user_meta_data) values ($1, $2, $3::jsonb)`,
          [email, `sha256:${await sha256(password)}`, JSON.stringify({ full_name: body.display_name })]);
      }
      const barber = await asUser(token, async (tx) =>
        (await tx.query(`select to_jsonb(public.admin_create_barber_profile($1, $2::uuid, $3)) as j`, [email, body.shop_id, body.display_name])).rows[0].j);
      return json(200, { barber });
    }
    if (name === 'delete-account') {
      const uid = await asUser(token, async (tx) => {
        await tx.query(`select public.delete_my_account()`);
        return (await tx.query(`select auth.uid() as id`)).rows[0].id;
      });
      // Mirror auth.admin.deleteUser(id, soft): the login can no longer be used.
      await db.query(`update auth.users set email = null, phone = null, encrypted_password = null, raw_user_meta_data = '{}'::jsonb where id = $1::uuid`, [uid]);
      return json(200, { deleted: true });
    }
    return json(404, { error: `Function ${name} is not available` });
  }

  let lastSweep = 0;
  return async function previewFetch(input, init = {}) {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
    const headers = new Headers(init.headers || (typeof input === 'object' && input.headers) || {});
    const method = (init.method || 'GET').toUpperCase();
    try {
      if (url.pathname.startsWith('/auth/v1/')) return await auth(url.pathname.slice(9), url, init);
      if (url.pathname.startsWith('/rest/v1/') && Date.now() - lastSweep > 30_000) {
        // Stands in for the pg_cron job that releases unpaid holds in production.
        lastSweep = Date.now();
        await db.query(`select public.release_expired_holds()`).catch(() => {});
      }
      if (url.pathname.startsWith('/rest/v1/')) return await rest(method, url.pathname.slice(9), url, headers, init.body);
      if (url.pathname.startsWith('/functions/v1/')) return await fn(url.pathname.slice(14), headers, init.body);
      return json(404, { message: 'Not found in preview' });
    } catch (e) {
      return pgError(e);
    }
  };
}
