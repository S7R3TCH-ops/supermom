// Minimal in-memory stand-in for the supabase-js query builder, for repo tests.
// Supports select / insert / update / delete with eq, neq, in, is, not(is null),
// gte, lte, ilike('prefix%'), or(<and(..)|a.eq.v|a.is.null|a.in.(..)|a.neq.v|a.ilike.%x%>), order, limit,
// single, maybeSingle and head-count selects. Embeds: only `jobs(*)` / `invoices(*)` joins
// on invoice_jobs (via job_id / invoice_id). Every write is logged.

let seq = 0;

function splitTop(str) {
  const out = []; let depth = 0; let cur = '';
  for (const ch of str) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

// ilike with % wildcards anywhere ('x%', '%x%', '%x'), case-insensitive.
function ilikeMatch(value, pat) {
  const esc = p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('^' + pat.split('%').map(esc).join('.*') + '$', 'i');
  return re.test(String(value ?? ''));
}

function matchTerm(term, row) {
  const and = /^and\((.*)\)$/.exec(term);
  if (and) return splitTop(and[1]).every(t => matchTerm(t, row));
  const inM = /^(\w+)\.in\.\((.*)\)$/.exec(term);
  if (inM) return inM[2].split(',').includes(row[inM[1]]);
  const isNull = /^(\w+)\.is\.null$/.exec(term);
  if (isNull) return row[isNull[1]] == null;
  const neq = /^(\w+)\.neq\.(.*)$/.exec(term);
  if (neq) return String(row[neq[1]]) !== neq[2];
  const eq = /^(\w+)\.eq\.(.*)$/.exec(term);
  if (eq) return String(row[eq[1]]) === eq[2];
  const ilike = /^(\w+)\.ilike\.(.*)$/.exec(term);
  if (ilike) return ilikeMatch(row[ilike[1]], ilike[2]);
  throw new Error(`fakeSupabase: unsupported or-term ${term}`);
}

export function createFakeSupabase(initial = {}) {
  const db = {};
  for (const [t, rows] of Object.entries(initial)) db[t] = rows.map(r => ({ ...r }));
  const writes = [];
  const table = t => (db[t] ??= []);

  const from = t => {
    const q = { op: 'select', filters: [], patch: null, rows: null, head: false, order: null, limit: null, embed: null };
    const run = () => {
      const all = table(t);
      const matches = all.filter(r => q.filters.every(f => f(r)));
      if (q.op === 'insert') {
        const defaults = t === 'payments' ? { is_void: false } : {};
        const created = q.rows.map(r => ({ id: `${t}-${++seq}`, ...defaults, ...r }));
        all.push(...created);
        writes.push({ table: t, op: 'insert', rows: created.map(r => ({ ...r })) });
        return { data: created, error: null };
      }
      if (q.op === 'update') {
        matches.forEach(r => Object.assign(r, q.patch));
        writes.push({ table: t, op: 'update', patch: { ...q.patch }, ids: matches.map(r => r.id) });
        return { data: matches, error: null };
      }
      if (q.op === 'delete') {
        db[t] = all.filter(r => !matches.includes(r));
        writes.push({ table: t, op: 'delete', ids: matches.map(r => r.id) });
        return { data: matches, error: null };
      }
      let out = matches;
      if (q.order) {
        const { col, ascending } = q.order;
        out = [...out].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (ascending ? 1 : -1));
      }
      if (q.limit != null) out = out.slice(0, q.limit);
      if (q.head) return { data: null, count: matches.length, error: null };
      if (q.embed) {
        const fk = q.embed === 'jobs' ? 'job_id' : 'invoice_id';
        out = out.map(r => ({ ...r, [q.embed]: table(q.embed).find(x => x.id === r[fk]) ?? null }));
      }
      return { data: out, error: null };
    };
    const b = {
      select: (cols, opts) => {
        if (opts?.head) q.head = true;
        const m = typeof cols === 'string' ? /^(jobs|invoices)\(\*\)$/.exec(cols) : null;
        if (m) q.embed = m[1];
        return b;
      },
      insert: rows => { q.op = 'insert'; q.rows = Array.isArray(rows) ? rows : [rows]; return b; },
      update: patch => { q.op = 'update'; q.patch = patch; return b; },
      delete: () => { q.op = 'delete'; return b; },
      eq: (c, v) => { q.filters.push(r => r[c] === v); return b; },
      neq: (c, v) => { q.filters.push(r => r[c] !== v); return b; },
      in: (c, vs) => { q.filters.push(r => vs.includes(r[c])); return b; },
      is: (c, v) => { q.filters.push(r => (v === null ? r[c] == null : r[c] === v)); return b; },
      not: (c, _op, v) => { if (v === null) q.filters.push(r => r[c] != null); return b; },
      gte: (c, v) => { q.filters.push(r => r[c] >= v); return b; },
      lte: (c, v) => { q.filters.push(r => r[c] <= v); return b; },
      ilike: (c, pat) => { q.filters.push(r => ilikeMatch(r[c], pat)); return b; },
      or: f => { q.filters.push(r => splitTop(f).some(t => matchTerm(t, r))); return b; },
      order: (col, o = {}) => { q.order = { col, ascending: o.ascending !== false }; return b; },
      limit: n => { q.limit = n; return b; },
      maybeSingle: () => { const r = run(); return Promise.resolve({ data: r.data?.[0] ?? null, error: null }); },
      single: () => { const r = run(); return Promise.resolve(r.data?.[0] ? { data: r.data[0], error: null } : { data: null, error: new Error('no rows') }); },
      then: (ok, err) => Promise.resolve(run()).then(ok, err),
    };
    return b;
  };
  return { supabase: { from }, db, writes };
}
