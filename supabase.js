// ═══════════════════════════════════════════
// SUPABASE CLIENT CONFIGURATION
// ═══════════════════════════════════════════
// Project: zbod-tool-final (qbwnrganzqwiktuglnow).
// Replaced the earlier qznyesglqkqbbewrkknj project, whose schema was missing the role columns
// (owner_email/cxo_email), workshops.source, the as_is_* snapshot columns and the users table —
// so structures silently never reached the cloud. This project was built from
// supabase_full_setup.sql, which creates the complete schema in one pass.
//
// The anon key is public by design: it is shipped in this client file and grants only what the
// tables' RLS policies allow. The service_role / sb_secret_ keys must NEVER appear here.
const SUPABASE_URL = 'https://qbwnrganzqwiktuglnow.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFid25yZ2FuenF3aWt0dWdsbm93Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE0MjIyNzIsImV4cCI6MjA5Njk5ODI3Mn0.GPpUjCE8aLLcP8hIWIeouSsKjlSOEb68VB4yhjzyRUc';

let supabase = null;
let supabaseAvailable = false;

if (typeof window !== 'undefined' &&
    typeof window.supabase !== 'undefined' &&
    typeof window.supabase.createClient === 'function') {
  try {
    supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    supabaseAvailable = true;
    console.log('Supabase connected');
  } catch (e) {
    console.warn('Supabase connection failed:', e);
    supabaseAvailable = false;
  }
} else {
  console.warn('Supabase JS library not loaded — running in localStorage-only mode.');
}

// ═══════════════════════════════════════════
// SAFE OPERATION WRAPPER + WRITE FAILURE REPORTING
// Every save is local-first and fire-and-forget: the value lands in localStorage, the cloud copy
// is attempted separately, and sbRun swallows whatever goes wrong so a failed sync can never break
// the page. The cost was that it could not be seen either — the app said "Saved" whether or not
// anything reached Supabase, and the gap only surfaced when a colleague opened the same structure
// and found it empty.
//
// Nothing about how writes work changes here. A failed write is simply recorded and handed to
// whatever callback the app registers (see reportSyncFailure in script.js), so the user can be
// told their change is still only on this device.
let sbFailedWrites = 0;
let sbOnWriteError = null;
let sbOnRecovered = null;
let sbOnSchemaGap = null;
let sbLastError = null;
function sbSetWriteErrorHandler(fn) { sbOnWriteError = fn; }
function sbSetRecoveredHandler(fn) { sbOnRecovered = fn; }
function sbSetSchemaGapHandler(fn) { sbOnSchemaGap = fn; }
function sbGetFailedWriteCount() { return sbFailedWrites; }
function sbGetLastError() { return sbLastError; }
// `ctx` says what was being written ({ table, op, retry }) so the warning can name the real reason
// instead of a generic "check your connection" — a rejected row (permissions, missing parent,
// missing column) looks nothing like a dropped connection and needs a different fix.
function sbNoteWriteFailure(e, ctx) {
  sbFailedWrites++;
  sbWarnedSinceOk = true;
  sbLastError = { error: e, table: ctx && ctx.table, op: ctx && ctx.op, retry: !!(ctx && ctx.retry), at: Date.now() };
  console.warn('[sync] write failed', sbLastError);
  try { if (sbOnWriteError) sbOnWriteError(e, sbFailedWrites, ctx || {}); } catch (_) {}
}

// ── Error classification ─────────────────────────────────────────────────────────────────────
// Transient: nothing is wrong with the row itself (no connection, server hiccup, expired token
// mid-refresh) — the same write will succeed later, so it is kept and retried.
function sbIsTransient(e) {
  if (!e) return false;
  const code = String(e.code || '');
  if (code === 'PGRST301' || code === 'PGRST303') return true;            // JWT expired / invalid (refreshing)
  if (e.status >= 500 || e.status === 408 || e.status === 429) return true;
  if (!code && !e.status) return true;                                      // fetch rejected: offline, DNS, CORS
  return /failed to fetch|networkerror|network request failed|load failed|timeout|timed out/i.test(e.message || '');
}

// ── Outbox: failed writes survive and are retried ────────────────────────────────────────────
// Every save is local-first and fire-and-forget, so a write that failed (offline for a minute, a
// parent row that had not landed yet, a token that expired) used to be lost for good: the toast said
// "not synced", nothing ever tried again, and the change stayed on that computer only. Now the last
// failed version of each row is kept in localStorage and re-sent — in parent-before-child order —
// when the connection returns, on a timer, and at sign-in. Latest write per row wins, so a retry can
// never overwrite a newer edit with an older copy. Only rows whose write actually failed are
// re-sent; the app never re-uploads rows it merely has cached (that would resurrect records another
// device deleted).
const SB_OUTBOX_KEY = 'zbod_sb_outbox';
const SB_MAX_ATTEMPTS_PERMANENT = 4;     // a rejected (non-transient) row is retried a few times, then dropped
const SB_FLUSH_INTERVAL_MS = 30000;
const SB_TABLE_ORDER = ['divisions', 'workshops', 'workshop_functions', 'as_is_functions', 'landing_box_settings', 'profiles'];
let sbParentResolver = null;
let sbFlushing = false;
let sbWarnedSinceOk = false;
function sbSetParentResolver(fn) { sbParentResolver = fn; }
function sbOutboxRead() { try { return JSON.parse(localStorage.getItem(SB_OUTBOX_KEY) || '{}') || {}; } catch (_) { return {}; } }
function sbOutboxWrite(o) { try { localStorage.setItem(SB_OUTBOX_KEY, JSON.stringify(o)); } catch (_) {} }
function sbOutboxKey(table, id) { return table + '|' + id; }
function sbOutboxCount() { return Object.keys(sbOutboxRead()).length; }
async function sbCurrentUid() {
  try { const { data } = await supabase.auth.getSession(); return (data && data.session && data.session.user && data.session.user.id) || null; } catch (_) { return null; }
}
async function sbOutboxPut(entry, id) {
  // Signed out (or the session is gone): there is no account to retry this write for, and nothing
  // may be left on this computer for the next person — so it is not queued.
  const uid = await sbCurrentUid();
  if (!uid) return;
  const o = sbOutboxRead();
  const key = sbOutboxKey(entry.table, id);
  const prev = o[key];
  const a = prev && prev.ctx, b = entry.ctx;
  const ctx = a && b ? {
    update: a.update || b.update, typed: a.typed || b.typed,
    patch: a.patch || b.patch ? { ...a.patch, ...b.patch } : undefined,
    knewCompleted: !!(a.knewCompleted && b.knewCompleted),
  } : (b || a || null);
  o[key] = { ...entry, ctx, uid, attempts: prev ? prev.attempts : 0, queuedAt: prev ? prev.queuedAt : Date.now() };
  sbOutboxWrite(o);
}
// Tombstones: ids deleted on this device. Until the cloud confirms the delete (the row stops coming
// back), a load must not merge the row back in, and a sync repair must not re-upload it.
const SB_TOMB_KEY = 'zbod_tombstones';
function sbTombRead() { try { return JSON.parse(localStorage.getItem(SB_TOMB_KEY) || '{}') || {}; } catch (_) { return {}; } }
function sbTombWrite(t) { try { localStorage.setItem(SB_TOMB_KEY, JSON.stringify(t)); } catch (_) {} }
function sbAddTombstone(table, id) { const t = sbTombRead(); (t[table] = t[table] || {})[id] = Date.now(); sbTombWrite(t); }
function sbClearTombstone(table, id) { const t = sbTombRead(); if (t[table] && t[table][id]) { delete t[table][id]; sbTombWrite(t); } }
function sbIsTombstoned(table, id) { const t = sbTombRead(); return !!(t[table] && t[table][id]); }
// After a successful load: tombstones whose rows the cloud no longer returns are settled.
function sbForgetTombstones(table, cloudIdSet) {
  const t = sbTombRead(); if (!t[table]) return;
  Object.keys(t[table]).forEach(id => { if (!cloudIdSet.has(id)) delete t[table][id]; });
  sbTombWrite(t);
}
// ═══════════════════════════════════════════
// WRITES FROM A PAGE THAT IS BEHIND THE CLOUD
// A page that has not been refreshed can still write: into a workshop someone else has completed (the
// finished report changed), into a workshop or structure someone else has deleted (it came back), or
// past a parent's manager / professional limit that someone else has just used up. Each write is now
// checked against the cloud first; one that would do any of these is not sent, and the app is told so
// that it can show the cloud's version. With no connection nothing is checked here: the write waits in
// the retry queue and is checked when it is sent.
// ═══════════════════════════════════════════
const SB_KNOWN_KEY = 'zbod_sb_known';
const SB_PARENT = { workshops: ['divisions', 'division_id'], as_is_functions: ['divisions', 'division_id'], workshop_functions: ['workshops', 'workshop_id'] };
let sbKnown = null, sbKnownTimer = null, sbOnBlocked = null, sbLocalWsStatus = null;
const sbParentCache = new Map();
function sbSetBlockedHandler(fn) { sbOnBlocked = fn; }
function sbSetLocalWorkshopStatus(fn) { sbLocalWsStatus = fn; }
// Ids this computer has seen in the cloud. A row that was seen and is gone was deleted; one never seen
// may simply not have been uploaded yet.
function sbKnownAll() {
  if (!sbKnown) { try { sbKnown = JSON.parse(localStorage.getItem(SB_KNOWN_KEY) || '{}') || {}; } catch (_) { sbKnown = {}; } }
  return sbKnown;
}
function sbKnownSave() {
  if (sbKnownTimer) return;
  sbKnownTimer = setTimeout(() => { sbKnownTimer = null; if (sbKnown) { try { localStorage.setItem(SB_KNOWN_KEY, JSON.stringify(sbKnown)); } catch (_) {} } }, 400);
}
function sbRemember(table, ids) { const t = (sbKnownAll()[table] = sbKnownAll()[table] || {}); ids.forEach(id => { if (id != null) t[id] = 1; }); sbKnownSave(); }
function sbForgetKnown(table, id) { const t = sbKnownAll()[table]; if (t && t[id]) { delete t[id]; sbKnownSave(); } sbParentCache.delete(table + '|' + id); }
function sbIsKnown(table, id) { return !!(sbKnownAll()[table] || {})[id]; }
function sbResetKnown() { if (sbKnownTimer) clearTimeout(sbKnownTimer); sbKnownTimer = null; sbKnown = null; sbParentCache.clear(); }

async function sbFetchWhere(table, column, value) {
  try {
    const { data, error } = await supabase.from(table).select('*').eq(column, value);
    if (error) return null;
    if (!data || data.length < SB_PAGE) return data || [];
    const all = await sbSelectAll(supabase, table, 'id', [column, value]);
    return all.error ? null : all.data;
  } catch (_) { return null; }
}
// { ok:false } when the cloud cannot be asked; otherwise the row, or null when it is not there. A row
// found is remembered for two seconds (a copy of a long structure asks about one parent hundreds of times).
async function sbFetchOne(table, id, fresh) {
  const key = table + '|' + id;
  const hit = sbParentCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 2000) return { ok: true, row: hit.row };
  const rows = await sbFetchWhere(table, 'id', id);
  if (!rows) return { ok: false };
  const row = rows[0] || null;
  if (row) sbParentCache.set(key, { at: Date.now(), row }); else sbParentCache.delete(key);
  return { ok: true, row };
}
// What was deleted: the highest thing that is gone (a workshop may be gone because its structure is).
async function sbGoneInfo(table, id, child) {
  if (table === 'workshops' && sbParentResolver) {
    let div = null;
    try { div = (sbParentResolver('workshop_functions', child) || []).find(x => x.table === 'divisions'); } catch (_) {}
    if (div && div.row) {
      const d = await sbFetchOne('divisions', div.row.id, true);
      if (d.ok && !d.row) return { reason: 'gone', table: 'divisions', id: div.row.id };
    }
  }
  return { reason: 'gone', table, id };
}
// Seen before and not there now -- and this session is still signed in (without a session the database
// answers every read with "nothing", which must not be taken for a deletion).
async function sbReallyGone(table, id) { return sbIsKnown(table, id) && !!(await sbCurrentUid()); }
// A typed manager / professional number checked against what the cloud holds now. This computer's
// changes that are still waiting to be sent count as made (offline, a parent is raised before its child).
async function sbLimitBroken(row, patch) {
  const fields = ['manager_count', 'professional_count'].filter(k => patch && k in patch);
  if (!fields.length) return null;
  const cloud = await sbFetchWhere('workshop_functions', 'workshop_id', row.workshop_id);
  const cur = cloud && cloud.find(x => x.id === row.id);
  if (!cur) return null;
  const waiting = new Map(Object.values(sbOutboxRead())
    .filter(e => e.op === 'upsert' && e.table === 'workshop_functions' && e.row && e.row.workshop_id === row.workshop_id)
    .map(e => [e.row.id, e.row]));
  const rows = cloud.map(x => waiting.get(x.id) || x);
  const num = v => (v === null || v === undefined || v === '' ? null : Number(v) || 0);
  const sum = (list, k) => list.reduce((t, x) => t + (num(x[k]) || 0), 0);
  for (const k of fields) {
    const next = num(row[k]), was = num(cur[k]);
    if (next === null) continue;
    const parent = row.parent_id ? rows.find(x => x.id === row.parent_id) : null;
    const overParent = parent && num(parent[k]) !== null && next > (was || 0)
      && sum(rows.filter(x => x.parent_id === parent.id && x.id !== row.id), k) + next > num(parent[k]);
    const held = sum(rows.filter(x => x.parent_id === row.id), k);
    const underKids = held > 0 && next < held && (was === null || next < was);
    if (overParent || underKids) return { reason: 'limit', table: 'workshop_functions', id: row.id, field: k, workshopId: row.workshop_id, rows: cloud };
  }
  return null;
}
async function sbCompletedInfo(id, row) {
  return { reason: 'completed', table: 'workshops', id, row, rows: await sbFetchWhere('workshop_functions', 'workshop_id', id) };
}
// null = the write may be sent. ctx is taken at the moment of the change (see sbWriteContext).
async function sbBlockedReason(table, row, ctx) {
  if (!supabase || !supabaseAvailable || !row) return null;
  const up = SB_PARENT[table];
  if (up) {
    const [ptable, pcol] = up, pid = row[pcol];
    const p = await sbFetchOne(ptable, pid, ctx.typed);
    if (!p.ok) return null;
    if (!p.row) return (await sbReallyGone(ptable, pid)) ? sbGoneInfo(ptable, pid, row) : null;
    if (table === 'workshop_functions' && p.row.status === 'completed' && !ctx.knewCompleted) return sbCompletedInfo(pid, p.row);
  }
  if (table === 'workshops' && !ctx.knewCompleted) {
    const self = await sbFetchOne('workshops', row.id, ctx.typed);
    // (the same completion time = our own completion arrived, only its answer was lost)
    if (self.ok && self.row && self.row.status === 'completed'
      && !(row.completed_at && self.row.completed_at && sbSameValue(self.row.completed_at, row.completed_at))) return sbCompletedInfo(row.id, self.row);
  }
  if (ctx.typed && table === 'workshop_functions') return sbLimitBroken(row, ctx.patch);
  return null;
}
function sbBlock(info) {
  // (a deleted row stays "known", so later writes of this page are refused too, not uploaded again)
  if (info.table && info.id != null) {
    sbOutboxDrop(info.table, info.id);
    if (info.reason === 'gone' && sbIsTombstoned(info.table, info.id)) return false;   // deleted on this computer
  }
  try { if (sbOnBlocked) sbOnBlocked(info); } catch (e) { console.warn('blocked-write handler failed:', e); }
  return false;
}
function sbWriteContext(table, row, change) {
  const wsId = table === 'workshop_functions' ? row.workshop_id : table === 'workshops' ? row.id : null;
  // Did this computer know the workshop was completed BEFORE this change?
  const before = table === 'workshops' && change && change.base && 'status' in change.base
    ? change.base.status : (wsId != null && sbLocalWsStatus ? sbLocalWsStatus(wsId) : undefined);
  return {
    update: !!change,
    typed: !!(change && change.checkLimit),
    patch: change && change.checkLimit ? change.patch : undefined,
    knewCompleted: before === 'completed',
  };
}
// This computer's own completion has reached the cloud: its changes still waiting were made before it.
function sbOwnCompletion(table, row, waiting) {
  if (table !== 'workshops' || !row || row.status !== 'completed') return;
  const o = sbOutboxRead(); let hit = false;
  Object.values(o).concat(waiting || []).forEach(e => {
    if (e.table === 'workshop_functions' && e.row && e.row.workshop_id === row.id) { e.ctx = { ...(e.ctx || {}), knewCompleted: true }; hit = true; }
  });
  if (hit) sbOutboxWrite(o);
}
function sbSaveRow(table, row, change) {
  const ctx = sbWriteContext(table, row, change);
  return sbQueueWrite(async () => {
    // a typed number still waiting in the retry queue goes with this write, so it is checked too
    const waiting = row.id != null ? sbOutboxRead()[sbOutboxKey(table, row.id)] : null;
    const use = waiting && waiting.ctx && waiting.ctx.typed ? { ...ctx, typed: true, patch: { ...waiting.ctx.patch, ...ctx.patch } } : ctx;
    const blocked = await sbBlockedReason(table, row, use);
    if (blocked) { if (row.id != null) sbOutboxDrop(table, row.id); return sbBlock(blocked); }
    const ok = await (change ? sbPatchRow(table, row, change, use) : sbUpsert(table, row, 'id', use));
    if (ok === true && !use.knewCompleted) sbOwnCompletion(table, row);
    return ok;
  });
}
// A refused row is missing a parent: only the parents the cloud really does not have are sent from this
// computer (an existing one is never overwritten with the local copy), and a deleted one stays deleted.
async function sbSendParents(table, row) {
  const parents = (sbParentResolver(table, row) || []).filter(p => !sbIsTombstoned(p.table, p.row && p.row.id));
  for (const p of parents) {
    const id = p.row && p.row.id;
    const there = await sbFetchOne(p.table, id, true);
    if (there.ok && there.row) continue;
    if (there.ok && await sbReallyGone(p.table, id)) return { gone: { reason: 'gone', table: p.table, id } };
    await sbTryUpsert(p.table, p.row, p.onConflict || 'id');
  }
  return { count: parents.length };
}

function sbOutboxHas(table, id) { return sbOutboxKey(table, id) in sbOutboxRead(); }
function sbOutboxDrop(table, id) {
  const o = sbOutboxRead(); const key = sbOutboxKey(table, id);
  if (key in o) { delete o[key]; sbOutboxWrite(o); }
}

// `isWrite` marks the calls whose failure means data did not reach the cloud. Reads are left out:
// a failed read falls back to the local copy and loses nothing.
async function sbRun(fn, isWrite, ctx) {
  if (!supabase || !supabaseAvailable) return null;
  try {
    const { data, error } = await fn(supabase);
    if (error) throw error;
    return data;
  } catch (e) {
    console.warn('Supabase operation failed:', e);
    if (isWrite) sbNoteWriteFailure(e, ctx);
    return null;
  }
}

// PostgREST rejects an ENTIRE request when the payload names a column the table does not have
// (PGRST204) — so one field the database has not learned about yet silently blocks every save on
// the page, not just that field. This repo has no migration tooling, so the app and the schema can
// legitimately be a step apart: a browser may load new code before the matching SQL has been run.
// Rather than lose the whole row, the unknown column is dropped and the write retried; the record
// still saves, minus that one value, and the console says which column is missing.
const SB_MAX_COLUMN_RETRIES = 4;
function sbMissingColumn(error) {
  if (!error || error.code !== 'PGRST204') return null;
  const m = /'([^']+)' column/.exec(error.message || '');
  return m ? m[1] : null;
}
function sbWithoutColumn(payload, col) {
  const strip = row => { const copy = { ...row }; delete copy[col]; return copy; };
  return Array.isArray(payload) ? payload.map(strip) : strip(payload);
}
// One attempt at an upsert, with the missing-column fallback. Returns { ok:true } or { ok:false, error }.
async function sbTryUpsert(table, payload, onConflict) {
  let body = payload;
  for (let attempt = 0; attempt <= SB_MAX_COLUMN_RETRIES; attempt++) {
    try {
      const { error } = await supabase.from(table).upsert(body, { onConflict });
      if (!error) return { ok: true };
      const col = sbMissingColumn(error);
      if (!col) return { ok: false, error };
      console.warn(`Supabase: ${table} has no '${col}' column — saving without it. Run the pending SQL migration.`);
      // The row is saved, but without that value — so it silently differs between devices. Say so.
      try { if (sbOnSchemaGap) sbOnSchemaGap(table, col); } catch (_) {}
      body = sbWithoutColumn(body, col);
    } catch (e) {
      return { ok: false, error: e };
    }
  }
  // More unknown columns than retries: the schema is further behind than a stripped field or two,
  // so stop guessing and report it rather than dropping the row without a word.
  const tooFarBehind = new Error(`${table}: schema is missing several columns — run the pending SQL migration`);
  tooFarBehind.code = 'ZBOD_SCHEMA';
  return { ok: false, error: tooFarBehind };
}

async function sbUpsert(table, payload, onConflict, ctx) {
  if (!supabase || !supabaseAvailable) return null;
  const single = !Array.isArray(payload);
  const rowId = single ? (payload.id !== undefined ? payload.id : payload[onConflict]) : null;
  if (single && rowId != null) sbClearTombstone(table, rowId);
  let r = await sbTryUpsert(table, payload, onConflict);

  // A child whose parent never reached the cloud (created while offline, before the schema was
  // ready, or its own save failed) is refused on the foreign key. Send the missing ancestors from
  // the local copy first, then the row again — that is what turns "never syncs" into "syncs".
  if (!r.ok && r.error && r.error.code === '23503' && sbParentResolver && single) {
    try {
      const up = await sbSendParents(table, payload);
      if (up.gone) return sbBlock(up.gone);
      if (up.count) r = await sbTryUpsert(table, payload, onConflict);
    } catch (_) {}
  }

  if (r.ok) {
    sbRemember(table, [].concat(payload).map(x => x && x.id));
    if (single && rowId != null) sbOutboxDrop(table, rowId);
    return true;
  }
  console.warn('Supabase operation failed:', r.error);
  const retry = single && rowId != null;
  if (retry) await sbOutboxPut({ op: 'upsert', table, onConflict, row: payload, ctx: ctx || null }, rowId);
  sbNoteWriteFailure(r.error, { table, op: 'upsert', retry });
  return null;
}

// ═══════════════════════════════════════════
// CHANGED-FIELDS WRITES (two people on the same structure)
// A save used to send the whole row. A device that had not refreshed then wrote back its old copy
// of every column, so another person's change to a different field was undone (HRBP sets the HC
// target, Admin then sets the budget from an older page: the HC target went back). Now only the
// fields this save changed are sent, and only while the cloud still holds the values this device
// started from. If someone else changed them meanwhile:
// - AS-IS figures are added up (both people's changes are kept: +1 and +1 under one parent = +2);
// - a completed workshop is never turned back into a draft;
// - any other field: this save wins for the fields it changed (the others are not touched).
// A row the cloud does not have yet, an offline save or a rejected one takes the whole-row path
// above (retry queue, warnings) exactly as before.
// ═══════════════════════════════════════════
const SB_ADDITIVE = {
  as_is_functions: ['manager_count', 'current_employee_count', 'current_function_hc', 'managers_cost', 'professionals_cost', 'current_budget'],
};
let sbOnRebased = null;
function sbSetRebasedHandler(fn) { sbOnRebased = fn; }
// The cloud can hold the same value in another form (an empty text as null, 12.5 as "12.50", a
// time with another zone). That is not someone else's change.
function sbSameValue(a, b) {
  const empty = x => x === null || x === undefined || x === '';
  if (empty(a) || empty(b)) return empty(a) && empty(b);
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  const na = Number(a), nb = Number(b);
  if (String(a).trim() !== '' && String(b).trim() !== '' && isFinite(na) && isFinite(nb)) {
    return Math.abs(na - nb) <= 1e-6 * Math.max(1, Math.abs(na), Math.abs(nb));
  }
  if (String(a).trim() === String(b).trim()) return true;
  if (/^\d{4}-\d\d-\d\d/.test(String(a)) && /^\d{4}-\d\d-\d\d/.test(String(b))) {
    const ta = Date.parse(a), tb = Date.parse(b);
    return isFinite(ta) && ta === tb;
  }
  return String(a).toLowerCase() === String(b).toLowerCase() && /^(true|false)$/i.test(String(a));
}
async function sbPatchRow(table, full, change, ctx) {
  if (!supabase || !supabaseAvailable) return null;
  const id = full && full.id;
  // A row still waiting in the retry queue (or deleted here) goes whole, as before: it carries this change too.
  if (id == null || !change || sbOutboxHas(table, id) || sbIsTombstoned(table, id)) return sbUpsert(table, full, 'id', ctx);
  let patch = { ...change.patch }, base = { ...change.base };
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      let q = supabase.from(table).update(patch).eq('id', id);
      Object.keys(base).forEach(k => {
        const v = base[k];
        if (v === null || v === undefined) q = q.is(k, null);
        else if (typeof v !== 'object') q = q.eq(k, v);
      });
      res = await q.select('id');
    } catch (e) { res = { error: e }; }
    if (res && res.error) {
      const col = sbMissingColumn(res.error);
      if (col && col in patch) {
        try { if (sbOnSchemaGap) sbOnSchemaGap(table, col); } catch (_) {}
        delete patch[col]; delete base[col];
        if (!Object.keys(patch).some(k => k !== 'updated_at')) return true;
        continue;
      }
      return sbUpsert(table, full, 'id', ctx);
    }
    if (res && res.data && res.data.length) { sbRemember(table, [id]); return true; }
    // Nothing matched: the row is not in the cloud yet, or someone changed these fields meanwhile.
    let cur = null;
    try {
      const r = await supabase.from(table).select('*').eq('id', id);
      if (r.error) throw r.error;
      cur = (r.data || [])[0] || null;
    } catch (_) { return sbUpsert(table, full, 'id', ctx); }
    if (!cur) return (await sbReallyGone(table, id)) ? sbBlock({ reason: 'gone', table, id }) : sbUpsert(table, full, 'id', ctx);
    // Nobody changed these fields, the cloud only stores them in another form: write them as they are.
    if (Object.keys(base).every(k => sbSameValue(cur[k], base[k]))) {
      try {
        const { error } = await supabase.from(table).update(patch).eq('id', id);
        if (error) throw error;
        return true;
      } catch (_) { return sbUpsert(table, full, 'id', ctx); }
    }
    const add = SB_ADDITIVE[table] || [];
    try {
      const diff = Object.keys(base).filter(k => !sbSameValue(cur[k], base[k])).map(k => `${k}: here ${JSON.stringify(base[k])}, cloud ${JSON.stringify(cur[k])}`);
      console.warn(`[sync] ${table} ${id} changed in the cloud meanwhile:`, diff.join('; '));
    } catch (_) {}
    const merged = {};
    Object.keys(patch).forEach(k => {
      const isNum = x => typeof x === 'number' && isFinite(x);
      if (add.includes(k) && isNum(patch[k]) && isNum(base[k]) && isNum(Number(cur[k]))) {
        merged[k] = Math.round((Number(cur[k]) + patch[k] - base[k]) * 100) / 100;
      } else merged[k] = patch[k];
    });
    // This computer's copy takes only the merged fields (a newer change still in the queue stays).
    // The user is told only when another person's change was really kept next to this one.
    const toLocal = { id, ...merged };
    let kept = Object.keys(merged).some(k => add.includes(k) && !sbSameValue(merged[k], patch[k]));
    if (table === 'workshops' && cur.status === 'completed' && 'status' in merged && merged.status !== 'completed') {
      delete merged.status; delete merged.phase;
      Object.assign(toLocal, { status: cur.status, phase: cur.phase, completed_at: cur.completed_at });
      kept = true;
    }
    try { if (sbOnRebased && kept) sbOnRebased(table, toLocal); } catch (_) {}
    if (!Object.keys(merged).some(k => k !== 'updated_at')) return true;
    patch = merged;
    base = {}; Object.keys(merged).forEach(k => { if (k !== 'updated_at') base[k] = cur[k] === undefined ? null : cur[k]; });
  }
  // Still changing under us after three tries: write the fields plainly.
  try {
    const { error } = await supabase.from(table).update(patch).eq('id', id);
    if (error) throw error;
    return true;
  } catch (_) { return sbUpsert(table, full, 'id', ctx); }
}

// Deletes follow the same rule: a delete that failed is remembered and re-sent, and any pending
// upsert of the same row is replaced (the delete is the newer intent).
async function sbDeleteRow(table, column, id, guard) {
  if (!supabase || !supabaseAvailable) return null;
  sbAddTombstone(table, id);
  sbForgetKnown(table, id);
  try {
    const { error } = await supabase.from(table).delete().eq(column, id);
    if (error) throw error;
    sbOutboxDrop(table, id);
    return true;
  } catch (e) {
    console.warn('Supabase delete failed:', e);
    await sbOutboxPut({ op: 'delete', table, column, id, ...(guard || {}) }, id);
    sbNoteWriteFailure(e, { table, op: 'delete', retry: true });
    return null;
  }
}

// Re-sends everything in the outbox, parents before children. Safe to call any time and from
// anywhere: it is a no-op when nothing is pending, when offline, when signed out, or when a flush
// is already running.
async function sbFlushOutbox() {
  if (!supabase || !supabaseAvailable || sbFlushing) return { pending: sbOutboxCount() };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { pending: sbOutboxCount() };
  if (sbOutboxCount() === 0) return { pending: 0 };
  const uid = await sbCurrentUid();
  if (!uid) return { pending: sbOutboxCount() };             // signed out: nothing may be written yet
  sbFlushing = true;
  try {
    return await sbQueueWrite(async () => {
      const o = sbOutboxRead();
      // Entries recorded under another account (or with no account) are never sent from this one.
      Object.keys(o).forEach(k => { if (o[k].uid !== uid) delete o[k]; });
      sbOutboxWrite(o);
      const entries = Object.entries(o)
        .sort(([, a], [, b]) => {
          if (a.op !== b.op) return a.op === 'upsert' ? -1 : 1;
          const ia = SB_TABLE_ORDER.indexOf(a.table), ib = SB_TABLE_ORDER.indexOf(b.table);
          return a.op === 'upsert' ? ia - ib : ib - ia;
        });
      let sent = 0;
      for (const [key, e] of entries) {
        let ok = false, err = null;
        if (e.op === 'delete') {
          // removing a function from a workshop someone else has meanwhile completed
          const blocked = e.row ? await sbBlockedReason(e.table, e.row, e.ctx || {}) : null;
          if (blocked) {
            const now = sbOutboxRead(); delete now[key]; sbOutboxWrite(now);
            if (blocked.reason === 'completed') { sbClearTombstone(e.table, e.id); sbRemember(e.table, [e.id]); }
            sbBlock(blocked);
            continue;
          }
          try { const { error } = await supabase.from(e.table).delete().eq(e.column, e.id); if (error) throw error; ok = true; } catch (x) { err = x; }
        } else {
          const ctx = e.ctx || sbWriteContext(e.table, e.row || {}, null);
          let blocked = await sbBlockedReason(e.table, e.row, ctx);
          // an edit of a row that has meanwhile been deleted must not create it again
          if (!blocked && ctx.update && e.row && sbIsKnown(e.table, e.row.id)) {
            const self = await sbFetchOne(e.table, e.row.id, true);
            if (self.ok && !self.row && await sbReallyGone(e.table, e.row.id)) blocked = { reason: 'gone', table: e.table, id: e.row.id };
          }
          let r = null;
          if (!blocked) {
            r = await sbTryUpsert(e.table, e.row, e.onConflict);
            if (!r.ok && r.error && r.error.code === '23503' && sbParentResolver) {
              try {
                const up = await sbSendParents(e.table, e.row);
                if (up.gone) blocked = up.gone;
                else if (up.count) r = await sbTryUpsert(e.table, e.row, e.onConflict);
              } catch (_) {}
            }
          }
          if (blocked) {
            const now = sbOutboxRead(); delete now[key]; sbOutboxWrite(now);
            sbBlock(blocked);
            continue;
          }
          if (r.ok && e.row) {
            sbRemember(e.table, [e.row.id]);
            if (!ctx.knewCompleted) sbOwnCompletion(e.table, e.row, entries.map(x => x[1]));
          }
          ok = r.ok; err = r.error;
        }
        const cur = sbOutboxRead();
        if (ok) { delete cur[key]; sent++; }
        else if (cur[key]) {
          cur[key].attempts = (cur[key].attempts || 0) + 1;
          cur[key].lastError = (err && (err.message || err.code)) || 'unknown';
          // A rejected row (not a connectivity problem) will be rejected again — give up on it after
          // a few tries so it cannot warn forever; transient failures are never given up on.
          if (!sbIsTransient(err) && cur[key].attempts >= SB_MAX_ATTEMPTS_PERMANENT) {
            console.warn('[sync] giving up on', key, err);
            delete cur[key];
          }
        }
        sbOutboxWrite(cur);
      }
      const left = sbOutboxCount();
      if (sent > 0 && left === 0 && sbWarnedSinceOk) {
        sbWarnedSinceOk = false;
        try { if (sbOnRecovered) sbOnRecovered(sent); } catch (_) {}
      }
      return { sent, pending: left };
    });
  } finally {
    sbFlushing = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { sbFlushOutbox(); });
  setInterval(() => { if (sbOutboxCount() > 0) sbFlushOutbox(); }, SB_FLUSH_INTERVAL_MS);
}

// ═══════════════════════════════════════════
// WRITE ORDERING
// script.js issues every save as fire-and-forget (addDiv() saves the division and returns, then
// addWs() saves a workshop referencing it, then addFn() a function referencing that workshop) —
// nothing awaits anything. Sent concurrently, those requests can reach PostgREST out of order, so
// the child INSERT arrives before its parent exists and Postgres rejects it on the foreign key
// (23503) — silently, because sbRun swallows the error. Observed in practice: a freshly created
// structure synced, but its workshop and functions were dropped.
//
// Serialising every write through one FIFO chain makes the requests hit the server in the exact
// order the app issued them, which is always parent-before-child. Reads are not queued — they can
// safely run in parallel.
let sbWriteChain = Promise.resolve();
let sbSending = 0;
function sbQueueWrite(fn) {
  const run = () => fn();
  sbSending++;
  const next = sbWriteChain.then(run, run);
  const done = () => { sbSending--; };
  sbWriteChain = next.then(done, done);
  return next;
}
// Changes still on their way would be lost for the other users if the page were closed now.
function sbUnsentCount() { return sbSending; }
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('beforeunload', e => {
    if (sbSending > 0 && supabaseAvailable) { e.preventDefault(); e.returnValue = ''; }
  });
}

// ═══════════════════════════════════════════
// READING WHOLE TABLES
// The database hands out at most 1000 rows per request. A single request therefore returned only the
// first 1000: the rest looked deleted, and the merge took them off this computer. Every table is read
// in pages that continue after the last key received (so a row added or removed meanwhile cannot make
// another one be skipped) until a page comes back empty. If any page fails, the whole read fails and
// the local copy stays as it is.
// ═══════════════════════════════════════════
const SB_PAGE = 1000;
async function sbSelectAll(db, table, key, where) {
  const all = [];
  let after = null;
  for (;;) {
    let q = db.from(table).select('*');
    if (where) q = q.eq(where[0], where[1]);
    if (after !== null) q = q.gt(key, after);
    const { data, error } = await q.order(key, { ascending: true }).limit(SB_PAGE);
    if (error) return { data: null, error };
    if (!data || !data.length) return { data: all, error: null };
    all.push(...data);
    after = data[data.length - 1][key];
  }
}
// All rows of a table, in the order the app expects them.
async function sbLoadTable(table, key, orderBy) {
  const rows = await sbRun(db => sbSelectAll(db, table, key));
  if (!rows) return rows;
  const value = r => (r[orderBy] === null || r[orderBy] === undefined ? '' : r[orderBy]);
  return rows.sort((a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0));
}

// ═══════════════════════════════════════════
// DIVISIONS CRUD
// ═══════════════════════════════════════════
async function sbLoadDivisions() {
  return sbLoadTable('divisions', 'id', 'created_at');
}

async function sbSaveDivision(division, change) {
  return sbSaveRow('divisions', division, change);
}

async function sbDeleteDivision(id) {
  return sbQueueWrite(() => sbDeleteRow('divisions', 'id', id));
}

// ═══════════════════════════════════════════
// WORKSHOPS CRUD
// ═══════════════════════════════════════════
async function sbLoadWorkshops() {
  return sbLoadTable('workshops', 'id', 'created_at');
}

async function sbSaveWorkshop(workshop, change) {
  return sbSaveRow('workshops', workshop, change);
}

// One row as the cloud has it now (null when offline or not there).
async function sbFetchRow(table, id) {
  if (!supabase || !supabaseAvailable) return null;
  try {
    const { data, error } = await supabase.from(table).select('*').eq('id', id);
    if (error) return null;
    return (data || [])[0] || null;
  } catch (_) { return null; }
}

async function sbDeleteWorkshop(id) {
  return sbQueueWrite(() => sbDeleteRow('workshops', 'id', id));
}

// Delete variant that reports true/false success instead of sbRun's
// always-null-on-delete data shape, so callers can react to failures.
async function sbDeleteWorkshopSafe(id) {
  if (!supabase || !supabaseAvailable) return { ok: true };
  sbAddTombstone('workshops', id);
  const wasKnown = sbIsKnown('workshops', id);
  sbForgetKnown('workshops', id);
  return sbQueueWrite(async () => {
    try {
      const { error } = await supabase.from('workshops').delete().eq('id', id);
      if (error) throw error;
      return { ok: true };
    } catch (e) {
      console.warn('sbDeleteWorkshopSafe failed:', e);
      sbClearTombstone('workshops', id);          // the workshop stays (locally too), so it must keep loading
      if (wasKnown) sbRemember('workshops', [id]);
      sbNoteWriteFailure(e);
      return { ok: false };
    }
  });
}

// ═══════════════════════════════════════════
// WORKSHOP FUNCTIONS CRUD
// ═══════════════════════════════════════════
async function sbLoadFunctions() {
  return sbLoadTable('workshop_functions', 'id', 'function_number');
}

async function sbSaveFunction(fn, change) {
  return sbSaveRow('workshop_functions', fn, change);
}

async function sbDeleteFunction(id, row) {
  // removing a function from a workshop someone else has completed would change the finished report
  const ctx = row ? sbWriteContext('workshop_functions', row, null) : null;
  return sbQueueWrite(async () => {
    if (ctx) {
      const blocked = await sbBlockedReason('workshop_functions', row, ctx);
      if (blocked) return sbBlock(blocked);
    }
    return sbDeleteRow('workshop_functions', 'id', id, row ? { row, ctx } : null);
  });
}

// ═══════════════════════════════════════════
// AS-IS FUNCTIONS CRUD
// ═══════════════════════════════════════════
async function sbLoadAsIsFunctions() {
  return sbLoadTable('as_is_functions', 'id', 'created_at');
}

async function sbSaveAsIsFunction(fn, change) {
  return sbSaveRow('as_is_functions', fn, change);
}

async function sbDeleteAsIsFunction(id) {
  return sbQueueWrite(() => sbDeleteRow('as_is_functions', 'id', id));
}

// ═══════════════════════════════════════════
// AUTHENTICATION (Supabase Auth)
// Passwords used to live in two places that are both readable by anyone who can open the app: a
// constant in script.js for the admin, and a plain-text column for everyone else. Supabase Auth
// removes them from the client entirely — the password goes straight to Supabase, is hashed
// there, and the browser only ever holds a short-lived session token. That is what makes it safe
// to publish this repository.
//
// Roles and personal details live in `profiles`, keyed by the auth user's id. RLS policies are
// written against auth.uid(), so access is enforced by the database rather than by this client.
// ═══════════════════════════════════════════
async function sbAuthSignIn(email, password) {
  if (!supabase || !supabaseAvailable) return { ok: false, error: 'Bağlantı yoxdur' };
  try {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return { ok: true, user: data.user };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Giriş alınmadı' };
  }
}

async function sbAuthSignOut() {
  if (!supabase || !supabaseAvailable) return;
  sbResetKnown();
  try { await supabase.auth.signOut(); } catch (e) { console.warn('signOut failed:', e); }
}

// The signed-in user, restored from the persisted session on page load — this is what keeps a
// refresh from bouncing the user back to the Sign In page.
async function sbAuthGetUser() {
  if (!supabase || !supabaseAvailable) return null;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error) return null;
    return data.user || null;
  } catch (e) { return null; }
}

async function sbAuthUpdatePassword(newPassword) {
  if (!supabase || !supabaseAvailable) return { ok: false, error: 'Bağlantı yoxdur' };
  try {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) throw error;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Parol dəyişdirilmədi' };
  }
}

// Creating an account signs that account in on the client that performs it — which would kick the
// admin out of their own session mid-task. A second, session-less client keeps the admin's session
// untouched while still creating the user and returning its id for the profile row.
//
// signUp() is a public endpoint, so a stranger could technically create an auth account. It buys
// them nothing: the profiles insert policy is admin-only, so they get no role, and an account with
// no profile is refused at sign-in.
let sbSignupClient = null;
async function sbCreateAccount(email, password) {
  if (!supabase || !supabaseAvailable) return { ok: false, error: 'Bağlantı yoxdur' };
  try {
    if (!sbSignupClient) {
      sbSignupClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
    }
    const { data, error } = await sbSignupClient.auth.signUp({ email, password });
    if (error) throw error;
    if (!data.user) return { ok: false, error: 'Hesab yaradıldı, amma təsdiq tələb olunur. Supabase-də "Confirm email" söndürülməlidir.' };
    return { ok: true, userId: data.user.id };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Hesab yaradıla bilmədi' };
  }
}

// ═══════════════════════════════════════════
// PROFILES CRUD (role + personal details for each auth account)
// Replaces the old `users` table, which stored passwords in plain text.
// ═══════════════════════════════════════════
async function sbLoadProfiles() {
  return sbLoadTable('profiles', 'id', 'created_at');
}

async function sbSaveProfile(profile) {
  return sbQueueWrite(() => sbUpsert('profiles', profile, 'id'));
}

// Deletes the account outright — the Supabase Auth entry as well as the profile — so the email is
// free again and the person can be re-added as if they had never existed.
//
// A browser cannot delete from auth.users directly; that needs the service_role key, which must
// never ship in client code. Instead zbod_delete_user() (see supabase_delete_user.sql) runs as
// SECURITY DEFINER inside the database, checks the caller is an admin, and does the delete there.
// profiles.id references auth.users ON DELETE CASCADE, so the profile goes with it.
async function sbDeleteProfile(id) {
  return sbQueueWrite(async () => {
    if (!supabase || !supabaseAvailable) return null;
    try {
      const { error } = await supabase.rpc('zbod_delete_user', { target: id });
      if (error) throw error;
      return true;
    } catch (e) {
      console.warn('sbDeleteProfile failed:', e);
      sbNoteWriteFailure(e);
      return null;
    }
  });
}

// ═══════════════════════════════════════════
// LANDING BOX SETTINGS CRUD
// Stores all editable landing page content blocks as key/value rows.
// Each block uses a unique box_id (e.g. 'overview', 'gl1', 'problems').
// AAA cards per division are also stored here with box_id = 'aaa_cards_<divisionId>'.
// ═══════════════════════════════════════════
async function sbLoadLandingBoxes() {
  return sbLoadTable('landing_box_settings', 'box_id', 'position_order');
}

async function sbSaveLandingBox(entry) {
  return sbQueueWrite(() => sbUpsert('landing_box_settings', entry, 'box_id'));
}

async function sbDeleteLandingBox(boxId) {
  return sbQueueWrite(() => sbDeleteRow('landing_box_settings', 'box_id', boxId));
}

// ═══════════════════════════════════════════
// BULK LOAD — called on app startup
// Returns all data needed to hydrate localStorage.
// ═══════════════════════════════════════════
async function sbLoadAll() {
  if (!supabase || !supabaseAvailable) return null;
  const startedAt = new Date().toISOString();
  try {
    const [divisions, workshops, functions, asIsFns, landingBoxes, users] = await Promise.all([
      sbLoadDivisions(),
      sbLoadWorkshops(),
      sbLoadFunctions(),
      sbLoadAsIsFunctions(),
      sbLoadLandingBoxes(),
      sbLoadProfiles(),
    ]);
    [['divisions', divisions], ['workshops', workshops], ['workshop_functions', functions], ['as_is_functions', asIsFns]]
      .forEach(([table, rows]) => { if (Array.isArray(rows)) sbRemember(table, rows.map(r => r.id)); });
    // `users` keeps its name through the rest of the app, but the rows are now password-free
    // profiles. RLS returns only what this account may see: every profile for an admin, just
    // their own for anyone else.
    return { divisions, workshops, functions, asIsFns, landingBoxes, users, startedAt };
  } catch (e) {
    console.warn('sbLoadAll failed:', e);
    return null;
  }
}

// ═══════════════════════════════════════════
// BULK SYNC — push all local data up to Supabase at once
// sbRun() swallows every error internally (returns null on both success-with-no-data and
// failure), so a try/catch wrapped around calls to it can never actually see a failure — this
// used to make sbSyncAll return true unconditionally, which let migrateLocalStorageToSupabase
// permanently mark the one-time migration as "done" even when every single upsert had failed
// (e.g. a schema mismatch), silently leaving that browser's data unsynced forever with no retry.
// Each upsert here is awaited directly against its real {error} instead, so a real failure is
// both reported to the caller and left for the next boot to retry.
// ═══════════════════════════════════════════
async function sbSyncAll(divisions, workshops, functions, asIsFns) {
  if (!supabase || !supabaseAvailable) return false;
  // Queued like every other write, and internally ordered parent-before-child below, so a bulk
  // push can't race the per-record saves (or its own batches) into a foreign-key rejection.
  return sbQueueWrite(() => sbSyncAllInner(divisions, workshops, functions, asIsFns));
}

async function sbSyncAllInner(divisions, workshops, functions, asIsFns) {
  let allOk = true;
  const tryUpsert = async (table, rows) => {
    if (!rows || rows.length === 0) return;
    // Shares sbUpsert's missing-column retry: without it one field the schema has not learned
    // about yet fails the whole table's batch, and the migration then retries forever.
    if (!(await sbUpsert(table, rows, 'id'))) allOk = false;
  };
  await tryUpsert('divisions', divisions);
  await tryUpsert('workshops', workshops);
  await tryUpsert('workshop_functions', functions);
  await tryUpsert('as_is_functions', asIsFns);
  return allOk;
}

// ═══════════════════════════════════════════
// EXPORT — consumed by script.js as window.zbodSupabase
// ═══════════════════════════════════════════
window.zbodSupabase = {
  supabase,
  supabaseAvailable,
  // Divisions
  sbLoadDivisions,
  sbSaveDivision,
  sbDeleteDivision,
  // Workshops
  sbLoadWorkshops,
  sbSaveWorkshop,
  sbDeleteWorkshop,
  sbDeleteWorkshopSafe,
  // Workshop functions
  sbLoadFunctions,
  sbSaveFunction,
  sbDeleteFunction,
  // As-Is functions
  sbLoadAsIsFunctions,
  sbSaveAsIsFunction,
  sbDeleteAsIsFunction,
  // Users (admin-managed HRBP / CxO accounts)
  // Authentication
  sbAuthSignIn,
  sbAuthSignOut,
  sbAuthGetUser,
  sbAuthUpdatePassword,
  sbCreateAccount,
  // Profiles (role + details; replaces the old plain-text `users` table)
  sbLoadProfiles,
  sbSaveProfile,
  sbDeleteProfile,
  // Landing boxes (includes AAA cards via box_id prefix)
  sbLoadLandingBoxes,
  sbSaveLandingBox,
  sbDeleteLandingBox,
  // Bulk operations
  sbLoadAll,
  sbSyncAll,
  // Write-failure reporting (see the wrapper at the top of this file)
  sbSetWriteErrorHandler,
  sbSetRecoveredHandler,
  sbSetSchemaGapHandler,
  sbSetParentResolver,
  sbSetRebasedHandler,
  sbSetBlockedHandler,
  sbSetLocalWorkshopStatus,
  sbRemember,
  sbUnsentCount,
  sbFetchRow,
  sbGetFailedWriteCount,
  sbGetLastError,
  sbFlushOutbox,
  sbOutboxCount,
  sbOutboxHas,
  sbIsTombstoned,
  sbForgetTombstones,
};
