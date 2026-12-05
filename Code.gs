/**
 * STAR BUILDERS – shared database (Google Apps Script, bound to a Google Sheet)
 * ---------------------------------------------------------------------------
 * Every entry saved in the app is stored in the "Entries" tab of this sheet,
 * and every device reads the same data from here.
 *
 * Passwords: the SAME two passwords as the app (stored here only as hashes).
 * To change a password, see the "How to change a password" note in the setup guide.
 */
const SALT = 'starbuilders:';
const HASH_ADMIN = '997c02d779750e97e0a99cb7535036d3f3374e22781d11ee41222f778ce2e0ea';
const TZ = 'Asia/Kolkata';

const E_HEAD = ['id', 'site', 'date', 'paid_for', 'description', 'nos', 'paid_to', 'amount', 'advance', 'breakup_json', 'updated', 'updated_by'];
const S_HEAD = ['site'];
const A_HEAD = ['id', 'site', 'date', 'labour', 'number', 'contractor', 'note', 'updated', 'updated_by'];   // attendance
const R_HEAD = ['labour', 'daily_wage'];                                                      // wages
const SC_HEAD = ['id', 'site', 'floor', 'seq', 'activity', 'planned_start', 'planned_end', 'concrete', 'actual_start', 'actual_end', 'status', 'remarks', 'updated', 'updated_by'];   // sheet "Schedule"
const U_HEAD = ['username', 'name', 'password_hash', 'role', 'sites_json', 'active', 'updated'];   // sheet "Users" (site engineers' logins)
const F_HEAD = ['site', 'floor'];                                                             // sheet "Floors"
const SCH_ST = ['Not started', 'In progress', 'Completed', 'On hold'];

/* Who is making the current request (set in doPost). Used to stamp 'updated_by' and to limit what an engineer may touch. */
let BY_ = '', ADM_ = false;

function doGet() {
  return out_({ ok: true, msg: 'Star Builders API is running' });
}

function doPost(e) {
  let lock = null;
  try {
    const b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const user = authUser_(b.u, b.pw);
    if (!user) { noteFail_(b.u); return out_({ ok: false, err: isLocked_(b.u) ? 'locked' : 'auth' }); }
    BY_ = user.name || user.username; ADM_ = user.role === 'admin';
    const me = pub_(user);

    const ops = Array.isArray(b.ops) ? b.ops : [];
    if (!ops.length) {                       // plain read
      const ver = getVer_();
      if (b.read && Number(b.ver) === ver) return out_({ ok: true, user: me, role: user.role, ver: ver, unchanged: true });
      return out_({ ok: true, user: me, role: user.role, ver: ver, data: dump_(scope_(load_(), user), user) });
    }

    lock = LockService.getScriptLock();
    lock.waitLock(25000);
    const db = load_();
    const errs = [];
    let changed = false;
    ops.forEach(function (op) {
      try { if (apply_(db, op, user, errs)) changed = true; }
      catch (x) { errs.push(String(x)); }
    });
    if (changed) { store_(db); bumpVer_(); }
    return out_({ ok: true, user: me, role: user.role, ver: getVer_(), data: dump_(scope_(db, user), user), errs: errs });
  } catch (x) {
    return out_({ ok: false, err: String(x) });
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (_) {} }
  }
}

/* ---------------- operations ---------------- */
function apply_(db, op, user, errs) {
  const adm = user.role === 'admin';
  const okSite = function (name) { return adm || allowed_(user, name); };
  const t = String(op && op.t || '');
  const need = function () { if (!adm) { errs.push('Admin only: ' + t); return false; } return true; };

  if (t === 'put') {
    const site = str_(op.site);
    if (!site || !op.row) return false;
    let name = findSite_(db, site);
    if (!name) {
      if (!adm) { errs.push('Site not found: ' + site); return false; }
      db.sites.push(site); name = site;
    }
    if (!okSite(name)) { errs.push('You do not have access to site: ' + name); return false; }
    return putRow_(db, name, op.row, errs);
  }
  if (t === 'del') {
    if (!need()) return false;
    const n = db.rows.length;
    db.rows = db.rows.filter(function (r) { return r.id !== Number(op.id); });
    return db.rows.length !== n;
  }
  if (t === 'attPut') {                                  // attendance entry (any user)
    const site = str_(op.site);
    if (!site || !op.row) return false;
    let name = findSite_(db, site);
    if (!name) {
      if (!adm) { errs.push('Site not found: ' + site); return false; }
      db.sites.push(site); name = site;
    }
    if (!okSite(name)) { errs.push('You do not have access to site: ' + name); return false; }
    return putAtt_(db, name, op.row, errs);
  }
  if (t === 'attDel') {
    if (!need()) return false;
    const n = db.att.length;
    db.att = db.att.filter(function (a) { return a.id !== Number(op.id); });
    return db.att.length !== n;
  }
  if (t === 'rate') {                                    // daily wage of a labour type (admin)
    if (!need()) return false;
    const k = str_(op.lab), v = Number(op.amt);
    if (!k) return false;
    if (v > 0) db.rates[k] = v; else delete db.rates[k];
    return true;
  }
  if (t.indexOf('sch') === 0) return schOp_(db, t, op, user, errs);
  if (t === 'userSet' || t === 'userDel') return userOp_(db, t, op, adm, errs);
  if (t === 'addSite') {
    if (!need()) return false;
    const n = str_(op.name);
    if (!n || findSite_(db, n)) return false;
    db.sites.push(n); return true;
  }
  if (t === 'renSite') {
    if (!need()) return false;
    const from = findSite_(db, str_(op.from)), to = str_(op.to);
    if (!from || !to) return false;
    const clash = findSite_(db, to);
    if (clash && clash.toLowerCase() !== from.toLowerCase()) { errs.push('A site named "' + to + '" already exists'); return false; }
    db.sites[db.sites.indexOf(from)] = to;
    db.rows.forEach(function (r) { if (r.site === from) r.site = to; });
    db.att.forEach(function (a) { if (a.site === from) a.site = to; });
    db.sch.rows.forEach(function (x) { if (x.site === from) x.site = to; });
    db.sch.floors.forEach(function (x) { if (x.site === from) x.site = to; });
    db.users.forEach(function (u) { u.sites = u.sites.map(function (s) { return s === from ? to : s; }); });
    return true;
  }
  if (t === 'delSite') {
    if (!need()) return false;
    const n = findSite_(db, str_(op.name));
    if (!n) return false;
    if (db.sites.length < 2) { errs.push('At least one site must remain'); return false; }
    db.sites.splice(db.sites.indexOf(n), 1);
    db.rows = db.rows.filter(function (r) { return r.site !== n; });
    db.att = db.att.filter(function (a) { return a.site !== n; });
    db.sch.rows = db.sch.rows.filter(function (x) { return x.site !== n; });
    db.sch.floors = db.sch.floors.filter(function (x) { return x.site !== n; });
    db.users.forEach(function (u) { u.sites = u.sites.filter(function (s) { return s !== n; }); });
    return true;
  }
  if (t === 'bulk' || t === 'seed') {
    if (t === 'seed' && !need()) return false;   // Excel import ('bulk') is open to normal users; the one-time seed is admin-only
    if (t === 'seed' && (db.rows.length || db.sites.length || db.att.length)) { errs.push('The shared database already has data, so nothing was uploaded.'); return false; }
    let any = false;
    (op.sites || []).forEach(function (s) {
      const n = str_(s.name);
      if (!n) return;
      let name = findSite_(db, n);
      if (!name) {
        if (!adm) { errs.push('Site not found: ' + n); return; }
        db.sites.push(n); name = n; any = true;
      }
      if (!okSite(name)) { errs.push('You do not have access to site: ' + name); return; }
      (s.rows || []).forEach(function (r) { if (putRow_(db, name, r, errs)) any = true; });
      (s.att || []).forEach(function (a) { if (putAtt_(db, name, a, errs)) any = true; });
    });
    return any;
  }
  errs.push('Unknown operation: ' + t);
  return false;
}

/* ---- construction schedule, one schedule per site (sheets "Schedule" and "Floors") ---- */
function dstr_(v) { const s = str_(v).slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ''; }
function addDays_(s, n) { const p = s.split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2]) + n * 864e5).toISOString().slice(0, 10); }
function stOk_(st, a, e) {
  if (e) return 'Completed';
  if (SCH_ST.indexOf(st) < 0) return a ? 'In progress' : 'Not started';
  if (st === 'Completed') return a ? 'In progress' : 'Not started';
  if (st === 'Not started' && a) return 'In progress';
  return st;
}
function hasFloor_(q, site, name) { return q.floors.some(function (f) { return f.site === site && f.name === name; }); }
function addFloor_(q, site, name) { if (!hasFloor_(q, site, name)) q.floors.push({ site: site, name: name }); }
function schOp_(db, t, op, user, errs) {
  const adm = user.role === 'admin', q = db.sch;
  const need = function () { if (!adm) { errs.push('Admin only: ' + t); return false; } return true; };
  if (t === 'schPut') {
    const r = op.row || {}, id = Number(r.id);
    if (!isFinite(id) || id <= 0) { errs.push('Schedule entry without a valid id was skipped'); return false; }
    const a = dstr_(r.as), e = dstr_(r.ae);
    if (a && e && e < a) { errs.push('Actual End is before Actual Start - not saved'); return false; }
    const ex = q.rows.find(function (x) { return x.id === id; });
    if (ex) {                                              // existing activity: an engineer may change actual dates, status, remarks of HIS sites
      if (!adm && !allowed_(user, ex.site)) { errs.push('You do not have access to site: ' + ex.site); return false; }
      ex.as = a; ex.ae = e; ex.st = stOk_(str_(r.st), a, e); ex.rm = str_(r.rm); ex.ts = Date.now(); ex.ub = BY_;
      return true;
    }
    if (!need()) return false;                             // new activity: admin only
    const site = findSite_(db, str_(r.site)), floor = str_(r.floor), ps = dstr_(r.ps), pe = dstr_(r.pe), name = str_(r.name);
    if (!site) { errs.push('Site not found: ' + str_(r.site)); return false; }
    if (!floor || !name || !ps || !pe || pe < ps) { errs.push('Activity needs a floor, name and valid planned dates'); return false; }
    addFloor_(q, site, floor);
    q.rows.push({ id: id, site: site, floor: floor, seq: Number(r.seq) || 0, name: name, ps: ps, pe: pe, conc: !!r.conc, as: a, ae: e, st: stOk_(str_(r.st), a, e), rm: str_(r.rm), ts: Date.now(), ub: BY_ });
    return true;
  }
  if (!need()) return false;
  if (t === 'schPlan') {
    const r = op.row || {}, ex = q.rows.find(function (x) { return x.id === Number(r.id); });
    const ps = dstr_(r.ps), pe = dstr_(r.pe), name = str_(r.name);
    if (!ex || !name || !ps || !pe || pe < ps) { errs.push('Planned dates not saved - check the activity name and dates'); return false; }
    ex.name = name; ex.ps = ps; ex.pe = pe; ex.conc = !!r.conc; ex.ts = Date.now(); ex.ub = BY_;
    return true;
  }
  if (t === 'schDel') { const n = q.rows.length; q.rows = q.rows.filter(function (x) { return x.id !== Number(op.id); }); return q.rows.length !== n; }
  const site = findSite_(db, str_(op.site));
  if (!site) { errs.push('Site not found: ' + str_(op.site)); return false; }
  if (t === 'schFloorAdd') { const n = str_(op.name); if (!n || hasFloor_(q, site, n)) return false; addFloor_(q, site, n); return true; }
  if (t === 'schFloorRen') {
    const f = str_(op.from), n = str_(op.to);
    if (!n || !hasFloor_(q, site, f) || hasFloor_(q, site, n)) return false;
    q.floors.forEach(function (x) { if (x.site === site && x.name === f) x.name = n; });
    q.rows.forEach(function (x) { if (x.site === site && x.floor === f) x.floor = n; });
    return true;
  }
  if (t === 'schFloorDel') {
    const f = str_(op.name), n = q.rows.length, had = hasFloor_(q, site, f);
    q.floors = q.floors.filter(function (x) { return !(x.site === site && x.name === f); });
    q.rows = q.rows.filter(function (x) { return !(x.site === site && x.floor === f); });
    return had || q.rows.length !== n;
  }
  if (t === 'schReplan') {
    const f = str_(op.floor), d = Math.round(Number(op.days));
    if (!isFinite(d) || !d) return false;
    let any = false; q.rows.forEach(function (x) { if (x.site === site && x.floor === f) { x.ps = addDays_(x.ps, d); x.pe = addDays_(x.pe, d); any = true; } }); return any;
  }
  if (t === 'schImport') {
    const f = str_(op.floor);
    if (!f) return false;
    if (op.replace) q.rows = q.rows.filter(function (x) { return !(x.site === site && x.floor === f); });
    addFloor_(q, site, f);
    (op.rows || []).forEach(function (r) {
      const id = Number(r.id), ps = dstr_(r.ps), pe = dstr_(r.pe), name = str_(r.name);
      if (!isFinite(id) || id <= 0 || !name || !ps || !pe || pe < ps) { errs.push('Skipped an imported row: ' + name); return; }
      const a = dstr_(r.as), e = dstr_(r.ae), i = q.rows.findIndex(function (x) { return x.id === id; });
      const row = { id: id, site: site, floor: f, seq: Number(r.seq) || 0, name: name, ps: ps, pe: pe, conc: !!r.conc, as: a, ae: e, st: stOk_(str_(r.st), a, e), rm: str_(r.rm), ts: Date.now(), ub: BY_ };
      if (i >= 0) q.rows[i] = row; else q.rows.push(row);
    });
    return true;
  }
  errs.push('Unknown operation: ' + t);
  return false;
}

/* ---- logins ---- */
function userOp_(db, t, op, adm, errs) {
  if (!adm) { errs.push('Admin only: ' + t); return false; }
  const un = str_(op.username).toLowerCase();
  if (t === 'userDel') {
    const n = db.users.length;
    db.users = db.users.filter(function (u) { return u.username !== un; });
    return db.users.length !== n;
  }
  if (!/^[a-z0-9._-]{3,30}$/.test(un) || un === 'admin') { errs.push('Username must be 3-30 characters (letters, numbers, . _ -) and cannot be "admin"'); return false; }
  const pw = String(op.pw || '');
  if (pw && pw.length < 6) { errs.push('The password must be at least 6 characters'); return false; }
  let u = db.users.find(function (x) { return x.username === un; });
  if (!u) {
    if (pw.length < 6) { errs.push('Give the new login a password of at least 6 characters'); return false; }
    u = { username: un, hash: '' }; db.users.push(u);
  }
  const role = op.role === 'admin' ? 'admin' : 'engineer';
  u.name = str_(op.name) || un; u.role = role; u.active = op.active !== false; u.ts = Date.now();
  u.sites = role === 'admin' ? [] : (Array.isArray(op.sites) ? op.sites : []).map(function (n) { return findSite_(db, str_(n)); }).filter(Boolean);
  if (pw) u.hash = hashUser_(un, pw);
  return true;
}
function hashUser_(u, pw) {
  const b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, SALT + u + ':' + pw, Utilities.Charset.UTF_8);
  return b.map(function (x) { return ('0' + (x & 255).toString(16)).slice(-2); }).join('');
}
function getUsers_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('users');
  if (hit) { try { return JSON.parse(hit); } catch (_) {} }
  const m = {};
  readUsers_().forEach(function (u) { m[u.username] = u; });
  try { cache.put('users', JSON.stringify(m), 300); } catch (_) {}
  return m;
}
function readUsers_() {
  return sheet_('Users', U_HEAD).getDataRange().getValues().slice(1).map(function (a) {
    let sites = [];
    try { sites = JSON.parse(a[4] || '[]'); } catch (_) {}
    return { username: str_(a[0]).toLowerCase(), name: str_(a[1]), hash: str_(a[2]), role: str_(a[3]) === 'admin' ? 'admin' : 'engineer', sites: Array.isArray(sites) ? sites : [], active: String(a[5]) !== '0' && a[5] !== false, ts: Number(a[6]) || 0 };
  }).filter(function (u) { return u.username; });
}
/* The built-in "admin" login uses HASH_ADMIN (the old admin password). Engineers are in the Users sheet. */
function authUser_(u, pw) {
  const name = String(u || '').trim().toLowerCase(); pw = String(pw === undefined || pw === null ? '' : pw);
  if (!pw || isLocked_(name)) return null;
  if ((name === 'admin' || name === '') && sha_(pw) === HASH_ADMIN) { clearFail_(name); return { username: 'admin', name: 'Admin', role: 'admin', sites: '*' }; }
  if (!name) return null;
  const x = getUsers_()[name];
  if (!x || !x.active || !x.hash || hashUser_(name, pw) !== x.hash) return null;
  clearFail_(name);
  return { username: x.username, name: x.name || x.username, role: x.role, sites: x.role === 'admin' ? '*' : x.sites };
}
function pub_(user) { return { username: user.username, name: user.name, role: user.role, sites: user.sites }; }
function allowed_(user, site) {
  if (user.sites === '*') return true;
  const k = String(site).toLowerCase();
  return (user.sites || []).some(function (s) { return String(s).toLowerCase() === k; });
}
function failKey_(u) { return 'fail:' + String(u || '').trim().toLowerCase(); }
function isLocked_(u) { return Number(CacheService.getScriptCache().get(failKey_(u)) || 0) >= 8; }
function noteFail_(u) { const c = CacheService.getScriptCache(), k = failKey_(u); c.put(k, String(Number(c.get(k) || 0) + 1), 600); }
function clearFail_(u) { CacheService.getScriptCache().remove(failKey_(u)); }
/* what an engineer is allowed to receive: only his sites; no wages, no logins */
function scope_(db, user) {
  if (user.role === 'admin') return db;
  const ok = function (s) { return allowed_(user, s); };
  return { sites: db.sites.filter(ok), rows: db.rows.filter(function (r) { return ok(r.site); }), att: db.att.filter(function (a) { return ok(a.site); }), rates: {}, users: [],
    sch: { floors: db.sch.floors.filter(function (f) { return ok(f.site); }), rows: db.sch.rows.filter(function (x) { return ok(x.site); }) } };
}

function putAtt_(db, site, r, errs) {
  const id = Number(r.id), n = Number(r.n);
  if (!isFinite(id) || id <= 0) { errs.push('Attendance entry without a valid id was skipped'); return false; }
  if (!isFinite(n) || n <= 0) { errs.push('Attendance entry without a number was skipped'); return false; }
  const row = { id: id, site: site, date: str_(r.date).slice(0, 10), lab: str_(r.lab), n: Math.round(n * 100) / 100, by: str_(r.by), note: str_(r.note), ts: Date.now(), ub: BY_ };
  if (!row.date || !row.lab) { errs.push('Attendance entry without date or labour type was skipped'); return false; }
  const i = db.att.findIndex(function (x) { return x.id === id; });
  if (i >= 0 && db.att[i].site !== site && !ADM_) { errs.push('That entry belongs to another site'); return false; }
  if (i >= 0) db.att[i] = row; else db.att.push(row);
  return true;
}

function putRow_(db, site, r, errs) {
  const id = Number(r.id);
  if (!isFinite(id) || id <= 0) { errs.push('Entry without a valid id was skipped'); return false; }
  const row = {
    id: id, site: site,
    date: str_(r.date).slice(0, 10), cat: str_(r.cat), desc: str_(r.desc),
    nos: str_(r.nos), to: str_(r.to),
    amt: Number(r.amt) || 0, adv: Number(r.adv) || 0,
    br: (Array.isArray(r.br) ? r.br : []).map(function (l) {
      return { nos: str_(l.nos), date: str_(l.date).slice(0, 10), cat: str_(l.cat), desc: str_(l.desc), to: str_(l.to), amt: Number(l.amt) || 0 };
    }),
    ts: Date.now(), ub: BY_
  };
  const i = db.rows.findIndex(function (x) { return x.id === id; });
  if (i >= 0 && db.rows[i].site !== site && !ADM_) { errs.push('That entry belongs to another site'); return false; }
  if (i >= 0) db.rows[i] = row; else db.rows.push(row);
  return true;
}

/* ---------------- sheet <-> memory ---------------- */
function sheet_(name, head) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let s = ss.getSheetByName(name);
  if (!s) {
    s = ss.insertSheet(name);
    s.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
    s.setFrozenRows(1);
  }
  return s;
}

function load_() {
  const es = sheet_('Entries', E_HEAD), ss = sheet_('Sites', S_HEAD);
  const sites = ss.getDataRange().getValues().slice(1).map(function (r) { return str_(r[0]); }).filter(Boolean);
  const rows = [];
  es.getDataRange().getValues().slice(1).forEach(function (a) {
    const id = Number(a[0]);
    if (!isFinite(id) || id <= 0) return;
    let br = [];
    try { br = JSON.parse(a[9] || '[]'); } catch (_) {}
    const site = str_(a[1]);
    if (site && sites.indexOf(site) < 0) sites.push(site);
    rows.push({
      id: id, site: site, date: str_(a[2]).slice(0, 10), cat: str_(a[3]), desc: str_(a[4]),
      nos: str_(a[5]), to: str_(a[6]), amt: Number(a[7]) || 0, adv: Number(a[8]) || 0,
      br: Array.isArray(br) ? br : [], ts: Number(a[10]) || 0, ub: str_(a[11])
    });
  });
  const att = [];
  sheet_('Attendance', A_HEAD).getDataRange().getValues().slice(1).forEach(function (a) {
    const id = Number(a[0]);
    if (!isFinite(id) || id <= 0) return;
    const site = str_(a[1]);
    if (site && sites.indexOf(site) < 0) sites.push(site);
    att.push({ id: id, site: site, date: str_(a[2]).slice(0, 10), lab: str_(a[3]), n: Number(a[4]) || 0, by: str_(a[5]), note: str_(a[6]), ts: Number(a[7]) || 0, ub: str_(a[8]) });
  });
  const rates = {};
  sheet_('Rates', R_HEAD).getDataRange().getValues().slice(1).forEach(function (r) {
    const k = str_(r[0]), v = Number(r[1]);
    if (k && v > 0) rates[k] = v;
  });
  // construction schedule. An older sheet without a "site" column is migrated to the site "CMS" (or the first site).
  const defSite = sites.indexOf('CMS') >= 0 ? 'CMS' : (sites[0] || '');
  const floors = [], srows = [];
  const fv = sheet_('Floors', F_HEAD).getDataRange().getValues();
  const fLegacy = fv.length > 0 && String(fv[0][0]).trim().toLowerCase() === 'floor';
  fv.slice(1).forEach(function (r) {
    const site = fLegacy ? defSite : str_(r[0]), name = str_(fLegacy ? r[0] : r[1]);
    if (site && name && !floors.some(function (f) { return f.site === site && f.name === name; })) floors.push({ site: site, name: name });
  });
  const sv = sheet_('Schedule', SC_HEAD).getDataRange().getValues();
  const sLegacy = sv.length > 0 && String(sv[0][1]).trim().toLowerCase() === 'floor';
  sv.slice(1).forEach(function (a) {
    const id = Number(a[0]);
    if (!isFinite(id) || id <= 0) return;
    const o = sLegacy ? 0 : 1, site = sLegacy ? defSite : str_(a[1]), floor = str_(a[1 + o]);
    if (!site || !floor) return;
    if (sites.indexOf(site) < 0) sites.push(site);
    if (!floors.some(function (f) { return f.site === site && f.name === floor; })) floors.push({ site: site, name: floor });
    srows.push({ id: id, site: site, floor: floor, seq: Number(a[2 + o]) || 0, name: str_(a[3 + o]), ps: dstr_(a[4 + o]), pe: dstr_(a[5 + o]), conc: String(a[6 + o]) === '1' || a[6 + o] === true, as: dstr_(a[7 + o]), ae: dstr_(a[8 + o]), st: str_(a[9 + o]), rm: str_(a[10 + o]), ts: Number(a[11 + o]) || 0, ub: str_(a[12 + o]) });
  });
  return { sites: sites, rows: rows, att: att, rates: rates, users: readUsers_(), sch: { floors: floors, rows: srows } };
}

function store_(db) {
  const es = sheet_('Entries', E_HEAD), ss = sheet_('Sites', S_HEAD);
  // sites
  const sMax = Math.max(db.sites.length, 1);
  if (ss.getMaxRows() < sMax + 1) ss.insertRowsAfter(ss.getMaxRows(), sMax + 1 - ss.getMaxRows());
  ss.getRange(2, 1, Math.max(ss.getMaxRows() - 1, 1), 1).clearContent();
  if (db.sites.length) ss.getRange(2, 1, db.sites.length, 1).setNumberFormat('@').setValues(db.sites.map(function (n) { return [n]; }));
  // entries
  const n = db.rows.length;
  if (es.getMaxRows() < n + 1) es.insertRowsAfter(es.getMaxRows(), n + 1 - es.getMaxRows());
  es.getRange(1, 1, 1, E_HEAD.length).setValues([E_HEAD]).setFontWeight('bold');
  es.getRange(2, 1, Math.max(es.getMaxRows() - 1, 1), E_HEAD.length).clearContent();
  if (n) {
    es.getRange(2, 2, n, 6).setNumberFormat('@');      // site..paid_to as plain text
    es.getRange(2, 10, n, 1).setNumberFormat('@');
    es.getRange(2, 1, n, E_HEAD.length).setValues(db.rows.map(function (r) {
      return [r.id, r.site, r.date, r.cat, r.desc, r.nos, r.to, r.amt, r.adv, JSON.stringify(r.br || []), r.ts, r.ub || ''];
    }));
  }
  // attendance
  const as = sheet_('Attendance', A_HEAD), na = db.att.length;
  if (as.getMaxRows() < na + 1) as.insertRowsAfter(as.getMaxRows(), na + 1 - as.getMaxRows());
  as.getRange(1, 1, 1, A_HEAD.length).setValues([A_HEAD]).setFontWeight('bold');
  as.getRange(2, 1, Math.max(as.getMaxRows() - 1, 1), A_HEAD.length).clearContent();
  if (na) {
    as.getRange(2, 2, na, 3).setNumberFormat('@');
    as.getRange(2, 6, na, 2).setNumberFormat('@');
    as.getRange(2, 1, na, A_HEAD.length).setValues(db.att.map(function (a) { return [a.id, a.site, a.date, a.lab, a.n, a.by, a.note, a.ts, a.ub || '']; }));
  }
  // floors -> sheet "Floors"
  const fs = sheet_('Floors', F_HEAD), nf = db.sch.floors.length;
  fs.getRange(1, 1, 1, F_HEAD.length).setValues([F_HEAD]).setFontWeight('bold');
  if (fs.getMaxRows() < nf + 1) fs.insertRowsAfter(fs.getMaxRows(), nf + 1 - fs.getMaxRows());
  fs.getRange(2, 1, Math.max(fs.getMaxRows() - 1, 1), F_HEAD.length).clearContent();
  if (nf) fs.getRange(2, 1, nf, 2).setNumberFormat('@').setValues(db.sch.floors.map(function (f) { return [f.site, f.name]; }));
  // construction schedule -> sheet "Schedule" (one row per activity, with its site)
  const cs = sheet_('Schedule', SC_HEAD), nc = db.sch.rows.length;
  cs.getRange(1, 1, 1, SC_HEAD.length).setValues([SC_HEAD]).setFontWeight('bold');
  if (cs.getMaxRows() < nc + 1) cs.insertRowsAfter(cs.getMaxRows(), nc + 1 - cs.getMaxRows());
  cs.getRange(2, 1, Math.max(cs.getMaxRows() - 1, 1), SC_HEAD.length).clearContent();
  if (nc) {
    cs.getRange(2, 2, nc, 2).setNumberFormat('@');
    cs.getRange(2, 5, nc, 3).setNumberFormat('@');
    cs.getRange(2, 9, nc, 4).setNumberFormat('@');
    cs.getRange(2, 1, nc, SC_HEAD.length).setValues(db.sch.rows.map(function (x) {
      return [x.id, x.site, x.floor, x.seq, x.name, x.ps, x.pe, x.conc ? 1 : 0, x.as, x.ae, x.st, x.rm, x.ts, x.ub || ''];
    }));
  }
  // logins -> sheet "Users"
  const us = sheet_('Users', U_HEAD), nu = db.users.length;
  us.getRange(1, 1, 1, U_HEAD.length).setValues([U_HEAD]).setFontWeight('bold');
  if (us.getMaxRows() < nu + 1) us.insertRowsAfter(us.getMaxRows(), nu + 1 - us.getMaxRows());
  us.getRange(2, 1, Math.max(us.getMaxRows() - 1, 1), U_HEAD.length).clearContent();
  if (nu) {
    us.getRange(2, 1, nu, 5).setNumberFormat('@');
    us.getRange(2, 1, nu, U_HEAD.length).setValues(db.users.map(function (u) { return [u.username, u.name, u.hash, u.role, JSON.stringify(u.sites || []), u.active ? 1 : 0, u.ts || 0]; }));
  }
  try { CacheService.getScriptCache().remove('users'); } catch (_) {}
  // wages
  const rs = sheet_('Rates', R_HEAD), keys = Object.keys(db.rates);
  if (rs.getMaxRows() < keys.length + 1) rs.insertRowsAfter(rs.getMaxRows(), keys.length + 1 - rs.getMaxRows());
  rs.getRange(2, 1, Math.max(rs.getMaxRows() - 1, 1), 2).clearContent();
  if (keys.length) {
    rs.getRange(2, 1, keys.length, 1).setNumberFormat('@');
    rs.getRange(2, 1, keys.length, 2).setValues(keys.map(function (k) { return [k, db.rates[k]]; }));
  }
}

function dump_(db, user) {
  return {
    sites: db.sites.map(function (name) {
      return {
        name: name,
        rows: db.rows.filter(function (r) { return r.site === name; }).map(function (r) {
          return { id: r.id, date: r.date, cat: r.cat, desc: r.desc, nos: r.nos, to: r.to, amt: r.amt, adv: r.adv, br: r.br, ub: r.ub || '' };
        }),
        att: db.att.filter(function (a) { return a.site === name; }).map(function (a) {
          return { id: a.id, date: a.date, lab: a.lab, n: a.n, by: a.by, note: a.note, ub: a.ub || '' };
        })
      };
    }),
    rates: db.rates,
    sch: { floors: db.sch.floors, rows: db.sch.rows.map(function (x) { return { id: x.id, site: x.site, floor: x.floor, seq: x.seq, name: x.name, ps: x.ps, pe: x.pe, conc: x.conc, as: x.as, ae: x.ae, st: x.st, rm: x.rm, ub: x.ub || '' }; }) },
    users: (user && user.role === 'admin') ? (db.users || []).map(function (u) { return { username: u.username, name: u.name, role: u.role, sites: u.sites, active: u.active }; }) : []
  };
}

/* ---------------- helpers ---------------- */
function str_(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  return String(v).trim();
}
function findSite_(db, n) {
  const k = String(n).toLowerCase();
  for (let i = 0; i < db.sites.length; i++) if (db.sites[i].toLowerCase() === k) return db.sites[i];
  return '';
}
function sha_(pw) {
  const b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, SALT + pw, Utilities.Charset.UTF_8);
  return b.map(function (x) { return ('0' + (x & 255).toString(16)).slice(-2); }).join('');
}
function getVer_() { return Number(PropertiesService.getScriptProperties().getProperty('ver') || 0); }
function bumpVer_() { PropertiesService.getScriptProperties().setProperty('ver', String(getVer_() + 1)); }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
