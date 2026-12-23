'use strict';
/* =========================================================
   Hisaab — personal money, people, recoverables
   Storage: IndexedDB (state + receipt images), offline-first
   ========================================================= */

// ---------------- Utilities ----------------
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

function ymd(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function today() { return ymd(new Date()); }
function addDays(s, n) { const [y, m, d] = s.split('-').map(Number); const dt = new Date(y, m - 1, d); dt.setDate(dt.getDate() + n); return ymd(dt); }
function addMonths(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1 + n, 1);
  const last = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate();
  dt.setDate(Math.min(d, last));
  return ymd(dt);
}
function daysBetween(a, b) {
  const pa = a.split('-').map(Number), pb = b.split('-').map(Number);
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
}
function fmtDate(s) {
  if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
function fmtShort(s) {
  if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
}
function money(n, sign = false) {
  const v = r2(n);
  const loc = (typeof S !== 'undefined' && S && S.settings && S.settings.numStyle === 'intl') ? 'en-US' : 'en-IN';
  const s = Math.abs(v).toLocaleString(loc, { maximumFractionDigits: 2 });
  const cur = (typeof S !== 'undefined' && S && S.settings && S.settings.currency) || 'Rs';
  return (v < 0 ? '-' : (sign && v > 0 ? '+' : '')) + cur + ' ' + s;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Safe arithmetic for the amount field: "1200+350+80", "3*450"
function evalAmount(str) {
  const s = String(str ?? '').replace(/,/g, '').replace(/\s+/g, '').replace(/[x×]/gi, '*').replace(/÷/g, '/');
  if (!s || !/^[0-9+\-*/.()]+$/.test(s)) return NaN;
  let i = 0;
  const peek = () => s[i];
  function num() {
    const st = i;
    while (i < s.length && /[0-9.]/.test(s[i])) i++;
    if (st === i) throw 0;
    const t = s.slice(st, i);
    if ((t.match(/\./g) || []).length > 1) throw 0;
    return parseFloat(t);
  }
  function factor() {
    if (peek() === '-') { i++; return -factor(); }
    if (peek() === '+') { i++; return factor(); }
    if (peek() === '(') { i++; const v = expr(); if (peek() !== ')') throw 0; i++; return v; }
    return num();
  }
  function term() { let v = factor(); while (peek() === '*' || peek() === '/') { const op = s[i++]; const f = factor(); v = op === '*' ? v * f : v / f; } return v; }
  function expr() { let v = term(); while (peek() === '+' || peek() === '-') { const op = s[i++]; const t = term(); v = op === '+' ? v + t : v - t; } return v; }
  try { const v = expr(); if (i !== s.length || !isFinite(v)) return NaN; return r2(v); } catch (e) { return NaN; }
}

let undoSnap = null;
function toast(msg, undo) {
  const t = $('#toast');
  t.innerHTML = esc(msg) + (undo ? '<button class="tundo" data-act="undoSave">Undo</button>' : '');
  undoSnap = undo || null;
  t.classList.toggle('act', !!undo);
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.classList.remove('show'); undoSnap = null; }, undo ? 5000 : 2600);
}

// ---------------- Storage (IndexedDB with fallback) ----------------
const MEM = {};
const LS = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return MEM[k] ?? null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { MEM[k] = v; } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } delete MEM[k]; },
  keys() { try { return Object.keys(localStorage); } catch (e) { return Object.keys(MEM); } }
};
const DB = {
  db: null, ok: false,
  open() {
    return new Promise(res => {
      if (!('indexedDB' in window)) return res(false);
      let rq;
      try { rq = indexedDB.open('hisaab', 1); } catch (e) { return res(false); }
      rq.onupgradeneeded = () => {
        const d = rq.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('img')) d.createObjectStore('img');
      };
      rq.onsuccess = () => { DB.db = rq.result; DB.ok = true; res(true); };
      rq.onerror = () => res(false);
      rq.onblocked = () => res(false);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = DB.db.transaction(store, mode);
      const r = fn(t.objectStore(store));
      let out;
      if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  },
  async get(store, key) {
    if (!DB.ok) { const v = LS.get('hisaab_' + store + '_' + key); return v ? JSON.parse(v) : undefined; }
    return DB.tx(store, 'readonly', st => st.get(key));
  },
  async put(store, key, val) {
    if (!DB.ok) { LS.set('hisaab_' + store + '_' + key, JSON.stringify(val)); return; }
    return DB.tx(store, 'readwrite', st => st.put(val, key));
  },
  async del(store, key) {
    if (!DB.ok) { LS.del('hisaab_' + store + '_' + key); return; }
    return DB.tx(store, 'readwrite', st => st.delete(key));
  },
  async keys(store) {
    if (!DB.ok) { const p = 'hisaab_' + store + '_'; return LS.keys().filter(k => k.startsWith(p)).map(k => k.slice(p.length)); }
    return DB.tx(store, 'readonly', st => st.getAllKeys());
  },
  async clear(store) {
    if (!DB.ok) { for (const k of await DB.keys(store)) LS.del('hisaab_' + store + '_' + k); return; }
    return DB.tx(store, 'readwrite', st => st.clear());
  }
};

// ---------------- State ----------------
let S = null;

const PALETTE = ['#e8590c', '#2f9e44', '#1c7ed6', '#ae3ec9', '#f08c00', '#0c8599', '#d6336c', '#5f3dc4', '#74b816', '#c92a2a', '#3b5bdb', '#868e96', '#8d5524', '#0ca678', '#f783ac', '#495057', '#fab005', '#15aabf'];
function catColor(id) { const c = cat(id); return (c && c.color) || '#868e96'; }
function personColor(p) { let h = 0; for (const ch of (p && p.id) || '') h = (h * 31 + ch.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; }
const BILL_TYPES = [['Electricity', '#f08c00'], ['Gas', '#e8590c'], ['Water', '#1c7ed6'], ['Internet', '#5f3dc4'], ['Mobile', '#0c8599'], ['Rent', '#2f9e44'], ['Subscription', '#d6336c'], ['Other bill', '#868e96']];
function defaultState() {
  const mk = (name, extra = {}) => ({ id: uid(), name, ...extra });
  return {
    v: 1,
    accounts: ['Cash', 'Bank', 'Easypaisa', 'JazzCash'].map(n => mk(n, { opening: 0 })),
    books: ['Home', 'Office', 'Personal', 'Car'].map(n => mk(n)),
    categories: [
      ...['Food & grocery', 'Fuel', 'Repair & maintenance', 'Utilities', 'Transport', 'Medical', 'Shopping', 'Court / legal', 'Education', 'Other'].map((n, i) => mk(n, { kind: 'out', color: PALETTE[i % PALETTE.length] })),
      ...['Salary', 'TA / allowance', 'Online income', 'Other income'].map((n, i) => mk(n, { kind: 'in', color: PALETTE[(i + 1) % PALETTE.length] })),
      ...BILL_TYPES.map(([n, c]) => mk(n, { kind: 'out', bill: true, color: c }))
    ],
    people: [],
    works: [],
    entries: [],
    templates: [],
    lists: [],
    budgets: { total: 0, cat: {}, book: {} },
    settings: { pinHash: '', pinSalt: '', lastBackup: null, alertDays: 60, lockAfter: 60, last: {}, googleClientId: '', driveDirty: false, drive: defaultDrive(), onboarded: false, sample: false, numStyle: 'lakh', areaByCat: {}, theme: 'system', textSize: 1, currency: 'Rs' }
  };
}
function defaultDrive() {
  return { connected: false, auto: true, email: '', folderId: '', imgFolderId: '', lastBackup: null, lastFile: null, imgs: {}, needsReconnect: false, lastAttempt: 0 };
}

function normalizeState(st) {
  const d = defaultState();
  const out = { ...d, ...st };
  for (const k of ['accounts', 'books', 'categories', 'people', 'works', 'entries', 'templates', 'lists']) if (!Array.isArray(out[k])) out[k] = d[k] || [];
  out.budgets = { total: 0, cat: {}, book: {}, ...(st.budgets || {}) };
  out.settings = { ...d.settings, ...(st.settings || {}) };
  if (!st.settings || st.settings.onboarded === undefined) out.settings.onboarded = true; // existing users skip the welcome
  if (!out.settings.last) out.settings.last = {};
  if (!Array.isArray(out.trash)) out.trash = [];
  out.categories.forEach((c, i) => { if (!c.color) c.color = PALETTE[i % PALETTE.length]; });
  if (!out.settings.colorFix412) { // categories created before v41 all got the same colour: give each spending category its own
    for (const kind of ['out', 'in']) {
      const seen = new Set();
      out.categories.filter(c => !c.bill && c.kind === kind).forEach(c => { if (seen.has(c.color)) { const free = PALETTE.find(x => !seen.has(x)); if (free) c.color = free; } seen.add(c.color); });
    }
    out.settings.colorFix412 = true;
  }
  if (!out.categories.some(c => c.bill)) BILL_TYPES.forEach(([n, c]) => out.categories.push({ id: uid(), name: n, kind: 'out', bill: true, color: c }));
  out.settings.drive = { ...defaultDrive(), ...((st.settings && st.settings.drive) || {}) };
  if (!out.settings.drive.imgs) out.settings.drive.imgs = {};
  return out;
}

const PREVIEW = !!(window.HISAAB_CONFIG && window.HISAAB_CONFIG.preview);
async function load() {
  await DB.open();
  const st = await DB.get('kv', 'state');
  S = st ? normalizeState(st) : (PREVIEW ? sampleState() : defaultState());
  if (!Array.isArray(S.trash)) S.trash = [];
  const cutoff = new Date(Date.now() - 30 * 864e5).toISOString(), gone = S.trash.filter(x => x.deletedAt < cutoff);
  if (gone.length) { for (const x of gone) if (x.receipt) { try { await DB.del('img', x.receipt); } catch (e) { /* ignore */ } } S.trash = S.trash.filter(x => x.deletedAt >= cutoff); await saveRaw(); }
  if (/[?&]nowelcome/.test(location.search)) S.settings.onboarded = true;
  if (!st) await saveRaw();
}
// Sample data for the preview link only (never used in the real app)
function sampleState() {
  const st = defaultState(), t = today(), d = n => addDays(t, n);
  const A = n => st.accounts.find(a => a.name === n).id, B = n => st.books.find(b => b.name === n).id, C = n => st.categories.find(c => c.name === n).id;
  st.accounts.find(a => a.name === 'Cash').opening = 25000;
  st.accounts.find(a => a.name === 'Bank').opening = 180000;
  const office = { id: uid(), name: 'Office (sample)', kind: 'org', phone: '' };
  const staff = { id: uid(), name: 'Site staff (sample)', kind: 'staff', phone: '' };
  const friend = { id: uid(), name: 'Friend (sample)', kind: 'friend', phone: '', dueDate: d(-3) };
  const brother = { id: uid(), name: 'Brother (sample)', kind: 'family', phone: '' };
  st.people.push(office, staff, friend, brother);
  const work = { id: uid(), name: 'Office repair (sample)', ref: 'EST-01', closed: false };
  st.works.push(work);
  const E = (o) => st.entries.push({ id: uid(), createdAt: new Date().toISOString(), history: [], note: '', ...o });
  E({ type: 'expense', amount: 4500, date: d(-2), accountId: A('Cash'), bookId: B('Car'), categoryId: C('Fuel'), note: 'Fuel' });
  E({ type: 'expense', amount: 12800, date: d(-6), accountId: A('Bank'), bookId: B('Home'), categoryId: C('Food & grocery'), note: 'Monthly grocery' });
  E({ type: 'expense', amount: 6500, date: d(-4), accountId: A('Bank'), bookId: B('Home'), categoryId: C('Education'), note: 'School fee', spentOn: brother.id });
  E({ type: 'expense', amount: 3000, date: addMonths(t, -1), accountId: A('Cash'), bookId: B('Car'), categoryId: C('Fuel'), note: 'Fuel' });
  E({ type: 'expense', amount: 11000, date: addMonths(t, -1), accountId: A('Bank'), bookId: B('Home'), categoryId: C('Food & grocery'), note: 'Grocery' });
  E({ type: 'recoverable', amount: 25000, date: d(-40), accountId: A('Bank'), bookId: B('Office'), categoryId: C('Repair & maintenance'), personId: office.id, workId: work.id, note: 'Office roof repair' });
  E({ type: 'recoverable', amount: 3500, date: d(-75), accountId: A('Cash'), bookId: B('Office'), categoryId: C('Court / legal'), personId: office.id, note: 'Court fee' });
  E({ type: 'advance', amount: 10000, date: d(-10), accountId: A('Bank'), personId: staff.id, workId: work.id, note: 'Site advance' });
  E({ type: 'expense', amount: 4000, date: d(-8), viaPersonId: staff.id, bookId: B('Office'), categoryId: C('Repair & maintenance'), workId: work.id, note: 'Labour' });
  E({ type: 'lent', amount: 10000, date: d(-20), accountId: A('Cash'), personId: friend.id, note: 'Bike repair' });
  E({ type: 'received', amount: 4000, date: d(-5), accountId: A('Cash'), personId: friend.id, dueDate: d(-3), note: 'Part payment' });
  E({ type: 'expected', amount: 6500, date: d(2), direction: 'out', repeat: 'monthly', bookId: B('Home'), categoryId: C('Utilities'), note: 'Electricity', closed: false });
  E({ type: 'expected', amount: 1100, date: d(9), direction: 'out', repeat: 'monthly', bookId: B('Personal'), categoryId: C('Utilities'), note: 'Netflix', closed: false });
  E({ type: 'expected', amount: 15000, date: d(12), direction: 'in', categoryId: C('TA / allowance'), note: 'TA claim', closed: false });
  st.settings.lastBackup = new Date().toISOString();
  st.settings.sample = true;
  st.settings.onboarded = true;
  st.budgets = { total: 40000, cat: { [C('Food & grocery')]: 12000, [C('Fuel')]: 8000 }, book: { [B('Car')]: 10000 } };
  return st;
}

let dirtySeq = 0;
async function save() {
  S.settings.driveDirty = true;
  dirtySeq++;
  try { await DB.put('kv', 'state', S); }
  catch (e) { toast('Save failed: storage full or blocked'); throw e; }
  if (S.settings.drive.connected) maybeAutoSync();
}
// Save without marking data as changed (used for backup bookkeeping)
async function saveRaw() {
  try { await DB.put('kv', 'state', S); } catch (e) { /* ignore */ }
}

// ---------------- Lookups ----------------
const byId = (arr, id) => (id ? arr.find(x => x.id === id) : null);
const acc = id => byId(S.accounts, id);
const book = id => byId(S.books, id);
const cat = id => byId(S.categories, id);
const person = id => byId(S.people, id);
const work = id => byId(S.works, id);
const live = () => S.entries.filter(e => !e.draft);

const TYPES = {
  expense:     { label: 'Expense',     hint: 'My own spending', f: ['paidFrom', 'book', 'cat', 'work', 'note', 'receipt'] },
  recoverable: { label: 'To get back', hint: 'Spent now, to get back later (office, company, someone)', f: ['paidFrom', 'book', 'cat', 'work', 'recoverFrom', 'note', 'receipt'] },
  income:      { label: 'Income',      hint: 'Salary, TA, online income…', f: ['account', 'catIn', 'note', 'receipt'] },
  lent:        { label: 'Lent',        hint: 'I gave money, they will return it', f: ['person*', 'account', 'work', 'due', 'note'] },
  borrowed:    { label: 'Borrowed',    hint: 'I took money, I will return it', f: ['person*', 'account', 'due', 'note'] },
  received:    { label: 'Got back',    hint: 'A person returned money (loan or unused advance)', f: ['person*', 'account', 'due', 'note'] },
  repaid:      { label: 'I paid back',   hint: 'I returned money to a person', f: ['person*', 'account', 'note'] },
  advance:     { label: 'Given to spend',     hint: 'Given to someone to spend for you; they report spending later', f: ['person*', 'account', 'work', 'note'] },
  transfer:    { label: 'Transfer',    hint: 'Move money between my accounts', f: ['account', 'toAccount', 'note'] },
  topup:       { label: 'Top-up',     hint: 'Money added from outside the app; not income', f: ['account', 'note'] },
  putaway:     { label: 'Put away',   hint: 'Money moved outside the app; not spending', f: ['account', 'toAccount', 'note'] },
  expected:    { label: 'Upcoming',    hint: 'Money due in future: TA, arrears, payouts, bills', f: ['book', 'catAny', 'personOpt', 'repeat', 'note'], dateLabel: 'Due on' }
};
const TYPE_ORDER = ['expense', 'recoverable', 'income', 'lent', 'borrowed', 'received', 'repaid', 'advance', 'transfer', 'topup', 'putaway', 'expected'];
const SYS_LABEL = { recovery: 'Paid back to me', adjustment: 'Balance adjustment' };
const typeLabel = t => (TYPES[t] ? TYPES[t].label : SYS_LABEL[t] || t);
const PERSON_KINDS = { family: 'Family / relative', friend: 'Friend', staff: 'Staff / helper (spends for me)', org: 'Office / company (pays me back)', other: 'Other' };
const KIND_HINT = {
  family: 'Parents, brothers, sisters, relatives. Money you spend on them is usually not paid back.',
  friend: 'Friends and colleagues. Money with them is usually a loan that comes back.',
  staff: 'Someone you hand cash to so they buy things or pay for work for you, e.g. a driver, helper or site supervisor. They bring back bills or the change.',
  org: 'Your office, employer or a company. What you spend on their work is paid back to you later.',
  other: 'Anyone else, for example a shop or a landlord.'
};

// ---------------- Calculations ----------------
function allocMap() {
  const m = {};
  for (const e of live()) if (e.type === 'recovery') for (const a of e.allocations || []) m[a.id] = r2((m[a.id] || 0) + a.amount);
  return m;
}
function recInfo(e, am = allocMap()) {
  const recovered = am[e.id] || 0;
  const writtenOff = e.writtenOff ? e.writtenOff.amount : 0;
  const remaining = Math.max(0, r2(e.amount - recovered - writtenOff));
  let status = 'pending';
  if (remaining <= 0) status = writtenOff > 0 && recovered < e.amount ? 'written-off' : 'recovered';
  else if (recovered > 0 || writtenOff > 0) status = 'partial';
  return { recovered, writtenOff, remaining, status };
}
function expectedInfo(x) {
  const got = r2(live().filter(e => e.linkExpected === x.id).reduce((s, e) => s + e.amount, 0));
  const rem = Math.max(0, r2(x.amount - got));
  return { got, rem, closed: !!x.closed || rem <= 0 };
}
function accountBalances() {
  const b = {};
  S.accounts.forEach(a => { b[a.id] = Number(a.opening) || 0; });
  const add = (id, v) => { if (id && b[id] !== undefined) b[id] = r2(b[id] + v); };
  for (const e of live()) {
    const a = e.amount;
    switch (e.type) {
      case 'income': case 'topup': case 'borrowed': case 'received': case 'recovery': add(e.accountId, a); break;
      case 'expense': case 'recoverable': if (!e.viaPersonId) add(e.accountId, -accPart(e)); break;
      case 'lent': case 'advance': case 'repaid': case 'putaway': add(e.accountId, -a); break;
      case 'transfer': add(e.accountId, -a); add(e.toAccountId, a); break;
      case 'adjustment': add(e.accountId, a); break;
    }
  }
  return b;
}
// Positive = they owe me. Negative = I owe them.
function personBalances() {
  const am = allocMap(), b = {};
  S.people.forEach(p => { b[p.id] = 0; });
  const add = (id, v) => { if (id && b[id] !== undefined) b[id] = r2(b[id] + v); };
  for (const e of live()) {
    const a = e.amount;
    switch (e.type) {
      case 'lent': case 'advance': case 'repaid': add(e.personId, a); break;
      case 'borrowed': case 'received': add(e.personId, -a); break;
      case 'expense': if (e.viaPersonId) add(e.viaPersonId, -a); break;
      case 'recoverable':
        if (e.viaPersonId) add(e.viaPersonId, -a);
        if (e.personId) add(e.personId, recInfo(e, am).remaining);
        break;
    }
  }
  return b;
}
function personLines(pid) {
  const lines = [];
  const recById = {};
  live().forEach(e => { if (e.type === 'recoverable') recById[e.id] = e; });
  const push = (date, e, label, v) => lines.push({ date, e, label, v, c: e.createdAt || '' });
  for (const e of live()) {
    const a = e.amount;
    switch (e.type) {
      case 'lent': if (e.personId === pid) push(e.date, e, 'You gave', a); break;
      case 'advance': if (e.personId === pid) push(e.date, e, 'Advance given', a); break;
      case 'repaid': if (e.personId === pid) push(e.date, e, 'You paid back', a); break;
      case 'borrowed': if (e.personId === pid) push(e.date, e, 'They lent you', -a); break;
      case 'received': if (e.personId === pid) push(e.date, e, 'They paid back', -a); break;
      case 'expense': if (e.viaPersonId === pid) push(e.date, e, 'They paid for you', -a); break;
      case 'recoverable':
        if (e.viaPersonId === pid) push(e.date, e, 'They paid for you', -a);
        if (e.personId === pid) {
          push(e.date, e, 'You paid for them', a);
          if (e.writtenOff) push(e.writtenOff.date, e, 'Written off', -e.writtenOff.amount);
        }
        break;
      case 'recovery':
        for (const al of e.allocations || []) {
          const r = recById[al.id];
          if (r && r.personId === pid) push(e.date, e, 'Paid back: ' + entryTitle(r), -al.amount);
        }
        break;
    }
  }
  lines.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.c < y.c ? -1 : x.c > y.c ? 1 : 0));
  let bal = 0;
  lines.forEach(l => { bal = r2(bal + l.v); l.bal = bal; });
  return lines;
}
function ownSpending(from, to) {
  const byBook = {}, byCat = {};
  let total = 0;
  const add = (bk, ct, v) => { total = r2(total + v); byBook[bk] = r2((byBook[bk] || 0) + v); byCat[ct] = r2((byCat[ct] || 0) + v); };
  for (const e of live()) {
    if (e.type === 'expense' && e.date >= from && e.date <= to && !isOfficeAcc(e.accountId)) add(e.bookId || '_none', e.categoryId || '_none', e.amount);
    if (e.type === 'recoverable' && e.writtenOff && e.writtenOff.date >= from && e.writtenOff.date <= to) add(e.bookId || '_none', e.categoryId || '_none', e.writtenOff.amount);
    if (e.type === 'adjustment' && e.amount < 0 && e.date >= from && e.date <= to) add('_unrec', '_unrec', -e.amount);
  }
  return { total, byBook, byCat };
}
function monthBounds(ym) { return [ym + '-01', ym + '-31']; }
function summary() {
  const pb = personBalances(), am = allocMap();
  let owedToMe = 0, iOwe = 0;
  Object.values(pb).forEach(v => { if (v > 0) owedToMe = r2(owedToMe + v); else iOwe = r2(iOwe - v); });
  let recNoPerson = 0;
  for (const e of live()) if (e.type === 'recoverable' && !e.personId) recNoPerson = r2(recNoPerson + recInfo(e, am).remaining);
  owedToMe = r2(owedToMe + recNoPerson);
  const t = today(), lim = addDays(t, 30);
  let expIn = 0, expOut = 0;
  for (const e of live()) if (e.type === 'expected') {
    const xi = expectedInfo(e);
    if (!xi.closed && e.date <= lim) { if (e.direction === 'out') expOut = r2(expOut + xi.rem); else expIn = r2(expIn + xi.rem); }
  }
  const ab = accountBalances();
  const cash = r2(Object.values(ab).reduce((s, v) => s + v, 0));
  const [f, to] = monthBounds(t.slice(0, 7));
  return { owedToMe, iOwe, expIn, expOut, cash, spent: ownSpending(f, to) };
}

function entryTitle(e) {
  if (e.note) return e.note;
  const c = cat(e.categoryId);
  if (c) return c.name;
  if (e.type === 'transfer') return (acc(e.accountId)?.name || '?') + ' → ' + (acc(e.toAccountId)?.name || '?');
  const p = person(e.personId);
  if (p && ['lent', 'borrowed', 'received', 'repaid', 'advance'].includes(e.type)) return typeLabel(e.type) + ' · ' + p.name;
  if (p && e.type === 'recoverable') return (e.claim ? 'Claim' : 'To get back') + ' · ' + p.name;
  return typeLabel(e.type);
}
function entryFlow(e) {
  if (e.draft) return 'neutral';
  switch (e.type) {
    case 'income': case 'borrowed': case 'received': case 'recovery': return 'in';
    case 'expense': return 'out';
    case 'recoverable': return e.viaPersonId ? 'neutral' : 'out';
    case 'lent': case 'advance': case 'repaid': return 'out';
    case 'adjustment': return e.amount < 0 ? 'out' : 'in';
    default: return 'neutral';
  }
}
// One short line for lists: where it belongs or who it is with. The rest is inside the entry.
function entryShort(e) {
  const p = person(e.personId), bk = book(e.bookId), so = person(e.spentOn);
  if (e.draft) return 'Incomplete';
  if (e.type === 'expense') return [bk && bk.name, so && 'for ' + so.name, topOf(e) && !priv() ? 'top-up' : ''].filter(Boolean).join(' · ') || catName(e.categoryId || '') || 'Expense';
  if (e.type === 'recoverable') return p ? 'From ' + p.name : 'To get back';
  if (e.type === 'expected') return e.direction === 'out' ? 'Bill' : 'Expected';
  const tl = typeLabel(e.type);
  return [entryTitle(e).startsWith(tl) ? '' : tl, p && !entryTitle(e).includes(p.name) ? p.name : ''].filter(Boolean).join(' · ');
}
function entrySub(e) {
  const parts = [typeLabel(e.type)];
  if (e.draft) parts[0] = 'Incomplete';
  const bk = book(e.bookId); if (bk) parts.push(bk.name);
  const p = person(e.type === 'recoverable' ? e.personId : e.personId); if (p && e.type !== 'expense') parts.push((e.type === 'recoverable' ? 'from ' : '') + p.name);
  if (e.topup && !priv()) parts.push('top-up');
  if (topOf(e) && !e.topup && !priv()) parts.push('top-up ' + money(topOf(e)));
  if (e.type === 'expense' && person(e.spentOn)) parts.push('for ' + person(e.spentOn).name);
  const vp = person(e.viaPersonId); if (vp && !priv()) parts.push(vp.kind === 'staff' ? 'from ' + vp.name + "'s advance" : 'paid by ' + vp.name);
  const w = work(e.workId); if (w) parts.push(w.name);
  if (e.accountId && !e.viaPersonId && e.type !== 'transfer' && !priv()) { const a = acc(e.accountId); if (a) parts.push(a.name); }
  if (e.oldEntry) parts.push('before app');
  return parts.join(' · ');
}
const STATUS_LBL = { pending: 'not back yet', partial: 'part back', recovered: 'paid back', 'written-off': 'written off' };
const TYPE_ICO = { lent: '↗', advance: '↗', repaid: '↗', received: '↙', borrowed: '↙', transfer: '⇄', recovery: '↩', adjustment: '=', income: '+', expense: '•', recoverable: '↻', expected: '◷' };
const ICON_PATHS = {
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  eyeoff: 'M4 4l16 16M9.9 5.2A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.1 3.9M6.4 6.9A16.4 16.4 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 4.7-1.2M10 10a3 3 0 0 0 4 4',
  bank: 'M3 10l9-5.5L21 10M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18',
  card: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5zM3 10h18M7 15h4',
  gift: 'M4 11h16v9H4zM3 7h18v4H3zM12 7v13M12 7c-1.5-3-5-3.5-5-1.2C7 7 9.5 7 12 7zm0 0c1.5-3 5-3.5 5-1.2C17 7 14.5 7 12 7z',
  cash: 'M3 7h18v10H3zM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM6 10v4M18 10v4',
  pie: 'M21 12A9 9 0 1 1 12 3v9zM15 3.5A9 9 0 0 1 20.5 9H15z',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  folder: 'M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z',
  grid: 'M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z',
  tag: 'M3 12.2V4.5A1.5 1.5 0 0 1 4.5 3h7.7l8.8 8.8-9.2 9.2zM7.5 7.5h.01',
  gear: 'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM19.4 15l1.6 1-2 3.4-1.8-.7a7 7 0 0 1-2.2 1.3l-.3 1.9h-4l-.3-1.9a7 7 0 0 1-2.2-1.3l-1.8.7-2-3.4 1.5-1.2a7 7 0 0 1 0-2.6L3 11.8l2-3.4 1.8.7A7 7 0 0 1 9 7.8l.3-1.9h4l.3 1.9a7 7 0 0 1 2.2 1.3l1.8-.7 2 3.4-1.6 1.2a7 7 0 0 1 0 2.6z',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.3 9.2a2.8 2.8 0 0 1 5.4 1c0 1.9-2.7 2.4-2.7 3.8M12 17h.01',
  zap: 'M13 3 4 14h7l-1 7 9-11h-7z',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  basket: 'M5 10h14l-1.6 9H6.6z M8.5 10L12 4.5 15.5 10',
  fork: 'M7 3v18 M4.5 3v5a2.5 2.5 0 0 0 5 0V3 M17 21V3c-2.2 1.2-3.5 4-3.5 7.5H17',
  fuel: 'M4 21V5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v16 M3 21h11 M6.5 8h4 M13 9h2a2 2 0 0 1 2 2v5a1.5 1.5 0 0 0 3 0V8l-3-3',
  wrench: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z',
  bolt: 'M13 3L5 14h6l-1 7 8-11h-6z',
  flame: 'M12 3c1 4 5 5.5 5 10a5 5 0 0 1-10 0c0-2.5 1.5-4 2.5-5 .5 2 1.5 3 2.5 3 0-3-1-5 0-8z',
  drop: 'M12 3.5l5.2 7.6a6.3 6.3 0 1 1-10.4 0z',
  wifi: 'M2 8.5a15 15 0 0 1 20 0 M5 12a10 10 0 0 1 14 0 M8.5 15.5a5 5 0 0 1 7 0 M12 19h.01',
  phone: 'M8 3h8v18H8z M11 18h2',
  tv: 'M3 6h18v12H3z M8 21h8',
  car: 'M4 16l1.5-6.5A2 2 0 0 1 7.4 8h9.2a2 2 0 0 1 1.9 1.5L20 16 M3 16h18v3H3z M7 19v2 M17 19v2',
  heart: 'M12 20s-7-4.4-7-9.8A4 4 0 0 1 12 7.6a4 4 0 0 1 7 2.6C19 15.6 12 20 12 20z',
  bag: 'M6 8h12l-1 12H7z M9 8V6.5a3 3 0 0 1 6 0V8',
  scale: 'M12 4v16 M8 20h8 M5 7h14 M5 7l-2.5 6a2.5 2.5 0 0 0 5 0z M19 7l-2.5 6a2.5 2.5 0 0 0 5 0z',
  book: 'M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z M5 19.5A1.5 1.5 0 0 0 6.5 21H19',
  wallet: 'M3 7.5h16a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 7.5L15 3.5v4 M16.5 13.75h1.5',
  brief: 'M3 8h18v11H3z M9 8V5h6v3 M3 13h18',
  house: 'M3 11l9-7 9 7 M5.5 9.5V20h13V9.5',
  receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6',
  shield: 'M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z',
  users: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7 M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6 M16 4.5a3.2 3.2 0 0 1 0 6.2 M18 14c2.2.5 3.5 2.4 3.5 5',
  plus: 'M12 5v14 M5 12h14',
  cloud: 'M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 8.5a4.5 4.5 0 0 1-.5 9.5z',
  menu: 'M4 7h16 M4 12h16 M4 17h16',
  lock: 'M6 11h12v10H6z M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11',
  swap: 'M4 8h15l-3.5-3.5 M20 16H5l3.5 3.5',
  cal: 'M4 5h16v15H4z M4 10h16 M8 3v4 M16 3v4',
  back: 'M9 14L4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  camera: 'M4 8h3l2-3h6l2 3h3v11H4z M12 16.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7'
};
const svgIcon = k => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON_PATHS[k] || ICON_PATHS.receipt}"/></svg>`;
const CAT_ICON_RULES = [[/insur/, 'shield'], [/committee|\bbc\b|bisi/, 'users'], [/grocer|food|ration|kiryana/, 'basket'], [/restaurant|dinner|lunch|meal|tea|hotel|eat/, 'fork'], [/fuel|petrol|diesel|cng/, 'fuel'], [/repair|mainten|mechanic/, 'wrench'], [/electric|utilit|bijli|wapda|lesco|fesco|mepco/, 'bolt'], [/\bgas\b|sui/, 'flame'], [/water/, 'drop'], [/internet|wifi|broadband/, 'wifi'], [/mobile|phone|package/, 'phone'], [/subscri|netflix|youtube|spotify|\btv\b|cable/, 'tv'], [/transport|travel|car|taxi|bus|toll/, 'car'], [/medic|doctor|health|pharm|hospital/, 'heart'], [/shop|cloth/, 'bag'], [/court|legal|lawyer/, 'scale'], [/educat|school|tuition|book|college/, 'book'], [/salary|income|wage|pension|profit/, 'wallet'], [/\bta\b|allowance|office/, 'brief'], [/rent|home|house|decor|furnit|organi/, 'house'], [/milk|dairy/, 'basket'], [/wedding|gift|party|event|eid/, 'users'], [/donat|masjid|mosque|infaq|zakat|sadq|charit/, 'heart'], [/material|cement|brick|sand|steel/, 'wrench'], [/labou?r|mason|worker/, 'brief']];
function catIcon(name) { const n = String(name || '').toLowerCase(); const r = CAT_ICON_RULES.find(([re]) => re.test(n)); return r ? r[1] : 'receipt'; }
const TYPE_SVG = { transfer: 'swap', topup: 'wallet', putaway: 'wallet', income: 'wallet', expected: 'cal', recovery: 'back', recoverable: 'receipt', expense: 'receipt', adjustment: 'receipt' };
function entryIcon(e) {
  if (e.type === 'expected' && e.note && catIcon(e.note) !== 'receipt') return `<span class="ico sq">${svgIcon(catIcon(e.note))}</span>`;
  const c = cat(e.categoryId);
  if (c) return `<span class="ico sq cc" style="--cc:${c.color || 'var(--muted)'}">${svgIcon(catIconOf(c))}</span>`;
  const p = person(e.personId) || person(e.viaPersonId);
  if (p && ['lent', 'advance', 'repaid', 'received', 'borrowed', 'recovery'].includes(e.type)) return personAvatar(p);
  return `<span class="ico sq">${svgIcon(TYPE_SVG[e.type] || 'receipt')}</span>`;
}
function personAvatar(p) { const im = p.photo && imgCache[p.photo]; return `<span class="ico av pav" style="--pc:${personColor(p)}" aria-hidden="true">${im ? `<img src="${im}" alt="">` : esc(p.name.trim()[0] || '?').toUpperCase()}</span>`; }
function entryItem(e, opts = {}) {
  const fl = opts.owed ? 'in' : entryFlow(e);
  const amt = e.type === 'adjustment' ? e.amount : e.amount;
  const sign = opts.owed ? '' : fl === 'in' ? '+' : fl === 'out' ? '-' : '';
  let extra = '';
  if (e.type === 'recoverable') { const ri = recInfo(e); extra = `<div class="li-sub st"><span class="badge ${ri.status}">${STATUS_LBL[ri.status] || ri.status}</span></div>`; }
  if (e.type === 'expected') { const xi = expectedInfo(e); const od = !xi.closed && e.date < today(); extra = `<div class="li-sub"><span class="badge ${xi.closed ? 'recovered' : od ? 'overdue' : 'pending'}">${xi.closed ? 'done' : od ? 'overdue' : e.direction === 'out' ? 'to pay' : 'to receive'}</span></div>`; }
  return `<button class="list-item" data-act="openEntry" data-id="${e.id}">
    ${entryIcon(e)}
    <div class="li-main"><div class="li-title">${esc(entryTitle(e))}${e.receipt ? ' <span class="muted small">📎</span>' : ''}</div>
    <div class="li-sub">${esc([opts.noDate ? '' : fmtShort(e.date), opts.short ? entryShort(e) : entrySub(e)].filter(Boolean).join(' · '))}</div></div>
    <div class="li-amt ${fl === 'in' ? 'in' : fl === 'out' ? 'out' : 'muted'}">${e.estimated ? '' : sign + money(Math.abs(amt)).replace('-', '')}${extra}</div>
  </button>`;
}

// ---------------- Navigation ----------------
let tab = 'home';
let stack = []; // sub-views: {v, p}
let cur = { v: 'home', p: null };
let ui = { pendingSeg: 'rec', recFilter: 'open', recPerson: '', sel: new Set(), expShowClosed: false, entryFilter: null, peopleQ: '' };

// Bottom bar = top-level tabs (path resets). Everything else (tiles, alerts, links,
// More) opens on top of the current screen, so Back returns step by step.
let navDepth = 0; // history entries we pushed
let reuseHist = false, ignorePop = false, hpos = (history.state && history.state.i) || 0;
function pushHist() { if (reuseHist) { reuseHist = false; return; } history.pushState({ h: 1, i: ++hpos }, ''); navDepth++; }
function dropHist() { ignorePop = true; history.back(); }
function setTab(t) {
  if (t === 'add' && cur.v !== 'add') resetForm();
  insMonth = null; ui.insP = null;
  if (t !== 'home' && tab === 'home' && !stack.length && navDepth === 0) pushHist(); // so Back from a tab returns Home
  tab = t; stack = []; cur = { v: t, p: null };
  render();
  window.scrollTo(0, 0);
}
function go(v, p = null) {
  stack.push({ ...cur, tab, y: window.scrollY });
  cur = { v, p };
  pushHist();
  render();
  window.scrollTo(0, 0);
}
// Open a tab's screen on top of the current one (keeps the way back)
function jump(t) {
  if (t === cur.v && !stack.length && tab === t) return;
  if (t === 'add') resetForm();
  stack.push({ ...cur, tab, y: window.scrollY });
  tab = t; cur = { v: t, p: null };
  if (t === 'insights') { insMonth = null; ui.insP = null; }
  pushHist();
  render();
  window.scrollTo(0, 0);
}
function stepBack() {
  const prev = stack.pop();
  cur = { v: prev.v, p: prev.p }; tab = prev.tab || tab;
  render();
  window.scrollTo(0, prev.y || 0);
}
function back() {
  if (sheetOpen) { closeSheet(); return; }
  if (menuOpen) { closeMenu('tap'); return; }
  if (stack.length) stepBack();
  else if (cur.v !== 'home') setTab('home');
}
window.addEventListener('popstate', ev => {
  hpos = (ev.state && ev.state.i) || 0;
  navDepth = Math.max(0, navDepth - 1);
  if (ignorePop) { ignorePop = false; return; }
  if (menuOpen) { closeMenu('pop'); return; }
  if (sheetOpen) { userCloseSheet(); pushHist(); return; }
  if (!$('#lock').hidden) { pushHist(); return; }
  if (stack.length) stepBack();
  else if (cur.v !== 'home' && S.settings.onboarded) { tab = 'home'; cur = { v: 'home', p: null }; render(); window.scrollTo(0, 0); }
  else if (S.settings.onboarded && isInstalled()) askQuit();
});
// Installed app only: Back on Home asks before closing. One spare step is kept in the history for it.
function isInstalled() { return !!(window.matchMedia && matchMedia('(display-mode: standalone)').matches); }
document.addEventListener('click', ev => { if (!hpos && isInstalled() && !(ev.target.closest && ev.target.closest('[data-act="quitYes"]'))) history.pushState({ h: 1, i: ++hpos }, ''); }, true);
function askQuit() {
  if (hpos) { ignorePop = true; history.go(-hpos); }
  const none = !live().some(e => e.date === today() && e.type !== 'expected');
  openSheet(`<h3 class="midh">Do you want to exit?</h3><p class="muted" style="margin:0 0 18px">${none ? 'You have not added anything today.' : 'Everything you added is saved.'}</p>
    <div class="btn-row"><button class="btn" data-act="quitYes">Exit</button>${none ? '<button class="btn primary" data-act="quitAdd">Add expense</button>' : '<button class="btn primary" data-act="closeSheet">Stay</button>'}</div>${none ? '<button class="link midstay" data-act="closeSheet">Stay in the app</button>' : ''}`);
  $('#sheetWrap').classList.add('mid');
}

const TITLES = {
  welcome: 'Hisaab',
  home: 'Hisaab', people: 'People', add: 'Add entry', pending: 'To get back', more: 'More',
  person: 'Person', accounts: 'Accounts', books: 'Areas', cats: 'Categories', works: 'Projects', work: 'Project', workmore: 'Breakdown', trash: 'Recently deleted', account: 'Account',
  templates: 'Quick templates', prefs: 'Preferences', budgets: 'Budgets', bills: 'Bills', billhist: 'Paid bills and history', insights: 'Insights', entries: 'All entries', lists: 'Shopping lists', list: 'Shopping list', backup: 'Backup & restore', security: 'App lock', help: 'How to use Hisaab', datacheck: 'Check your data'
};

const THEME_LBL = { system: 'Same as phone', light: 'Light', dark: 'Dark' };
const TEXT_SIZES = [[0.9, 'Small'], [1, 'Normal'], [1.12, 'Large'], [1.25, 'Extra large']];
const CURRENCIES = ['Rs', 'PKR', '₨', '$', 'AED', 'SAR', '£', '€'];
function applyPrefs() {
  const st = S.settings, root = document.documentElement;
  if (st.theme === 'light' || st.theme === 'dark') root.dataset.theme = st.theme; else delete root.dataset.theme;
  const z = Number(st.textSize) || 1;
  document.body.style.zoom = z === 1 ? '' : String(z);
  const dark = st.theme === 'dark' || (st.theme !== 'light' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  const m = document.querySelector('meta[name="theme-color"]'); if (m) m.setAttribute('content', dark ? '#121417' : '#ffffff');
}
function render() {
  if (privShown) markShown(true);
  if (ui.onePerson && cur.v !== 'add' && !(cur.v === 'person' && cur.p === ui.onePerson)) ui.onePerson = null;
  applyPrefs();
  const onb = !S.settings.onboarded;
  document.body.classList.toggle('onboarding', onb);
  if (onb) { tab = 'home'; stack = []; cur = { v: 'welcome', p: null }; }
  else if (cur.v === 'welcome') cur = { v: 'home', p: null };
  $$('.nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $('#backBtn').hidden = stack.length === 0;
  let title = TITLES[cur.v] || 'Hisaab';
  if (cur.v === 'person') title = '';
  if (cur.v === 'pending') title = 'Not linked to a person';
  if (cur.v === 'work' || cur.v === 'account') title = '';
  if (cur.v === 'bill') { const b = billSeries(cur.p).at(-1); title = b ? entryTitle(b) : 'Bill'; }
  if (cur.v === 'add' && form.editingId) title = form.draftId ? 'Complete entry' : 'Edit entry';
  if (cur.v === 'add' && form.type === 'expected' && form.direction === 'out') title = form.editingId ? 'Edit bill' : 'Add bill';
  if (cur.v === 'add' && form.kind === 'person' && !form.viaFor && person(form.personId)) title = person(form.personId).name;
  $('#title').textContent = title; $('#title').hidden = !title;
  const rootTab = !stack.length && ['home', 'people', 'bills', 'insights', 'more'].includes(cur.v);
  const addNew = cur.v === 'add' && addMode() !== 'legacy';
  document.body.classList.toggle('roottab', rootTab);
  document.body.classList.toggle('nohead', rootTab || addNew);
  document.body.classList.toggle('addmode', addNew);
  const fn = priv() && (PRIV_BLOCK.includes(cur.v) || (cur.v === 'backup' && S.settings.pinHash)) ? privPanel : VIEWS[cur.v] || VIEWS.home;
  $('#view').innerHTML = ((rootTab || addNew) ? `<h1 class="sr-only">${esc(addNew ? (form.type === 'expected' ? 'Add bill' : 'Add entry') : ({ home: 'Home', people: 'People', bills: 'Bills', insights: 'Insights', more: 'More' })[cur.v] || 'Hisaab')}</h1>` : '') + fn(cur.p);
  if (cur.v === 'add') { afterAddRender(); fitAmount(); }
  if (cur.v === 'backup') backupSizes();
  saveNav();
}
// Remember where you are, so pulling down to refresh keeps you on the same screen.
const NAV_KEEP = ['lists', 'workmore', 'account', 'trash', 'home', 'people', 'bills', 'insights', 'entries', 'person', 'work', 'works', 'bill', 'budgets', 'accounts', 'books', 'cats', 'prefs', 'backup', 'help', 'pending', 'templates', 'security'];
function saveNav() {
  try {
    if (!S.settings.onboarded || !NAV_KEEP.includes(cur.v)) { sessionStorage.removeItem('hisaab_nav'); return; }
    sessionStorage.setItem('hisaab_nav', JSON.stringify({ tab, v: cur.v, p: cur.p, insMonth, insP: ui.insP || null, ef: cur.v === 'entries' ? ui.entryFilter : null, t: Date.now() }));
  } catch (e) { /* ignore */ }
}
function restoreNav() {
  try {
    const n = JSON.parse(sessionStorage.getItem('hisaab_nav') || 'null');
    if (!n || !S.settings.onboarded || !NAV_KEEP.includes(n.v) || Date.now() - n.t > 12 * 3600e3) return;
    if (n.v === 'person' && !person(n.p)) return;
    if ((n.v === 'work' || n.v === 'workmore') && !work(n.p)) return;
    if (n.v === 'bill' && !billSeries(n.p).length) return;
    tab = ['home', 'people', 'bills', 'insights'].includes(n.tab) ? n.tab : 'home';
    insMonth = n.insMonth || null; ui.insP = n.insP && cycles().includes(n.insP) ? n.insP : null;
    if (n.ef) ui.entryFilter = n.ef;
    cur = { v: n.v, p: n.p };
    stack = n.v === tab ? [] : [{ v: tab, p: null, tab, y: 0 }];
    if (stack.length) pushHist();
  } catch (e) { /* ignore */ }
}

// ---------------- Views ----------------
const VIEWS = {};

function weekStart(d) { const [y, m, dd] = d.split('-').map(Number); const wd = (new Date(y, m - 1, dd).getDay() + 6) % 7; return addDays(d, -wd); }
function periodOf(P) {
  const t = today();
  if (P.k === 'week') {
    const cs = weekStart(t), from = P.start, to = addDays(from, 6), isCurrent = from === cs;
    const label = isCurrent ? 'This week' : from === addDays(cs, -7) ? 'Last week' : `${fmtShort(from)} – ${fmtShort(to)}`;
    const pf = addDays(from, -7);
    return { from, to, label, isCurrent, prev: { from: pf, to: isCurrent ? addDays(pf, daysBetween(from, t)) : addDays(pf, 6), label: isCurrent ? 'last week' : 'the week before' } };
  }
  if (P.k === 'cycle') return cyclePer(P.start);
  if (P.k === 'custom') return { from: P.from, to: P.to, label: `${fmtShort(P.from)} – ${fmtShort(P.to)}`, custom: true };
  const cy = t.slice(0, 7), ym = P.ym, isCurrent = ym === cy, pym = shiftYm(ym, -1);
  const label = isCurrent ? 'This month' : ym === shiftYm(cy, -1) ? 'Last month' : monthLabel(ym);
  return { from: ym + '-01', to: ym + '-31', label, isCurrent, prev: { from: pym + '-01', to: isCurrent ? pym + '-' + t.slice(8, 10) : pym + '-31', label: isCurrent ? 'last month' : monthLabel(pym) } };
}
function insYm() { const P = curPeriod(), t = today(); if (P.k === 'month') return P.ym; const to = periodOf(P).to; return (to > t ? t : to).slice(0, 7); }
function daysInMonth(ym) { const [y, m] = ym.split('-').map(Number); return new Date(y, m, 0).getDate(); }
function budgetRows(ym) {
  const B = S.budgets || { total: 0, cat: {}, book: {} }, t = today(), per = typeof ym === 'object' ? ym : ym === t.slice(0, 7) ? nowPer() : { from: ym + '-01', to: ym + '-31', isCurrent: false };
  const sp = ownSpending(per.from, per.to), dim = per.dim || daysInMonth(per.from.slice(0, 7)), gone = daysBetween(per.from, t) + 1;
  const frac = per.isCurrent ? Math.min(1, gone / dim) : per.from > t ? 0 : 1, daysLeft = per.isCurrent ? Math.max(0, dim - gone) : 0;
  const mk = (k, id, label, spent, budget) => { const pct = budget ? spent / budget : 0; return { k, id, label, spent: r2(spent), budget, pct, left: r2(budget - spent), state: pct > 1 ? 'over' : pct >= 0.9 ? 'near' : pct > frac + 0.1 ? 'fast' : 'ok' }; };
  const rows = [];
  if (B.total > 0) rows.push(mk('total', '', 'All spending', sp.total, B.total));
  for (const [id, v] of Object.entries(B.cat || {})) if (v > 0 && cat(id)) rows.push(mk('cat', id, cat(id).name, sp.byCat[id] || 0, v));
  for (const [id, v] of Object.entries(B.book || {})) if (v > 0 && book(id)) rows.push(mk('book', id, book(id).name, sp.byBook[id] || 0, v));
  return { rows, frac, dim, daysLeft, per };
}
function streakHtml() {
  const sk = streakInfo(), t = today(), WD = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  return `<div class="streak">
    <div class="st-head">${svgIcon('flame')}<b>${sk.n ? sk.n + '-day streak' : 'No streak yet'}</b><span>${sk.todayOk ? 'Today is done' : sk.n ? 'Add today to keep it going' : 'Add today to start one'}</span></div>
    <div class="st-days">${sk.last7.map(x => { const dt = new Date(x.d + 'T00:00:00'); return `<button class="sd ${x.ok ? 'ok' : ''} ${x.d === t ? 'today' : ''}" data-act="streakDay" data-d="${x.d}" aria-label="${fmtDate(x.d)}${x.ok ? '' : ', nothing recorded'}"><small>${WD[dt.getDay()]}</small><i></i></button>`; }).join('')}</div>
    ${!sk.todayOk ? `<button class="btn block" data-act="noSpend" data-d="${t}">Nothing spent today</button>` : sk.missed ? `<div class="muted small">${sk.missed} day${sk.missed > 1 ? 's' : ''} missed this week. Tap a hollow dot to fill it.</div>` : '<div class="muted small">All days this week are recorded.</div>'}
  </div>
  <p class="muted small mt">A day counts when you add any entry for it, or mark that nothing was spent.</p>`;
}
function coveredDays() {
  const c = new Set();
  for (const e of live()) if (!e.draft && e.type !== 'expected') c.add(e.date);
  for (const d of (S.settings.noSpend || [])) c.add(d);
  return c;
}
function streakInfo() {
  const c = coveredDays(), t = today();
  let d = c.has(t) ? t : addDays(t, -1), n = 0;
  while (c.has(d)) { n++; d = addDays(d, -1); }
  const last7 = [6, 5, 4, 3, 2, 1, 0].map(i => { const x = addDays(t, -i); return { d: x, ok: c.has(x) }; });
  return { n, todayOk: c.has(t), last7, missed: last7.filter(x => !x.ok && x.d !== t).length };
}
function addAgainList() {
  const since = addDays(today(), -120), groups = {};
  for (const e of live()) {
    if (e.type !== 'expense' || e.draft || e.linkExpected || e.date < since) continue;
    const label = (e.note || cat(e.categoryId)?.name || '').trim(); if (!label) continue;
    const k = (e.categoryId || '') + '|' + label.toLowerCase();
    const g = groups[k] || (groups[k] = { n: 0, last: null, label });
    g.n++; if (!g.last || e.date > g.last.date || (e.date === g.last.date && (e.createdAt || '') > (g.last.createdAt || ''))) g.last = e;
  }
  return Object.values(groups).filter(g => g.n >= 2).sort((a, b) => b.n - a.n || (a.last.date < b.last.date ? 1 : -1)).slice(0, 4).map(g => {
    const e = g.last;
    return { label: g.label, amount: e.amount, d: { amount: String(e.amount), categoryId: e.categoryId || '', bookId: e.bookId || '', note: e.note || '', paidFrom: e.topup ? 'topup' : e.viaPersonId ? 'p:' + e.viaPersonId : e.accountId ? 'a:' + e.accountId : '', recoverFrom: e.spentOn || '' } };
  });
}
function curPeriod() {
  const c = cycles();
  if (ui.period && ui.period.k === 'cycle' && ui.period.start && !c.includes(ui.period.start)) ui.period = null;
  if (ui.period && ui.period.auto && c.length) ui.period = null;
  return ui.period || (ui.period = c.length ? { k: 'cycle', start: null } : { k: 'month', ym: today().slice(0, 7), auto: true });
}
function incomeIn(from, to) { return r2(live().filter(e => e.type === 'income' && e.date >= from && e.date <= to).reduce((a, e) => a + e.amount, 0)); }
VIEWS.home = () => {
  const s = summary();
  const t = today();
  const am = allocMap();
  const alerts = [];
  { const dc = priv() ? [] : dataChecks(); if (dc.length) alerts.push(`<button class="alert" data-act="go" data-v="datacheck"><span class="grow"><b>Check your data</b> · ${dc.length} thing${dc.length > 1 ? 's' : ''} make${dc.length > 1 ? '' : 's'} your totals wrong</span>›</button>`); }
  const old = live().filter(e => e.type === 'recoverable' && recInfo(e, am).remaining > 0 && daysBetween(e.date, t) > S.settings.alertDays);
  if (old.length && !priv()) alerts.push(`<button class="alert" data-act="goPending" data-seg="rec"><span class="grow"><b>${money(old.reduce((a, e) => a + recInfo(e, am).remaining, 0))} to get back</b> · over ${S.settings.alertDays} days old</span>›</button>`);
  const od = live().filter(e => e.type === 'expected' && !expectedInfo(e).closed && e.date < t && !hid(e));
  const soon = live().filter(e => e.type === 'expected' && e.direction === 'out' && !expectedInfo(e).closed && e.date >= t && e.date <= addDays(t, 3));
  { const oo = od.filter(e => e.direction === 'out'), oi = od.length - oo.length, n = (k, w) => `${k} ${w}${k > 1 ? 's' : ''}`;
    if (oo.length || soon.length) alerts.unshift(`<button class="alert ${oo.length ? 'late' : 'info'}" data-act="goPending" data-seg="exp"><span class="grow"><b>${oo.length ? n(oo.length, 'bill') + ' overdue' : n(soon.length, 'bill') + ' due soon'}</b>${oo.length && soon.length ? ` · ${soon.length} due soon` : billSum([...oo, ...soon])}</span>›</button>`);
    if (oi) alerts.push(`<button class="alert" data-act="goPending" data-seg="exp"><span class="grow"><b>${n(oi, 'payment')}</b> you were waiting for ${oi > 1 ? 'are' : 'is'} late</span>›</button>`); }
  const drafts = S.entries.filter(e => e.draft);
  const pbAll = personBalances();
  const dueP = priv() ? [] : S.people.filter(p => p.dueDate && pbAll[p.id] && p.dueDate <= t).sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1));
  if (dueP.length === 1) { const p = dueP[0], b = pbAll[p.id]; alerts.push(`<button class="alert" data-act="go" data-v="person" data-p="${p.id}"><span class="grow"><b>${esc(p.name)}</b> · ${b > 0 ? money(b) + ' was promised to you' : 'you promised to pay ' + money(-b)} by ${fmtShort(p.dueDate)}</span>›</button>`); }
  else if (dueP.length > 1) alerts.push(`<button class="alert" data-act="jump" data-tab="people"><span class="grow"><b>${dueP.length} people</b> past a promised payment date</span>›</button>`);
  const bud = budgetRows(t.slice(0, 7)).rows.filter(r => r.state === 'over' || r.state === 'near').sort((a, b) => b.pct - a.pct);
  if (bud.length) { const r = bud[0]; alerts.push(`<button class="alert" data-act="go" data-v="budgets"><span class="grow"><b>${esc(r.label)} ${r.state === 'over' ? 'over budget' : 'budget ' + Math.round(r.pct * 100) + '% used'}</b> · ${r.state === 'over' ? money(-r.left) + ' over' : money(r.left) + ' left'}${bud.length > 1 ? ` · +${bud.length - 1} more` : ''}</span>›</button>`); }
  if (staleSince()) alerts.unshift(`<div class="alert late nudge"><span class="grow"><b>Nothing for ${daysBetween(staleSince(), t)} days</b></span><button class="btn sm primary" data-act="catchUp">Catch up</button></div>`);
  else if (missedYesterday()) alerts.unshift(`<div class="alert info nudge"><span class="grow"><b>Nothing recorded yesterday</b></span><button class="btn sm primary" data-act="nudgeAdd">Add</button><button class="btn sm" data-act="nudgeNone">Nothing spent</button></div>`);
  { const pw = work(S.settings.pinnedWork); if (pw && !pw.closed && !priv()) { const tl = workTimeline(pw.id); alerts.unshift(`<button class="alert info pinw" data-act="go" data-v="work" data-p="${pw.id}"><span class="grow"><b>${esc(pw.name)}</b> · ${money(tl ? tl.total : 0)}${tl ? ' in ' + tl.days + ' day' + (tl.days > 1 ? 's' : '') : ''}</span>›</button>`); } }
  if (drafts.length) alerts.push(`<button class="alert info" data-act="goEntries" data-filter="draft"><span class="grow"><b>${drafts.length} incomplete</b> receipt${drafts.length > 1 ? 's' : ''} to fill in</span>›</button>`);
  const dv = S.settings.drive;
  const dLast = dv.lastBackup ? dv.lastBackup.slice(0, 10) : '';
  if (dv.connected && dv.needsReconnect) {
    alerts.unshift(`<button class="alert" data-act="driveReconnect"><span class="grow"><b>Google Drive backup paused</b> · tap to reconnect</span>›</button>`);
  } else if (dv.connected && S.settings.driveDirty && !S.settings.sample && (!dLast || daysBetween(dLast, t) >= 1)) {
    alerts.unshift(`<button class="alert" data-act="driveNow"><span class="grow"><b>Changes not backed up</b> · ${dLast ? 'last backup ' + fmtShort(dLast) : 'not backed up yet'} · tap to back up now</span>›</button>`);
  } else {
    const lb = latestBackup();
    if (live().length >= 5 && (!lb || daysBetween(lb.slice(0, 10), t) > 7)) alerts.push(`<button class="alert" data-act="go" data-v="backup"><span class="grow"><b>Backup due</b> · ${lb ? 'last ' + fmtDate(lb.slice(0, 10)) : 'never backed up'}${dv.connected ? '' : ' · set up auto backup'}</span>›</button>`);
  }
  if (!live().length && S.accounts.every(a => !Number(a.opening))) alerts.push(`<button class="alert info" data-act="go" data-v="accounts"><span class="grow"><b>Start here:</b> enter how much is in your cash and bank today</span>›</button>`);

  const recent = [...S.entries].filter(e => !e.draft && e.type !== 'expected' && !hid(e)).sort(sortDesc).slice(0, 8);
  const P = curPeriod(), per = periodOf(P);
  const sp = ownSpending(per.from, per.to), inc = incomeIn(per.from, per.to);
  let cmp = '';
  if (per.prev) {
    const pv = ownSpending(per.prev.from, per.prev.to).total, d = r2(sp.total - pv);
    if (pv && sp.total && !(per.isCurrent && staleSince())) cmp = d === 0 ? `Same as ${per.prev.label}` : `${money(Math.abs(d))} ${d > 0 ? 'more' : 'less'} than ${per.prev.label}${per.isCurrent ? ' by this date' : ''}`;
  }
  const areas = Object.entries(sp.byBook).filter(([id, v]) => v > 0 && id !== '_none').sort((x, y) => y[1] - x[1]).slice(0, 4);
  const hasAny = live().length > 0;
  const hb = priv() && ['month', 'cycle'].includes(P.k) ? homeBudget(per) : null;
  const topUsed = priv() ? 0 : topupUsed(per.from, per.to);
  if (cashCheckDue()) alerts.unshift(cashCard());
  if (salaryLate()) alerts.unshift(`<div class="alert info nudge"><span class="grow"><b>Has your salary come?</b></span><button class="btn sm primary" data-act="salYes">Add it</button><button class="btn sm" data-act="salNo">Not yet</button></div>`);
  const sk0 = streakInfo(), shownAlerts = ui.allAlerts ? alerts : alerts.slice(0, 2);
  const homebar = `<div class="homebar">
    <button class="hb-btn" data-act="openMenu" aria-label="Menu">${svgIcon('menu')}</button>
    ${hasAny ? `<div class="period">
      ${P.k === 'custom' ? '' : '<button class="pstep" data-act="perStep" data-d="-1" aria-label="Previous period">‹</button>'}
      <button class="plabel" data-act="perPick">${per.label} <span aria-hidden="true">▾</span></button>
      ${P.k === 'custom' ? '' : `<button class="pstep" data-act="perStep" data-d="1" aria-label="Next period" ${per.isCurrent ? 'disabled' : ''}>›</button>`}
    </div>` : '<div class="hb-title">Hisaab</div>'}
    <span class="hb-r">${S.settings.sample ? '' : `<button class="hb-btn eye ${priv() ? 'off' : 'on'}" data-act="privEye" aria-pressed="${!priv()}" aria-label="${priv() ? 'Private view is on. Show balances' : 'Hide balances'}">${svgIcon(priv() ? 'eyeoff' : 'eye')}</button>`}${hasAny ? `<button class="hb-btn fire ${sk0.todayOk ? '' : 'pending'}" data-act="streakOpen" aria-label="${sk0.n}-day streak">${svgIcon('flame')}${sk0.n >= 2 ? `<b>${sk0.n}</b>` : ''}</button>` : ''}</span>
  </div>`;
  const budBar = (() => { if (!['month', 'cycle'].includes(P.k) || !(S.budgets && S.budgets.total > 0)) return ''; const bp = P.k === 'month' ? P.ym : per, r = budgetRows(bp).rows.find(x => x.k === 'total'), fr = budgetRows(bp).frac;
      return `<button class="hbud ${r.state}" data-act="go" data-v="budgets"><div class="bar"><i style="width:${Math.min(100, r.pct * 100)}%"></i>${fr > 0 && fr < 1 ? `<em style="left:${fr * 100}%"></em>` : ''}</div><div class="hbud-sub"><span>${r.left >= 0 ? money(r.left) + ' left' : money(-r.left) + ' over budget'}</span><span>of ${money(r.budget)} budget</span></div></button>`; })();
  const left = hasAny ? homeLeft(P, per) : null;
  const hero = !hasAny ? `<div class="summary starter">
      <h2>Start with today's spending</h2>
      <p class="muted">Add anything you paid: fuel, grocery, a bill. It takes a few seconds.</p>
      <button class="btn primary block" data-act="tab" data-tab="add">+ Add expense</button>
      <button class="link mt" data-act="go" data-v="help">How to use Hisaab</button>
    </div>` : hb ? homeBudgetCard(hb) : left ? left : `
  <div class="summary">
    <button class="sum-main" data-act="goEntries" data-filter="spent">
      <span class="lbl">Spent</span>
      <span class="big">${money(sp.total)}</span>
      <span class="sub">${sp.total ? (cmp || 'Your own money. Loans and money you will get back are not counted.') : 'Nothing spent in this period'}</span>
    </button>
    ${priv() && ['month', 'cycle'].includes(P.k) && homeArea() ? '<button class="setbud" data-act="homeBud"><span>Set a home budget<small>Then this shows what is left, not only what is spent</small></span><span aria-hidden="true">›</span></button>' : ''}
    ${areas.length && !priv() ? `<div class="kvs">
      ${areas.map(([id, v]) => `<button class="kv" data-act="goEntries" data-filter="spent" data-book="${id}"><span>${esc(id === '_unrec' ? 'Not recorded' : bookName(id))}</span><b>${money(v)}</b></button>`).join('')}
    </div>` : ''}
    ${budBar}
    ${topUsed ? `<div class="sum-foot topl"><span>Top-ups used</span><b>${money(topUsed)}</b></div>` : ''}
${!priv() && ['month', 'cycle'].includes(P.k) && per.isCurrent !== false && ownAccounts().reduce((x, y) => x + (accountBalances()[y.id] || 0), 0) < 0 ? '<button class="homeline" data-act="go" data-v="accounts"><b>Correct your balances to see what is left</b><span class="go">Fix ›</span></button>' : homeLine(P, per)}
  </div>`;
  return `${homebar}
  ${sampleBanner()}
  ${hero}
  ${quickHtml()}
  ${shownAlerts.join('')}
  ${alerts.length > 2 ? `<button class="link small" style="margin:-2px 2px 8px" data-act="toggleAlerts">${ui.allAlerts ? 'Show less' : 'Show ' + (alerts.length - 2) + ' more'}</button>` : ''}

  ${left ? homeSpent(P, per, sp, topUsed, cmp) + (budBar ? `<div class="hbudw">${budBar}</div>` : '') : ''}
  ${hasAny ? `${(() => { const pins = S.templates.filter(t => !priv() || t.data.type === 'expense'), pinNames = new Set(pins.map(t => t.name.toLowerCase())), ag = addAgainList().filter(x => !pinNames.has(x.label.toLowerCase())).slice(0, Math.max(0, 6 - pins.length)); return `<div class="sec-title">Add again ${pins.length ? `<button data-act="pinEdit">${ui.pinEdit ? 'Done' : 'Edit'}</button>` : ''}</div>
  <div class="chips quickrow">
    ${pins.map(tp => ui.pinEdit ? `<button class="chip pin edit" data-act="unpin" data-id="${tp.id}" aria-label="Unpin ${esc(tp.name)}">${esc(tp.name)} <span aria-hidden="true">×</span></button>`
      : `<button class="chip pin" data-act="useTpl" data-id="${tp.id}">${svgIcon(catIcon(tp.name))}${esc(tp.name)}${tp.data.amount ? ` <span class="muted">${money(Number(tp.data.amount))}</span>` : ''}</button>`).join('')}
    ${ui.pinEdit ? '' : ag.map(x => `<button class="chip" data-act="addAgain" data-d='${esc(JSON.stringify(x.d))}'>${svgIcon(catIcon(x.label))}${esc(x.label)} <span class="muted">${money(x.amount)}</span></button>`).join('')}
  </div>
  ${!ag.length && !pins.length ? '<p class="muted small" style="margin:8px 2px 0">Things you enter often appear here for one-tap entry. To keep one here always, open it and tap <b>Pin</b>.</p>' : ''}`; })()}
  <div class="sec-title">Recent <button data-act="goEntries" data-filter="">See all ›</button></div>
  <div class="list">${recent.slice(0, 6).map(e => entryItem(e, { short: true })).join('')}</div>` : ''}`;
};

function sampleBanner() {
  if (!S.settings.sample) return '';
  return PREVIEW
    ? `<div class="alert info note"><span class="grow"><b>Preview</b> with sample data. Changes stay in this browser only.</span><button class="link" data-act="resetSample">Reset</button></div>`
    : `<div class="alert info note"><span class="grow"><b>Sample data.</b> Look around freely, then start with your own.</span><button class="link" data-act="clearSample">Start fresh</button></div>`;
}
function ageBarsHtml() {
  const am = allocMap(), t = today();
  const buckets = [['0–30 days', 0, 30, ''], ['31–60 days', 31, 60, ''], ['61–90 days', 61, 90, 'w'], ['Over 90 days', 91, 1e9, 'd']].map(b => ({ label: b[0], min: b[1], max: b[2], cls: b[3], v: 0 }));
  for (const e of live()) if (e.type === 'recoverable') {
    const rem = recInfo(e, am).remaining; if (rem <= 0) continue;
    const age = daysBetween(e.date, t);
    const bk = buckets.find(b => age >= b.min && age <= b.max) || buckets[0];
    bk.v = r2(bk.v + rem);
  }
  if (!buckets.some(b => b.v > 0)) return '';
  return `<div class="agegrid">${buckets.map(b => `<div class="${b.v ? b.cls : ''}"><span>${b.label}</span><b>${money(b.v)}</b></div>`).join('')}</div>`;}

function dueTag(p, bal) {
  if (!p.dueDate || !bal) return '';
  const d = daysBetween(today(), p.dueDate);
  const who = bal > 0 ? 'Promised by' : 'I promised by';
  if (d < 0) return `<span class="danger">${who} ${fmtShort(p.dueDate)} · ${-d}d late</span>`;
  if (d === 0) return `<span class="warn">${who} today</span>`;
  return `<span class="muted">${who} ${fmtShort(p.dueDate)}</span>`;
}
function sortDesc(a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  return (a.createdAt || '') < (b.createdAt || '') ? 1 : -1;
}

VIEWS.people = () => peopleList();
function peopleList() {
  if (priv() || !ui.peopleShow) return privPeople();
  const pb = personBalances(), LAST = {};
  live().forEach(e => { for (const id of [e.personId, e.spentOn, e.viaPersonId]) if (id && (!LAST[id] || e.date > LAST[id])) LAST[id] = e.date; });
  const q = ui.peopleQ.trim().toLowerCase();
  const pf = ui.peopleF === 'owed' ? 'owed' : 'all', am = allocMap();
  const un = live().filter(e => e.type === 'recoverable' && !e.personId && recInfo(e, am).remaining > 0), unT = r2(un.reduce((a, e) => a + recInfo(e, am).remaining, 0));
  const all = S.people.filter(p => !q || p.name.toLowerCase().includes(q)).sort((a, b) => Math.abs(pb[b.id]) - Math.abs(pb[a.id]) || a.name.localeCompare(b.name));
  const v = p => pb[p.id] || 0, inP = all.filter(p => v(p) > 0), outP = all.filter(p => v(p) < 0), zero = all.filter(p => !v(p));
  const tot = r2(S.people.reduce((a, p) => a + Math.max(0, v(p)), 0) + unT), owe = r2(S.people.reduce((a, p) => a + Math.max(0, -v(p)), 0));
  const row = p => `<button class="list-item" data-act="go" data-v="person" data-p="${p.id}">${personAvatar(p)}
      <div class="li-main"><div class="li-title">${esc(p.name)}</div><div class="li-sub">${dueTag(p, v(p)) || [esc(p.role || kindShort(p.kind)), v(p) && LAST[p.id] ? 'last ' + fmtShort(LAST[p.id]) : ''].filter(Boolean).join(' · ')}</div></div>
      ${v(p) ? `<div class="li-amt ${v(p) > 0 ? 'in' : 'out'}">${money(Math.abs(v(p)))}</div>` : ''}<span class="chev" aria-hidden="true">›</span></button>`;
  const openZ = q || ui.peopleSettled || (!inP.length && !outP.length && !un.length);
  if (!S.people.length && !un.length) return '<div class="empty">No people yet. Add family, a friend or your office, then record what you give or receive on their page.</div><button class="btn primary block" data-act="editPerson">+ Add person</button>';
  return `<div class="bhead"><div class="ttl">People</div><div class="bhead-r"><button class="btn sm" data-act="editPerson" aria-label="Add person">+ Add</button></div></div>${q ? '' : `<div class="bhead ptotal"><div><div class="lbl">To get back</div><div class="big">${tot ? money(tot) : 'Nothing'}</div>${owe ? `<div class="sub">You owe ${money(owe)}</div>` : ''}</div></div>`}
  ${S.people.length > 10 || q ? `<input class="inp" style="width:100%;margin-bottom:6px" placeholder="Search people" value="${esc(ui.peopleQ)}" data-ui="peopleQ">` : ''}
  ${pf === 'owed' && !q && ageBarsHtml() ? `<div class="card owe-age"><div class="iv-h" style="margin:0 0 8px">How old <span>follow up the oldest first</span></div>${ageBarsHtml()}</div>` : ''}
  ${inP.length || (un.length && !q) ? `<div class="sec-title">Owes you</div><div class="list">${inP.map(row).join('')}${un.length && !q ? `<button class="list-item" data-act="openUnassigned"><div class="li-main"><div class="li-title">Not linked to a person</div><div class="li-sub">${un.length} item${un.length > 1 ? 's' : ''}</div></div><div class="li-amt in">${money(unT)}</div><span class="chev">›</span></button>` : ''}</div>` : ''}
  ${outP.length ? `<div class="sec-title">You owe</div><div class="list">${outP.map(row).join('')}</div>` : ''}
  ${zero.length ? `<button class="foldrow" data-act="peopleSettled" aria-expanded="${!!openZ}"><span>Settled (${zero.length})</span><span aria-hidden="true">${openZ ? '▴' : '▾'}</span></button>${openZ ? `<div class="list">${zero.map(row).join('')}</div>` : ''}` : ''}
  ${q && !all.length ? '<div class="empty">No match.</div>' : ''}${q ? '' : '<button class="foldrow" data-act="peopleEye"><span>Hide balances</span></button>'}`;
}

VIEWS.person = (pid) => {
  const p = person(pid);
  if (!p) return '<div class="empty">Person not found.</div>';
  if (priv() && ui.onePerson !== pid) return `${personHead(p, false)}<button class="pbal starbal" data-act="personShow" data-p="${pid}" aria-label="Amount hidden. Tap to show"><span class="lbl">Balance</span><b class="stars">****</b><span class="how">Tap to show</span></button>
  <div class="pacts2"><div class="two"><button class="btn" data-act="personMoney" data-dir="out" data-p="${pid}">I gave</button><button class="btn" data-act="personMoney" data-dir="in" data-p="${pid}">I received</button></div></div>`;
  if (priv()) { privShown = true; try { return VIEWS.person(pid); } finally { privShown = false; } }
  const bal = personBalances()[pid] || 0, lines = personLines(pid), am = allocMap();
  const openRec = live().filter(e => e.type === 'recoverable' && e.personId === pid && recInfo(e, am).remaining > 0);
  const monthName = ym => new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1).toLocaleString('en-GB', { month: 'long', year: 'numeric' });
  let lastYm = '';
  // One list: every entry once, open items carry their status
  const hist = [...lines].reverse().map(l => {
    const ym = l.date.slice(0, 7), head = ym !== lastYm ? `<div class="month">${monthName(ym)}</div>` : '';
    lastYm = ym;
    const e = l.e, c = cat(e.categoryId), settle = ['repaid', 'received', 'recovery'].includes(e.type) || l.label === 'Written off';
    const what = l.label.startsWith('Paid back:') ? l.label : (e.note || (c && c.name) || l.label);
    const sub = [isClaim(e) ? 'Official claim' : what !== l.label ? l.label : '', e.bookId && book(e.bookId) ? bookName(e.bookId) : '', e.workId && work(e.workId) ? work(e.workId).name : ''].filter(Boolean).join(' · ');
    let tag = '';
    if (e.type === 'recoverable') { const ri = recInfo(e, am); if (ri.remaining > 0) tag = e.claimSub ? `<em class="tag sub">claimed ${fmtShort(e.claimSub)}</em>` : ri.remaining < e.amount ? `<em class="tag part">${money(ri.remaining)} left</em>` : '<em class="tag open">not back yet</em>'; else tag = '<em class="tag done">paid back</em>'; }
    const d = new Date(l.date + 'T00:00:00');
    return `${head}<button class="hrow" data-act="openEntry" data-id="${e.id}">
      <span class="hdate"><small>${'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[d.getMonth()]}</small><b>${String(d.getDate()).padStart(2, '0')}</b></span>
      ${entryIcon(e)}
      <span class="li-main"><span class="li-title">${esc(what)}</span>${sub || tag ? `<span class="li-sub">${esc(sub)}${tag}</span>` : ''}</span>
      <span class="hamt ${settle ? '' : l.v > 0 ? 'in' : 'out'}"><small>${l.label === 'Written off' ? 'written off' : settle ? 'paid back' : l.v > 0 ? 'you gave' : 'you got'}</small>${money(Math.abs(l.v))}</span>
    </button>`;
  }).join('');
  const cs = claimSplit(pid), personal = r2(bal - cs.claims), newClaims = claimItems(pid).filter(e => !e.claimSub).length, batches = claimBatches(pid);
  const gave = r2(lines.filter(l => l.v > 0).reduce((x, l) => x + l.v, 0)), back = r2(lines.filter(l => l.v < 0).reduce((x, l) => x - l.v, 0)), other = lines.some(l => l.v < 0 && !(l.label === 'They paid back' || l.label.startsWith('Paid back')));
  const how = [gave && back ? `You gave ${money(gave)}, ${other ? 'they gave or spent' : 'paid back'} ${money(back)}` : '', cs.claims && personal ? `Official ${money(cs.claims)} · personal ${personal > 0 ? money(personal) : 'you owe ' + money(-personal)}` : cs.claims ? 'Official claim' : '', dueTag(p, bal) ? `${dueTag(p, bal)} <button class="link small" data-act="editPerson" data-id="${pid}">change</button>` : ''].filter(Boolean);
  const balLine = `<span class="lbl">${bal > 0 ? (holdsForMe(pid) && !openRec.length ? 'Still holds' : 'Owes you') : bal < 0 ? 'You owe' : 'Balance'}</span><b class="${bal > 0 ? 'in' : bal < 0 ? 'out' : ''}">${bal ? money(Math.abs(bal)) : 'All settled'}</b>${how.map(x => `<span class="how">${x}</span>`).join('')}`;
  const claimsBox = batches.length ? `<div class="card claimbox">${batches.map(b => `<div class="cb-row"><span class="grow"><b>Claim of ${fmtShort(b.date)}</b><br><span class="small muted">${b.ids.length} item${b.ids.length > 1 ? 's' : ''} · ${money(b.rem)} waiting</span></span><button class="btn sm primary" data-act="claimReceived" data-k="${esc(b.k)}" data-p="${pid}">Received</button></div>`).join('')}</div>` : '';
  return `
  ${personHead(p, lines.length > 0)}
  <div class="pbal">${balLine}</div>
  ${claimsBox}
  <div class="pacts2">${personMain(p, bal, newClaims)}</div>
  ${(() => { const ym = today().slice(0, 7), m = spentOnTotals(ym + '-01', ym + '-31')[pid] || 0, y = spentOnTotals(ym.slice(0, 4) + '-01-01', ym.slice(0, 4) + '-12-31')[pid] || 0;
    return y ? `<button class="spenton" data-act="spentOnList" data-p="${pid}" data-ym="${ym}"><span>Spent on ${esc(p.name)}</span><b>${money(m)}</b><span class="muted small">this month · ${money(y)} this year ›</span></button>` : ''; })()}
  <div class="sec-title">History</div>
  <div class="list">${!lines.length ? `<div class="empty">${spentOnTotals('0000-01-01', '9999-12-31')[pid] ? `No loans or money to get back with ${esc(p.name)}. Spending on them is shown above.` : 'No entries with this person yet. Use the buttons above.'}</div>` : hist}</div>`;
};

// ---------------- Add / edit form ----------------
let form = {};
// ---- Simple choices on screen, detailed types inside ----
// Money out: For me (expense) | Gets paid back (recoverable) | Give to a person (lent/advance/paid back)
// Money in:  Income | From a person (got back / borrowed)
// "Not yet" tick turns For me / Income into an upcoming (expected) item.
const UI_OF = { expense: ['out', 'me'], recoverable: ['out', 'back'], lent: ['out', 'person'], advance: ['out', 'person'], repaid: ['out', 'person'], income: ['in', 'income'], received: ['in', 'person'], borrowed: ['in', 'person'], transfer: ['move', ''], topup: ['in', 'income'], putaway: ['move', ''] };
function uiFromType(t, direction) {
  if (t === 'expected') return { dir: direction === 'out' ? 'out' : 'in', kind: direction === 'out' ? 'me' : 'income', later: true };
  const [dir, kind] = UI_OF[t] || ['out', 'me'];
  return { dir, kind, later: false };
}
function deriveType() {
  const f = form;
  if (f.dir === 'move') f.type = f.toAccountId === '__away' ? 'putaway' : 'transfer';
  else if (f.dir === 'out') f.type = f.kind === 'back' ? 'recoverable' : f.kind === 'person' ? 'lent' : (f.later ? 'expected' : 'expense');
  else f.type = f.kind === 'person' ? 'received' : (f.later ? 'expected' : f.topup ? 'topup' : 'income');
  if (f.type === 'expected') f.direction = f.dir === 'out' ? 'out' : 'in';
  if (!['me', 'income'].includes(f.kind)) f.later = false;
  const wantKind = (f.type === 'expense' || f.type === 'recoverable' || (f.type === 'expected' && f.direction === 'out')) ? 'out' : 'in';
  if (cat(f.categoryId) && cat(f.categoryId).kind !== wantKind) f.categoryId = '';
}
function formLocked() {
  if (!form.editingId) return false;
  const e = S.entries.find(x => x.id === form.editingId);
  return !!(e && e.type === 'recoverable' && !e.draft && recInfo(e).recovered > 0);
}
const UI_HINT = {
  'out:me': 'Your own spending: grocery, fuel, bills. Counts in "Spent".',
  'out:me:for': 'Your own spending on {n}. Counts in "Spent" and shows in "Spent on people". {n} does not owe you.',
  'out:back:for': '{n} will pay you back. Not your spending: it shows on {n}\'s page under To get back.',
  'out:me:later': 'Not paid yet. Shows in Bills until you tap Pay.',
  'out:back': 'You paid on behalf of your office, company or a person, and they will repay you. Not your spending; listed under People → To get back.',
  'out:person': 'Money handed to someone: a loan, money to spend for you, or paying back what you owe them. The app works out which from their balance.',
  'in:income': 'Salary, TA, online income, anything you earn.',
  'in:income:later': 'Not received yet (TA claim, arrears, payout). Shows under People → To get back until you tap Receive.',
  'in:person': 'Someone returned your money, or lent you money.',
  'move:': 'Move money between your own accounts.'
};
// "For whom / From whom" + "What is this money?" (generic words, one place for every case)
const WHAT_OUT = { gone: ['Not coming back', 'A gift, a treat, or a fee you paid for them'], back: ['Coming back', 'They will return it, or the office will reimburse you'], spend: ['To spend for me', 'They buy something for you and give back the change'], repay: ['Paying back what I owe', ''] };
const WHAT_IN = { items: ['Paying back items', ''], paid: ['Paying me back', ''], lentme: ['Lending me', 'You will return it later'] };
function openItemsOf(pid) { const am = allocMap(); return live().filter(e => e.type === 'recoverable' && e.personId === pid && recInfo(e, am).remaining > 0); }
function holdsForMe(pid) { return live().some(e => e.type === 'advance' && e.personId === pid) && (personBalances()[pid] || 0) > 0; }
function defaultWhat(id, dir) {
  const p = person(id), b = personBalances()[id] || 0;
  if (dir === 'in') return openItemsOf(id).length ? 'items' : b > 0 ? 'paid' : 'lentme';
  if (b < 0) return 'repay';
  if (!p) return 'gone';
  return p.kind === 'family' ? 'gone' : p.kind === 'staff' ? 'spend' : 'back';
}
function applyWhat() {
  const f = form, id = f.forId || '';
  if (!id) { f.viaFor = false; f.forcedType = ''; f.recoverFrom = ''; if (['person', 'back'].includes(f.kind) || !f.kind) f.kind = f.dir === 'in' ? 'income' : 'me'; deriveType(); return; }
  f.viaFor = true; f.later = false;
  if (f.dir === 'out') {
    if (f.what === 'gone' || f.what === 'back') { f.kind = f.what === 'back' ? 'back' : 'me'; f.recoverFrom = id; f.forcedType = ''; }
    else { f.kind = 'person'; f.personId = id; f.recoverFrom = ''; f.forcedType = f.what === 'spend' ? 'advance' : 'repaid'; }
  } else { f.kind = 'person'; f.personId = id; f.recoverFrom = ''; f.forcedType = f.what === 'lentme' ? 'borrowed' : 'received'; }
  if (f.dir === 'in' && f.what === 'items') f.forcedType = 'received';
  deriveType();
}
function openForPerson(pid, dir) {
  openFormWith({ type: dir === 'in' ? 'income' : 'expense', forId: pid, forOpen: true, what: defaultWhat(pid, dir === 'in' ? 'in' : 'out') });
  applyWhat(); render();
}
function forPeople(sel) {
  const used = {};
  for (const e of live()) { const id = e.type === 'expense' ? e.spentOn : e.type === 'recoverable' ? e.personId : ''; if (id) used[id] = (used[id] || 0) + 1; }
  const rank = p => (p.kind === 'family' ? 0 : p.kind === 'org' ? 1 : 2);
  const pb = personBalances();
  const list = S.people.filter(p => p.kind === 'family' || p.kind === 'org' || used[p.id] || pb[p.id] || p.id === sel)
    .sort((a, b) => rank(a) - rank(b) || (used[b.id] || 0) - (used[a.id] || 0) || a.name.localeCompare(b.name));
  const top = list.slice(0, 6);
  if (sel && !top.some(p => p.id === sel) && person(sel)) top.push(person(sel));
  return top;
}
function spentOnTotals(from, to) {
  const out = {};
  for (const e of live()) if (e.type === 'expense' && e.spentOn && e.date >= from && e.date <= to) out[e.spentOn] = r2((out[e.spentOn] || 0) + e.amount);
  return out;
}
function areaForCat(cid) {
  if (!cid) return '';
  const recent = live().filter(e => e.categoryId === cid && e.bookId && book(e.bookId)).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 10);
  const n = {}; let best = '', bv = 0;
  for (const e of recent) { n[e.bookId] = (n[e.bookId] || 0) + 1; if (n[e.bookId] > bv) { best = e.bookId; bv = n[e.bookId]; } }
  if (best) return best;
  const r = (S.settings.areaByCat || {})[cid];
  return r && book(r) ? r : '';
}
function resetForm(over = {}) {
  if (typeof ui !== 'undefined') { ui.allCats = false; ui.noteOpen = false; }
  const L = S.settings.last || {};
  const u = uiFromType(over.type || 'expense', over.direction);
  form = {
    type: 'expense', amount: '', date: today(), paidFrom: L.paidFrom || (S.accounts[0] ? 'a:' + S.accounts[0].id : ''),
    accountId: L.accountId || (S.accounts[0]?.id || ''), toAccountId: '', bookId: '', categoryId: '', workId: '',
    personId: '', recoverFrom: '', dueDate: '', direction: 'in', repeat: '', note: '',
    receipt: '', receiptData: '', saveTpl: false, tplName: '', txId: '', units: '', billRef: '', sms: null, litres: '', odo: '',
    editingId: null, draftId: null, linkExpected: null, returnTo: null, fromQuick: false, forId: '', what: '', viaFor: false, forcedType: '', forOpen: false, claim: false, claimOff: false, bookTouched: false, lockWhat: false, regular: false, remind: false, topup: false, ...u, ...over
  };
  if (over.type === 'topup') form.topup = true;
  if (over.type === 'putaway') form.toAccountId = '__away';
  if (!form.forId && form.dir === 'out' && form.recoverFrom && ['me', 'back'].includes(form.kind)) { form.forId = form.recoverFrom; form.what = form.kind === 'back' ? 'back' : 'gone'; form.viaFor = true; }
  deriveType();
}
function setFormTypeForTest(t, direction) { const keep = form.amount; Object.assign(form, uiFromType(t, direction)); form.amount = keep; deriveType(); render(); }

function opt(list, val, empty) {
  return (empty !== undefined ? `<option value="">${esc(empty)}</option>` : '') + list.map(x => `<option value="${x.id}" ${x.id === val ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
}

function addLegacy() {
  const f = form, T = TYPES[f.type] || TYPES.expense, has = k => T.f.includes(k);
  const ab = accountBalances(), pb = personBalances();
  const accOpts = S.accounts.map(a => ({ id: a.id, name: priv() ? a.name : `${a.name} (${money(ab[a.id] || 0)})` }));
  const parts = [], tail = [];

  if (!f.editingId) {

  }
  const lock = formLocked();
  const billOnly = f.type === 'expected' && f.direction === 'out' && (f.billOnly || f.editingId);
  if (billOnly) parts.push(`<div class="type-hint">A bill you pay regularly. Tap Pay in Bills when you pay it.</div>`);
  const dirc = f.dir === 'in' ? 'var(--in)' : f.dir === 'move' ? 'var(--move)' : 'var(--out)';
  parts.push(`<div class="addform" style="--dirc:${dirc}">`);
  const segBtn = (v, label) => `<button type="button" class="${f.dir === v ? 'on' : ''}" data-act="setDir" data-v="${v}" ${lock ? 'disabled' : ''}>${label}</button>`;
  const personMode = f.kind === 'person' && !f.viaFor;
  if (personMode) {
    const pn = person(f.personId);
    parts.push(`<div class="seg pdir">${['out', 'in'].map(v => `<button type="button" class="${f.dir === v ? 'on' : ''}" data-act="setPDir" data-v="${v}" ${lock ? 'disabled' : ''}>${v === 'out' ? 'I gave' : 'I received'}</button>`).join('')}</div>`);
    if (pn && !priv()) { const b = personBalances()[pn.id] || 0; parts.push(`<div class="type-hint">${esc(pn.name)}: ${b > 0 ? 'owes you ' + pm(b) : b < 0 ? 'you owe ' + pm(-b) : 'all settled'} now.</div>`); }
    if (pn && f.dir === 'in' && !f.editingId) tail.push(`<button class="signpost" data-act="quickType" data-type="spentBy" data-p="${pn.id}">${pn.kind === 'staff' ? 'They spent from my advance?' : 'They paid a bill or bought something for me?'} <b>Record that ›</b></button>`);
  }
  if (!billOnly && !personMode) parts.push(`<div class="seg dir">${segBtn('out', 'Money out')}${segBtn('in', 'Money in')}${segBtn('move', 'Transfer')}</div>`);
  parts.push(`<div class="card">
    <div class="amount-box"><span>${esc(S.settings.currency || 'Rs')}</span><input id="amt" data-f="amount" inputmode="decimal" autocomplete="off" placeholder="0" value="${esc(f.amount)}"></div>
    <div class="amount-preview" id="amtPreview"></div>`);

  const forMode = (f.dir === 'out' || f.dir === 'in') && !personMode && !billOnly && (f.viaFor || ['me', 'back', 'income'].includes(f.kind));
  const forP = person(f.forId);
  const forShown = forMode && (f.forOpen || f.forId || f.kind === 'back');
  if (f.sms) parts.push(smsBanner(f));
  else if (!f.editingId && !billOnly && !personMode && f.dir !== 'move' && !f.linkExpected && !f.amount) parts.push(`<div class="quickin"><button type="button" class="chip" data-act="pasteSms">${svgIcon('receipt')} Paste bank SMS</button><button type="button" class="chip" data-act="snap">${svgIcon('camera')} Snap receipt, fill later</button></div>`);
  if (forMode && !forShown && !f.later) parts.push(`<button type="button" class="forlink" data-act="forOpen">${f.dir === 'in' ? 'From someone? Loan, money back…' : 'For someone else? Family, friend, office…'}<span>›</span></button>`);
  if (forShown) {
    const isIn = f.dir === 'in';
    parts.push(`<div class="field forrow"><label>${isIn ? 'From whom?' : 'For whom?'}</label><div class="chips kinds">
      <button type="button" class="chip ${!f.forId && f.kind !== 'back' ? 'on' : ''}" data-act="setFor" data-id="" ${lock ? 'disabled' : ''}>${isIn ? 'Just income' : 'Just me'}</button>
      ${forPeople(f.forId).map(p => `<button type="button" class="chip ${f.forId === p.id ? 'on' : ''}" data-act="setFor" data-id="${p.id}" ${lock ? 'disabled' : ''}>${esc(p.name)}</button>`).join('')}
      <button type="button" class="chip ghost" data-act="forOther" ${lock ? 'disabled' : ''}>Other…</button>
    </div></div>`);
    if (forP) {
      const b = personBalances()[forP.id] || 0, nm = esc(forP.name);
      const its = isIn ? openItemsOf(forP.id) : [];
      const opts = isIn ? [
          ...(its.length ? [['items', 'Paying back items', `${its.slice(0, 2).map(e => esc(entryTitle(e))).join(', ')}${its.length > 2 ? ` +${its.length - 2} more` : ''} · ${pm(its.reduce((a, e) => a + recInfo(e).remaining, 0))}`]] : []),
          holdsForMe(forP.id) ? ['paid', 'Returning unused money', `${nm} holds ${pm(b)} of yours`] : ['paid', 'Paying me back', b > 0 ? `${nm} owes you ${pm(b)}` : 'Money they owed you'],
          ['lentme', 'Lending me', WHAT_IN.lentme[1]],
          ['paidforme', 'Paid something for me', `A bill or item ${nm} paid for you. You will owe them.`]]
        : [['gone', ...WHAT_OUT.gone], ['back', ...WHAT_OUT.back], ['spend', ...WHAT_OUT.spend], ...(b < 0 ? [['repay', WHAT_OUT.repay[0], `You owe ${nm} ${pm(-b)}`]] : [])];
      parts.push(`<div class="field"><label>What is this money?</label><div class="whatlist">${opts.map(([k, t, sub]) => `<button type="button" class="what ${f.what === k ? 'on' : ''}" data-act="setWhat" data-v="${k}" ${lock ? 'disabled' : ''}><b>${t}</b>${sub ? `<span>${sub}</span>` : ''}</button>`).join('')}</div></div>`);
      if (isIn && f.what === 'items') parts.push(`<div class="type-hint">After Save you choose which items this money covers.</div>`);
    } else if (f.kind === 'back') parts.push(`<div class="type-hint">To get back. Pick who will pay you back.</div>`);
  }
  if (!billOnly && !(forMode && forP) && (f.dir === 'move' || f.later || personMode)) parts.push(`<div class="type-hint">${esc(UI_HINT[f.dir + ':' + (f.kind || '') + (f.later ? ':later' : '')] || '')}</div>`);
  let laterHtml = '';
  if (!billOnly && ['me', 'income'].includes(f.kind) && !f.forId && !f.linkExpected && !(f.editingId && !f.later && S.entries.find(x => x.id === f.editingId)?.linkExpected)) {
    laterHtml = (`<label class="inline-check"><input type="checkbox" class="check" data-act="toggleLater" ${f.later ? 'checked' : ''} ${lock ? 'disabled' : ''}> ${f.dir === 'out' ? 'Not paid yet (due later)' : 'Not received yet (expected later)'}</label>`);
  }



  const extra = [];
  const dateLbl = T.dateLabel || 'Date';
  const showBook = has('book') && !(f.type === 'expected' && f.direction !== 'out'), showCat = has('cat') || has('catIn') || has('catAny');
  const catKind = has('cat') ? 'out' : has('catIn') ? 'in' : (f.direction === 'out' ? 'out' : 'in');
  const use = {}; live().forEach(e => { if (e.categoryId) use[e.categoryId] = (use[e.categoryId] || 0) + 1; });
  const billMode = f.type === 'expected' && f.direction === 'out';
  const cats = S.categories.filter(c => c.kind === catKind && (billMode ? c.bill : (!c.bill || c.id === f.categoryId))).map((c, i) => ({ c, i })).sort((a, b) => (use[b.c.id] || 0) - (use[a.c.id] || 0) || a.i - b.i).map(x => x.c);
  const OLD_LBL = 'Old amount, from before I used Hisaab';
  // --- essentials
  const BILL_SUG = ['School fee', 'Committee', 'Netflix', 'Car insurance', 'Maintenance'];
  if (showCat && billMode) {
    const have = new Set(cats.map(c => c.name.toLowerCase()));
    parts.push(`<div class="field"><label>Bill type</label><div class="tgrid">${cats.map(c => `<button type="button" class="tile2 cat ${f.categoryId === c.id ? 'on' : ''}" data-act="pickCat" data-id="${c.id}">${svgIcon(catIcon(c.name))}<span>${esc(c.name)}</span></button>`).join('')}${BILL_SUG.filter(n => !have.has(n.toLowerCase())).map(n => `<button type="button" class="tile2" data-act="pickBillSug" data-name="${n}">${svgIcon(catIcon(n))}<span>${n}</span></button>`).join('')}<button type="button" class="tile2 ghost" data-act="editSimple" data-kind="catbill" data-fromform="1">${svgIcon('plus')}<span>Other…</span></button></div></div>`);
  } else if (showCat) {
    // Most used first, left to right; the rest one tap away (fewer choices to scan)
    const TOPN = 6, all = ui.allCats || cats.length <= TOPN + 1;
    let shown = all ? cats : cats.slice(0, TOPN);
    if (!all && f.categoryId && !shown.some(c => c.id === f.categoryId)) { const sel = cats.find(c => c.id === f.categoryId); if (sel) shown = [...shown.slice(0, TOPN - 1), sel]; }
    const chip = c => `<button type="button" class="chip cat ${f.categoryId === c.id ? 'on' : ''}" data-act="pickCat" data-id="${c.id}">${svgIcon(catIcon(c.name))}${esc(c.name)}</button>`;
    parts.push(`<div class="field"><label class="lblrow"><span>Category</span>${cats.length > TOPN + 1 ? `<button type="button" class="link small" data-act="allCats">${all ? 'Show less' : `All ${cats.length} ›`}</button>` : ''}</label>
      <div class="chips">${shown.map(chip).join('')}${all ? `<button type="button" class="chip ghost" data-act="editSimple" data-kind="${catKind === 'in' ? 'catin' : 'catout'}" data-fromform="1">+ New</button>` : `<button type="button" class="chip ghost" data-act="allCats">More…</button>`}</div></div>`);
  }
  if (showBook && S.books.length) parts.push(`<label class="arealine"><span>Area</span><select class="inp" data-f="bookId" aria-label="Area">${opt(S.books, f.bookId, 'None')}</select></label>`);
  // Project: its own visible line once you have an open project (always starts at None, never copied from the last entry)
  const openWorks = S.works.filter(w => !w.closed || w.id === f.workId);
  const projLine = has('work') && openWorks.length > 0 && !(f.type === 'lent' && !f.workId && person(f.personId)?.kind !== 'staff');
  const vehW = work(f.workId);
  if (projLine) parts.push(`<label class="arealine"><span>Project</span><select class="inp" data-f="workId" aria-label="Project">${opt(openWorks, f.workId, 'None')}<option value="__new">+ New project…</option></select></label>`);
  if (vehW && vehW.vehicle && ['expense', 'recoverable'].includes(f.type)) parts.push(`<div class="two veh"><div class="field"><label>Litres <span class="muted">(fuel)</span></label><input data-f="litres" value="${esc(f.litres || '')}" inputmode="decimal" placeholder="e.g. 30"></div><div class="field"><label>Odometer km</label><input data-f="odo" value="${esc(f.odo || '')}" inputmode="numeric" placeholder="e.g. 48250"></div></div>`);
  if (laterHtml) (f.later ? parts : extra).push(laterHtml);
  if (f.type === 'expense' && !f.forId && !f.linkExpected && !f.editingId) {
    const t1 = today(), lim = addDays(t1, 7);
    const due = live().filter(e => e.type === 'expected' && e.direction === 'out' && !expectedInfo(e).closed && e.date <= lim).sort((a, b) => (a.date < b.date ? -1 : 1)).slice(0, 3);
    if (due.length) parts.push(`<div class="billhint"><span>Paying a bill?</span>${due.map(e => `<button type="button" class="chip" data-act="useBill" data-id="${e.id}">${svgIcon(catIcon(e.note || cat(e.categoryId)?.name))}${esc(entryTitle(e))}${e.estimated ? '' : ' ' + money(expectedInfo(e).rem)}</button>`).join('')}</div>`);
  }
  if (f.linkExpected && f.type === 'expense') { const x = S.entries.find(e => e.id === f.linkExpected); if (x) {
    parts.push(`<div class="type-hint">Paying the bill <b>${esc(entryTitle(x))}</b>. It will be marked paid. <button class="link small" data-act="unlinkBill">Not this bill</button>${x.ref ? `<div class="refline">Ref <b>${esc(x.ref)}</b> <button class="btn sm" data-act="copyRef" data-v="${esc(x.ref)}">Copy</button></div>` : ''}${x.estimated ? `<div class="muted small">The amount is an estimate. Type the amount on your bill.</div>` : ''}</div>`);
    parts.push(`<div class="two"><div class="field"><label>Transaction ID <span class="muted">(optional)</span></label><input data-f="txId" value="${esc(f.txId || '')}" placeholder="From the bank message" autocomplete="off"></div>${billUnitsOk(x) ? `<div class="field"><label>Units used <span class="muted">(optional)</span></label><input data-f="units" value="${esc(f.units || '')}" inputmode="numeric" placeholder="e.g. 240"></div>` : ''}</div>`);
  } }
  else if (f.txId && f.type !== 'expected') parts.push(`<div class="field"><label>Transaction ID</label><input data-f="txId" value="${esc(f.txId)}" autocomplete="off"></div>`);
  if (has('person*') && f.viaFor) { /* person chosen in For/From whom */ }
  else if (has('person*') && !S.people.length) parts.push(`<div class="field"><label>${f.type === 'lent' ? 'To whom' : 'From whom'}</label><button type="button" class="btn primary block" data-act="editPerson" data-fromform="personId">+ Add the person first</button></div>`);
  else if (has('person*')) parts.push(`<div class="field"><label>${f.type === 'lent' ? 'To whom' : 'From whom'}</label><div class="row"><select class="inp grow" data-f="personId">${opt(S.people, f.personId, 'Select person')}</select><button type="button" class="btn sm" data-act="editPerson" data-fromform="personId">+ New</button></div></div>`);
  if (has('paidFrom')) {
    const holders = new Set(live().filter(e => e.type === 'advance').map(e => e.personId));
    const people = S.people.filter(p => holders.has(p.id) && (pb[p.id] || 0) > 0).map(p => `<option value="p:${p.id}" ${f.paidFrom === 'p:' + p.id ? 'selected' : ''}>${esc(p.name)} (${pb[p.id] > 0 ? 'advance ' + pm(pb[p.id]) : pb[p.id] < 0 ? 'I owe ' + pm(-pb[p.id]) : 'no balance'})</option>`).join('');
    parts.push(`<div class="field"><label>Paid from</label><select data-f="paidFrom">
      <option value="">Select</option>
      <optgroup label="My accounts">${accOpts.map(a => `<option value="a:${a.id}" ${f.paidFrom === 'a:' + a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</optgroup>
      <option value="topup" ${f.paidFrom === 'topup' ? 'selected' : ''}>Top-up</option>
      ${f.type === 'recoverable' ? `<optgroup label="Old pending amount"><option value="old" ${f.paidFrom === 'old' ? 'selected' : ''}>${OLD_LBL}</option></optgroup>` : ''}
      ${people ? `<optgroup label="Money I gave them to spend for me">${people}</optgroup>` : ''}
      ${S.people.length ? `<optgroup label="Someone else"><option value="ask" ${f.paidFrom === 'ask' || (f.paidFrom.startsWith('p:') && !people.includes('value="' + f.paidFrom + '"')) ? 'selected' : ''}>Someone else paid for me…</option></optgroup>` : ''}
    </select></div>`);
    if (f.paidFrom === 'ask' || (f.paidFrom.startsWith('p:') && !people.includes('value="' + f.paidFrom + '"'))) {
      const who = f.paidFrom.startsWith('p:') ? f.paidFrom.slice(2) : '';
      parts.push(`<div class="field"><label>Who paid? <span class="muted">(you will owe them)</span></label><select data-f="paidFromWho">${opt(S.people, who, 'Select person')}</select></div>`);
    }
  }
  if (has('account')) parts.push(`<div class="field"><label>${f.type === 'transfer' ? 'From account' : ['income', 'borrowed', 'received'].includes(f.type) ? 'Into account' : 'From account'}</label><select data-f="accountId">${opt(accOpts, f.accountId, 'Select account')}${['lent', 'borrowed', 'advance', 'received', 'repaid'].includes(f.type) ? `<option value="__old" ${f.accountId === '__old' ? 'selected' : ''}>${OLD_LBL} (no account)</option>` : ''}</select></div>`);
  if ((has('paidFrom') && f.paidFrom === 'old') || (has('account') && f.accountId === '__old')) parts.push(`<div class="type-hint">Old amount: updates who owes whom, but does not change any account balance.</div>`);
  if (has('toAccount')) parts.push(`<div class="field"><label>To account</label><select data-f="toAccountId">${opt(accOpts, f.toAccountId, 'Select account')}</select></div>`);
  const dateField = `<div class="field"><label>${dateLbl}</label><input type="date" data-f="date" value="${esc(f.date)}"></div>`;
  const repeatField = `<div class="field"><label>How often</label><select data-f="repeat">${REPEAT_OPT.map(([k, l]) => `<option value="${k}" ${(f.repeat || '') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>`;
  if (billMode) {
    parts.push(`<div class="field"><label>Bill name</label><input data-f="note" value="${esc(f.note)}" placeholder="e.g. LESCO, SNGPL, PTCL, Netflix" maxlength="80"></div>`);
    parts.push(`<div class="field"><label>Reference / consumer no. <span class="muted">(optional)</span></label><input data-f="billRef" value="${esc(f.billRef || '')}" placeholder="From the printed bill" autocomplete="off" maxlength="40"></div>`);
    parts.push(`<div class="two">${dateField}${repeatField}</div>`);
    if (f.repeat && f.date) parts.push(`<div class="type-hint">After you pay, the next one is due on <b>${fmtDate(nextDue(f.date, f.repeat))}</b>.</div>`);
    parts.push(`<div class="field"><label>Usually paid from</label><select data-f="accountId">${opt(accOpts, f.accountId, 'Choose when paying')}</select></div>`);
  } else if (f.type === 'expected') {
    parts.push(`<div class="two">${dateField}${repeatField}</div>`);
  } else {
    const t0 = today(), dl = f.date === t0 ? 'Today, ' + fmtShort(f.date) : f.date === addDays(t0, -1) ? 'Yesterday, ' + fmtShort(f.date) : fmtDate(f.date);
    parts.push(`<div class="field"><label>Date</label><label class="datebox"><span>${dl}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v15H4z M4 10h16 M8 3v4 M16 3v4"/></svg><input type="date" class="dpick" data-f="date" value="${esc(f.date)}" aria-label="Change date"></label></div>`);
  }
  // --- more details
  if (has('due')) extra.push(`<div class="field"><label>${f.type === 'received' ? 'Rest promised by' : 'Return by'} (optional)</label><input type="date" data-f="dueDate" value="${esc(f.dueDate)}"></div>`);
  if (has('personOpt') && !billMode) extra.push(`<div class="field"><label>From / to (optional)</label><select data-f="personId">${opt(S.people, f.personId, 'None')}</select></div>`);
  if (has('work') && !projLine && (f.type !== 'lent' || f.workId || person(f.personId)?.kind === 'staff')) extra.push(`<div class="field"><label>Project / site (optional)</label><div class="row"><select class="inp grow" data-f="workId">${opt(S.works.filter(w => !w.closed || w.id === f.workId), f.workId, 'None')}</select><button type="button" class="btn sm" data-act="editWork" data-fromform="1">+ New</button></div></div>`);
  if (!billMode) extra.push(`<div class="field"><label>Note</label><input data-f="note" value="${esc(f.note)}" placeholder="What was it for?" maxlength="200"></div>`);
  if (has('receipt')) {
    const src = f.receiptData || (f.receipt ? imgCache[f.receipt] : '');
    extra.push(`<div class="field"><label>Receipt</label>${(f.receiptData || f.receipt)
      ? `<div class="receipt-thumb"><img id="rcptImg" src="${src || ''}" alt="Receipt"><button type="button" data-act="removeReceipt">×</button></div>`
      : `<button type="button" class="btn sm" data-act="pickReceipt">📎 Attach photo</button>`}</div>`);
  }
  const open = !!S.settings.addMore || !!f.editingId;
  const filled = [f.note && !billMode ? 'note' : '', (f.receipt || f.receiptData) ? 'receipt' : '', f.workId && work(f.workId) && !projLine ? work(f.workId).name : ''].filter(Boolean);
  parts.push(`<button type="button" class="more-toggle" data-act="toggleAddMore" aria-expanded="${open}"><span>More details${filled.length ? ': ' + esc(filled.join(' · ')) : billMode ? '' : ' (note, receipt)'}</span><span>${open ? '▴' : '▾'}</span></button>`);
  if (open) parts.push(`<div class="more-box">${extra.join('')}</div>`);
  parts.push(`</div>`);
  if (f.editingId && !f.draftId) parts.push(`<button class="btn primary block" data-act="saveForm">Update</button>`);
  else parts.push(`<button class="btn primary block" data-act="saveForm">Save</button><button class="link addnext" data-act="saveNext">Save and add another</button>`);
  if (f.editingId || f.linkExpected || f.returnTo) parts.push(`<button class="btn block mt" data-act="cancelForm">Cancel</button>`);
  if (tail.length) parts.push(`<div class="form-tail">${tail.join('')}</div>`);
  parts.push(`</div>`);
  return parts.join('');
}

// ---------------- Add screen (v40): big amount, small chips, category tiles, keypad ----------------
// Own money on the + screen; money with a person uses the same screen in "person" mode.
function addMode() {
  const f = form;
  if (formLocked()) return 'legacy';
  if (f.later || f.type === 'expected') return 'bill';
  if (f.kind === 'person' && !f.viaFor) return 'legacy';
  if (f.dir !== 'move' && (f.forId || f.viaFor || f.kind === 'back')) return 'person';
  return 'simple';
}
const ARROW = {
  in: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M5 13l7 7 7-7"/></svg>',
  out: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7"/></svg>',
  move: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 20V5M4 9l4-4 4 4M16 4v15M12 15l4 4 4-4"/></svg>'
};
function chipSel(label, sel, icon, cls = '') {
  return `<label class="ach ${cls}">${icon ? svgIcon(icon) : ''}<span>${label}</span>${sel}</label>`;
}
function addChips(f, mode) {
  const T = TYPES[f.type] || TYPES.expense, has = k => T.f.includes(k);
  const ab = accountBalances(), out = [dateChip(f)];
  const aOpt = (val, sel) => S.accounts.map(a => `<option value="${val(a)}" ${sel === val(a) ? 'selected' : ''}>${esc(a.name)}${priv() ? '' : ` (${money(ab[a.id] || 0)})`}</option>`).join('');
  if (has('paidFrom')) {
    const k = f.paidFrom || '', pp = k.startsWith('p:') ? person(k.slice(2)) : null;
    const label = k === 'old' ? 'Before Hisaab' : k === 'topup' ? (priv() && f.editingId ? 'Paid from' : 'Top-up') : pp ? 'Paid by ' + esc(pp.name) : acc(k.slice(2))?.name ? (f.topPart ? (priv() && f.editingId ? 'Paid from' : esc(acc(k.slice(2)).name) + ' + Top-up') : esc(acc(k.slice(2)).name)) : 'Paid from';
    // People holding my money (given to spend for me) can pay from it; "someone else paid for me" lives in People
    const pb = personBalances(), holders = new Set(live().filter(e => e.type === 'advance').map(e => e.personId));
    const hold = S.people.filter(p => holders.has(p.id) && (pb[p.id] || 0) > 0);
    const holdOpts = hold.map(p => `<option value="p:${p.id}" ${k === 'p:' + p.id ? 'selected' : ''}>${esc(p.name)} (holds ${money(pb[p.id])})</option>`).join('');
    const extraP = pp && !hold.some(p => p.id === pp.id) ? `<option value="${k}" selected>Paid by ${esc(pp.name)}</option>` : '';
    void holdOpts; void extraP;
    out.push(`<button type="button" class="ach ${k ? '' : 'need'}" data-act="accSheet" data-k="paidFrom" aria-label="Paid from">${svgIcon(pp ? 'users' : k.startsWith('a:') ? accIconOf(acc(k.slice(2))) : 'wallet')}<span>${label}</span></button>`);
  }
  if (has('account')) {
    const old = ['lent', 'borrowed', 'advance', 'received', 'repaid'].includes(f.type);
    const label = f.accountId === '__old' ? 'Before Hisaab' : acc(f.accountId) ? esc(acc(f.accountId).name) : f.type === 'transfer' ? 'From' : 'Account';
    void old;
    out.push(`<button type="button" class="ach ${f.accountId ? '' : 'need'}" data-act="accSheet" data-k="accountId" aria-label="Account">${svgIcon(acc(f.accountId) ? accIconOf(acc(f.accountId)) : 'wallet')}<span>${(f.dir === 'move' ? 'From ' : '') + label}</span></button>`);
  }
  if (has('toAccount')) out.push(chipSel('To ' + (f.toAccountId === '__away' ? 'put away' : acc(f.toAccountId) ? esc(acc(f.toAccountId).name) : '…'), `<select data-f="toAccountId" aria-label="To account"><option value="">Choose</option>${aOpt(a => a.id, f.toAccountId)}${!priv() || f.toAccountId === '__away' ? `<option value="__away" ${f.toAccountId === '__away' ? 'selected' : ''}>Put away (outside Hisaab)</option>` : ''}</select>`, 'swap', f.toAccountId ? '' : 'need'));
  if (mode === 'person' && (has('cat'))) {
    const cats = S.categories.filter(c => c.kind === 'out' && (!c.bill || c.id === f.categoryId));
    out.push(chipSel(f.categoryId ? esc(catName(f.categoryId)) : 'Category', `<select data-f="categoryId" aria-label="Category"><option value="">None</option>${cats.map(c => `<option value="${c.id}" ${f.categoryId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`, f.categoryId ? catIcon(catName(f.categoryId)) : 'tag'));
  }
  if (has('book') && S.books.length) out.push(chipSel(f.bookId && book(f.bookId) ? esc(book(f.bookId).name) : 'Area', `<select data-f="bookId" aria-label="Area"><option value="">No area</option>${S.books.map(b => `<option value="${b.id}" ${f.bookId === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select>`, 'grid', f.bookId ? '' : 'dim'));
  const openWorks = S.works.filter(w => !w.closed || w.id === f.workId);
  if (has('work')) out.push(chipSel(work(f.workId) ? esc(work(f.workId).name) : 'Project', `<select data-f="workId" aria-label="Project"><option value="">No project</option>${openWorks.map(w => `<option value="${w.id}" ${f.workId === w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}<option value="__new">+ New project…</option></select>`, 'folder', f.workId ? '' : 'dim'));
  const ca = f.type === 'expense' && !f.linkExpected && mode === 'simple' ? claimArea(f.bookId) : null;
  if (ca) out.push(`<button type="button" class="ach ${f.claimOff ? 'dim' : 'claim'}" data-act="toggleClaim" aria-pressed="${!f.claimOff}">${svgIcon('back')}<span>${f.claimOff ? 'My own money · no claim' : 'Claim from ' + esc(person(ca.claimFrom).name)}</span></button>`);
  if (f.type === 'recoverable' && mode === 'person') out.push(`<button type="button" class="ach ${f.claim ? 'claim' : 'dim'}" data-act="toggleClaimFlag" aria-pressed="${!!f.claim}">${svgIcon('brief')}<span>${f.claim ? 'Official claim' : 'Personal (not a claim)'}</span></button>`);
  if (f.receipt || f.receiptData) out.push(`<button type="button" class="ach" data-act="removeReceipt" aria-label="Remove receipt">${svgIcon('camera')}<span>Receipt ×</span></button>`);
  let extra = '';
  const vw = work(f.workId);
  if (((vw && vw.vehicle) || book(f.bookId)?.vehicle) && ['expense', 'recoverable'].includes(f.type)) extra += `<div class="addmini"><input data-f="litres" value="${esc(f.litres || '')}" inputmode="decimal" placeholder="Litres" aria-label="Litres"><input data-f="odo" value="${esc(f.odo || '')}" inputmode="numeric" placeholder="Odometer km" aria-label="Odometer km"></div>`;
  return `<div class="achips">${out.join('')}</div>${extra}`;
}
function noteLine(f) { return `<input class="addnote" data-f="note" value="${esc(f.note)}" placeholder="${f.type === 'expected' ? 'Name: e.g. LESCO electricity' : 'Note: what was it for?'}" maxlength="200" aria-label="${f.type === 'expected' ? 'Bill name' : 'Note'}" autocomplete="off"><div id="nsug" class="nsug" hidden></div>`; }
function dateChip(f) {
  const t0 = today(), dl = f.date === t0 ? 'Today' : f.date === addDays(t0, -1) ? 'Yesterday' : fmtShort(f.date);
  return `<label class="ach ${f.date === t0 ? '' : 'on'}">${svgIcon('cal')}<span>${dl}</span><input type="date" data-f="date" value="${esc(f.date)}" aria-label="Date"></label>`;
}
function keypadHtml(mode, f) {
  const k = (v, cls = '', label = v, aria = '') => `<button type="button" class="kp ${cls}" data-act="kp" data-k="${v}" ${aria ? `aria-label="${aria}"` : ''}>${label}</button>`;
  const side = mode === 'person'
    ? `<button type="button" class="kp side" data-act="toMe" aria-label="Back to my own spending">${svgIcon('wallet')}<small>Mine</small></button>`
    : f.dir === 'move' || f.editingId || f.type === 'expected' ? `<button type="button" class="kp side" data-act="kp" data-k="C" aria-label="Clear amount"><small style="font-size:13px">Clear</small></button>`
      : `<button type="button" class="kp side" data-act="toPersonPick" aria-label="Money with a person">${svgIcon('users')}<small>Person</small></button>`;
  return `<div class="keypad2">
    ${k('1')}${k('2')}${k('3')}${k('⌫', 'op', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 5H9l-6 7 6 7h12zM18 9l-6 6M12 9l6 6"/></svg>', 'Delete (hold to clear)')}
    ${k('4')}${k('5')}${k('6')}${k('+', 'op plus', '+', 'Plus')}
    ${k('7')}${k('8')}${k('9')}${k('000', 'op', '000', 'Three zeros')}
    ${k('.', '', '.')}${k('0')}${side}<button type="button" class="kp ok" data-act="saveForm" aria-label="${f.editingId && !f.draftId ? 'Update' : 'Save'}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button>
  </div>`;
}
function addTop(mode, f) {
  const lock = formLocked();
  let sw;
  if (mode === 'person') {
    sw = [['out', 'I gave'], ['in', 'I received']].map(([v, l]) => `<button type="button" class="dsw ${v} ${f.dir === v ? 'on' : ''}" data-act="pDir" data-v="${v}" ${lock ? 'disabled' : ''} aria-label="${l}">${ARROW[v]}${f.dir === v ? `<span>${l}</span>` : ''}</button>`).join('');
  } else {
    sw = [['in', 'Income'], ['out', 'Expense'], ['move', 'Transfer']].map(([v, l]) => `<button type="button" class="dsw ${v} ${f.dir === v ? 'on' : ''}" data-act="setDir" data-v="${v}" ${f.editingId && f.dir !== v && (f.type === 'transfer' || v === 'move') ? 'disabled' : ''} aria-label="${l}">${ARROW[v]}${f.dir === v ? `<span>${l}</span>` : ''}</button>`).join('');
  }
  return `<div class="addtop"><button type="button" class="icon-btn" data-act="cancelForm" aria-label="Close">✕</button>
    <div class="dirsw">${sw}</div>
    <div class="addtop-r"><button type="button" class="icon-btn" data-act="addMoreSheet" aria-label="More options">⋯</button></div></div>`;
}
function amountBlock(f) {
  return `<div class="abig"><span class="cur">${esc(S.settings.currency || 'Rs')}</span><input id="amt" data-f="amount" inputmode="none" autocomplete="off" placeholder="0" value="${esc(f.amount)}" aria-label="Amount"></div>
    <div class="amount-preview" id="amtPreview"></div>`;
}
function billBanner(f) {
  const x = S.entries.find(e => e.id === f.linkExpected); if (!x) return '';
  return `<div class="paybill"><div class="pb-top">${svgIcon(catIcon(x.note || cat(x.categoryId)?.name))}<span>Paying <b>${esc(entryTitle(x))}</b>${x.estimated ? '' : ''}</span><button type="button" class="link small" data-act="unlinkBill">Not this bill</button></div>
    ${x.ref ? `<div class="refline">Ref <b>${esc(x.ref)}</b> <button type="button" class="btn sm" data-act="copyRef" data-v="${esc(x.ref)}">Copy</button></div>` : ''}
    <div class="addmini"><input data-f="txId" value="${esc(f.txId || '')}" placeholder="Transaction ID (optional)" autocomplete="off" aria-label="Transaction ID">${billUnitsOk(x) ? `<input data-f="units" value="${esc(f.units || '')}" inputmode="numeric" placeholder="Units" aria-label="Units used">` : ''}</div></div>`;
}
function catTiles(f) {
  const kind = f.dir === 'in' ? 'in' : 'out';
  // Rank by use: first within the chosen project or area, then overall
  const use = {}, loc = {}, scope = f.workId ? (e => e.workId === f.workId) : (f.bookId && f.bookTouched) || (f.bookId && !f.categoryId) ? (e => e.bookId === f.bookId) : null;
  live().forEach(e => { if (!e.categoryId) return; use[e.categoryId] = (use[e.categoryId] || 0) + 1; if (scope && scope(e)) loc[e.categoryId] = (loc[e.categoryId] || 0) + 1; });
  const cats = S.categories.filter(c => c.kind === kind && (!c.bill || c.id === f.categoryId)).map((c, i) => ({ c, i })).sort((a, b) => (loc[b.c.id] || 0) - (loc[a.c.id] || 0) || (use[b.c.id] || 0) - (use[a.c.id] || 0) || a.i - b.i).map(x => x.c);
  const bills = kind === 'out' && f.type === 'expense' && !f.linkExpected && !f.editingId
    ? live().filter(e => e.type === 'expected' && e.direction === 'out' && !expectedInfo(e).closed && e.date <= addDays(today(), 3) && !(f.bookId && e.bookId && e.bookId !== f.bookId) && !live().some(p => p.type === 'expense' && !p.linkExpected && billMatch(p) === e)).sort((a, b) => (a.date < b.date ? -1 : 1)).slice(0, 2) : [];
  if (bills.length > 1) bills.splice(1);
  const all = ui.allCats, slots = 7;
  let shown = all ? cats : cats.slice(0, slots);
  if (!all && f.categoryId && !shown.some(c => c.id === f.categoryId)) { const s = cats.find(c => c.id === f.categoryId); if (s) shown = [...shown.slice(0, slots - 1), s]; }
  const tile = c => `<button type="button" class="ctile ${f.categoryId === c.id ? 'on' : ''}" data-act="pickCat" data-id="${c.id}" style="--cc:${c.color || 'var(--muted)'}">${svgIcon(catIconOf(c))}<span>${esc(c.name)}</span></button>`;
  const due = bills.map(e => `<button type="button" class="dueline" data-act="useBill" data-id="${e.id}">${svgIcon('cal')}<span class="grow">Paying <b>${esc(entryTitle(e))}</b>? <small>${e.date < today() ? 'overdue' : 'due ' + fmtShort(e.date)}</small></span><b class="go">Yes</b></button>`).join('');
  return `${due}<div class="ctiles">${shown.map(tile).join('')}${kind === 'in' && f.type !== 'expected' && !f.linkExpected ? `<button type="button" class="ctile ${f.topup ? 'on' : ''}" data-act="pickTopup">${svgIcon('plus')}<span>Top-up</span></button>` : ''}${all
    ? `<button type="button" class="ctile ghost" data-act="editSimple" data-kind="${kind === 'in' ? 'catin' : 'catout'}" data-fromform="1">${svgIcon('plus')}<span>New</span></button><button type="button" class="ctile ghost" data-act="allCats">${svgIcon('back')}<span>Less</span></button>`
    : cats.length > shown.length ? `<button type="button" class="ctile ghost" data-act="allCats">${svgIcon('grid')}<span>More</span></button>` : ''}</div>`;
}
function whatTiles(f) {
  if (f.lockWhat) return `<div class="type-hint">${esc(typeLabel(f.forcedType || f.type))}. To change what kind of money this was, delete it and add it again.</div>`;
  const lock = formLocked(), p = person(f.forId), isIn = f.dir === 'in';
  if (!p) return `<div class="field"><div class="chips kinds">${forPeople('').map(x => `<button type="button" class="chip" data-act="setFor" data-id="${x.id}">${esc(x.name)}</button>`).join('')}<button type="button" class="chip ghost" data-act="forOther">Other…</button></div></div>`;
  const b = personBalances()[p.id] || 0, nm = esc(p.name), its = isIn ? openItemsOf(p.id) : [];
  const opts = isIn ? [
    ...(its.length ? [['items', 'Paying back items', `${esc(entryTitle(its[0]))}${its.length > 1 ? ' +' + (its.length - 1) : ''} · ${pm(its.reduce((a, e) => a + recInfo(e).remaining, 0))}`]] : []),
    holdsForMe(p.id) ? ['paid', 'Returning unused money', `holds ${pm(b)} of yours`] : ['paid', 'Paying me back', b > 0 ? `owes you ${pm(b)}` : 'money they owed you'],
    ['lentme', 'Lending me', 'you will return it'],
    ['paidforme', 'Paid for me', 'a bill or item; you will owe them']]
    : [['gone', 'Not coming back', 'gift, treat, a fee for them'], ['back', 'Coming back', 'a loan, or office will repay'], ['spend', 'To spend for me', 'they buy things, return change'], ...(b < 0 ? [['repay', 'Paying back what I owe', `you owe ${pm(-b)}`]] : [])];
  return `<div class="wtiles">${opts.map(([k, t, sub]) => `<button type="button" class="wtile ${f.what === k ? 'on' : ''}" data-act="setWhat" data-v="${k}" ${lock ? 'disabled' : ''}><b>${t}</b><span>${sub}</span></button>`).join('')}</div>
    ${isIn && holdsForMe(p.id) && !f.editingId ? `<button type="button" class="link small spentby" data-act="quickType" data-type="spentBy" data-p="${p.id}">They spent some of it for me ›</button>` : ''}`;
}
function billView(f) {
  const isOut = f.direction !== 'in', dv = isOut ? 'out' : 'in';
  const sw = [['in', 'Coming in'], ['out', 'Bill to pay']].map(([v, l]) => `<button type="button" class="dsw ${v} ${dv === v ? 'on' : ''}" data-act="billDir" data-v="${v}" ${f.editingId ? 'disabled' : ''} aria-label="${l}">${ARROW[v]}${dv === v ? `<span>${l}</span>` : ''}</button>`).join('');
  const t0 = today(), dl = f.date === t0 ? 'today' : fmtShort(f.date);
  const chips = [`<label class="ach on">${svgIcon('cal')}<span>Due ${dl}</span><input type="date" data-f="date" value="${esc(f.date)}" aria-label="Due date"></label>`,
    chipSel(esc((REPEAT_OPT.find(o => o[0] === (f.repeat || '')) || REPEAT_OPT[0])[1]), `<select data-f="repeat" aria-label="Repeats">${REPEAT_OPT.map(([v, l]) => `<option value="${v}" ${(f.repeat || '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`, 'swap'),
    `<button type="button" class="ach ${f.accountId ? '' : 'dim'}" data-act="accSheet" data-k="accountId">${svgIcon(acc(f.accountId) ? accIconOf(acc(f.accountId)) : 'wallet')}<span>${acc(f.accountId) ? (isOut ? 'Pay from ' : 'Into ') + esc(acc(f.accountId).name) : isOut ? 'Pay from' : 'Into'}</span></button>`];
  if (S.books.length) chips.push(chipSel(book(f.bookId) ? esc(bookName(f.bookId)) : 'Area', `<select data-f="bookId" aria-label="Area"><option value="">No area</option>${S.books.map(b => `<option value="${b.id}" ${f.bookId === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select>`, 'grid', f.bookId ? '' : 'dim'));
  if (!isOut && S.people.length) chips.push(chipSel(person(f.personId) ? 'From ' + esc(person(f.personId).name) : 'From whom', `<select data-f="personId" aria-label="From"><option value="">Nobody in particular</option>${S.people.map(x => `<option value="${x.id}" ${f.personId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`, 'users', f.personId ? '' : 'dim'));
  if (isOut && !f.editingId) chips.push(`<button type="button" class="ach ${f.remind ? 'claim' : 'dim'}" data-act="billRemind" aria-pressed="${!!f.remind}">${svgIcon('cal')}<span>${f.remind ? 'Remind me 2 days before' : 'No reminder'}</span></button>`);
  const kind = isOut ? 'out' : 'in', use = {};
  live().forEach(e => { if (e.categoryId) use[e.categoryId] = (use[e.categoryId] || 0) + 1; });
  const cats = S.categories.filter(c => c.kind === kind).map((c, i) => ({ c, i })).sort((a, b) => (isOut ? (b.c.bill ? 1 : 0) - (a.c.bill ? 1 : 0) : 0) || (use[b.c.id] || 0) - (use[a.c.id] || 0) || a.i - b.i).map(x => x.c);
  let shown = ui.allCats ? cats : cats.slice(0, 7);
  if (!ui.allCats && f.categoryId && !shown.some(c => c.id === f.categoryId)) { const x = cat(f.categoryId); if (x) shown = [...shown.slice(0, 6), x]; }
  const tiles = `<div class="ctiles">${shown.map(c => `<button type="button" class="ctile ${f.categoryId === c.id ? 'on' : ''}" data-act="pickCat" data-id="${c.id}" style="--cc:${c.color || 'var(--muted)'}">${svgIcon(catIconOf(c))}<span>${esc(c.name)}</span></button>`).join('')}${cats.length > 7 ? `<button type="button" class="ctile ghost" data-act="allCats">${svgIcon(ui.allCats ? 'back' : 'grid')}<span>${ui.allCats ? 'Less' : 'More'}</span></button>` : ''}</div>`;
  return `<div class="addv bill" data-dir="${dv}"><div class="addtop"><button type="button" class="icon-btn" data-act="cancelForm" aria-label="Close">✕</button><div class="dirsw">${sw}</div><div class="addtop-r"></div></div>
    ${amountBlock(f)}${isOut && !f.amount ? '<p class="muted small" style="text-align:center;margin:-4px 0 8px">Changes every month? Leave it empty.</p>' : ''}${noteLine(f)}<div class="achips">${chips.join('')}</div>${tiles}${keypadHtml('bill', f)}</div>`;
}
VIEWS.add = () => {
  const mode = addMode();
  if (mode === 'legacy') return addLegacy();
  if (mode === 'bill') return billView(form);
  const f = form, parts = [`<div class="addv ${mode}" data-dir="${f.dir}">`, addTop(mode, f)];
  if (mode === 'person') {
    const p = person(f.forId), b = p ? personBalances()[p.id] || 0 : 0;
    parts.push(p ? `<div class="pline">${personAvatar(p)}<div class="grow"><b>${esc(p.name)}</b><span>${priv() ? esc(p.role || '') : b > 0 ? 'owes you ' + money(b) : b < 0 ? 'you owe ' + money(-b) : 'all settled'}</span></div>${f.editingId ? '' : `<button type="button" class="link small" data-act="forOther">Change</button>`}</div>`
      : `<div class="pline"><div class="grow"><b>${f.dir === 'in' ? 'From whom?' : 'For whom?'}</b></div></div>`);
  }
  parts.push(amountBlock(f), noteLine(f));
  if (f.sms) parts.push(smsBanner(f));
  if (f.linkExpected && f.type === 'expense') parts.push(billBanner(f));
  else if (f.txId && !f.sms) parts.push(`<div class="addmini"><input data-f="txId" value="${esc(f.txId)}" placeholder="Transaction ID" aria-label="Transaction ID"></div>`);
  parts.push(`<div id="lasth">${lastHint(f, mode)}</div>`, addChips(f, mode));
  if (mode === 'person') parts.push(whatTiles(f));
  else if (f.dir !== 'move') parts.push(catTiles(f));
  if (f.dir === 'in' && f.what === 'items' && mode === 'person') parts.push(`<div class="type-hint">After saving you choose which items this covers.</div>`);
  parts.push(keypadHtml(mode, f), '</div>');
  return parts.join('');
};
function addMoreSheet() {
  const f = form, mode = addMode(), isNew = !f.editingId;
  const b = (act, icon, label, extra = '') => `<button class="opt" data-act="${act}" ${extra}>${svgIcon(icon)}<span>${label}</span></button>`;
  openSheet(`${sheetHead('More')}<div class="optlist moreopts">
    ${(f.receipt || f.receiptData) ? b('removeReceipt', 'camera', 'Remove receipt photo') : b('pickReceipt', 'camera', 'Attach receipt photo')}
    ${isNew && mode === 'simple' ? b('snap', 'camera', 'Snap receipt now, fill details later') : ''}
    ${isNew && mode === 'simple' && f.dir !== 'move' ? b('pasteSms', 'receipt', 'Paste bank SMS') : ''}
    ${isNew && mode === 'simple' && f.dir !== 'move' && !f.linkExpected ? b('setLater', 'cal', f.dir === 'out' ? 'Not paid yet (due later)' : 'Not received yet (expected later)') : ''}
    ${mode === 'person' && has2(f, 'due') ? `<label class="opt dueopt">${svgIcon('cal')}<span>${f.type === 'received' ? 'Rest promised by' : 'Return by'}</span><input type="date" data-f="dueDate" value="${esc(f.dueDate || '')}"></label>` : ''}
    ${f.type === 'expense' ? b('regularToggle', 'swap', f.regular ? 'Regular payment ✓ (tap to undo)' : 'Mark as a regular payment (monthly support, groceries…)') : ''}
    ${isNew ? b('saveNext', 'plus', 'Save and add another') : ''}
  </div>`);
}
function has2(f, k) { return (TYPES[f.type] || TYPES.expense).f.includes(k); }
function kpPress(k) {
  const inp = $('#amt'); if (!inp) return;
  let v = String(form.amount || '');
  if (form.pre) { if (/^[\d.]/.test(k)) v = ''; form.pre = false; }
  if (k === '⌫') v = v.slice(0, -1);
  else if (k === 'C') v = '';
  else if (k === '+' || k === '-') { if (!v) return; v = /[+\-]$/.test(v) ? v.slice(0, -1) + k : v + k; }
  else if (k === '000') { const last = v.split(/[+\-]/).pop(); if (!last || last === '0' || last.includes('.') || last.length + 3 > 9) return; v += '000'; }
  else if (k === '.') { const last = v.split(/[+\-]/).pop(); if (last.includes('.')) return; v += last ? '.' : '0.'; }
  else { const last = v.split(/[+\-]/).pop(); if (last === '0') v = v.slice(0, -1); if (last.replace('.', '').length >= 10) return; v += k; }
  form.amount = v; inp.value = v; updateAmtPreview(); fitAmount();
}
function fitAmount() { const inp = $('#amt'); if (!inp) return; const n = String(inp.value || '0').length; inp.style.fontSize = n > 12 ? '30px' : n > 9 ? '38px' : n > 7 ? '46px' : ''; }

const imgCache = {};
async function loadImg(id) {
  if (!id) return '';
  if (imgCache[id]) return imgCache[id];
  const v = await DB.get('img', id);
  if (v) imgCache[id] = v;
  return v || '';
}
function afterAddRender() {
  updateAmtPreview();
  if (form.receipt && !form.receiptData && !imgCache[form.receipt]) loadImg(form.receipt).then(src => { const im = $('#rcptImg'); if (im) im.src = src; });
}
function updateAmtPreview() {
  const el = $('#amtPreview'); if (!el) return;
  const raw = String(form.amount || '');
  if (!raw.trim()) { el.textContent = ''; return; }
  const v = evalAmount(raw);
  if (isNaN(v)) { el.innerHTML = '<span class="danger">Not a valid amount</span>'; return; }
  el.textContent = /[+\-*/x×]/.test(raw.replace(/^-/, '')) ? '= ' + money(v) : $('.abig') ? '' : money(v);
}

function formToEntry() {
  const f = form, T = TYPES[f.type], has = k => T.f.includes(k);
  const noAmt = f.type === 'expected' && f.direction === 'out' && !String(f.amount || '').trim();
  const amount = noAmt ? 1 : evalAmount(f.amount);
  if (!(amount > 0)) { toast('Enter a valid amount'); return null; }
  if (!f.date) { toast('Select a date'); return null; }
  const e = { type: f.type, amount, date: f.date, note: (f.note || '').trim() };
  if (noAmt) e.estimated = true;
  if (has('paidFrom')) {
    if (!f.paidFrom || f.paidFrom === 'ask') { toast(f.paidFrom === 'ask' ? 'Select who paid' : 'Select where the money came from'); return null; }
    const [k, id] = f.paidFrom.split(':');
    if (f.paidFrom === 'old') { if (f.type !== 'recoverable') { toast('Select where the money came from'); return null; } e.oldEntry = true; }
    else if (f.paidFrom === 'topup') e.topup = true;
    else if (k === 'a') { e.accountId = id; const tp = evalAmount(f.topPart || ''); if (tp > 0) { if (tp >= amount) { toast('The Top-up part must be less than the total'); return null; } e.topPart = r2(tp); } } else e.viaPersonId = id;
  }
  if (has('account')) {
    if (!f.accountId) { toast('Select an account'); return null; }
    if (f.accountId === '__old') { if (!['lent', 'borrowed', 'advance', 'received', 'repaid'].includes(f.type)) { toast('Select an account'); return null; } e.oldEntry = true; }
    else e.accountId = f.accountId;
  }
  if (has('toAccount') && f.type !== 'putaway') {
    if (!f.toAccountId) { toast('Select the destination account'); return null; }
    if (f.toAccountId === f.accountId) { toast('Choose two different accounts'); return null; }
    e.toAccountId = f.toAccountId;
  }
  if (has('book')) e.bookId = f.bookId || '';
  if (has('cat') || has('catIn') || has('catAny')) e.categoryId = f.categoryId || '';
  if (has('work')) e.workId = f.workId || '';
  if (f.type === 'expense' && f.recoverFrom && person(f.recoverFrom)) e.spentOn = f.recoverFrom;
  if (has('recoverFrom')) {
    e.personId = f.recoverFrom || '';
    if (e.personId && e.personId === e.viaPersonId) { toast('Paid-by and recover-from cannot be the same person'); return null; }
  }
  if (has('person*')) { if (!f.personId) { toast('Select a person'); return null; } e.personId = f.personId; }
  if (has('personOpt')) e.personId = f.personId || '';
  if (has('due')) e.dueDate = f.dueDate || '';
  if (e.type === 'expected') e.direction = f.direction === 'out' ? 'out' : 'in';
  if (e.type === 'expected' && e.direction === 'out') {
    if (f.accountId && acc(f.accountId)) e.accountId = f.accountId;
    if (!e.note) e.note = cat(e.categoryId)?.name || 'Bill';
  }
  if (has('repeat')) e.repeat = REPEAT_M[f.repeat] ? f.repeat : '';
  if (f.linkExpected) e.linkExpected = f.linkExpected;
  if (e.type === 'expected' && e.direction === 'out' && (f.billRef || '').trim()) e.ref = f.billRef.trim();
  if ((f.txId || '').trim() && e.type !== 'expected') e.txId = f.txId.trim();
  if (f.linkExpected && Number(f.units) > 0) e.units = Number(f.units);
  if ((work(f.workId)?.vehicle || book(f.bookId)?.vehicle) && ['expense', 'recoverable'].includes(e.type)) { if (Number(f.litres) > 0) e.litres = Math.round(Number(f.litres) * 100) / 100; if (Number(f.odo) > 0) e.odo = Math.round(Number(f.odo)); }
  if (e.type === 'lent' || e.type === 'received') {
    const old = f.editingId ? S.entries.find(x => x.id === f.editingId) : null;
    const grp = e.type === 'lent' ? ['lent', 'advance', 'repaid'] : ['received', 'borrowed'];
    if (f.viaFor && f.forcedType) e.type = f.forcedType;
    else if (old && !old.draft && grp.includes(old.type) && old.personId === e.personId) e.type = old.type;
    else {
      const bal = personBalances()[e.personId] || 0, p = person(e.personId);
      e.type = e.type === 'lent' ? (bal < 0 ? 'repaid' : (p && p.kind === 'staff') ? 'advance' : 'lent') : (bal > 0 ? 'received' : 'borrowed');
    }
    if (e.type === 'advance' || e.type === 'repaid') delete e.dueDate;
  }
  if (e.type === 'expense' && !e.categoryId && !f.linkExpected && !f.draftId) { toast('Pick a category'); $('.ctiles')?.scrollIntoView({ block: 'center' }); return null; }
  if (e.oldEntry && !f.editingId) { const fd = firstAccDate(); if (fd && e.date >= fd) { toast(`"Before Hisaab" is only for money paid before ${fmtShort(fd)}. Choose the account.`); return null; } }
  if (e.type === 'recoverable' && f.claim) e.claim = true;
  if (e.type === 'expense' && f.regular) e.regular = true;
  if (e.type === 'expense' && claimOn(f)) { const b = claimArea(f.bookId); e.type = 'recoverable'; e.personId = b.claimFrom; e.claim = true; delete e.spentOn; }
  if (e.claim && !e.categoryId) { toast('Pick a category for the claim'); return null; }
  return e;
}

const DIFF_KEYS = ['topup', 'topPart', 'litres', 'odo', 'txId', 'units', 'ref', 'type', 'amount', 'date', 'oldEntry', 'accountId', 'toAccountId', 'viaPersonId', 'bookId', 'categoryId', 'workId', 'personId', 'dueDate', 'direction', 'repeat', 'note', 'receipt'];
function diffEntry(a, b) {
  const ch = {};
  for (const k of DIFF_KEYS) { const x = a[k] ?? '', y = b[k] ?? ''; if (x !== y) ch[k] = [x, y]; }
  return ch;
}

async function persistReceipt(oldId) {
  if (form.receiptData) {
    const id = 'img_' + uid();
    await DB.put('img', id, form.receiptData);
    imgCache[id] = form.receiptData;
    if (oldId) await DB.del('img', oldId);
    return id;
  }
  if (!form.receipt && oldId) { await DB.del('img', oldId); return ''; }
  return form.receipt || '';
}

async function saveForm(again = false) {
  if (!form.editingId && form.viaFor && form.dir === 'in' && form.what === 'items') {
    const amt = evalAmount(form.amount); if (!(amt > 0)) { toast('Enter a valid amount'); return; }
    openRecovery(openItemsOf(form.forId).map(e => e.id), { amount: amt, accountId: form.accountId, date: form.date, note: form.note, after: true, returnTo: form.returnTo });
    return;
  }
  const snap = form.editingId ? null : JSON.stringify(S);
  const e = formToEntry();
  if (!e) return;
  const f = form;
  if (!f.editingId) {
    if (e.type !== 'expected' && e.date > today() && !(await confirmBox('Date is in the future', `${fmtDate(e.date)} hasn't come yet. Save with this date?`, 'Save anyway'))) return;
    const bx = billMatch(e);
    if (bx && await confirmBox(`Is this the ${entryTitle(bx)} bill?`, `${esc(entryTitle(bx))} (${bx.estimated ? '' : money(expectedInfo(bx).rem || bx.amount) + ', '}due ${fmtShort(bx.date)}) is still open. Link this payment to it?`, 'Yes, link it')) { e.linkExpected = bx.id; f.linkExpected = bx.id; }
    if (e.type === 'received' && f.viaFor && f.what === 'paid' && !holdsForMe(e.personId)) {
      const b = personBalances()[e.personId] || 0, extra = r2(e.amount - Math.max(0, b));
      if (extra > 0) {
        const nm = person(e.personId)?.name || 'They';
        const old = await confirmBox('Money lent before Hisaab?', `${esc(nm)} owes you ${pm(Math.max(0, b))} in Hisaab. Was the other ${money(extra)} lent before you started using the app?`, 'Yes, lent before', false, 'No, they are lending me');
        if (old) S.entries.push({ id: uid(), createdAt: new Date().toISOString(), history: [], type: 'lent', amount: extra, date: addDays(firstAccDate() || e.date, -1), note: 'Lent before Hisaab', personId: e.personId, oldEntry: true });
      }
    }
  }
  const nowIso = new Date().toISOString();
  let savedId;

  if (f.editingId) {
    const idx = S.entries.findIndex(x => x.id === f.editingId);
    if (idx < 0) { toast('Entry no longer exists'); return; }
    const old = S.entries[idx];
    if (old.type === 'recoverable') {
      const ri = recInfo(old), used = r2(ri.recovered + ri.writtenOff);
      if (used > 0 && e.type !== 'recoverable') { toast('Remove its recoveries / write-off first'); return; }
      if (e.amount < used) { toast(`Amount can't be below ${money(used)} already recovered/written off`); return; }
    }
    e.receipt = TYPES[e.type].f.includes('receipt') ? await persistReceipt(old.receipt) : (old.receipt ? (await DB.del('img', old.receipt), '') : '');
    const changes = diffEntry(old, e);
    const upd = { id: old.id, createdAt: old.createdAt || nowIso, history: old.history || [], ...e };
    if (e.type === 'recoverable' && old.writtenOff) upd.writtenOff = old.writtenOff;
    if (old.cycle !== undefined && e.type === 'income') upd.cycle = old.cycle;
    if (e.type === 'expected') { upd.closed = old.closed || false; upd.spawned = old.spawned || false; if (old.direction === 'out' || e.direction === 'out') { upd.seriesId = billSid(old); if (e.estimated) { upd.amount = old.amount; upd.estimated = true; } } }
    if (old.draft) { upd.createdAt = nowIso; }
    else if (Object.keys(changes).length) upd.history = [...upd.history, { at: nowIso, changes }];
    S.entries[idx] = upd;
    savedId = upd.id;
  } else {
    const dup = live().find(x => x.type === e.type && x.amount === e.amount && x.date === e.date && (x.accountId || '') === (e.accountId || '') && (x.personId || '') === (e.personId || '') && (x.viaPersonId || '') === (e.viaPersonId || ''));
    if (dup && !(await confirmBox('Possible duplicate', `An entry of ${money(e.amount)} on ${fmtDate(e.date)} already exists ("${esc(entryTitle(dup))}"). Save anyway?`, 'Save anyway'))) return;
    e.receipt = TYPES[e.type].f.includes('receipt') ? await persistReceipt('') : '';
    e.id = uid(); e.createdAt = nowIso; e.history = [];
    if (e.type === 'expected' && e.direction === 'out') e.seriesId = e.id;
    S.entries.push(e);
    savedId = e.id;
  }

  if (f.sms && f.sms.digits && e.accountId && acc(e.accountId)) { S.settings.acctDigits = { ...(S.settings.acctDigits || {}), [f.sms.digits]: e.accountId }; }
  if (e.linkExpected) afterExpectedPayment(e.linkExpected);
  if (e.dueDate && e.personId && person(e.personId)) person(e.personId).dueDate = e.dueDate;
  if (e.categoryId && e.bookId) { S.settings.areaByCat = S.settings.areaByCat || {}; S.settings.areaByCat[e.categoryId] = e.bookId; }
  if (e.type === 'expense' && e.note) { const rk = S.settings.regularKeys = S.settings.regularKeys || {}; if (e.regular) rk[regKey(e)] = true; else if (f.editingId && rk[regKey(e)] && !f.regular) delete rk[regKey(e)]; }
  const remindBill = !f.editingId && f.remind && e.type === 'expected' && e.direction === 'out' ? e : null;


  S.settings.last = { ...S.settings.last, paidFrom: (f.paidFrom && f.paidFrom !== 'old' && f.paidFrom !== 'topup') ? f.paidFrom : S.settings.last.paidFrom, accountId: (f.accountId && f.accountId !== '__old') ? f.accountId : S.settings.last.accountId, bookId: f.bookId || S.settings.last.bookId };

  await save();
  if (!f.editingId) { if (e.type === 'income') await askCycle(e); if (f.listId) await listBought(f.listId, e); }
  const ret = f.returnTo;
  const wasEdit = !!f.editingId && !f.draftId;
  if (again && !wasEdit) {
    const keep = { billOnly: f.billOnly, type: f.type, direction: f.direction, dir: f.dir, kind: f.kind, later: f.later, date: f.date, paidFrom: f.paidFrom, accountId: f.accountId, bookId: f.bookId, bookTouched: f.bookTouched, personId: f.personId, workId: f.workId, recoverFrom: f.recoverFrom, forId: f.forId, what: f.what, viaFor: f.viaFor, forcedType: f.forcedType, forOpen: f.forOpen };
    resetForm(keep);
    tab = 'add'; stack = []; cur = { v: 'add', p: null };
    render(); window.scrollTo(0, 0);
    toast(hid(e) ? 'Saved. Add the next one' : `Saved ${entryTitle(e)} ${money(e.amount)}. Add the next one`, snap);
    setTimeout(() => $('#amt')?.focus(), 60);
    return;
  }
  resetForm();
  if (wasEdit) toast('Updated'); else toast(hid(e) || e.estimated ? 'Saved' : `Saved · ${entryTitle(e)} ${money(e.amount)}`, snap);
  if (ret) { tab = ret.tab; stack = ret.stack; cur = ret.cur; render(); }
  else if (stack.length) stepBack();
  else setTab('home');
  if (remindBill) setTimeout(() => openSheet(`${sheetHead('Add the reminder')}<p class="muted">Your phone's calendar will remind you 2 days before ${esc(entryTitle(remindBill))} is due${remindBill.repeat ? ', every time it repeats' : ''}.</p><a class="btn primary block" href="${billCalUrl(remindBill)}" target="_blank" rel="noopener" data-act="closeSheet">Open Google Calendar</a>`), 80);
}

async function cancelForm() {
  if (cur.v === 'add' && !form.editingId && evalAmount(form.amount || '') > 0 && !(await confirmBox('Discard this entry?', `${money(evalAmount(form.amount))} has not been saved.`, 'Discard', true))) return;
  const ret = form.returnTo;
  resetForm();
  if (ret) { tab = ret.tab; stack = ret.stack; cur = ret.cur; render(); } else if (stack.length) stepBack(); else setTab('home');
}

function snapshotReturn() { return { tab, stack: [...stack], cur: { ...cur } }; }

function openFormWith(over) {
  resetForm({ ...over, returnTo: over.returnTo === undefined ? snapshotReturn() : over.returnTo, fromQuick: true });
  tab = 'add'; stack = []; cur = { v: 'add', p: null };
  render();
  window.scrollTo(0, 0);
  setTimeout(() => { const a = $('#amt'); if (a && !form.amount) a.focus(); }, 60);
}

function editEntry(id) {
  const e = S.entries.find(x => x.id === id);
  if (!e) return;
  if (!TYPES[e.type]) { toast('This entry type can only be deleted, not edited'); return; }
  const over = {
    type: e.type, amount: (e.draft && !e.amount) || e.estimated ? '' : String(e.amount), date: e.date, note: e.note || '', topPart: e.topPart ? String(e.topPart) : '',
    paidFrom: e.oldEntry ? 'old' : e.topup ? 'topup' : e.viaPersonId ? 'p:' + e.viaPersonId : (e.accountId ? 'a:' + e.accountId : ''),
    accountId: e.oldEntry ? '__old' : (e.accountId || ''), toAccountId: e.toAccountId || '', bookId: e.bookId || '', categoryId: e.categoryId || '',
    workId: e.workId || '', personId: e.type === 'recoverable' ? '' : (e.personId || ''), recoverFrom: e.type === 'recoverable' ? (e.personId || '') : e.type === 'expense' ? (e.spentOn || '') : '',
    dueDate: e.dueDate || '', direction: e.direction || 'in', repeat: e.repeat || '', receipt: e.receipt || '',
    editingId: e.id, draftId: e.draft ? e.id : null, linkExpected: e.linkExpected || null, bookTouched: !!e.bookId, claim: !!e.claim, claimOff: true, regular: !!e.regular,
    ...(['lent', 'borrowed', 'received', 'repaid', 'advance'].includes(e.type) && person(e.personId) ? { forId: e.personId, viaFor: true, lockWhat: true, forcedType: e.type } : {}),
    txId: e.txId || '', units: e.units ? String(e.units) : '', billRef: e.ref || '', litres: e.litres ? String(e.litres) : '', odo: e.odo ? String(e.odo) : ''
  };
  if (!over.paidFrom) over.paidFrom = (S.settings.last.paidFrom || (S.accounts[0] ? 'a:' + S.accounts[0].id : ''));
  if (!over.accountId) over.accountId = S.settings.last.accountId || S.accounts[0]?.id || '';
  closeSheet();
  openFormWith(over);
}

// ---------------- Expected handling ----------------
function afterExpectedPayment(xid) {
  const x = S.entries.find(e => e.id === xid);
  if (!x) return;
  const xi = expectedInfo(x);
  // A repeating bill is settled by any payment (electricity/gas amounts vary month to month)
  if (!x.closed && (xi.rem <= 0 || (x.direction === 'out' && REPEAT_M[x.repeat]))) closeExpected(x);
}
const REPEAT_M = { weekly: 0.25, monthly: 1, '2m': 2, '3m': 3, '6m': 6, yearly: 12 };
const REPEAT_LBL = { weekly: 'weekly', monthly: 'monthly', '2m': 'every 2 months', '3m': 'every 3 months', '6m': 'every 6 months', yearly: 'yearly' };
const REPEAT_OPT = [['', 'Only once'], ['weekly', 'Every week'], ['monthly', 'Every month'], ['2m', 'Every 2 months'], ['3m', 'Every 3 months (quarterly)'], ['6m', 'Every 6 months'], ['yearly', 'Every year']];
function nextDue(date, rep) { return rep === 'weekly' ? addDays(date, 7) : addMonths(date, REPEAT_M[rep]); }
function closeExpected(x) {
  x.closed = true;
  if (REPEAT_M[x.repeat] && !x.spawned) {
    x.spawned = true;
    const due = nextDue(x.date, x.repeat), sid = x.direction === 'out' ? billSid(x) : '';
    if (sid) x.seriesId = sid;
    // The next amount is known only when it is the same every month. Electricity, gas and water never are.
    const lp = sid ? billCycles(sid).filter(c => c.paid > 0).at(-1) : null, varies = !!sid && (x.estimated || billUnitsOk(x) || (!!lp && lp.paid !== x.amount));
    S.entries.push({
      id: uid(), type: 'expected', amount: varies ? (lp ? lp.paid : x.amount) : x.amount, date: due, note: x.note || '', categoryId: x.categoryId || '',
      bookId: x.bookId || '', accountId: x.accountId || '', personId: x.personId || '', direction: x.direction, repeat: x.repeat, closed: false, spawned: false,
      ...(sid ? { seriesId: sid, estimated: varies } : {}), ...(x.ref ? { ref: x.ref } : {}),
      createdAt: new Date().toISOString(), history: []
    });
  }
}

// ---------------- Pending view ----------------
VIEWS.pending = () => {
  const seg = ui.pendingSeg;
  return pendingRec();
};

function pendingRec() {
  const am = allocMap(), t = today();
  let list = live().filter(e => e.type === 'recoverable');
  const all = list.map(e => ({ e, ri: recInfo(e, am) }));
  const openAll = all.filter(x => x.ri.remaining > 0);
  const totalOpen = r2(openAll.reduce((s, x) => s + x.ri.remaining, 0));
  const oldN = openAll.filter(x => daysBetween(x.e.date, t) > S.settings.alertDays).length;
  let rows = all.filter(x => ui.recFilter === 'open' ? x.ri.remaining > 0 : ui.recFilter === 'closed' ? x.ri.remaining <= 0 : true);
  if (ui.recPerson === '_none') rows = rows.filter(x => !x.e.personId);
  else if (ui.recPerson) rows = rows.filter(x => x.e.personId === ui.recPerson);
  rows.sort((a, b) => (a.e.date !== b.e.date ? (a.e.date < b.e.date ? -1 : 1) : ((a.e.createdAt || '') < (b.e.createdAt || '') ? -1 : 1)));
  for (const id of [...ui.sel]) if (!openAll.find(x => x.e.id === id)) ui.sel.delete(id);
  const selTotal = r2(openAll.filter(x => ui.sel.has(x.e.id)).reduce((s, x) => s + x.ri.remaining, 0));
  return `
  <div class="tiles">
    <div class="tile"><div class="lbl">Still to get back</div><div class="val in">${money(totalOpen)}</div><div class="sub">${openAll.length} item${openAll.length !== 1 ? 's' : ''}</div></div>
    <div class="tile"><div class="lbl">Older than ${S.settings.alertDays} days</div><div class="val ${oldN ? 'warn' : ''}">${oldN}</div><div class="sub">follow these up</div></div>
  </div>
  ${ageBarsHtml()}
  <div class="stack">
    <div class="chips" style="align-self:center">${[['open', 'Not paid yet'], ['closed', 'Paid back'], ['all', 'All']].map(([k, l]) => `<button class="chip ${ui.recFilter === k ? 'on' : ''}" data-act="recFilt" data-v="${k}">${l}</button>`).join('')}</div>
    <div class="field"><select data-ui="recPerson" aria-label="From whom"><option value="">From: anyone</option><option value="_none" ${ui.recPerson === '_none' ? 'selected' : ''}>Not assigned</option>${S.people.map(p => `<option value="${p.id}" ${ui.recPerson === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
  </div>
  <div class="card flush">${rows.length ? rows.map(({ e, ri }) => {
    const age = daysBetween(e.date, t);
    const open = ri.remaining > 0;
    return `<div class="list-item">
      ${open ? `<input type="checkbox" class="check" data-act="toggleSel" data-id="${e.id}" ${ui.sel.has(e.id) ? 'checked' : ''}>` : ''}
      <button class="li-main" style="text-align:left" data-act="openEntry" data-id="${e.id}">
        <div class="li-title">${esc(entryTitle(e))}</div>
        <div class="li-sub">${fmtShort(e.date)} · ${age}d${person(e.personId) ? ' · from ' + esc(person(e.personId).name) : ''}${work(e.workId) ? ' · ' + esc(work(e.workId).name) : ''}</div>
      </button>
      <div class="li-amt">${money(open ? ri.remaining : e.amount)}<div class="li-sub"><span class="badge ${ri.status}">${STATUS_LBL[ri.status] || ri.status}</span>${open && ri.remaining !== e.amount ? ' of ' + money(e.amount) : ''}</div></div>
    </div>`;
  }).join('') : '<div class="empty">Nothing here.</div>'}</div>
  ${incomeDueHtml()}
  ${ui.sel.size ? `<div style="height:64px"></div><div class="sticky-bar"><button class="btn primary block" data-act="recordRecovery">They paid · ${ui.sel.size} selected · ${money(selTotal)}</button></div>` : '<p class="muted small mt">When money comes back, tick the items it covers and tap "They paid".</p>'}`;
}

function pendingExp(dirOnly) {
  const t = today();
  let list = live().filter(e => e.type === 'expected' && (!dirOnly || (e.direction === 'out' ? 'out' : 'in') === dirOnly)).map(e => ({ e, xi: expectedInfo(e) }));
  const open = list.filter(x => !x.xi.closed).sort((a, b) => (a.e.date < b.e.date ? -1 : 1));
  const closed = list.filter(x => x.xi.closed).sort((a, b) => (a.e.date < b.e.date ? 1 : -1));
  const inSum = r2(open.filter(x => x.e.direction !== 'out').reduce((s, x) => s + x.xi.rem, 0));
  const outSum = r2(open.filter(x => x.e.direction === 'out').reduce((s, x) => s + x.xi.rem, 0));
  const row = ({ e, xi }) => {
    const od = !xi.closed && e.date < t;
    return `<div class="list-item">
      <button class="li-main" style="text-align:left" data-act="openEntry" data-id="${e.id}">
        <div class="li-title">${esc(entryTitle(e))}</div>
        <div class="li-sub ${od ? 'danger' : ''}">${fmtDate(e.date)}${od ? ' · overdue' : ''}${REPEAT_LBL[e.repeat] ? ' · ' + REPEAT_LBL[e.repeat] : ''}${person(e.personId) ? ' · ' + esc(person(e.personId).name) : ''}</div>
      </button>
      <div class="li-amt ${e.direction === 'out' ? 'out' : 'in'}">${e.direction === 'out' ? '-' : '+'}${money(xi.closed ? e.amount : xi.rem)}
      ${!xi.closed ? `<div><button class="btn sm" data-act="payExpected" data-id="${e.id}">${e.direction === 'out' ? 'Pay' : 'Receive'}</button></div>` : '<div class="li-sub">done</div>'}</div>
    </div>`;
  };
  return `
  <div class="tiles">
    <div class="tile"><div class="lbl">To receive</div><div class="val in">${money(inSum)}</div><div class="sub">TA, arrears, payouts</div></div>
    ${dirOnly ? `<div class="tile"><div class="lbl">Open items</div><div class="val">${open.length}</div></div>` : `<div class="tile"><div class="lbl">To pay</div><div class="val out">${money(outSum)}</div></div>`}
  </div>
  <button class="btn primary block" data-act="quickType" data-type="expected">+ Add income due</button>
  <div class="sec-title">Open</div>
  <div class="card flush">${open.length ? open.map(row).join('') : '<div class="empty">Nothing due. Add TA claims, salary arrears or online payouts you are waiting for.</div>'}</div>
  <div class="sec-title">Done <button data-act="toggleExpClosed">${ui.expShowClosed ? 'Hide' : 'Show'}</button></div>
  ${ui.expShowClosed ? `<div class="card flush">${closed.length ? closed.map(row).join('') : '<div class="empty">None.</div>'}</div>` : ''}`;
}

// ---------------- More & sub-views ----------------
let menuOpen = false;
function openMenu() {
  const d = S.settings.drive, ym = today().slice(0, 7);
  const bad = d.connected && d.needsReconnect, off = !d.connected;
  const status = d.connected
    ? `<b>${esc(d.email || 'Google Drive')}</b><span>${bad ? 'Backup paused · tap to reconnect' : d.lastBackup ? 'Backed up ' + fmtShort(d.lastBackup.slice(0, 10)) + ', ' + new Date(d.lastBackup).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : 'Backup on'}</span>`
    : `<b>Backup not set up</b><span>${S.settings.lastBackup ? 'Last file backup ' + fmtShort(S.settings.lastBackup.slice(0, 10)) : 'Your data is only on this phone'}</span>`;
  const bt = budgetRows(ym).rows.find(x => x.k === 'total');
  const ab = accountBalances(), cash = r2(ownAccounts().reduce((a, x) => a + (ab[x.id] || 0), 0));
  const here = v => (cur.v === v ? ' on' : '');
  const it = (v, icon, label, meta, act) => `<button class="dr-item${here(v)}" ${act || `data-act="go" data-v="${v}"`}>${svgIcon(icon)}<span class="dr-l">${label}</span>${meta !== '' && meta != null ? `<span class="dr-m">${meta}</span>` : ''}</button>`;
  $('#menuPanel').innerHTML = `<div class="dr-head">
      <div class="dr-brand"><img src="icon.svg?v=52" alt="" width="36" height="36"><div><b>Hisaab</b><span>Your money and people</span></div></div>
      <button class="dr-acct ${bad || off ? 'warn' : ''}" data-act="go" data-v="backup"><span class="ico av">${svgIcon('cloud')}</span><span class="dr-acct-t">${status}</span>${bad || off ? '<span class="dr-dot"></span>' : ''}</button>
    </div>
    <nav class="dr-nav" aria-label="Menu">
      <div class="dr-sec">Money</div>
      ${it('budgets', 'pie', 'Budgets', bt ? (bt.left >= 0 ? shortMoney(bt.left) + ' left' : '<span class="danger">' + shortMoney(-bt.left) + ' over</span>') : 'Set up')}
      ${it('accounts', 'wallet', 'Accounts', priv() ? 'Hidden' : shortMoney(cash))}
      ${it('entries', 'list', 'All entries', live().filter(e => !hid(e)).length, 'data-act="goEntries" data-filter=""')}
      ${it('lists', 'basket', 'Shopping lists', S.lists.length || '')}
      ${(S.trash || []).length ? it('trash', 'back', 'Recently deleted', S.trash.length) : ''}
      <div class="dr-sep"></div><div class="dr-sec">Organise</div>
      ${it('works', 'folder', 'Projects', S.works.filter(w => !w.closed).length || '')}
      ${it('books', 'grid', 'Areas', S.books.length)}
      ${it('cats', 'tag', 'Categories', S.categories.length)}
      <div class="dr-sep"></div><div class="dr-sec">App</div>
      ${it('backup', 'cloud', 'Backup & restore', bad ? '<span class="danger">Paused</span>' : d.connected ? 'On' : '<span class="warn">Off</span>')}
      ${it('security', 'shield', 'App lock', S.settings.pinHash ? 'On' : 'Off')}
      ${S.settings.pinHash ? it('lockNow', 'lock', 'Lock now', '', 'data-act="lockNow"') : ''}
      ${it('reminder', 'cal', 'Daily reminder', 'In your calendar', 'data-act="dailyReminder"')}
      ${it('prefs', 'gear', 'Preferences', '')}
      ${it('help', 'help', 'How to use', '')}
      ${it('update', 'swap', 'Check for update', APP_BUILD.replace('hisaab-', ''), 'data-act="checkUpdateNow"')}
    </nav>
    <p class="dr-foot">Data stays on this phone${DB.ok ? '' : ' (limited storage)'} · v52</p>`;
  $('#menu').hidden = false; menuOpen = true; pushHist();
  requestAnimationFrame(() => $('#menu').classList.add('open'));
}
// mode: 'pop' = phone Back (history already moved), 'item' = a menu item was tapped (its screen reuses the menu's history entry), else tap outside
function closeMenu(mode) {
  if (!menuOpen) return;
  menuOpen = false; const m = $('#menu'); m.classList.remove('open'); m.hidden = true;
  if (mode === 'item') reuseHist = true;
  else if (mode !== 'pop') dropHist();
}
VIEWS.more = () => {
  const lb = S.settings.lastBackup;
  const item = (v, t, s) => `<button class="list-item" data-act="go" data-v="${v}"><div class="li-main"><div class="li-title">${t}</div><div class="li-sub">${s}</div></div>›</button>`;
  const ab = accountBalances();
  return `<div class="mn-h">Money</div><div class="card flush">
    ${(() => { const r = budgetRows(today().slice(0, 7)).rows.find(x => x.k === 'total'); const n = budgetRows(today().slice(0, 7)).rows.length; return item('budgets', 'Budgets', !n ? 'Set a monthly limit' : r ? (r.left >= 0 ? money(r.left) + ' left this month' : money(-r.left) + ' over this month') : n + ' budget' + (n > 1 ? 's' : '')); })()}
    ${item('accounts', 'Accounts & balance check', `${S.accounts.length} accounts${priv() ? '' : ' · total ' + money(Object.values(ab).reduce((a, b) => a + b, 0))}`)}
    <button class="list-item" data-act="goEntries" data-filter=""><div class="li-main"><div class="li-title">All entries</div><div class="li-sub">${live().length} entries · search and filter</div></div>›</button>
  </div>
  <div class="mn-h">Organise</div><div class="card flush">
    ${item('works', 'Projects', `${S.works.filter(w => !w.closed).length} open · a job, site or event`)}
    ${item('templates', 'Quick templates', `${S.templates.length} saved`)}
    ${item('books', 'Areas', (S.books.map(b => b.name).join(', ') || 'None') + ' · split your spending')}
    ${item('cats', 'Categories', `${S.categories.length} categories`)}
  </div>
  <div class="mn-h">App</div><div class="card flush">
    ${item('backup', 'Backup & restore', S.settings.drive.connected ? (S.settings.drive.needsReconnect ? 'Google Drive: reconnect needed' : 'Google Drive auto backup on' + (S.settings.drive.lastBackup ? ' · ' + fmtDate(S.settings.drive.lastBackup.slice(0, 10)) : '')) : lb ? 'Last backup ' + fmtDate(lb.slice(0, 10)) : 'Never backed up')}
    ${item('security', 'App lock', S.settings.pinHash ? 'PIN is on' + (S.settings.bioId ? ' · fingerprint' : '') : 'Off')}
    ${S.settings.pinHash ? `<button class="list-item" data-act="lockNow"><div class="li-main"><div class="li-title">Lock now</div></div>${svgIcon('lock')}</button>` : ''}
    ${item('prefs', 'Preferences', `${THEME_LBL[S.settings.theme] || THEME_LBL.system} · ${(TEXT_SIZES.find(x => x[0] === Number(S.settings.textSize)) || TEXT_SIZES[1])[1]} text · ${esc(S.settings.currency || 'Rs')} · ${S.settings.numStyle === 'intl' ? 'International' : 'Lakh'}`)}
    ${item('help', 'How to use Hisaab', 'Simple steps and examples for every situation')}
  </div>
  <p class="muted small mt">Data is stored only on this device${DB.ok ? '' : ' (limited storage mode)'}. Back up regularly.</p>`;
};

VIEWS.budgets = () => {
  const { rows, frac, daysLeft, per } = budgetRows(nowPer()), cyc = cycles().length > 0;
  const row = r => `<button class="bud ${r.state}" data-act="editBudget" data-k="${r.k}" data-id="${r.id}">
    <div class="bud-top">${r.k === 'cat' ? svgIcon(catIcon(r.label)) : ''}<span class="grow">${esc(r.label)}</span><b>${money(r.spent)}</b><span class="muted small">&nbsp;of ${money(r.budget)}</span></div>
    <div class="bar"><i style="width:${Math.min(100, r.pct * 100)}%"></i>${frac > 0 && frac < 1 ? `<em style="left:${frac * 100}%"></em>` : ''}</div>
    <div class="bud-sub">${r.left >= 0 ? money(r.left) + ' left' : `<span class="danger">${money(-r.left)} over</span>`}${r.state === 'fast' ? ' · spending faster than the month' : r.state === 'near' ? ' · almost used' : ''}</div>
  </button>`;
  const total = rows.find(r => r.k === 'total'), others = rows.filter(r => r.k !== 'total');
  return `<p class="muted small" style="margin:0 2px 12px">${cyc ? 'This salary, since ' + fmtShort(per.from) : monthLabel(per.from.slice(0, 7))} · about ${daysLeft} day${daysLeft !== 1 ? 's' : ''} left. The line on each bar shows how far through the month you are.</p>
  ${total ? row(total) + (total.left > 0 && daysLeft > 0 ? `<p class="bud-day">About <b>${money(Math.floor(total.left / (daysLeft + 1)))}</b> a day ${cyc ? 'until the next salary' : 'for the rest of the month'} keeps you inside the budget.</p>` : total.left <= 0 ? `<p class="bud-day danger">Budget used up. Every rupee from now is over.</p>` : '') : `<button class="bud empty-b" data-act="editBudget" data-k="total"><b>Set a monthly budget</b><span class="muted small">A limit for all your own spending each month</span></button>`}
  ${others.length ? `<div class="sec-title">By category and area</div>${others.sort((a, b) => b.pct - a.pct).map(row).join('')}` : ''}
  <button class="btn block mt" data-act="editBudget">+ Budget for a category or area</button>
  <p class="muted small mt">Budgets count only your own spending, the same as "Spent" on Home. Money you paid for others is not included.</p>`;
};
function openBudgetSheet(k, id) {
  const B = S.budgets, cur = k === 'total' ? B.total : k ? (B[k] || {})[id] : '';
  const cats = S.categories.filter(c => c.kind === 'out');
  const sel = k ? `${k}:${id}` : '';
  const opts = `<option value="">Choose…</option><option value="total:" ${sel === 'total:' ? 'selected' : ''}>All spending (monthly total)</option>
    <optgroup label="Areas">${S.books.map(b => `<option value="book:${b.id}" ${sel === 'book:' + b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</optgroup>
    <optgroup label="Categories">${cats.map(c => `<option value="cat:${c.id}" ${sel === 'cat:' + c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`;
  openSheet(`${sheetHead(k ? 'Edit budget' : 'New budget')}
    <div class="field"><label>Budget for</label><select id="bFor" ${k ? 'disabled' : ''}>${opts}</select></div>
    <div class="field"><label>Monthly limit</label><input id="bAmt" inputmode="decimal" value="${cur ? esc(String(cur)) : ''}" placeholder="e.g. 40000"></div>
    <button class="btn primary block" data-act="saveBudget">Save</button>
    ${k && cur ? `<button class="link danger addnext" data-act="removeBudget" data-k="${k}" data-id="${id}">Remove this budget</button>` : ''}`);
  setTimeout(() => $('#bAmt')?.focus(), 60);
}
VIEWS.prefs = () => {
  const st = S.settings, ts = TEXT_SIZES.find(x => x[0] === Number(st.textSize)) || TEXT_SIZES[1];
  const row = (k, t, v) => `<button class="list-item" data-act="prefSheet" data-k="${k}"><div class="li-main"><div class="li-title">${t}</div></div><span class="muted">${v}</span><span class="chev" aria-hidden="true">›</span></button>`;
  return `<div class="card flush">
    ${row('theme', 'Appearance', THEME_LBL[st.theme] || THEME_LBL.system)}
    ${row('text', 'Text size', ts[1])}
  </div>
  <div class="card flush">
    ${row('cur', 'Currency symbol', esc(st.currency || 'Rs'))}
    ${row('num', 'Number style', st.numStyle === 'intl' ? '1,250,000' : '12,50,000')}
  </div>
  <p class="muted small mt">Tip: long-press the Hisaab icon on your home screen for shortcuts to Add expense, Bills and People.</p>`;
};
function openPrefSheet(k) {
  const st = S.settings;
  const opt = (v, label, on, style = '') => `<button class="opt ${on ? 'on' : ''}" data-act="setPref" data-k="${k}" data-v="${esc(String(v))}" ${style}>${label}</button>`;
  let title = '', body = '';
  if (k === 'theme') { title = 'Appearance'; body = Object.entries(THEME_LBL).map(([v, l]) => opt(v, l, (st.theme || 'system') === v)).join(''); }
  if (k === 'text') { title = 'Text size'; body = TEXT_SIZES.map(([v, l]) => opt(v, `<span style="font-size:${Math.round(15 * v)}px">${l} · Spent Rs 21,300</span>`, Number(st.textSize || 1) === v)).join(''); }
  if (k === 'cur') { title = 'Currency symbol'; body = CURRENCIES.map(c => opt(c, `${esc(c)} 1,250`, (st.currency || 'Rs') === c)).join(''); }
  if (k === 'num') { title = 'Number style'; body = opt('lakh', 'Lakh · 12,50,000', st.numStyle !== 'intl') + opt('intl', 'International · 1,250,000', st.numStyle === 'intl'); }
  openSheet(`${sheetHead(title)}<div class="optlist">${body}</div>`);
}
// Effect of one entry on one account (+ in, − out, 0 none) — same rules as accountBalances
function accEffect(e, id) {
  const a = e.amount;
  switch (e.type) {
    case 'income': case 'topup': case 'borrowed': case 'received': case 'recovery': return e.accountId === id ? a : 0;
    case 'expense': case 'recoverable': return !e.viaPersonId && e.accountId === id ? -accPart(e) : 0;
    case 'lent': case 'advance': case 'repaid': case 'putaway': return e.accountId === id ? -a : 0;
    case 'transfer': return (e.accountId === id ? -a : 0) + (e.toAccountId === id ? a : 0);
    case 'adjustment': return e.accountId === id ? a : 0;
  }
  return 0;
}
VIEWS.accounts = () => {
  const ab = accountBalances(), tot = r2(Object.values(ab).reduce((x, y) => x + y, 0));
  return `<div class="psum">Total in all accounts <b>${money(tot)}</b></div>
  <div class="row" style="margin-bottom:10px"><button class="btn grow" data-act="quickType" data-type="transfer">Transfer</button><button class="btn primary" data-act="editAccount">+ Account</button></div>
  <div class="list">${S.accounts.map(a => `<button class="list-item" data-act="go" data-v="account" data-p="${a.id}">
    <span class="ico av" aria-hidden="true">${svgIcon('wallet')}</span>
    <div class="li-main"><div class="li-title">${esc(a.name)}</div></div>
    <div class="li-amt ${(ab[a.id] || 0) < 0 ? 'danger' : ''}">${money(ab[a.id] || 0)}</div><span class="chev" aria-hidden="true">›</span></button>`).join('') || '<div class="empty">No accounts.</div>'}</div>
  <p class="muted small mt">Tap an account for its statement with the balance after every entry. Check it against your bank app once a month; if it differs, use <b>Fix balance</b> there.</p>`;
};
VIEWS.account = (id) => {
  const a = acc(id); if (!a) return '<div class="empty">Not found.</div>';
  if (ui.accFor !== id) { ui.accFor = id; ui.accMonth = null; }
  const ym = ui.accMonth || today().slice(0, 7), [f, to] = monthBounds(ym);
  const rows = live().filter(e => accEffect(e, id) !== 0).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : (x.createdAt || '') < (y.createdAt || '') ? -1 : 1));
  let bal = Number(a.opening) || 0, open = null; const inMonth = [];
  for (const e of rows) { if (e.date < f) { bal = r2(bal + accEffect(e, id)); continue; } if (open === null) open = bal; bal = r2(bal + accEffect(e, id)); if (e.date <= to) inMonth.push({ e, bal }); }
  if (open === null) open = bal;
  const close = inMonth.length ? inMonth[inMonth.length - 1].bal : open;
  const inT = r2(inMonth.reduce((x, r) => x + Math.max(0, accEffect(r.e, id)), 0)), outT = r2(inMonth.reduce((x, r) => x + Math.max(0, -accEffect(r.e, id)), 0));
  const now = accountBalances()[id] || 0, isNow = ym === today().slice(0, 7);
  let lastD = '', list = '';
  for (const r of inMonth.slice().reverse()) {
    if (r.e.date !== lastD) { list += `<div class="pj-month">${fmtDate(r.e.date)}</div>`; lastD = r.e.date; }
    const v = accEffect(r.e, id);
    list += `<button class="list-item" data-act="openEntry" data-id="${r.e.id}">${entryIcon(r.e)}<div class="li-main"><div class="li-title">${esc(entryTitle(r.e))}</div><div class="li-sub">${esc(entrySub(r.e))}</div></div>
      <div class="li-amt ${v > 0 ? 'in' : 'out'}">${v > 0 ? '+' : '−'}${money(Math.abs(v))}<div class="li-sub">bal ${money(r.bal)}</div></div></button>`;
  }
  return `<div class="phero"><span class="ico av lg" aria-hidden="true">${svgIcon('wallet')}</span>
    <div class="grow"><h2>${esc(a.name)}</h2><div class="muted small">Opening ${money(a.opening || 0)}</div>
    <div class="hlinks"><button class="link" data-act="balanceCheck" data-id="${id}">Fix balance</button><span>·</span><button class="link" data-act="editAccount" data-id="${id}">Edit</button><span>·</span><button class="link" data-act="exportAcc" data-id="${id}">Export</button></div></div></div>
  <div class="pbal"><span class="lbl">Balance now</span><b class="${now < 0 ? 'out' : ''}">${money(now)}</b></div>
  <div class="iv-month"><button class="icon-btn" data-act="accMonth" data-n="-1" aria-label="Previous month">‹</button><b>${monthLabel(ym)}</b><button class="icon-btn" data-act="accMonth" data-n="1" aria-label="Next month" ${isNow ? 'disabled' : ''}>›</button></div>
  <div class="iv-stats pj-stats"><div><span>Start</span><b>${money(open)}</b></div><div><span>In</span><b class="in">${money(inT)}</b></div><div><span>Out</span><b class="out">${money(outT)}</b></div></div>
  <div class="psum" style="margin-top:-4px">End of ${monthLabel(ym).split(' ')[0]}: <b>${money(close)}</b></div>
  <div class="list">${list || '<div class="empty">No money moved in or out this month.</div>'}</div>`;
};

function simpleList(kind, items, sub, colored) {
  return `<button class="btn block" style="margin-bottom:12px" data-act="editSimple" data-kind="${kind}">+ Add</button>
  <div class="card flush">${items.map(x => `<button class="list-item" data-act="editSimple" data-kind="${kind}" data-id="${x.id}">
    ${colored ? `<span class="ico sq">${svgIcon(catIcon(x.name))}</span>` : ''}
    <div class="li-main"><div class="li-title">${esc(x.name)}</div>${sub ? `<div class="li-sub">${sub(x)}</div>` : ''}</div>›</button>`).join('') || '<div class="empty">None yet.</div>'}</div>`;
}
// Areas, categories and projects share one list design: what it is, how many entries, this month's amount.
function groupRows(kind, items, o) {
  return `<div class="card flush">${items.map(x => {
    const n = o.count(x), v = o.month(x);
    return `<div class="list-item gl-row">${o.icon ? `<span class="ico sq">${svgIcon(catIcon(x.name))}</span>` : `<span class="ico gl-av">${esc((x.name || '?').trim()[0] || '?').toUpperCase()}</span>`}
      <button class="li-main gl-main" ${o.open(x)}><div class="li-title">${esc(x.name)}</div><div class="li-sub">${n} ${n === 1 ? 'entry' : 'entries'}${v ? ` · <b>${money(v)}</b> ${cycles().length ? 'this salary' : 'this month'}` : ''}</div></button>
      <button class="icon-btn gl-edit" data-act="editSimple" data-kind="${kind}" data-id="${x.id}" aria-label="Edit ${esc(x.name)}">${svgIcon('pencil')}</button></div>`;
  }).join('') || '<div class="empty">None yet.</div>'}</div>`;
}
function groupHead(kind, label) { return `<div class="sec-title">${label}<button data-act="editSimple" data-kind="${kind}">+ Add</button></div>`; }
VIEWS.books = () => {
  const np = nowPer(), m = ownSpending(np.from, np.to).byBook;
  return `<p class="muted small" style="margin:0 2px 4px">Areas split your spending so you can compare, for example Home vs Office vs Car. Tap one to see its entries.</p>
    ${groupHead('book', 'Areas')}${groupRows('book', S.books, { count: b => live().filter(e => e.bookId === b.id && !hid(e)).length, month: b => m[b.id] || 0, open: b => `data-act="insBook" data-b="${b.id}"` })}`;
};
VIEWS.cats = () => {
  const { from: f, to } = nowPer(), m = ownSpending(f, to).byCat;
  const inc = {}; live().forEach(e => { if (e.type === 'income' && !priv() && e.date >= f && e.date <= to) inc[e.categoryId] = r2((inc[e.categoryId] || 0) + e.amount); });
  const cnt = c => live().filter(e => e.categoryId === c.id && !hid(e)).length;
  const o = (mm) => ({ icon: true, count: cnt, month: c => mm[c.id] || 0, open: c => `data-act="catEntries" data-c="${c.id}"` });
  const byUse = list => list.slice().sort((a, b) => (m[b.id] || inc[b.id] || 0) - (m[a.id] || inc[a.id] || 0) || cnt(b) - cnt(a));
  return `${groupHead('catout', 'Spending')}${groupRows('catout', byUse(S.categories.filter(c => c.kind === 'out' && !c.bill)), o(m))}
    ${groupHead('catbill', 'Bill types')}${groupRows('catbill', byUse(S.categories.filter(c => c.bill)), o(m))}
    ${groupHead('catin', 'Income')}${groupRows('catin', byUse(S.categories.filter(c => c.kind === 'in')), o(inc))}`;
};

function workStats(wid) {
  const am = allocMap();
  let own = 0, rec = 0, recPending = 0, adv = 0, viaStaff = 0;
  const entries = live().filter(e => e.workId === wid);
  for (const e of entries) {
    if (e.type === 'expense') { own = r2(own + e.amount); if (e.viaPersonId) viaStaff = r2(viaStaff + e.amount); }
    if (e.type === 'recoverable') { rec = r2(rec + e.amount); recPending = r2(recPending + recInfo(e, am).remaining); if (e.viaPersonId) viaStaff = r2(viaStaff + e.amount); }
    if (e.type === 'advance') adv = r2(adv + e.amount);
  }
  return { own, rec, recPending, adv, viaStaff, total: r2(own + rec), entries };
}
VIEWS.works = () => {
  const q = (ui.projQ || '').trim().toLowerCase(), pf = ui.projF || 'open', ym = today().slice(0, 7);
  const rows = S.works.map(w => ({ w, st: workStats(w.id) }));
  const nOpen = rows.filter(r => !r.w.closed).length, nDone = rows.length - nOpen;
  const list = rows.filter(r => pf === 'all' || (pf === 'open' ? !r.w.closed : r.w.closed)).filter(r => !q || (r.w.name + ' ' + (r.w.ref || '')).toLowerCase().includes(q))
    .sort((a, b) => { const la = a.st.entries.reduce((x, e) => (e.date > x ? e.date : x), ''), lb = b.st.entries.reduce((x, e) => (e.date > x ? e.date : x), ''); return (lb > la ? 1 : lb < la ? -1 : 0) || a.w.name.localeCompare(b.w.name); });
  const openRows = rows.filter(r => !r.w.closed), tot = r2(openRows.reduce((a, r) => a + r.st.total, 0)), pend = r2(openRows.reduce((a, r) => a + r.st.recPending, 0));
  return `
  <div class="chips" style="margin-bottom:8px">${[['open', 'Open', nOpen], ['done', 'Finished', nDone], ['all', 'All', rows.length]].map(([k, l, n]) => `<button class="chip ${pf === k ? 'on' : ''}" data-act="projF" data-v="${k}">${l} (${n})</button>`).join('')}</div>
  <div class="psum">Spent on open projects <b>${money(tot)}</b>${pend ? ` · To get back <b class="in">${money(pend)}</b>` : ''}</div>
  <div class="row" style="margin-bottom:10px">
    <input class="inp grow" placeholder="Search projects" value="${esc(ui.projQ || '')}" data-ui="projQ">
    <button class="btn primary" data-act="editWork">+ Project</button>
  </div>
  <div class="list">${list.length ? list.map(projRow).join('')
    : `<div class="empty">${q ? 'No match.' : pf === 'done' ? 'No finished projects.' : 'No projects yet. Tap + Project to group the costs of one job, site or event.'}</div>`}</div>`;
};

// Vehicle projects: fuel log from litres + odometer on entries
function vehicleHtml(st) {
  const es = st.entries.filter(e => e.type === 'expense' || e.type === 'recoverable');
  const reads = es.filter(e => e.odo > 0).sort((a, b) => a.odo - b.odo);
  const fills = es.filter(e => e.litres > 0).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.odo || 0) - (b.odo || 0)));
  const litres = r2(fills.reduce((a, e) => a + e.litres, 0)), fuelCost = r2(fills.reduce((a, e) => a + e.amount, 0));
  const km = reads.length >= 2 ? reads[reads.length - 1].odo - reads[0].odo : 0;
  const usedL = r2(fills.filter(e => e.odo > reads[0]?.odo).reduce((a, e) => a + e.litres, 0));
  const kmpl = km && usedL ? km / usedL : 0, perKm = km ? st.total / km : 0;
  if (!fills.length && !reads.length) return `<section class="iv-card"><div class="iv-h">Vehicle</div><p class="muted small">When you add fuel for this project, type the <b>litres</b> and the <b>odometer</b> reading. You will see km per litre, cost per km and a fuel log here.</p></section>`;
  let prev = null; const log = fills.slice().map(e => { const r = { e, dkm: prev && e.odo && prev.odo ? e.odo - prev.odo : 0 }; if (e.odo) prev = e; return r; }).reverse().slice(0, 12);
  return `<section class="iv-card"><div class="iv-h">Vehicle</div>
    <div class="iv-tiles">
      <div class="iv-tile"><span class="iv-tl">Km per litre</span><b>${kmpl ? kmpl.toFixed(1) : '—'}</b><span class="iv-tm"><span>${kmpl ? 'average' : 'needs 2 readings'}</span></span></div>
      <div class="iv-tile"><span class="iv-tl">Cost per km</span><b>${perKm ? money(Math.round(perKm * 10) / 10) : '—'}</b><span class="iv-tm"><span>all costs</span></span></div>
      <div class="iv-tile"><span class="iv-tl">Km driven</span><b>${km ? km.toLocaleString('en-PK') : '—'}</b><span class="iv-tm"><span>${reads.length ? 'last ' + reads[reads.length - 1].odo.toLocaleString('en-PK') : ''}</span></span></div>
      <div class="iv-tile"><span class="iv-tl">Fuel</span><b>${litres} L</b><span class="iv-tm"><span>${litres ? money(Math.round(fuelCost / litres)) + ' / L' : ''}</span></span></div>
    </div>
    ${log.length ? `<div class="veh-log">${log.map(({ e, dkm }) => `<button class="veh-row" data-act="openEntry" data-id="${e.id}"><span>${fmtShort(e.date)}</span><span>${e.litres} L</span><span>${e.odo ? e.odo.toLocaleString('en-PK') + ' km' : '—'}</span><span>${dkm > 0 ? (dkm / e.litres).toFixed(1) + ' km/L' : ''}</span><b>${money(e.amount)}</b></button>`).join('')}</div>` : ''}
  </section>`;
}
// Project page: name, total, what needs doing, entries. Charts live one tap away (Breakdown).
VIEWS.work = (wid) => {
  const w = work(wid);
  if (!w) return '<div class="empty">Not found.</div>';
  const st = workStats(wid), withPeople = Math.max(0, r2(st.adv - st.viaStaff)), budget = Number(w.budget) || 0;
  const facts = [st.recPending ? `<div class="kv"><span>Still to get back</span><b class="in">${money(st.recPending)}</b></div>` : '',
    withPeople ? `<div class="kv"><span>Cash still with your people</span><b class="warn">${money(withPeople)}</b></div>` : '',
    budget ? `<div class="kv"><span>Estimate ${money(budget)}</span><b class="${st.total > budget ? 'out' : ''}">${st.total > budget ? money(r2(st.total - budget)) + ' over' : money(r2(budget - st.total)) + ' left'}</b></div>` : ''].filter(Boolean).join('');
  const rg = ui.workRange || '', rf = { '': '', m: today().slice(0, 7) + '-01', d30: addDays(today(), -29), lm: shiftYm(today().slice(0, 7), -1) + '-01' }[rg], rt = rg === 'lm' ? shiftYm(today().slice(0, 7), -1) + '-31' : '9999';
  const ents = [...st.entries].filter(e => (!rf || e.date >= rf) && e.date <= rt).sort(sortDesc);
  const rangeSel = st.entries.length > 3 ? `<div class="pj-range"><select data-act-change="workRange" aria-label="Show">${[['', 'All time'], ['m', 'This month'], ['lm', 'Last month'], ['d30', 'Last 30 days']].map(([v, l]) => `<option value="${v}" ${rg === v ? 'selected' : ''}>${l}</option>`).join('')}</select>${rg ? `<b>${money(r2(ents.reduce((a, e) => a + e.amount, 0)))}</b>` : ''}</div>` : '';
  let lastM = '', hist = '';
  for (const e of ents) { const m = e.date.slice(0, 7); if (m !== lastM) { hist += `<div class="pj-month">${monthLabel(m)}</div>`; lastM = m; } hist += entryItem(e); }
  const openRec = live().some(e => e.type === 'recoverable' && e.workId === wid && recInfo(e).remaining > 0);
  return `<div class="phero">
    <span class="ico av lg" aria-hidden="true">${esc((w.name.trim()[0] || '?').toUpperCase())}</span>
    <div class="grow"><h2>${esc(w.name)}</h2>
      <div class="muted small">${[w.ref ? 'Ref ' + esc(w.ref) : '', w.closed ? 'Finished' : '', w.vehicle ? 'Vehicle' : ''].filter(Boolean).join(' · ')}</div>
      <div class="hlinks"><button class="link" data-act="editWork" data-id="${wid}">Edit</button><span>·</span><button class="link" data-act="shareWork" data-p="${wid}">Share</button><span>·</span><button class="link" data-act="printWork" data-p="${wid}">PDF</button>${w.closed ? '' : `<span>·</span><button class="link" data-act="pinWork" data-p="${wid}">${S.settings.pinnedWork === wid ? 'Unpin' : 'Pin to Home'}</button>`}</div></div>
  </div>
  <div class="pbal"><span class="lbl">Total on this project</span><b>${money(st.total)}</b></div>
  ${(() => { const tl = workTimeline(wid); return tl ? `<p class="pj-start">Started ${fmtDate(tl.start)} · ${tl.days} day${tl.days > 1 ? 's' : ''}${w.closed ? '' : ' so far'}</p>${tl.pts.length >= 2 ? `<section class="iv-card"><div class="iv-h">Running total</div>${runLine(tl.pts)}</section>` : ''}` : ''; })()}
  ${facts ? `<div class="card pj-facts">${facts}</div>` : ''}
  <div class="pills pfit">
    <button class="pill primary" data-act="addToWork" data-p="${wid}">+ Spent</button>
    <button class="pill" data-act="giveForWork" data-p="${wid}">Gave to spend</button>
    ${openRec ? `<button class="pill" data-act="recoverWork" data-p="${wid}">Got paid back</button>` : ''}
  </div>
  ${st.entries.length ? `<button class="list-item card pj-more" data-act="go" data-v="workmore" data-p="${wid}"><div class="li-main"><div class="li-title">${w.vehicle ? 'Breakdown and fuel log' : 'Breakdown'}</div><div class="li-sub">${w.vehicle ? 'km per litre, cost per km, ' : ''}what it went on, month by month</div></div><span class="chev">›</span></button>` : ''}
  ${rangeSel}
  <div class="list">${hist || (rg ? '<div class="empty">Nothing in this period.</div>' : '<div class="empty">Nothing linked yet. Tap “+ Spent”, or pick this project on the Add screen.</div>')}</div>
  <div class="linkrow minor mt"><button class="link" data-act="toggleWorkDone" data-p="${wid}">${w.closed ? 'Reopen project' : 'Mark as finished'}</button></div>`;
};
VIEWS.workmore = (wid) => {
  const w = work(wid);
  if (!w) return '<div class="empty">Not found.</div>';
  const st = workStats(wid), ym = today().slice(0, 7), [f, to] = monthBounds(ym);
  const withPeople = Math.max(0, r2(st.adv - st.viaStaff));
  const month = r2(st.entries.filter(e => (e.type === 'expense' || e.type === 'recoverable') && e.date >= f && e.date <= to).reduce((a, e) => a + e.amount, 0));
  const kv = (k, v, cls = '') => `<div class="kv"><span>${k}</span><b class="${cls}">${v}</b></div>`;
  const byCat = {};
  for (const e of st.entries) if (e.type === 'expense' || e.type === 'recoverable') byCat[e.categoryId || '_none'] = r2((byCat[e.categoryId || '_none'] || 0) + e.amount);
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  const top = cats.slice(0, cats.length > IV_SLOTS + 1 ? IV_SLOTS : IV_SLOTS + 1), rest = cats.slice(top.length), restV = r2(rest.reduce((a, c) => a + c[1], 0));
  const slices = top.map(([id, v], i) => ({ id, v, name: catName(id), color: id.startsWith('_') ? 'var(--c-other)' : `var(--c${(i % IV_SLOTS) + 1})` }));
  if (restV) slices.push({ id: '_rest', v: restV, name: rest.length + ' more', color: 'var(--c-other)' });
  const byM = {}; for (const e of st.entries) if (e.type === 'expense' || e.type === 'recoverable') byM[e.date.slice(0, 7)] = r2((byM[e.date.slice(0, 7)] || 0) + e.amount);
  const ms = Object.keys(byM).sort(), months = ms.length ? (() => { const out = []; for (let m = ms[0]; m <= ms[ms.length - 1]; m = shiftYm(m, 1)) out.push({ m, v: byM[m] || 0 }); return out.slice(-12); })() : [];
  return `<div class="iv-body">
    <div class="card pj-facts">
      ${kv('Spent in total', money(st.total))}
      ${kv(monthLabel(ym).split(' ')[0], money(month))}
      ${st.rec ? kv('My own money', money(st.own)) + kv('To be repaid to me', money(st.rec)) + kv('Still to get back', money(st.recPending), st.recPending ? 'in' : '') : ''}
      ${st.adv ? kv('Given to people to spend', money(st.adv)) + kv('Cash still with them', money(withPeople), withPeople ? 'warn' : '') : ''}
      ${Number(w.budget) ? kv('Estimate', `${money(w.budget)} · ${Math.round(st.total / w.budget * 100)}% used`, st.total > w.budget ? 'out' : '') : ''}
    </div>
    ${w.vehicle ? vehicleHtml(st) : ''}
    ${cats.length ? `<section class="iv-card"><div class="iv-h">What it went on</div>${cats.length > 1 ? `<div class="iv-donut-wrap">${ivDonut(slices, st.total)}</div>` : ''}
      <div class="iv-list">${slices.map(sl => `<div class="iv-row"><i class="iv-sw" style="background:${sl.color}"></i><span class="grow"><span class="iv-rn">${esc(sl.name)}</span></span><span class="iv-rv"><b>${money(sl.v)}</b><span>${Math.round(sl.v / st.total * 100)}%</span></span></div>`).join('')}</div></section>` : ''}
    ${months.length >= 2 ? `<section class="iv-card"><div class="iv-h">Month by month</div>${ivColumns(months, months[months.length - 1].m)}</section>` : ''}
  </div>`;
};

VIEWS.templates = () => `<div class="card flush">${S.templates.map(t => `<div class="list-item">
  <div class="li-main"><div class="li-title">${esc(t.name)}</div><div class="li-sub">${typeLabel(t.data.type)}${t.data.amount ? ' · ' + money(t.data.amount) : ''}</div></div>
  <button class="btn sm" data-act="renameTpl" data-id="${t.id}">Rename</button> <button class="btn sm danger" data-act="delTpl" data-id="${t.id}">Delete</button></div>`).join('') || '<div class="empty">No templates. On the Add screen, tick "Save as quick template".</div>'}</div>`;

function filteredEntries(F) {
  let list = S.entries.filter(e => (F.drafts ? e.draft : !e.draft) && !hid(e));
  if (F.ids) list = list.filter(e => F.ids.includes(e.id));
  if (!F.drafts) {
    if (F.month) list = list.filter(e => e.date.slice(0, 7) === F.month || (F.spentOnly && e.writtenOff && e.writtenOff.date.slice(0, 7) === F.month));
    else if (F.from) { const inR = d => d >= F.from && d <= F.to; list = list.filter(e => F.spentOnly && e.type === 'recoverable' ? (e.writtenOff && inR(e.writtenOff.date)) : inR(e.date)); }
    if (F.spentOnly) list = list.filter(e => e.type === 'expense' || (e.type === 'recoverable' && e.writtenOff && (!F.month || e.writtenOff.date.slice(0, 7) === F.month)) || (e.type === 'adjustment' && e.amount < 0));
    if (F.type) list = list.filter(e => e.type === F.type);
    if (F.book) list = list.filter(e => e.bookId === F.book);
    if (F.person) list = list.filter(e => e.personId === F.person || e.viaPersonId === F.person || e.spentOn === F.person);
    if (F.work) list = list.filter(e => e.workId === F.work);
    if (F.cat) list = list.filter(e => catOf(e) === F.cat);
    if (F.special && DC_PRED[F.special]) list = list.filter(DC_PRED[F.special]);
    if (F.type !== 'expected') list = list.filter(e => !(e.type === 'expected' && expectedInfo(e).closed));
  }
  if (F.q) { const q = F.q.toLowerCase(); list = list.filter(e => (entryTitle(e) + ' ' + entrySub(e) + ' ' + e.amount + ' ' + (e.txId || '') + ' ' + (e.ref || '')).toLowerCase().includes(q)); }
  list.sort(sortDesc);
  return list;
}
VIEWS.entries = () => {
  const F = ui.entryFilter || (ui.entryFilter = { month: today().slice(0, 7), type: '', book: '', person: '', work: '', q: '', drafts: false, spentOnly: false });
  const list = filteredEntries(F);
  const chip = (k, label) => `<button class="ef-chip on" data-act="efDrop" data-k="${k}" aria-label="Remove filter ${esc(label)}">${esc(label)}<span aria-hidden="true">×</span></button>`;
  const active = [];
  if (F.drafts) active.push(chip('drafts', 'Incomplete receipts'));
  if (F.spentOnly) active.push(chip('spentOnly', 'Own spending'));
  if (F.cat) active.push(chip('cat', catName(F.cat)));
  if (F.special) active.push(chip('special', DC_LBL[F.special] || F.special));
  if (F.type) active.push(chip('type', typeLabel(F.type)));
  if (F.book) active.push(chip('book', bookName(F.book)));
  if (F.person && person(F.person)) active.push(chip('person', person(F.person).name));
  if (F.work && work(F.work)) active.push(chip('work', work(F.work).name));
  const nMore = [F.type, F.book, F.person, F.work, F.cat].filter(Boolean).length;
  const selOn = !!ui.selMode, sel = ui.sel || (ui.sel = new Set());
  const vb = F.book && book(F.book) && book(F.book).vehicle ? book(F.book) : null;
  const live0 = list.filter(e => e.type !== 'expected');
  const outT = r2(live0.filter(e => entryFlow(e) === 'out').reduce((x, e) => x + Math.abs(e.type === 'recoverable' && F.spentOnly && e.writtenOff ? e.writtenOff.amount : e.amount), 0));
  const inT = r2(live0.filter(e => entryFlow(e) === 'in').reduce((x, e) => x + Math.abs(e.amount), 0));
  const period = F.drafts ? '' : F.month ? `<div class="ef-month"><button class="icon-btn" data-act="efMonth" data-n="-1" aria-label="Previous month">‹</button>
      <label class="ef-mlabel"><b>${monthLabel(F.month)}</b><input type="month" value="${esc(F.month)}" data-ef="month" aria-label="Pick month"></label>
      <button class="icon-btn" data-act="efMonth" data-n="1" aria-label="Next month" ${F.month >= today().slice(0, 7) ? 'disabled' : ''}>›</button></div>`
    : `<div class="ef-month"><span></span><b>${F.from ? esc(F.rangeLabel || fmtShort(F.from) + ' – ' + fmtShort(F.to)) : 'All dates'}</b><button class="link" data-act="efThisMonth">This month</button></div>`;
  return `<div class="ef-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input class="inp" type="search" placeholder="Search note, person, amount…" value="${esc(F.q)}" data-ef="q" aria-label="Search entries"></div>
  ${period}
  <div class="ef-chips">${F.drafts ? '' : `<button class="ef-chip filter ${nMore ? 'has' : ''}" data-act="efSheet"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4"/></svg>Filter${nMore ? ' · ' + nMore : ''}</button>`}${active.join('')}${active.length ? '<button class="ef-chip" data-act="clearEF">Clear all</button>' : ''}${F.month && !F.drafts ? `<button class="ef-chip" data-act="efAllTime">All dates</button>` : ''}</div>
  <div class="ef-sum"><span class="grow">${list.length} entr${list.length === 1 ? 'y' : 'ies'}${outT ? ` · <b class="out">${money(outT)}&nbsp;out</b>` : ''}${inT ? ` · <b class="in">${money(inT)}&nbsp;in</b>` : ''}</span>${list.length ? `<button class="link" data-act="selMode">${selOn ? 'Done' : 'Select'}</button>` : ''}<button class="icon-btn" data-act="entMore" aria-label="More">⋯</button></div>
  ${vb ? vehicleHtml({ entries: list, total: r2(list.filter(e => e.type === 'expense' || e.type === 'recoverable').reduce((a, e) => a + e.amount, 0)) }) : ''}
  ${selOn ? `<div class="selbar"><button class="link" data-act="selAll">${sel.size === list.length ? 'None' : 'All ' + list.length}</button><b>${sel.size} selected</b><button class="btn primary sm" data-act="bulkSheet" ${sel.size ? '' : 'disabled'}>Change…</button></div>` : ''}
  ${ui.entView === 'cal' ? `<div class="card calcard">${entriesCalendar(F.month || (F.from ? F.from.slice(0, 7) : today().slice(0, 7)))}</div>` : `<div class="card flush">${list.length ? (() => {
    let lastD = ''; const dayTot = {}, dayN = {}; list.forEach(e => { dayN[e.date] = (dayN[e.date] || 0) + 1; if (e.type === 'expense' && !isOfficeAcc(e.accountId)) dayTot[e.date] = r2((dayTot[e.date] || 0) + e.amount); });
    return list.map(e => { const hd = e.date !== lastD ? `<div class="dayh"><span>${new Date(e.date + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}</span>${dayTot[e.date] && dayN[e.date] > 1 ? `<b>${money(dayTot[e.date])}</b>` : ''}</div>` : ''; lastD = e.date;
      return hd + (selOn ? entryItem(e, { noDate: true, short: true }).replace('class="list-item" data-act="openEntry"', `class="list-item selrow ${sel.has(e.id) ? 'on' : ''}" data-act="selToggle" aria-pressed="${sel.has(e.id)}"`) : entryItem(e, { noDate: true, short: true })); }).join(''); })() : `<div class="empty">No entries match.${active.length || F.q ? ' <button class="link" data-act="clearEF">Clear filters</button>' : ''}</div>`}</div>`}`;
};
function efSheetHtml() {
  const F = ui.entryFilter, types = priv() ? ['expense', 'expected'] : [...TYPE_ORDER, 'recovery', 'adjustment'];
  const sel = (k, label, opts, none) => `<div class="field"><label>${label}</label><select data-ef="${k}" data-efsheet="1"><option value="">${none}</option>${opts}</select></div>`;
  const o = (list, v) => list.map(x => `<option value="${x.id}" ${v === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  return `${sheetHead('Filter entries')}
    ${sel('type', 'Type', types.map(t => `<option value="${t}" ${F.type === t ? 'selected' : ''}>${typeLabel(t)}</option>`).join(''), 'All types')}
    ${sel('cat', 'Category', o(S.categories, F.cat), 'All categories')}
    ${S.books.length ? sel('book', 'Area', o(S.books, F.book), 'All areas') : ''}
    ${S.people.length ? sel('person', 'Person', o(S.people, F.person), 'All people') : ''}
    ${S.works.length ? sel('work', 'Project / site', o(S.works, F.work), 'All projects') : ''}
    <label class="inline-check"><input type="checkbox" class="check" data-act="efSpent" ${F.spentOnly ? 'checked' : ''}> Only my own spending</label>
    <div class="btn-row mt"><button class="btn" data-act="efReset">Reset</button><button class="btn primary" data-act="closeSheet">Show ${'results'}</button></div>`;
}

// ---------------- Bills ----------------
function billStats(t) {
  const lim = addDays(t, 30);
  const open = live().filter(e => e.type === 'expected' && e.direction === 'out' && !expectedInfo(e).closed);
  const due = open.filter(e => e.date <= lim);
  return { count: due.length, total: r2(due.reduce((a, e) => a + knownRem(e), 0)), overdue: open.some(e => e.date < t) };
}
VIEWS.bills = () => billsList();
function incomeDueHtml() {
  if (priv()) return '';
  const t = today();
  const items = live().filter(e => e.type === 'expected' && e.direction !== 'out' && !expectedInfo(e).closed).sort((a, b) => (a.date < b.date ? -1 : 1));
  const row = e => { const od = e.date < t; return `<div class="list-item">${entryIcon(e)}
    <button class="li-main" style="text-align:left" data-act="openEntry" data-id="${e.id}"><div class="li-title">${esc(entryTitle(e))}</div>
    <div class="li-sub ${od ? 'danger' : ''}">${od ? 'Was due ' : 'Expected '}${fmtShort(e.date)}${REPEAT_LBL[e.repeat] ? ' · ' + REPEAT_LBL[e.repeat] : ''}</div></button>
    <div class="li-amt in">${money(expectedInfo(e).rem)}<div><button class="btn sm" data-act="payExpected" data-id="${e.id}">Received</button></div></div></div>`; };
  if (!items.length) return '<button class="foldrow" data-act="quickType" data-type="expected"><span>+ Money you are waiting for</span></button>';
  return `<div class="sec-title">Money coming in <button data-act="quickType" data-type="expected">+ Add</button></div>
  <div class="card flush">${items.length ? items.map(row).join('') : '<div class="empty small">TA claims, arrears or payouts you are waiting for. Tap "+ Add".</div>'}</div>`;
}

// ---------------- Bank message → entry (share a bank SMS to Hisaab, or paste it) ----------------
const BANK_WORDS = /\s+(?:mobilink(?:\s+mfb)?|jazz\s*cash|easy\s*paisa|telenor(?:\s+bank)?|u\s*microfinance(?:\s+bank)?|khushhali(?:\s+bank)?|finca|hbl|mcb(?:\s+bank)?|ubl|meezan(?:\s+bank)?|allied(?:\s+bank)?|abl|bank\s+al[\s-]*falah|alfalah|faysal(?:\s+bank)?|askari(?:\s+bank)?|bop|nbp|national\s+bank|bank\s+al[\s-]*habib|habib\s+metro(?:\s+bank)?|js\s+bank|standard\s+chartered|soneri(?:\s+bank)?|summit(?:\s+bank)?|silk\s*bank|dubai\s+islamic(?:\s+bank)?|bank\s*islami|al\s*baraka|sadapay|nayapay|zindigi|mfb|bank)\s*$/i;
const MONTHS3 = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function titleCase(s) { return s.toLowerCase().replace(/\b\p{L}/gu, c => c.toUpperCase()); }
function parseBankSms(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim(), r = { text };
  const am = text.match(/(?:PKR|Rs\.?|RS)\s*:?\s*([\d,]+(?:\.\d{1,2})?)/i) || text.match(/([\d,]+(?:\.\d{1,2})?)\s*(?:PKR|Rs\.?)/i);
  if (am) r.amount = Math.round(parseFloat(am[1].replace(/,/g, '')) * 100) / 100;
  const outM = text.search(/\b(sent|debited|paid|transferred|withdrawn|withdrawal|purchase|spent|deducted|payment of|charged|bill payment)\b/i);
  const inM = text.search(/\b(received|credited|deposited|refund(?:ed)?)\b/i);
  r.dir = inM >= 0 && (outM < 0 || inM < outM) ? 'in' : 'out';
  const who = r.dir === 'out'
    ? text.match(/\b(?:sent|paid|transferred|transfer|payment)\s+(?:to|for)\s+(.+?)(?=\s+(?:from|via|on|at|using|through|A\/C|Acc(?:ount)?|IBAN|Ref|Tx|TID|Trx)\b|[.,;:]|$)/i) || text.match(/\bat\s+([A-Z][\w&' .-]{2,40}?)(?=\s+(?:on|via|from)\b|[.,;]|$)/)
    : text.match(/\b(?:received|credited)\b.*?\bfrom\s+(.+?)(?=\s+(?:to|into|in|on|via|at|A\/C|Acc(?:ount)?|IBAN|Ref|Tx|TID|Trx)\b|[.,;:]|$)/i) || text.match(/\bfrom\s+(.+?)(?=\s+(?:to|into|in|on|via|A\/C)\b|[.,;:]|$)/i);
  if (who) {
    let n = who[1].trim();
    for (let i = 0; i < 3; i++) n = n.replace(BANK_WORDS, '').trim();
    if (n && !/^(?:your|a\/c|account)\b/i.test(n) && n.length <= 50) r.party = /[a-z]/.test(n) ? n : titleCase(n);
  }
  const ac = text.match(/\b(?:A\/C|Acc(?:ount)?|card)\s*(?:no\.?|number|ending(?:\s+in)?)?\s*[*xX#.\-]*\s*(\d{3,6})\b/i);
  if (ac) r.digits = ac[1].slice(-4);
  let dm = text.match(/\b(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})\b/), d = null;
  if (dm) d = [dm[3], dm[2], dm[1]];
  else if ((dm = text.match(/\b(\d{1,2})[-\s]?([A-Za-z]{3})[a-z]*[-\s,]*(\d{2,4})\b/)) && MONTHS3[dm[2].toLowerCase()]) d = [dm[3], MONTHS3[dm[2].toLowerCase()], dm[1]];
  if (d) {
    const y = String(d[0]).length === 2 ? '20' + d[0] : String(d[0]), iso = `${y}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
    if (/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(iso) && iso <= addDays(today(), 1)) r.date = iso;
  }
  const tm = text.match(/\b(\d{1,2}:\d{2})(?::\d{2})?\s*(am|pm)?\b/i); if (tm) r.time = tm[1] + (tm[2] ? ' ' + tm[2].toUpperCase() : '');
  const tx = text.match(/\b(?:Tx\s*ID|TID|Trx\s*ID|Txn\s*ID|Transaction\s*(?:ID|No\.?|#)|Ref(?:erence)?\s*(?:No\.?|#|ID)|RRN|STAN)\s*[:#.]?\s*([A-Z0-9][A-Z0-9-]{5,})/i);
  if (tx) r.txId = tx[1];
  const via = text.match(/\bvia\s+(RAAST|IBFT|1LINK|ATM|POS|Internet Banking|Mobile App|[A-Z]{3,10})\b/i); if (via) r.via = via[1].toUpperCase();
  return r;
}
function smsBillMatch(r) {
  const t = r.text.toLowerCase().replace(/\s+/g, '');
  return live().filter(e => e.type === 'expected' && e.direction === 'out' && !expectedInfo(e).closed)
    .find(e => (e.ref && t.includes(e.ref.replace(/\s+/g, '').toLowerCase())) || ((e.note || '').trim().length >= 3 && t.includes(e.note.trim().toLowerCase().replace(/\s+/g, ''))));
}
function openFromSms(raw) {
  if (sheetOpen) closeSheet();
  const r = parseBankSms(raw);
  if (!r.amount) { toast('No amount found in that message'); openFormWith({ type: 'expense' }); return; }
  if (r.txId) { const same = live().find(e => e.txId && e.txId === r.txId); if (same) { setTab('home'); openEntry(same.id); toast('Already added'); return; } }
  const accId = r.digits && S.settings.acctDigits && acc(S.settings.acctDigits[r.digits]) ? S.settings.acctDigits[r.digits] : '';
  const date = r.date || today();
  const sms = { amount: r.amount, dir: r.dir, party: r.party || '', digits: r.digits || '', date, time: r.time || '', txId: r.txId || '', via: r.via || '' };
  if (r.dir === 'out' && isCashOut(r)) {
    const c = cashAcc(), from = accId || (ownAccounts().find(a => a !== c && accIconOf(a) === 'bank') || ownAccounts().find(a => a !== c) || {}).id || '';
    if (c && from !== c.id) { openFormWith({ amount: String(r.amount), date, txId: r.txId || '', sms, type: 'transfer', accountId: from, toAccountId: c.id }); return; }
  }
  const bill = r.dir === 'out' ? smsBillMatch(r) : null;
  const p = r.party ? S.people.find(x => x.name.toLowerCase().includes(r.party.toLowerCase()) || r.party.toLowerCase().includes(x.name.toLowerCase().replace(/\s*\(.*\)$/, ''))) : null;
  const base = { amount: String(r.amount), date, txId: r.txId || '', sms };
  if (accId) { base.accountId = accId; base.paidFrom = 'a:' + accId; }
  if (bill) {
    openFormWith({ ...base, type: 'expense', categoryId: bill.categoryId || '', bookId: bill.bookId || areaForCat(bill.categoryId), note: bill.note || '', linkExpected: bill.id, ...(accId ? {} : bill.accountId ? { accountId: bill.accountId, paidFrom: 'a:' + bill.accountId } : {}) });
  } else if (p) {
    openFormWith({ ...base, type: r.dir === 'in' ? 'income' : 'expense', forId: p.id, forOpen: true, what: defaultWhat(p.id, r.dir) });
    applyWhat(); render();
  } else {
    const sal = r.dir === 'in' && /\b(salary|payroll|pension)\b/i.test(r.text) ? salaryCats()[0] : null;
    openFormWith({ ...base, type: r.dir === 'in' ? 'income' : 'expense', ...(sal ? { categoryId: sal.id } : {}), note: r.party ? (r.dir === 'in' ? 'From ' : 'To ') + r.party : '' });
  }
}
function smsBanner(f) {
  const m = f.sms; if (!m) return '';
  const dup = live().find(e => !e.txId && Math.abs(e.amount - m.amount) < 0.01 && e.date === f.date && e.id !== f.editingId && e.type !== 'expected');
  const accKnown = m.digits && S.settings.acctDigits && S.settings.acctDigits[m.digits];
  return `<div class="sms-card"><div class="sms-top"><b>From your bank message</b><button class="link small" data-act="smsDismiss">Clear</button></div>
    <div class="sms-facts">${[money(m.amount) + (m.dir === 'in' ? ' received' : ' sent'), m.party ? (m.dir === 'in' ? 'from ' : 'to ') + esc(m.party) : '', fmtShort(m.date) + (m.time ? ' ' + esc(m.time) : ''), m.via ? esc(m.via) : '', m.digits ? 'A/C …' + esc(m.digits) : ''].filter(Boolean).join(' · ')}</div>
    ${m.digits && !accKnown ? `<div class="muted small">Pick the account for …${esc(m.digits)} once; next time it is chosen for you.</div>` : ''}
    ${dup ? `<div class="sms-dup">You already added <b>${money(dup.amount)}</b> “${esc(entryTitle(dup))}” on this day. <button class="btn sm" data-act="smsAttach" data-id="${dup.id}">That's this one</button></div>` : ''}
  </div>`;
}
async function pasteSms() {
  let txt = '';
  try { txt = await navigator.clipboard.readText(); } catch (e) { /* permission denied or not supported */ }
  if (!txt || !/\d/.test(txt)) {
    openSheet(`${sheetHead('Paste bank message')}<p class="muted small" style="margin-bottom:8px">Copy the payment SMS from your bank, then paste it here.</p>
      <textarea id="smsText" class="inp" rows="5" placeholder="PKR 12,000.00 sent to … Tx ID …"></textarea>
      <button class="btn primary block mt" data-act="smsFromBox">Fill the form</button>`);
    setTimeout(() => $('#smsText')?.focus(), 60); return;
  }
  openFromSms(txt);
}

// ---------------- Bill tracking (one page per bill: every month's amount, units, payment) ----------------
function billNameKey(e) { return 'n:' + (e.note || '').trim().toLowerCase() + '|' + (e.categoryId || '') + '|' + (e.bookId || ''); }
function billSid(e) { return e.seriesId || billNameKey(e); }
function billSeries(sid) { return S.entries.filter(e => e.type === 'expected' && e.direction === 'out' && !e.draft && billSid(e) === sid).sort((a, b) => (a.date < b.date ? -1 : 1)); }
function billUnitsOk(x) { return /electric|bijli|gas|water|wasa|sngpl|sui|lesco|fesco|iesco|mepco|gepco|pesco|hesco|qesco|k-?electric/i.test((x.note || '') + ' ' + (cat(x.categoryId)?.name || '')); }
function billCycles(sid) {
  return billSeries(sid).map(b => {
    const pays = live().filter(e => e.linkExpected === b.id && e.type === 'expense').sort((a, c) => (a.date < c.date ? -1 : 1));
    const paid = r2(pays.reduce((a, e) => a + e.amount, 0));
    const units = pays.reduce((a, e) => a + (Number(e.units) || 0), 0);
    const paidOn = pays.length ? pays[pays.length - 1].date : '';
    const xi = expectedInfo(b);
    return { b, ym: b.date.slice(0, 7), due: b.date, amount: b.amount, paid, pays, units, paidOn, late: paidOn && paidOn > b.date ? daysBetween(b.date, paidOn) : 0, open: !xi.closed, est: !!b.estimated };
  });
}
function allBillSids() {
  const m = new Map();
  for (const e of S.entries) if (e.type === 'expected' && e.direction === 'out' && !e.draft) { const k = billSid(e); if (!m.has(k) || m.get(k).date < e.date) m.set(k, e); }
  return [...m.entries()].map(([sid, latest]) => ({ sid, latest }));
}

VIEWS.bill = (sid) => {
  const cyc = billCycles(sid);
  if (!cyc.length) return '<div class="empty">This bill no longer exists.</div>';
  const t = today(), latest = cyc[cyc.length - 1].b, openC = cyc.find(c => c.open), x = openC ? openC.b : latest;
  const paid = cyc.filter(c => c.paid > 0), last12 = paid.slice(-12);
  const avg = last12.length ? last12.reduce((a, c) => a + c.paid, 0) / last12.length : 0;
  const hi = last12.reduce((a, c) => (!a || c.paid > a.paid ? c : a), null), lo = last12.reduce((a, c) => (!a || c.paid < a.paid ? c : a), null);
  const lastP = paid[paid.length - 1], prevP = paid[paid.length - 2];
  const ch = lastP && prevP && prevP.paid ? Math.round((lastP.paid - prevP.paid) / prevP.paid * 100) : null;
  const unitsRows = paid.filter(c => c.units > 0), rate = unitsRows.length ? unitsRows.reduce((a, c) => a + c.paid, 0) / unitsRows.reduce((a, c) => a + c.units, 0) : 0;
  const sub = [cat(x.categoryId)?.name, book(x.bookId)?.name, REPEAT_LBL[x.repeat], acc(x.accountId) ? 'from ' + acc(x.accountId).name : ''].filter(Boolean).map(esc).join(' · ');
  const ref = x.ref ? `<div class="bl-ref"><span>Reference no.</span><b>${esc(x.ref)}</b><button class="btn sm" data-act="copyRef" data-v="${esc(x.ref)}">Copy</button></div>`
    : `<button class="link small" data-act="editEntry" data-id="${x.id}">+ Add reference / consumer no.</button>`;
  let now = '';
  if (openC) {
    const od = openC.due < t, d = daysBetween(t, openC.due);
    now = `<section class="iv-card bl-now ${od ? 'od' : ''}">
      <div class="iv-hero-top"><span>${monthLabel(openC.ym)} bill</span><span class="iv-delta ${od ? 'up' : ''}">${od ? 'Overdue ' + Math.abs(d) + 'd' : d === 0 ? 'Due today' : 'Due ' + fmtShort(openC.due)}</span></div>
      <div class="iv-hero-amt">${openC.est ? 'Not known yet' : money(expectedInfo(openC.b).rem)}</div>
      ${openC.est ? `<p class="iv-pace">${lastP ? `Last time ${money(lastP.paid)}. ` : ''}Type the real amount when you pay.</p>` : ''}
      <div class="btn-row">${openC.est ? `<button class="btn" data-act="setBillAmt" data-id="${openC.b.id}">Enter bill amount</button>` : `<button class="btn" data-act="setBillAmt" data-id="${openC.b.id}">Change amount</button>`}<button class="btn primary" data-act="payExpected" data-id="${openC.b.id}">Pay</button></div>
    </section>`;
  } else now = `<div class="iv-pill iv-none">${x.repeat ? 'Stopped. No more reminders.' : 'All paid ✓ · this bill does not repeat'}</div>`;
  const tiles = last12.length ? `<div class="iv-tiles">
      <div class="iv-tile"><span class="iv-tl">Average</span><b>${money(Math.round(avg))}</b><span class="iv-tm"><span>last ${last12.length} bill${last12.length > 1 ? 's' : ''}</span></span></div>
      <div class="iv-tile"><span class="iv-tl">Last bill</span><b>${money(lastP.paid)}</b><span class="iv-tm"><span>${monthLabel(lastP.ym).split(' ')[0]}</span>${ch === null ? '' : `<span class="${ch > 0 ? 'up' : ch < 0 ? 'down' : ''}">${ch > 0 ? '▲' : ch < 0 ? '▼' : '='}${Math.abs(ch)}%</span>`}</span></div>
      ${last12.length > 1 ? `<div class="iv-tile"><span class="iv-tl">Highest</span><b>${money(hi.paid)}</b><span class="iv-tm"><span>${monthLabel(hi.ym)}</span></span></div>
      <div class="iv-tile"><span class="iv-tl">Lowest</span><b>${money(lo.paid)}</b><span class="iv-tm"><span>${monthLabel(lo.ym)}</span></span></div>` : ''}
      ${rate ? `<div class="iv-tile"><span class="iv-tl">Per unit</span><b>${money(Math.round(rate * 10) / 10)}</b><span class="iv-tm"><span>average</span></span></div>
      <div class="iv-tile"><span class="iv-tl">Units</span><b>${unitsRows[unitsRows.length - 1].units}</b><span class="iv-tm"><span>${monthLabel(unitsRows[unitsRows.length - 1].ym).split(' ')[0]}</span></span></div>` : ''}
    </div>` : '';
  const chart = paid.length >= 2 ? `<section class="iv-card"><div class="iv-h">Month by month</div>${ivColumns(last12.map(c => ({ m: c.ym, v: c.paid })), lastP.ym)}</section>` : '';
  const hist = cyc.slice().reverse().map(c => {
    const p0 = c.pays[c.pays.length - 1];
    const status = c.paid > 0 ? `Paid ${fmtShort(c.paidOn)}${c.late ? ` · <span class="warn">${c.late}d late</span>` : ''}` : c.open ? (c.due < t ? '<span class="danger">Overdue</span>' : 'Due ' + fmtShort(c.due)) : 'Closed without payment';
    const extra = [c.units ? c.units + ' units' : '', p0 && p0.txId ? 'Tx ' + esc(p0.txId) : ''].filter(Boolean).join(' · ');
    return `<button class="list-item" data-act="openEntry" data-id="${p0 ? p0.id : c.b.id}">
      <div class="li-main"><div class="li-title">${monthLabel(c.ym)}</div><div class="li-sub">${status}${extra ? ' · ' + extra : ''}</div></div>
      <div class="li-amt ${c.paid ? '' : 'muted'}">${c.paid ? money(c.paid) : (c.est ? '—' : money(c.amount))}</div></button>`;
  }).join('');
  return `<div class="iv-body">
    <div class="bl-head">${entryIcon(x)}<div class="grow"><div class="bl-sub">${sub}</div>${ref}</div></div>
    ${now}${tiles}${chart}
    <div class="iv-h" style="margin-top:6px">History</div>
    <div class="card flush">${hist}</div>
    <div class="btn-row mt"><button class="btn" data-act="editEntry" data-id="${x.id}">Edit bill</button>${openC ? `<a class="btn" href="${billCalUrl(openC.b)}" target="_blank" rel="noopener">Remind me</a>` : ''}</div>
    <div class="linkrow minor mt"><button class="link danger" data-act="billStop" data-sid="${esc(sid)}">${openC ? 'Stop this bill' : 'Delete this bill'}</button></div>
    ${!unitsRows.length && billUnitsOk(x) ? '<p class="iv-foot">Tip: type the units from the bill when you pay. You will see units and cost per unit here.</p>' : ''}
  </div>`;
};
function billCalUrl(b) {
  const rem = addDays(b.date, -2) < today() ? b.date : addDays(b.date, -2), d = rem.replace(/-/g, ''), d2 = addDays(rem, 1).replace(/-/g, '');
  const R = { weekly: 'FREQ=WEEKLY', monthly: 'FREQ=MONTHLY', '2m': 'FREQ=MONTHLY;INTERVAL=2', '3m': 'FREQ=MONTHLY;INTERVAL=3', '6m': 'FREQ=MONTHLY;INTERVAL=6', yearly: 'FREQ=YEARLY' }[b.repeat];
  const p = new URLSearchParams({ action: 'TEMPLATE', text: 'Pay ' + entryTitle(b), dates: d + '/' + d2, details: `Due ${fmtDate(b.date)}${b.ref ? '\nRef: ' + b.ref : ''}\n${b.estimated ? '' : money(b.amount) + '. '}Record it in Hisaab after paying.` });
  if (R) p.set('recur', 'RRULE:' + R);
  return 'https://calendar.google.com/calendar/render?' + p.toString();
}
function myBillsHtml() {
  const rows = allBillSids().map(({ sid, latest }) => {
    const cyc = billCycles(sid), paid = cyc.filter(c => c.paid > 0), l3 = paid.slice(-12);
    const avg = l3.length ? l3.reduce((a, c) => a + c.paid, 0) / l3.length : 0, lastP = paid[paid.length - 1];
    const spark = l3.length >= 2 ? (() => { const mx = Math.max(...l3.map(c => c.paid)); return `<span class="bl-spark" aria-hidden="true">${l3.slice(-6).map(c => `<i style="height:${Math.max(12, c.paid / mx * 100)}%"></i>`).join('')}</span>`; })() : '';
    return { latest, sid, avg, lastP, spark, open: cyc.some(c => c.open) };
  }).sort((a, b) => (b.open - a.open) || b.avg - a.avg);
  if (!rows.length) return '<div class="empty">No bills yet.</div>';
  return `<div class="card flush">${rows.map(r => `<button class="list-item" data-act="go" data-v="bill" data-p="${esc(r.sid)}">${entryIcon(r.latest)}
    <div class="li-main"><div class="li-title">${esc(entryTitle(r.latest))}</div><div class="li-sub">${r.avg ? 'avg ' + money(Math.round(r.avg)) : 'no payments yet'}${r.lastP ? ' · last ' + money(r.lastP.paid) : ''}${r.open ? '' : ' · stopped'}</div></div>
    ${r.spark}<span class="chev">›</span></button>`).join('')}</div>`;
}

// ---------------- Insights ----------------
function shiftYm(ym, n) { return addMonths(ym + '-01', n).slice(0, 7); }
function catOf(e) { return e.type === 'adjustment' ? '_unrec' : (e.categoryId || '_none'); }
function catName(id) { return id === '_unrec' ? 'Unrecorded (balance check)' : id === '_none' ? 'No category' : (cat(id)?.name || 'Deleted'); }
function bookName(id) { return id === '_unrec' ? 'Unrecorded (balance check)' : id === '_none' ? 'No area' : (book(id)?.name || 'Deleted'); }
function spendMonth(ym) { return ownSpending(...monthBounds(ym)); }
let insMonth = null;
// ---------------- Insights ----------------
// Each block uses the chart form that fits its job: a line for pace over time,
// a donut for share of the whole, tiles for a few areas, cards for projects,
// columns for months. Colours follow the entity (fixed slot order), text stays in text colours.
const IV_SLOTS = 5;
function shortMoney(v) {
  const a = Math.abs(v), s = v < 0 ? '−' : '';
  if (a >= 1e7) return s + (a / 1e7).toFixed(a >= 1e8 ? 0 : 1).replace(/\.0$/, '') + ' cr';
  if (a >= 1e5) return s + (a / 1e5).toFixed(a >= 1e6 ? 0 : 1).replace(/\.0$/, '') + ' lac';
  if (a >= 1e3) return s + (a / 1e3).toFixed(a >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return s + Math.round(a);
}
function ivDonut(slices, total) {
  const R = 42, C = 2 * Math.PI * R, gap = slices.length > 1 ? 2.2 : 0;
  let off = 0;
  const arcs = slices.map(s => {
    const len = Math.max(0, s.v / total * C - gap);
    const a = `<circle r="${R}" cx="60" cy="60" class="iv-arc" style="stroke:${s.color}" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" data-tip="${esc(s.name)}: ${esc(money(s.v))} (${Math.round(s.v / total * 100)}%)"/>`;
    off += s.v / total * C; return a;
  }).join('');
  return `<svg class="iv-donut" viewBox="0 0 120 120" role="img" aria-label="Share of spending by category"><g transform="rotate(-90 60 60)">${arcs}</g>
    <text x="60" y="57" class="iv-dc-v">${esc(shortMoney(total))}</text><text x="60" y="73" class="iv-dc-l">spent</text></svg>`;
}
function ivColumns(months, ym) {
  const W = 320, H = 110, top = 18, bot = 18, n = months.length, bw = Math.min(34, (W - 16) / n - 10);
  const max = Math.max(1, ...months.map(m => m.v)), avgv = months.reduce((a, m) => a + m.v, 0) / n;
  const cx = i => 8 + (i + 0.5) * (W - 16) / n, hgt = v => v / max * (H - top - bot);
  const bars = months.map((m, i) => {
    const h = Math.max(m.v ? 3 : 0, hgt(m.v)), on = m.m === ym;
    return `<g><rect x="${(cx(i) - bw / 2).toFixed(1)}" y="${(H - bot - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="4" class="iv-col ${on ? 'on' : ''}" data-tip="${esc(monthLabel(m.m))}: ${esc(money(m.v))}"/>
      ${on ? `<text x="${cx(i).toFixed(1)}" y="${(H - bot - h - 5).toFixed(1)}" class="iv-col-v">${esc(shortMoney(m.v))}</text>` : ''}
      <text x="${cx(i).toFixed(1)}" y="${H - 4}" class="iv-col-l ${on ? 'on' : ''}">${esc(monthLabel(m.m).slice(0, 3))}</text></g>`;
  }).join('');
  const ay = H - bot - hgt(avgv);
  return `<svg class="iv-cols" viewBox="0 0 ${W} ${H}" role="img" aria-label="Spending by month">
    <line class="iv-avg" x1="4" x2="${W - 4}" y1="${ay.toFixed(1)}" y2="${ay.toFixed(1)}"/>${bars}</svg>
    <div class="iv-legend"><span><i class="k-avg"></i>Average ${esc(money(Math.round(avgv)))}</span></div>`;
}
const ivInitials = n => { const w = String(n || '').replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(x => /^\p{L}/u.test(x)); return esc((w.slice(0, 2).map(x => x[0]).join('') || '?').toUpperCase()); };



// One row for a project: name, one useful fact (only if there is one), amount, ›
function projRow({ w, st }) {
  const fact = st.recPending ? `<span class="in">${money(st.recPending)} to get back</span>` : w.closed ? 'Finished' : '';
  return `<button class="list-item" data-act="go" data-v="work" data-p="${w.id}">
    <span class="ico av" aria-hidden="true">${esc((w.name.trim()[0] || '?').toUpperCase())}</span>
    <div class="li-main"><div class="li-title">${esc(w.name)}</div>${fact ? `<div class="li-sub">${fact}</div>` : ''}</div>
    <div class="li-amt">${money(st.total)}</div><span class="chev" aria-hidden="true">›</span></button>`;
}


// One tooltip for every chart: per-mark tips, and a crosshair on the pace line.
(function ivTooltip() {
  let tip;
  const show = (html, cx, cy) => {
    if (!tip) { tip = document.createElement('div'); tip.className = 'iv-tip'; document.body.appendChild(tip); }
    tip.innerHTML = html; tip.hidden = false;
    const w = tip.offsetWidth, x = Math.min(window.innerWidth - w - 8, Math.max(8, cx - w / 2));
    tip.style.left = x + 'px'; tip.style.top = Math.max(8, cy - tip.offsetHeight - 14) + 'px';
  };
  const hide = () => { if (tip) tip.hidden = true; document.querySelectorAll('.iv-spark .iv-cross').forEach(l => (l.style.display = 'none')); };
  const move = ev => {
    const t = ev.target;
    const mark = t.closest && t.closest('[data-tip]');
    if (mark && mark.closest('.iv-body')) { show(esc(mark.dataset.tip), ev.clientX, ev.clientY); return; }
    const sp = t.closest && t.closest('.iv-spark');
    if (sp) {
      const r = sp.getBoundingClientRect(), dim = Number(sp.dataset.dim), cur = sp.dataset.cur ? sp.dataset.cur.split(',').map(Number) : [], prev = sp.dataset.prev ? sp.dataset.prev.split(',').map(Number) : [];
      const d = Math.min(dim, Math.max(1, Math.round((ev.clientX - r.left) / r.width * (dim - 1)) + 1));
      const cross = sp.querySelector('.iv-cross'), px = 4 + (d - 1) / Math.max(1, dim - 1) * 312;
      cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.style.display = '';
      const lines = [`<b>Day ${d}</b>`];
      if (d <= cur.length) lines.push(`${esc(monthLabel(sp.dataset.ym).split(' ')[0])}: ${esc(money(cur[d - 1]))}`);
      if (prev.length && prev.some(v => v)) lines.push(`${esc(monthLabel(sp.dataset.prevym).split(' ')[0])}: ${esc(money(prev[d - 1] || 0))}`);
      show(lines.join('<br>'), ev.clientX, r.top);
      return;
    }
    hide();
  };
  document.addEventListener('pointermove', move, { passive: true });
  document.addEventListener('pointerdown', move, { passive: true });
  document.addEventListener('scroll', hide, { passive: true, capture: true });
})();

// ---------------- Welcome (first run) ----------------
let wiz = null;
function startWelcome() {
  wiz = { step: 1, connect: false,
    accounts: S.accounts.map(a => ({ id: a.id, name: a.name, bal: a.opening ? String(a.opening) : '' })),
    books: S.books.map(b => ({ id: b.id, name: b.name, on: true })) };
}
function readWiz() {
  if (!wiz) return;
  $$('[data-wa]').forEach(inp => { const a = wiz.accounts[+inp.dataset.i]; if (a) a[inp.dataset.wa] = inp.value; });
}
VIEWS.welcome = () => {
  if (!wiz) startWelcome();
  const st = wiz.step;
  const dots = `<div class="wdots" aria-label="Step ${st} of 4">${[1, 2, 3, 4].map(i => `<i class="${i <= st ? 'on' : ''}"></i>`).join('')}</div>`;
  if (st === 1) return `${dots}<div class="welcome">
    <h2>Welcome to Hisaab</h2>
    <p class="muted">Your money, and the people it involves, in one place.</p>
    <div class="wlist">
      <div><span class="ico" style="--c:var(--out)">−</span><div><b>What you spend</b><br><span class="muted small">Split by area, like Home, Office or Car</span></div></div>
      <div><span class="ico" style="--c:var(--in)">↙</span><div><b>Who owes you, and whom you owe</b><br><span class="muted small">With a clear statement to send on WhatsApp</span></div></div>
      <div><span class="ico" style="--c:var(--move)">↻</span><div><b>Money you'll get back</b><br><span class="muted small">From your office, company or anyone</span></div></div>
      <div><span class="ico" style="--c:var(--warn)">◷</span><div><b>Bills and payments due</b><br><span class="muted small">With reminders before the due date</span></div></div>
    </div>
    <p class="small muted">Everything stays on this phone. You can back it up to your own Google Drive.</p>
    <button class="btn primary block" data-act="wNext">Set up in 2 minutes</button>
    <button class="btn block mt" data-act="wSample">Try it with sample data first</button>
    <div class="row" style="justify-content:center;gap:18px;margin-top:12px"><button class="link" data-act="wRestore">Restore from a backup</button><button class="link" data-act="wSkip">Skip setup</button></div></div>`;
  if (st === 2) return `${dots}<div class="welcome">
    <h2>Where is your money today?</h2>
    <p class="muted small">Enter what's in each account right now. Rename, add or remove so the list matches yours. You can change this later.</p>
    <div class="card flush">${wiz.accounts.map((a, i) => `<div class="list-item">
      <input class="inp grow" data-wa="name" data-i="${i}" value="${esc(a.name)}" aria-label="Account name" placeholder="Account name">
      <input class="inp" style="width:120px;text-align:right" data-wa="bal" data-i="${i}" value="${esc(a.bal)}" inputmode="decimal" placeholder="0" aria-label="Balance">
      <button class="icon-btn" data-act="wDelAcc" data-i="${i}" aria-label="Remove">×</button></div>`).join('')}</div>
    <button class="btn sm mt" data-act="wAddAcc">+ Add account</button>
    <div class="btn-row mt"><button class="btn" data-act="wBack">Back</button><button class="btn primary" data-act="wNext">Next</button></div></div>`;
  if (st === 3) return `${dots}<div class="welcome">
    <h2>What do you spend on?</h2>
    <p class="muted small">Areas keep spending apart so you can compare, for example Home vs Office vs Car. Tap to turn off any you don't need. Categories like fuel and grocery are already set up.</p>
    <div class="chips">${wiz.books.map((b, i) => `<button class="chip ${b.on ? 'on' : ''}" data-act="wToggleBook" data-i="${i}">${b.on ? '✓ ' : ''}${esc(b.name)}</button>`).join('')}</div>
    <div class="row mt"><input class="inp grow" id="wNewBook" placeholder="Add an area, e.g. Farm, Shop"><button class="btn" data-act="wAddBook">Add</button></div>
    <div class="btn-row mt"><button class="btn" data-act="wBack">Back</button><button class="btn primary" data-act="wNext">Next</button></div></div>`;
  return `${dots}<div class="welcome">
    <h2>Keep a backup</h2>
    <p class="muted small">Your entries live only on this phone. If the phone is lost or Chrome's data is cleared, they are gone unless you back up.</p>
    ${driveClientId() ? `<div class="card"><b>Google Drive (automatic)</b><p class="muted small mt">Saves to a "Hisaab Backups" folder in your own Drive after each change. Hisaab can only see files it created.</p>
      <button class="btn primary block mt" data-act="wFinish" data-connect="1">Finish and connect Google Drive</button></div>` : ''}
    <div class="card"><b>Backup file</b><p class="muted small mt">Save one file to WhatsApp, email or USB, anytime from More → Backup.</p></div>
    <div class="btn-row"><button class="btn" data-act="wBack">Back</button><button class="btn ${driveClientId() ? '' : 'primary'}" data-act="wFinish">${driveClientId() ? 'Finish, back up later' : 'Finish'}</button></div></div>`;
};
async function finishWelcome(connect) {
  readWiz();
  const used = id => S.entries.some(e => e.accountId === id || e.toAccountId === id);
  const keep = [];
  for (const a of wiz.accounts) {
    const name = (a.name || '').trim(); if (!name) continue;
    const v = String(a.bal || '').trim() === '' ? 0 : evalAmount(a.bal);
    const opening = isNaN(v) ? 0 : v;
    if (a.id && acc(a.id)) { Object.assign(acc(a.id), { name, opening }); keep.push(a.id); }
    else { const id = uid(); S.accounts.push({ id, name, opening }); keep.push(id); }
  }
  S.accounts = S.accounts.filter(a => keep.includes(a.id) || used(a.id));
  if (!S.accounts.length) S.accounts.push({ id: uid(), name: 'Cash', opening: 0 });
  const usedB = id => S.entries.some(e => e.bookId === id);
  for (const b of wiz.books) { if (b.on && !b.id) S.books.push({ id: uid(), name: b.name }); }
  S.books = S.books.filter(b => usedB(b.id) || wiz.books.some(x => x.id === b.id && x.on) || !wiz.books.some(x => x.id === b.id));
  S.settings.last = {};
  S.settings.onboarded = true;
  wiz = null;
  await save();
  resetForm();
  setTab('home');
  if (connect) driveAuth('connect', true);
  else toast("You're set. Tap + to add your first entry");
}

VIEWS.backup = () => {
  const lb = S.settings.lastBackup;
  const d = S.settings.drive, cid = driveClientId();
  const fromConfig = !!(window.HISAAB_CONFIG && window.HISAAB_CONFIG.googleClientId);
  let drive;
  if (!cid) {
    drive = `<p style="margin-bottom:10px">Automatic backup to your own Google Drive needs a free Google Client ID (one-time setup). Put it in <b>config.js</b> on GitHub (recommended, works on any phone) or paste it here.</p>
      <div class="field"><input id="cidInp" placeholder="xxxx.apps.googleusercontent.com" autocomplete="off"></div>
      <button class="btn primary block" data-act="saveCid">Save Client ID</button>`;
  } else if (!d.connected) {
    drive = `<p style="margin-bottom:12px">Back up automatically to your own Google Drive, folder <b>Hisaab Backups</b>. The last ${KEEP_DAILY} days are kept.</p>
      <button class="btn primary block" data-act="driveConnect">Connect Google Drive</button>
      <button class="btn block mt" data-act="driveRestore">Restore from Google Drive</button>
      ${fromConfig ? '' : '<button class="link mt" data-act="clearCid">Change Client ID</button>'}`;
  } else {
    const status = d.needsReconnect ? '<span class="danger">Paused, reconnect needed</span>'
      : S.settings.driveDirty ? '<span class="warn">Changes waiting to back up</span>' : '<span class="in">Up to date</span>';
    drive = `<div class="dl"><span>Account</span><span>${esc(d.email || 'Connected')}</span></div>
      <div class="dl"><span>Last Drive backup</span><span>${d.lastBackup ? new Date(d.lastBackup).toLocaleString('en-GB') : 'not yet'}</span></div>
      <div class="dl"><span>Status</span><span>${status}</span></div>
      ${d.needsReconnect ? '<button class="btn primary block mt" data-act="driveReconnect">Reconnect Google Drive</button>' : ''}
      <label class="inline-check mt"><input type="checkbox" class="check" data-act="driveAutoToggle" ${d.auto ? 'checked' : ''}> Back up automatically</label>
      <div class="btn-row"><button class="btn primary" data-act="driveNow">Back up now</button><button class="btn" data-act="driveRestore">Restore</button></div>
      <button class="btn block mt" data-act="driveDisconnect">Disconnect</button>`;
  }
  return `<div class="sec-title">Google Drive</div>
  <div class="card">${drive}</div>
  <div class="sec-title">Backup file</div>
  <div class="card">
    <p style="margin-bottom:10px">A single file you can keep anywhere (WhatsApp to yourself, USB, email).</p>
    <p class="muted small" style="margin-bottom:12px">Last file backup: <b>${lb ? new Date(lb).toLocaleString('en-GB') : 'never'}</b></p>
    <button class="btn block" data-act="exportBackup">Full backup, with photos<span class="muted small" id="bkFull"></span></button>
    <button class="btn block mt" data-act="exportBackup" data-lite="1">Small backup, no photos<span class="muted small" id="bkLite"></span></button>
    <p class="muted small mt">Use the full one to move to a new phone. The small one is for sharing: it has every entry, but no photos and no PIN.</p>
  </div>
  <div class="card">
    <p style="margin-bottom:10px">Restore replaces everything on this device with the backup file.</p>
    <button class="btn block" data-act="pickRestore">Restore from backup file</button>
  </div>
  <div class="card">
    <button class="btn danger block" data-act="eraseAll">Erase all data on this device</button>
  </div>`;
};

VIEWS.security = () => {
  const on = !!S.settings.pinHash;
  return `<div class="card">
  ${on ? `<p style="margin-bottom:12px">PIN is <b>on</b> (${S.settings.pinLen || 4} digits). ${S.settings.lockOpen ? `It is asked when you open the app and after ${S.settings.lockAfter} seconds away.` : 'It is asked only when you tap the eye to show balances. Tap the eye again to hide them at once.'}</p>
    <div class="btn-row"><button class="btn" data-act="setPin">Change PIN</button><button class="btn danger" data-act="removePin">Turn off</button></div>`
  : `<p style="margin-bottom:12px">Lock the app with a 4 or 6 digit PIN. If you forget it, the only way back in is erasing data on this phone and restoring a backup.</p>
    <button class="btn primary block" data-act="setPin">Set PIN</button>`}
  </div>
  ${on && !S.settings.lockOpen ? `<div class="card"><b>After I show balances, hide them</b><div class="opt3">${[[10, 'After 10 min away'], [60, 'After 1 hour away'], [0, 'Only when I tap the eye']].map(([v, l]) => `<button class="opt ${showMins() === v ? 'on' : ''}" data-act="showMinsSet" data-v="${v}" aria-pressed="${showMins() === v}">${l}</button>`).join('')}</div></div>` : ''}
  ${on ? `<div class="card"><div class="row"><div class="grow"><b>Ask every time I open the app</b><div class="muted small">${S.settings.lockOpen ? 'On. Nobody can see anything without your PIN.' : 'Off. Anyone holding your unlocked phone can see spending and bills, but not balances.'}</div></div><button class="btn sm ${S.settings.lockOpen ? '' : 'primary'}" data-act="lockOpenT">Turn ${S.settings.lockOpen ? 'off' : 'on'}</button></div></div>` : ''}
  ${on ? `<div class="card"><div class="row"><div class="grow"><b>Fingerprint</b><div class="muted small">${S.settings.bioId ? 'On. Your PIN still works.' : 'Unlock with your fingerprint instead of typing the PIN.'}</div></div>
    ${S.settings.bioId ? '<button class="btn sm" data-act="bioOff">Turn off</button>' : '<button class="btn sm primary" data-act="bioOn">Turn on</button>'}</div></div>` : ''}`;
};

// ---------------- How to use (plain guide with examples) ----------------
const HELP = [
  ['Start here', [
    ['What is Hisaab for?', `<p>Hisaab keeps <b>your own spending</b> separate from money that only passes through your hands: loans, money the office will pay back, money you give someone to spend for you. So "Spent" always shows what really came out of your pocket.</p>`],
    ['First 5 minutes', `<ol><li>Open <b>☰ → Accounts</b> and type how much is in Cash, Bank, Easypaisa, JazzCash today.</li><li>Open <b>People</b> and add your family, friends, colleagues and the office. Pick the right type for each (see <b>Which type to choose for a person</b>).</li><li>Open <b>☰ → Areas</b> and add parts of your life you want totals for, e.g. <i>Home, Office, Car, Govt vehicle, Cat</i>.</li><li>Set up <b>☰ → Backup</b> so you never lose your records.</li></ol>`],
    ['The 4 tabs at the bottom', `<p><b>Home</b>: what is left and how long it lasts, bills due, recent entries.<br><b>People</b>: everyone you deal with and who owes whom.<br><b>+</b>: add anything.<br><b>Bills</b>: what to pay now, what comes later, and money you are waiting for.<br><b>Insights</b>: where your money went.</p><p><b>☰</b> (top left of Home) has everything else: budgets, accounts, backup, settings. <b>🔥</b> (top right) is your streak.</p>`]
  ]],
  ['Everyday spending', [
    ['Quick line: type or say it', `<p>On Home, type in <b>What did you spend?</b> or use the microphone on your keyboard. Check the line that appears, then <b>Save</b>.</p><p class="ex">rice 350<br>rice 350, chips 30<br>rice 5 kg 1200<br>Ali returned 11000<br>gave Ali 5000<br>top up 20000<br>withdrew 20000<br>oil change 2000 office</p>`],
    ['Shopping lists', `<p><b>☰ → Shopping lists</b>, or the basket on Home. Keep one list for each kind of shopping, such as Vegetables. Tick what you need, tap <b>Send on WhatsApp</b>. After it is bought, tap <b>Bought</b> and type one total. The items go into the note, so you can search them later. The list stays for next time.</p>`],
    ['Last time I bought this', `<p>Pick a category, or type a note such as LPG, and one line shows what you bought last time, the price and how many days ago. Tap <b>Use</b> to copy its note, then change what is different.</p>`],
    ['Add something I paid for myself', `<p><b>+</b> → type the amount → pick a category → <b>Save</b>. Nothing else is needed.</p><p class="ex">Example: Fuel Rs 4,500 from cash. Type 4500, tap <b>Fuel</b>, Paid from <b>Cash</b>, Save.</p>`],
    ['The Add screen', `<p>The arrows at the top choose the kind: <b class="in">↓ Income</b>, <b class="out">↑ Expense</b>, <b style="color:var(--move)">⇅ Transfer</b> between your own accounts. Type the amount, write a short note, tap the date chip to change the day, tap a category tile, then <b>✓</b>. An expense needs a category.</p><p><b>Notes remember</b>: start typing and earlier notes appear with their amount; tap one to fill the note, category and area. A new note you type also picks the category it was used with before.</p><p>The account chip opens a list of your accounts with icons and balances; <b>+ Add account</b> is at the bottom. The other chips change the area and project. A bill due in the next 3 days shows as a tile with a <b>DUE</b> mark.</p><p>Keypad: <b>⌫</b> deletes, hold it to clear. <b>000</b> adds three zeros (5 → 5,000). <b>+</b> adds up items. <b>Person</b> moves the amount to someone (loan, money for family); <b>Mine</b> brings it back. <b>Clear</b> empties the amount.</p><p><b>⋯</b> top right: receipt photo, snap now and fill later, paste bank SMS, <b>Not paid yet</b>, <b>Regular payment</b>, save and add another. Closing with an amount typed asks before throwing it away.</p>`],
    ['Money I spend for work and claim later', `<p>Open <b>☰ → Areas</b>, edit the area (for example Govt vehicle, Govt residence or Office) and tick <b>Official: I pay now and claim it back later</b>, then choose the person you claim it from.</p><p>From then on every expense in that area is saved as a <b>claim</b> from that person. A green chip shows "Claim from …"; tap it when you paid from your own pocket.</p><p>That person's page shows <b>Official claims</b> (split by area) apart from <b>Personal</b> money such as a loan to them or a payment they asked you to make. When the money comes, tap <b>They paid back</b>.</p><p class="ex">Example: vehicle repair Rs 20,000 paid through your driver. Area Govt vehicle is official, claimed from the officer who reimburses you. The officer's page shows Official claims Rs 20,000 · Govt vehicle.</p>`],
    ['Submit a claim and mark it received', `<p>Open the person you claim from. <b>Official claims</b> lists what is not claimed yet. Tap <b>Submit claim</b>, tick the items you are sending and pick the date: they are marked <b>claimed</b>. <b>Claim list</b> sends the list on WhatsApp or as a PDF with the total.</p><p>When the money comes, tap <b>Received</b> next to that claim. A part payment leaves the rest open and shows "Rs … left". Every claim needs a category, so the list is clear.</p>`],
    ['Office cash (money that is not mine)', `<p>If you keep an imprest or office cash, add it as an account and tick <b>Office cash (not my money)</b>. Spending from it is not counted in your own Spent, and its balance is left out of your total in ☰.</p>`],
    ['Fix several entries at once', `<p><b>All entries → Select</b>, tap the entries (or <b>All</b>), then <b>Change…</b> to set the area, project, category or who pays it back for all of them. Tick <b>Official claim</b> to turn them into claims.</p><p>To combine two areas or categories, edit one and use <b>Merge</b>. An area for work that ends (a house repair) can be <b>turned into a project</b> from the same place.</p>`],
    ['Check your data', `<p>When something makes your totals wrong, Home shows <b>Check your data</b>: accounts below zero, "Before Hisaab" used for recent payments, expenses without a category or area, a bill already paid but not linked, phone numbers in the wrong format. Each item opens where you fix it.</p>`],
    ['Several items in one entry', `<p>Type them with +: <b>1200+350+80</b>. The app adds them up and shows the total.</p>`],
    ['Keep a receipt photo', `<p>On the Add screen tap <b>⋯ → Snap receipt now, fill details later</b> to take the photo now and add the details later. Or tap <b>⋯ → Attach receipt photo</b> while adding. To send it to someone, open the entry → <b>Share receipt</b>.</p>`],
    ['Something I enter often (fuel, milk)', `<p>Nothing to set up: after you enter it twice it appears on Home under <b>Add again</b>. Tap it, check the amount, Save. To keep one there always, open any such entry → <b>Pin to Home</b>. <b>Edit</b> next to Add again removes pins. <b>Copy for today</b> in any entry repeats it once.</p>`],
    ['Area: Home, Office, Car…', `<p>The Area chip under the amount fills itself from the category: Fuel goes where you usually put fuel (e.g. Car), Grocery goes to Home. It never copies the area of your last entry. With no history it stays <b>None</b>; change it in one tap.</p><p class="ex">Example: Fuel for the govt vehicle → Area <i>Govt vehicle</i>. Next time you tap Fuel, Govt vehicle is already filled.</p>`],
    ['I saved or deleted something by mistake', `<p>Right after saving, tap <b>Undo</b> in the message at the bottom. Later, open the entry → <b>Edit</b> or <b>Delete</b>. Deleted entries wait 30 days in <b>☰ → Recently deleted</b>: tap <b>Restore</b> to bring one back.</p>`]
  ]],
  ['Family, friends and loans', [
    ['I spent on a family member (not coming back)', `<p>Open the person in <b>People</b> → <b>I gave / paid</b> → amount → <b>Not coming back</b> → category chip → ✓. Or on <b>+</b> type the amount and tap the <b>people key</b> on the keypad to pick the person.</p><p class="ex">Example: Ali's school fee Rs 6,500. It counts as your spending, and Insights → <b>Spent on people</b> shows how much went to Ali this month. Ali owes you nothing.</p>`],
    ['I lent money', `<p>Open the person in <b>People</b> → <b>I gave / paid</b> → <b>Coming back</b> → Save. (Same from + → amount → <b>people key</b>.) Their page shows "owes you".</p><p class="ex">Example: Lent Kashif Rs 10,000. People shows Kashif owes you Rs 10,000.</p>`],
    ['I borrowed money', `<p>Open the person → <b>I received</b> → <b>Lending me</b> → Save. (Same from + → <b>↓ Income</b> → amount → <b>people key</b>.) Their page shows "you owe".</p>`],
    ['I am paying back what I owe', `<p>Open the person → <b>I gave / paid</b> → <b>Paying back what I owe</b> (shown only when you owe them).</p>`],
    ['Someone paid me back', `<p>Open the person → <b>They paid me back</b>. The full amount is filled in; type over it if they paid only part.</p>`],
    ['A friend paid for me (I owe him)', `<p>Open the friend in <b>People</b> → <b>I received</b> → <b>Paid for me</b>, then enter the amount and pick what it was. The account chip shows <b>Paid by</b> the friend. It counts as your spending and shows that you owe him.</p><p class="ex">Example: Kashif paid your dinner Rs 1,200 → Spent +1,200, you owe Kashif Rs 1,200.</p>`],
    ['I gave someone money to buy things for me', `<p>Open the person → <b>I gave / paid</b> → <b>To spend for me</b>.</p><p>When they tell you what they bought: <b>+</b> → amount → category → tap the account chip and pick that person (listed under "Money I gave them to spend"). Or on their page → <b>I received</b> → <b>They spent some of it for me</b>.</p><p>When they return the change: their page → <b>I received</b> → <b>Returning unused money</b>.</p><p class="ex">Example: Gave your brother Rs 5,000 for groceries. He spent Rs 4,200 and returned Rs 800. Spent shows Rs 4,200, and your brother's balance returns to zero.</p>`],
    ['Which type to choose for a person', `<p>The type only decides which option is already selected when you add money for them. You can change it on any entry.</p><p><b>Family / relative</b>: money you spend on them is not paid back (fees, gifts, treats).<br><b>Friend</b>: money you give is a loan that comes back.<br><b>Spends money for me</b>: you hand them cash to buy things or pay for work for you; they bring back bills or the change.<br><b>Office / company (pays me back)</b>: you spend on their work and they reimburse you.<br><b>Other</b>: shops, landlord, anyone else.</p><p class="ex">Example: Your brother → Family. Your driver who buys fuel with your cash → Spends money for me. Your department → Office / company.</p>`],
    ['See everything with one person', `<p>Open <b>People</b> → tap the name. The top shows what they owe or you owe, and the button you are most likely to need. Below is one history list: each item has a tag such as <b>not back yet</b>, <b>Rs … left</b>, <b>claimed</b> or <b>paid back</b>.</p><p><b>⋯</b> at the top has Edit, reminder and statement. Old entries open in the same person screen when you edit them, so a loan stays a loan.</p>`],
    ['Remind someone on WhatsApp', `<p>Open the person → <b>Remind on WhatsApp</b>. It writes a short polite message with the personal amount they owe (official claims are left out). You can change it before sending.</p>`],
    ['Send a statement on WhatsApp', `<p>Open the person → <b>Share</b> → WhatsApp message or PDF.</p>`],
    ['They promised to pay by a date', `<p>Open the person → <b>Edit</b> → <b>Payment promised by</b>. Home reminds you when the date passes.</p>`]
  ]],
  ['Office money', [
    ['I paid for office work and will be reimbursed', `<p>Open <b>Office</b> in People → <b>I gave / paid</b> → amount → <b>Coming back</b> (already selected for an office) → category and note chips → ✓. Or on <b>+</b> type the amount and tap the <b>people key</b>. It does not count as your spending.</p><p class="ex">Example: Office roof repair Rs 25,000. Office page shows "To get back Rs 25,000".</p>`],
    ['I paid for office work and will NOT be reimbursed', `<p>Same, but choose <b>Not coming back</b>. It counts as your spending, tagged Office.</p>`],
    ['The office paid me back', `<p>Open Office in People → <b>I received</b> → <b>Paying back items</b> → Save. Then check which items the money covers. Each item closes on its own; a part payment leaves the rest open. If they paid more than the items, the extra reduces what they owe.</p>`],
    ['I will never get it back', `<p>Open the item → <b>Won't get it back</b>. From then on it counts as your own spending.</p>`],
    ['Group costs of one job or site', `<p><b>☰ → Projects</b> → add one (e.g. "Canal bank repair"). Then pick it on the <b>Project</b> line under Area when adding entries (it shows once you have an open project, and always starts at None). The project page shows the total, your own share vs what will be repaid, what it went on, month by month, and cash still with your people. Add an <b>Estimate / budget</b> (Edit) to see how much of it is used. On the project page: <b>+ Spent</b>, <b>Gave to spend</b> (cash to someone for this project), <b>Got paid back</b>, and entries by month with filters. <b>Mark as finished</b> when done.</p>`]
  ]],
  ['Bills', [
    ['Add a monthly bill', `<p><b>Bills → + Add</b> opens the same keypad screen as spending. At the top choose <b>Bill to pay</b> or <b>Coming in</b>. Type the amount and the name (e.g. LESCO electricity), then set the due date, <b>Repeats</b> (every month…) and the account. Tap a category tile and ✓.</p><p>Turn on <b>Remind me</b> to add the due date to your phone calendar.</p>`],
    ['Regular payments (rent, fees, salary to staff)', `<p>For a payment that is not a bill but comes every month, open <b>⋯ → Regular payment</b> while adding it. Insights → <b>Bills &amp; regular</b> then counts it with your bills, so you see your fixed monthly costs.</p>`],
    ['Track a vehicle (fuel, km per litre)', `<p>Make a project for the vehicle (e.g. "Govt vehicle") and tick <b>This is a vehicle</b>. When you add fuel with that project, type the <b>litres</b> and the <b>odometer</b> reading. The project page then shows km per litre, cost per km, km driven and a fuel log. Repairs on the same project count in the cost per km.</p>`],
    ['Stop or delete a bill', `<p>Open <b>Bills</b>, tap the bill, then <b>Stop</b>. No more reminders come. Payments you already recorded stay.</p>`],
    ['I already paid a bill', `<p>Open <b>Bills</b>, tap the bill, then <b>Already paid</b>. If the payment is in Hisaab, pick it from the list and it is not counted twice. If not, type the amount and the day. No bill this month? Tap <b>No bill this time</b>.</p>`],
    ['My bill amount changes every month', `<p>Leave the amount empty when you add the bill. Hisaab reminds you of the date and never guesses the amount. Type the real amount when you pay. Tap a bill to see every past month.</p>`],
    ['Reference no. and transaction ID', `<p>Add the <b>Reference / consumer no.</b> from the printed bill once (edit the bill). When you pay, tap <b>Copy</b> and paste it in your bank app.</p><p>After paying, add the bank's <b>Transaction ID</b> and, for electricity, gas or water, the <b>units</b>. Search in All entries finds both.</p>`],
    ['Add a payment from a bank SMS', `<p>Long-press the bank or wallet SMS → <b>Share</b> → <b>Hisaab</b> (the app must be installed to the home screen). Or copy the SMS and on the Add screen tap the <b>receipt icon</b> at the top (or <b>⋯ → Paste bank SMS</b>).</p><p>The amount, date, name, account and transaction ID fill in. Pick the account once for each A/C number; next time it is picked for you. If it matches a bill, the bill is marked paid. Sharing the same SMS twice will not add it twice.</p>`],
    ['I paid a bill from the + button', `<p>When a bill is due within a week, <b>Paying a bill?</b> appears in the form. Tap the bill: the amount fills in and the bill is marked paid. No double counting.</p>`],
    ['Money I am waiting for (TA, arrears)', `<p><b>Bills → Money coming in → + Add</b>. Or <b>+ → ↓ Income</b> → <b>⋯ → Not received yet</b>. It is listed in Bills under <b>Money coming in</b>; when it arrives tap <b>Received</b>.</p>`]
  ]],
  ['Seeing where money went', [
    ['Spending for a week, month or custom dates', `<p>On Home tap the period name (<b>This month ▾</b>) → This week, Last week, Last month, a past month or Custom dates. Use ‹ › to step back and forward.</p>`],
    ['Export to Excel or PDF', `<p><b>☰ → All entries</b> → set the month and filters → <b>Export</b> → Excel file (.csv) or PDF. An account's statement has its own <b>Export</b> under the account name. In Insights, <b>Share summary on WhatsApp</b> sends the month in a few lines.</p>`],
    ['What Insights shows', `<p>One answer: will the salary last? It shows the day the money runs out, or what is left, then where it went: <b>fixed costs</b>, <b>office and lent</b> (to get back) and <b>everything else</b>. Tap a line for its entries. <b>See categories</b> opens the full list.</p><p>The month starts on the date of your <b>Salary</b> income entry and runs until the next one. Comparisons use the same number of days.</p>`],
    ['Set a budget', `<p><b>☰ → Budgets</b> → <b>Set a monthly budget</b> for all spending, or <b>+ Budget for a category or area</b> (e.g. Fuel Rs 8,000). The line on each bar shows how far through the month you are: if the bar passes it, you are spending too fast.</p>`],
    ['Calendar view of entries', `<p><b>☰ → All entries → Calendar</b> shows the month as days. A day with entries shows its total; a dashed day has nothing recorded: tap it to add. <b>List</b> goes back to entries grouped by day.</p>`],
    ['Daily reminder to write entries', `<p><b>☰ → Daily reminder</b> adds a repeating reminder at 8:15 pm to your phone calendar. If yesterday has nothing recorded, Home asks <b>Add</b> or <b>Nothing spent</b>.</p>`],
    ['Project running total', `<p>A project page shows when it started, how many days so far and a line of the running total. Pick <b>This month</b>, <b>Last month</b> or <b>Last 30 days</b> to see one period. <b>Pin to Home</b> keeps its total on Home.</p>`],
    ['Get the newest version', `<p>When a new version is out, a bar at the top says so: tap <b>Update</b>. Or open <b>☰ → Check for update</b>. Your entries are not touched.</p>`],
    ['What is the 🔥 streak?', `<p>Days in a row with something recorded. On a day with no spending tap <b>Nothing spent today</b>. Hollow dots are missed days: tap one to fill it in.</p>`]
  ]],
  ['Cash, bank and accounts', [
    ['Moving money between my accounts', `<p><b>+ → Transfer</b> → from → to → amount. Example: ATM withdrawal from Bank to Cash. It is not spending.</p>`],
    ['Top-up: money from outside Hisaab', `<p>For money you do not track here, such as savings. Moved into cash or bank: <b>+ → ↓ Income → Top-up</b>. Paid a shop from it directly: add the expense and choose <b>Paid from → Top-up</b>. Paid from both: choose <b>Part from Top-up</b> and type that part. It is never counted as income. Moving money out: <b>Transfer → To → Put away</b>.</p>`],
    ['Evening cash check', `<p>After you withdraw cash, Home asks from 8 pm how much cash you have. If some is missing, choose where it went. It stops when your cash matches.</p>`],
    ['My cash or bank does not match', `<p><b>☰ → Accounts</b> → tap the account. Its statement shows every entry with the balance after it, month by month, so you can compare with your bank app. If it still differs, tap <b>Fix balance</b>, type what is really there, and one adjustment entry corrects it.</p>`],
    ['Old loans from before I used Hisaab', `<p>Add them as normal and, in Paid from / From account, choose <b>Old amount, from before I used Hisaab</b>. The person's balance updates without changing your cash.</p>`]
  ]],
  ['Keeping your data safe', [
    ['Where is my data kept?', `<p>On this phone, inside the browser you opened Hisaab with. Another browser, another phone, or an Incognito tab starts empty. Clearing Chrome's "site data" erases it. That's why backup matters.</p>`],
    ['Turn on automatic backup', `<p><b>☰ → Backup &amp; restore → Google Drive</b>. After that every change is saved to the "Hisaab Backups" folder in your Drive. The ☰ menu shows "Backed up today" when it's working.</p><p>Drive keeps one file per day for the last 15 days, so you can go back to an earlier day. Backup runs while the app is open; changes made offline are sent the next time you open it online. If changes wait more than a day, Home shows <b>Changes not backed up</b>: tap it. If Google asks you to sign in again, Home shows <b>Backup paused</b>: tap it once.</p>`],
    ['I see the Welcome screen and my entries are gone', `<p>Don't enter new balances yet. First, open Hisaab the same way as before (same icon, same browser, same link). If it's still empty, on the Welcome screen tap <b>Restore from backup</b> and choose Google Drive or your backup file.</p>`],
    ['Private view: hide balances from others', `<p>The <b>eye</b> at the top of Home. Hisaab always opens with balances, income, top-ups, loans and projects hidden; only spending shows. Tap the eye and enter your PIN to see everything. It hides again when the app closes or locks.</p><p>If the Home area has a monthly budget (<b>☰ → Budgets</b>), Home shows what is left of it.</p>`],
    ['Small backup without photos', `<p><b>☰ → Backup &amp; restore → Small backup</b> has every entry but no photos, so the file stays small enough to send.</p>`],
    ['Lock the app with a PIN or fingerprint', `<p><b>☰ → App lock → Set PIN</b>: type 4 digits (or tap "Use 6 digits"), then type it again. It moves on by itself, no OK button. Then you can turn on <b>fingerprint</b>. The app opens without asking; the PIN or fingerprint is needed only to show balances. They stay shown until you are away for 10 minutes; you can change that there. To be asked at every opening, turn on <b>Ask every time I open the app</b> there. <b>☰ → Lock now</b> locks it straight away.</p><p>After 5 wrong tries the keypad waits 30 seconds. A forgotten PIN can't be recovered: erase data on the phone and restore your backup.</p>`]
  ]],
  ['Settings', [
    ['Bigger text, dark mode, currency', `<p><b>☰ → Preferences</b>: Appearance (same as phone, light, dark), Text size, Currency symbol, Number style (12,50,000 or 1,250,000).</p>`],
    ['Shortcuts on my home screen', `<p>Long-press the Hisaab icon for <b>Add expense</b>, <b>Bills</b> and <b>People</b>.</p>`],
    ['Add or rename categories and areas', `<p><b>☰ → Categories</b> or <b>☰ → Areas</b>. You can also tap <b>+ New</b> right in the form. A category or account can have its own icon: pick one when you edit it.</p>`]
  ]],
  ['Words used', [
    ['Spent', `<p>Only your own money: things you paid for yourself or others without getting it back, plus items written off. Loans, office claims and transfers are not counted.</p>`],
    ['To get back / owes you', `<p>Money that will come back to you, from a person or the office.</p>`],
    ['You owe', `<p>Money you borrowed, or that someone paid for you.</p>`],
    ['Account, Category, Area, For whom', `<p><b>Account</b>: where money sits (Cash, Bank). <b>Category</b>: what it was. <b>Area</b>: which part of life. <b>For whom</b>: the person it was for.</p>`]
  ]]
];
VIEWS.help = () => `<input class="inp" placeholder="Search help, e.g. loan, bill, backup" data-hq="1" style="margin-bottom:12px">
  <div id="helpBody">${HELP.map(([sec, items]) => `<div class="hsec"><div class="sec-title">${sec}</div>${items.map(([q, a]) => `<details class="hq"><summary>${q}</summary><div class="ha">${a}</div></details>`).join('')}</div>`).join('')}</div>
  <div class="empty" id="helpNone" hidden>Nothing found. Try another word.</div>
  <p class="muted small mt">Still stuck? Open the screen you're on and try it with a small amount. Undo takes it back.</p>`;
function filterHelp(q) {
  q = q.trim().toLowerCase(); let any = false;
  $$('#helpBody .hsec').forEach(sec => {
    let secAny = false;
    sec.querySelectorAll('.hq').forEach(d => { const hit = !q || d.textContent.toLowerCase().includes(q); d.hidden = !hit; d.open = !!q && hit; if (hit) secAny = true; });
    sec.hidden = !secAny; if (secAny) any = true;
  });
  $('#helpNone').hidden = any;
}

// ---------------- Sheet (modal) ----------------
let sheetOpen = false;
let sheetSnap = null;
const sheetVals = () => [...document.querySelectorAll('#sheet input, #sheet select, #sheet textarea')].map(x => x.type === 'checkbox' ? x.checked : x.value).join('\u0001');
function openSheet(html) {
  $('#sheet').innerHTML = html;
  $('#sheetWrap').classList.remove('mid'); $('#sheetWrap').hidden = false;
  sheetOpen = true;
  // editors (sheets with a Save button) ask before throwing away changes
  sheetSnap = $('#sheet [data-act^="save"]') ? sheetVals() : null;
}
function userCloseSheet() {
  if (sheetSnap !== null && sheetVals() !== sheetSnap && !$('#sheet .discardbar')) {
    $('#sheet').insertAdjacentHTML('afterbegin', `<div class="discardbar" role="alert"><span>Discard your changes?</span><button class="btn sm" data-act="keepEditing">Keep editing</button><button class="btn sm danger" data-act="discardSheet">Discard</button></div>`);
    $('#sheet').scrollTop = 0; return false;
  }
  closeSheet(); return true;
}
function closeSheet() {
  sheetSnap = null;
  $('#sheetWrap').hidden = true;
  $('#sheet').innerHTML = '';
  sheetOpen = false;
  if (confirmBox._res) { const r = confirmBox._res; confirmBox._res = null; r(false); }
}
function sheetHead(t) { return `<h3><span>${t}</span><button class="close" data-act="closeSheet" aria-label="Close">×</button></h3>`; }

function confirmBox(title, msgHtml, okText = 'Confirm', danger = false, cancelText = 'Cancel') {
  return new Promise(res => {
    openSheet(`${sheetHead(esc(title))}<p style="margin-bottom:16px">${msgHtml}</p>
      <div class="btn-row"><button class="btn" data-act="closeSheet">${esc(cancelText)}</button><button class="btn ${danger ? 'danger' : 'primary'}" data-act="confirmOk">${esc(okText)}</button></div>`);
    confirmBox._res = res;
  });
}

// Entry detail
async function openEntry(id) {
  const e = S.entries.find(x => x.id === id);
  if (!e || hid(e)) return;
  const rows = [];
  const dl = (k, v) => { if (v !== '' && v != null) rows.push(`<div class="dl"><span>${k}</span><span>${v}</span></div>`); };
  dl('Type', esc(e.draft ? 'Incomplete (draft)' : typeLabel(e.type)));
  dl('Amount', e.estimated ? 'When the bill comes' : `<b>${money(e.amount)}</b>`);
  dl(e.type === 'expected' ? 'Expected on' : 'Date', fmtDate(e.date));
  if (e.type === 'expected') dl('Direction', e.direction === 'out' ? 'I will pay' : 'I will receive');
  if (e.topup && !priv()) dl('Paid from', 'Top-up');
  if (topOf(e) && !e.topup && !priv()) dl('From Top-up', money(topOf(e)));
  if (e.type === 'putaway') dl('To', 'Outside Hisaab');
  if (e.accountId && !priv()) dl(e.type === 'transfer' ? 'From' : 'Account', esc(acc(e.accountId)?.name || '—') + (topOf(e) && !e.topup ? ' · ' + money(accPart(e)) : ''));
  if (e.toAccountId) dl('To', esc(acc(e.toAccountId)?.name || '—'));
  if (e.viaPersonId && !priv()) dl('Paid by', esc(person(e.viaPersonId)?.name || '—'));
  if (e.personId) dl(e.type === 'recoverable' ? 'Get back from' : 'Person', esc(person(e.personId)?.name || '—'));
  if (e.bookId) dl('Area', esc(book(e.bookId)?.name || '—'));
  if (e.categoryId) dl('Category', `${esc(cat(e.categoryId)?.name || '—')} <button class="link small" data-act="catEntries" data-c="${e.categoryId}">all ›</button>`);
  if (e.workId) dl('Project', esc(work(e.workId)?.name || '—'));
  if (e.dueDate) dl('Return by', fmtDate(e.dueDate));
  if (REPEAT_LBL[e.repeat]) dl('Repeats', REPEAT_LBL[e.repeat]);
  if (e.note && e.note.trim().toLowerCase() !== entryTitle(e).trim().toLowerCase()) dl('Note', esc(e.note));
  const actions = [], minor = [];
  if (!e.draft && ['expense', 'income', 'recoverable', 'transfer', 'lent', 'advance'].includes(e.type)) minor.push(`<button class="link" data-act="copyEntry" data-id="${e.id}">Copy for today</button>`);
  if (!e.draft && e.type === 'expense') { const pinned = S.templates.some(t => t.name.toLowerCase() === entryTitle(e).toLowerCase()); minor.push(`<button class="link" data-act="pinEntry" data-id="${e.id}">${pinned ? 'Unpin' : 'Pin to Home'}</button>`); }
  if (!e.draft && e.type === 'expense' && !isRegular(e) && fixedIds(cycles().length ? cyclePer(cycleStartFor(e.date)) : null).has(e.id)) minor.push(`<button class="link" data-act="notFixed" data-id="${e.id}">Not a fixed cost</button>`);
  if (e.receipt && navigator.share) minor.push(`<button class="link" data-act="shareReceipt" data-id="${e.id}">Share receipt</button>`);
  let extra = '';
  if (e.type === 'recoverable' && !e.draft) {
    const ri = recInfo(e);
    dl('Status', `<span class="badge ${ri.status}">${STATUS_LBL[ri.status] || ri.status}</span>`);
    dl('Paid back', money(ri.recovered));
    if (ri.writtenOff) dl('Written off', `${money(ri.writtenOff)} on ${fmtDate(e.writtenOff.date)}`);
    dl('Remaining', `<b>${money(ri.remaining)}</b>`);
    const recs = live().filter(x => x.type === 'recovery' && (x.allocations || []).some(a => a.id === e.id));
    if (recs.length) extra += `<div class="sec-title">Paid back so far</div><div class="card flush">${recs.map(r => { const a = r.allocations.find(a => a.id === e.id); return `<button class="list-item" data-act="openEntry" data-id="${r.id}"><div class="li-main"><div class="li-title">${fmtDate(r.date)}</div><div class="li-sub">${esc(acc(r.accountId)?.name || '')}</div></div><div class="li-amt in">${money(a.amount)}</div></button>`; }).join('')}</div>`;
    if (ri.remaining > 0) { actions.push(`<button class="btn primary" data-act="recoverOne" data-id="${e.id}">They paid back</button>`); minor.push(`<button class="link" data-act="writeOff" data-id="${e.id}">Won't get it back</button>`); }
    if (e.writtenOff) minor.push(`<button class="link" data-act="undoWriteOff" data-id="${e.id}">Undo write-off</button>`);
  }
  if (e.type === 'recovery') {
    extra += `<div class="sec-title">Applied to</div><div class="card flush">${(e.allocations || []).map(a => { const r = S.entries.find(x => x.id === a.id); return `<div class="list-item"><div class="li-main"><div class="li-title">${r ? esc(entryTitle(r)) : 'Deleted item'}</div><div class="li-sub">${r ? fmtDate(r.date) : ''}</div></div><div class="li-amt">${money(a.amount)}</div></div>`; }).join('') || '<div class="empty">None</div>'}</div>`;
  }
  if (e.type === 'expected' && !e.draft) {
    const xi = expectedInfo(e);
    dl('Settled so far', money(xi.got));
    if (!e.estimated) dl('Remaining', money(xi.rem));
    if (!xi.closed) { actions.push(`<button class="btn primary" data-act="payExpected" data-id="${e.id}">${e.direction === 'out' ? 'Pay' : 'Receive'}</button>`); minor.push(`<button class="link" data-act="closeExp" data-id="${e.id}">Mark done</button>`); }
    else if (e.closed) actions.push(`<button class="btn" data-act="reopenExp" data-id="${e.id}">Reopen</button>`);
  }
  if (e.linkExpected) { const x = S.entries.find(y => y.id === e.linkExpected); if (x) dl(x.direction === 'out' ? 'For bill' : 'For expected', esc(entryTitle(x)) + ' · ' + monthLabel(x.date.slice(0, 7))); }
  if (e.ref) dl('Reference no.', `${esc(e.ref)} <button class="link small" data-act="copyRef" data-v="${esc(e.ref)}">Copy</button>`);
  if (e.txId) dl('Transaction ID', `${esc(e.txId)} <button class="link small" data-act="copyRef" data-v="${esc(e.txId)}">Copy</button>`);
  if (e.units) dl('Units used', String(e.units) + (e.amount ? ' · ' + money(Math.round(e.amount / e.units * 10) / 10) + ' per unit' : ''));
  if (TYPES[e.type]) actions.push(`<button class="btn ${e.draft ? 'primary' : ''}" data-act="editEntry" data-id="${e.id}">${e.draft ? 'Complete' : 'Edit'}</button>`);
  minor.push(`<button class="link danger" data-act="deleteEntry" data-id="${e.id}">Delete</button>`);
  if (e.history && e.history.length && !priv()) {
    extra += `<div class="sec-title">Edit history</div><div class="card small">${e.history.map(h => `<div style="margin-bottom:6px"><b>${new Date(h.at).toLocaleString('en-GB')}</b><br>${Object.entries(h.changes).map(([k, [a, b]]) => `${esc(k === 'topPart' ? 'from top-up' : k)}: ${esc(fmtHist(k, a))} → ${esc(fmtHist(k, b))}`).join('<br>')}</div>`).join('')}</div>`;
  }
  openSheet(`${sheetHead(esc(entryTitle(e)))}<div class="card">${rows.join('')}</div>
    ${e.receipt ? `<div class="card"><img class="full" id="detailImg" alt="Receipt"></div>` : ''}
    ${extra}<div class="btn-row mt">${actions.join('')}</div><div class="linkrow minor">${minor.join('<span>·</span>')}</div>`);
  if (e.receipt) { const src = await loadImg(e.receipt); const im = $('#detailImg'); if (im) im.src = src; }
}
function fmtHist(k, v) {
  if (v === '' || v == null) return '—';
  if (k === 'amount' || k === 'topPart') return money(v);
  if (k === 'accountId' || k === 'toAccountId') return acc(v)?.name || v;
  if (k === 'personId' || k === 'viaPersonId') return person(v)?.name || v;
  if (k === 'bookId') return book(v)?.name || v;
  if (k === 'categoryId') return cat(v)?.name || v;
  if (k === 'workId') return work(v)?.name || v;
  if (k === 'type') return typeLabel(v);
  if (k === 'receipt') return 'photo';
  return String(v);
}

async function deleteEntry(id) {
  const e = S.entries.find(x => x.id === id);
  if (!e) return;
  if (e.type === 'recoverable') {
    const recs = live().filter(x => x.type === 'recovery' && (x.allocations || []).some(a => a.id === id));
    if (recs.length) { toast('Delete its recovery entries first'); return; }
  }
  const linked = e.type === 'expected' ? live().filter(x => x.linkExpected === id).length : 0;
  const ok = await confirmBox('Delete entry', `Delete "${esc(entryTitle(e))}" of ${money(e.amount)}?${linked ? ' Linked payments will be kept.' : ''} You can restore it from ☰ → Recently deleted for 30 days.`, 'Delete', true);
  if (!ok) return;
  const relink = linked ? S.entries.filter(x => x.linkExpected === id).map(x => x.id) : [];
  S.trash = [{ ...e, deletedAt: new Date().toISOString(), relink }, ...(S.trash || [])].slice(0, 300);
  S.entries = S.entries.filter(x => x.id !== id);
  if (linked) S.entries.forEach(x => { if (x.linkExpected === id) delete x.linkExpected; });
  if (e.linkExpected) { const x = S.entries.find(y => y.id === e.linkExpected); if (x && x.closed && expectedInfo(x).rem > 0) x.closed = false; }
  await save();
  closeSheet();
  toast('Deleted');
  render();
}

VIEWS.trash = () => {
  const T = S.trash || [];
  if (!T.length) return '<div class="empty">Nothing here. Deleted entries stay here for 30 days, then they are removed for good.</div>';
  return `<p class="muted small" style="margin:0 2px 10px">Kept for 30 days after you delete them.</p>
  <div class="list">${T.map(e => { const left = Math.max(0, 30 - daysBetween(e.deletedAt.slice(0, 10), today()));
    return `<div class="list-item">${entryIcon(e)}<div class="li-main"><div class="li-title">${esc(entryTitle(e))}</div><div class="li-sub">${fmtShort(e.date)} · ${typeLabel(e.type)} · ${left} day${left === 1 ? '' : 's'} left</div></div>
      <div class="li-amt">${money(e.amount)}<div><button class="btn sm" data-act="restoreTrash" data-id="${e.id}">Restore</button></div></div></div>`; }).join('')}</div>
  <button class="btn danger block mt" data-act="emptyTrash">Delete all forever</button>`;
};
async function restoreTrash(id) {
  const x = (S.trash || []).find(t => t.id === id); if (!x) return;
  if (S.entries.some(e => e.id === id)) { S.trash = S.trash.filter(t => t.id !== id); await save(); render(); return; }
  const { deletedAt, relink, ...e } = x;
  if (e.workId && !work(e.workId)) e.workId = ''; if (e.personId && !person(e.personId)) e.personId = '';
  S.entries.push(e);
  (relink || []).forEach(rid => { const p = S.entries.find(y => y.id === rid); if (p && !p.linkExpected) p.linkExpected = e.id; });
  if (e.linkExpected) afterExpectedPayment(e.linkExpected);
  S.trash = S.trash.filter(t => t.id !== id);
  await save(); toast('Restored'); render();
}

// Recovery allocation
function openRecovery(ids, pre) {
  const am = allocMap();
  const items = ids.map(id => S.entries.find(e => e.id === id)).filter(Boolean)
    .map(e => ({ e, rem: recInfo(e, am).remaining })).filter(x => x.rem > 0)
    .sort((a, b) => (a.e.date !== b.e.date ? (a.e.date < b.e.date ? -1 : 1) : ((a.e.createdAt || '') < (b.e.createdAt || '') ? -1 : 1)));
  if (!items.length) { toast('Select pending items first'); return; }
  const total = r2(items.reduce((s, x) => s + x.rem, 0));
  const pids = [...new Set(items.map(x => x.e.personId || ''))];
  const pid = pids.length === 1 ? pids[0] : '';
  recState = { items: items.map(x => ({ id: x.e.id, rem: x.rem, alloc: x.rem })) };
  const ab = accountBalances();
  openSheet(`${sheetHead('Money received back')}
    <div class="field"><label>Amount received</label><input id="rcAmt" inputmode="decimal" value="${total}" data-rc="amt"></div>
    <div class="two">
      <div class="field"><label>Into account</label><select id="rcAcc">${opt(S.accounts.map(a => ({ id: a.id, name: priv() ? a.name : `${a.name} (${money(ab[a.id] || 0)})` })), S.settings.last.accountId || S.accounts[0]?.id)}</select></div>
      <div class="field"><label>Date</label><input type="date" id="rcDate" value="${today()}"></div>
    </div>
    <div class="field"><label>Received from (optional)</label><select id="rcPerson">${opt(S.people, pid, 'Not specified')}</select></div>
    <div class="field"><label>Note / reference</label><input id="rcNote" placeholder="e.g. Estimate no., cheque no."></div>
    <div class="sec-title">Which items does this pay for?</div>
    <div class="card flush" id="rcList">${items.map((x, i) => `<div class="list-item">
      <div class="li-main"><div class="li-title">${esc(entryTitle(x.e))}</div><div class="li-sub">${fmtShort(x.e.date)} · pending ${money(x.rem)}</div></div>
      <input class="inp" style="width:110px;text-align:right" inputmode="decimal" data-rc="alloc" data-i="${i}" value="${x.rem}"></div>`).join('')}</div>
    <div id="rcMsg" class="small mt"></div>
    <button class="btn primary block mt" data-act="saveRecovery">Save</button>`);
  updateRecMsg();
  if (pre) {
    $('#rcAmt').value = pre.amount; autoDistribute();
    if (pre.accountId && $('#rcAcc')) $('#rcAcc').value = pre.accountId;
    if (pre.date) $('#rcDate').value = pre.date;
    if (pre.note) $('#rcNote').value = pre.note;
    recState.afterForm = !!pre.after; recState.returnTo = pre.returnTo || null;
  }
}
let recState = null;
function autoDistribute() {
  const amt = evalAmount($('#rcAmt').value);
  let left = isNaN(amt) ? 0 : amt;
  recState.items.forEach((it, i) => {
    const a = Math.max(0, Math.min(it.rem, r2(left)));
    it.alloc = a; left = r2(left - a);
    const inp = $(`[data-rc="alloc"][data-i="${i}"]`); if (inp) inp.value = a;
  });
  updateRecMsg();
}
function updateRecMsg() {
  const amt = evalAmount($('#rcAmt')?.value);
  const allocated = r2(recState.items.reduce((s, it) => s + (Number(it.alloc) || 0), 0));
  const el = $('#rcMsg'); if (!el) return;
  if (isNaN(amt) || amt <= 0) { el.innerHTML = '<span class="danger">Enter the amount received</span>'; return; }
  const over = recState.items.find(it => it.alloc > it.rem + 0.004);
  if (over) { el.innerHTML = '<span class="danger">An item is allocated more than its pending amount</span>'; return; }
  const diff = r2(amt - allocated);
  if (diff < 0) el.innerHTML = `<span class="danger">Allocated ${money(allocated)} is more than received ${money(amt)}</span>`;
  else if (diff > 0) el.innerHTML = `<span class="warn">${money(diff)} more than the items. ${$('#rcPerson') && $('#rcPerson').value ? 'It will reduce what they owe you.' : 'It will be saved as income.'}</span>`;
  else el.innerHTML = `<span class="in">Fully matched: ${money(allocated)}</span>`;
}
async function saveRecovery() {
  const amt = evalAmount($('#rcAmt').value);
  if (!(amt > 0)) { toast('Enter the amount received'); return; }
  const accountId = $('#rcAcc').value, date = $('#rcDate').value, personId = $('#rcPerson').value, note = $('#rcNote').value.trim();
  if (!accountId) { toast('Select an account'); return; }
  if (!date) { toast('Select a date'); return; }
  const allocs = recState.items.map(it => ({ id: it.id, amount: r2(Number(it.alloc) || 0) })).filter(a => a.amount > 0);
  if (recState.items.some(it => it.alloc > it.rem + 0.004)) { toast('An item is over-allocated'); return; }
  const allocated = r2(allocs.reduce((s, a) => s + a.amount, 0));
  if (allocated > amt + 0.004) { toast('Allocated more than received'); return; }
  if (!allocs.length) { toast('Allocate the amount to at least one item'); return; }
  const now = new Date().toISOString();
  S.entries.push({ id: uid(), type: 'recovery', amount: allocated, date, accountId, personId, note, allocations: allocs, createdAt: now, history: [] });
  const extra = r2(amt - allocated);
  if (extra > 0 && personId && person(personId)) S.entries.push({ id: uid(), type: 'received', amount: extra, date, accountId, personId, note: 'Paid with items' + (note ? ': ' + note : ''), createdAt: now, history: [] });
  else if (extra > 0) S.entries.push({ id: uid(), type: 'income', amount: extra, date, accountId, note: 'Extra with recovery' + (note ? ': ' + note : ''), categoryId: '', createdAt: now, history: [] });
  S.settings.last.accountId = accountId;
  ui.sel.clear();
  await save();
  closeSheet();
  toast('Saved. Remaining amount updated');
  if (recState.afterForm) {
    const ret = recState.returnTo; recState.afterForm = false; recState.returnTo = null; resetForm();
    if (ret) { tab = ret.tab; stack = ret.stack; cur = ret.cur; render(); } else if (stack.length) stepBack(); else setTab('home');
  } else render();
}

// Write-off
function openWriteOff(id) {
  const e = S.entries.find(x => x.id === id); if (!e) return;
  const ri = recInfo(e);
  openSheet(`${sheetHead("Won't get it back")}
    <p style="margin-bottom:12px">Write off ${money(ri.remaining)} of "${esc(entryTitle(e))}"? It stops being pending and is counted as your own spending from the date below.</p>
    <div class="field"><label>Date</label><input type="date" id="woDate" value="${today()}"></div>
    <div class="btn-row"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn danger" data-act="saveWriteOff" data-id="${id}">Confirm</button></div>`);
}
async function saveWriteOff(id) {
  const e = S.entries.find(x => x.id === id); if (!e) return;
  const ri = recInfo(e);
  const d = $('#woDate').value || today();
  e.writtenOff = { amount: r2(ri.remaining + ri.writtenOff), date: d };
  e.history = [...(e.history || []), { at: new Date().toISOString(), changes: { writtenOff: ['', money(e.writtenOff.amount)] } }];
  await save(); closeSheet(); toast('Written off'); render();
}

// Balance check
function openBalanceCheck(id) {
  const a = acc(id); if (!a) return;
  const bal = accountBalances()[id] || 0;
  openSheet(`${sheetHead('Balance check · ' + esc(a.name))}
    <div class="dl"><span>App balance</span><span><b>${money(bal)}</b></span></div>
    <div class="field mt"><label>Actual amount in ${esc(a.name)} now</label><input id="bcAmt" inputmode="decimal" data-bc="1" placeholder="${bal}"></div>
    <div id="bcMsg" class="small" style="margin-bottom:12px"></div>
    <button class="btn primary block" data-act="saveBalanceCheck" data-id="${id}">Save adjustment</button>`);
}
async function saveBalanceCheck(id) {
  const v = evalAmount($('#bcAmt').value);
  if (isNaN(v)) { toast('Enter the actual amount'); return; }
  const bal = accountBalances()[id] || 0;
  const diff = r2(v - bal);
  if (diff === 0) { toast('Balance already matches'); closeSheet(); return; }
  S.entries.push({ id: uid(), type: 'adjustment', amount: diff, date: today(), accountId: id, note: diff < 0 ? 'Unrecorded spending (balance check)' : 'Unrecorded income (balance check)', createdAt: new Date().toISOString(), history: [] });
  await save(); closeSheet(); toast('Adjusted by ' + money(diff, true)); render();
}

// Person / account / work / simple editors
let editorReturnField = null;
let pPhoto = { data: '', changed: false };
function openPersonEditor(id, fromField) {
  const p = id ? person(id) : null;
  editorReturnField = fromField || null;
  pPhoto = { data: (p && p.photo && imgCache[p.photo]) || '', changed: false };
  const kind0 = p?.kind || (fromField === 'forId' && form.dir === 'out' ? 'family' : 'friend');
  const canPick = navigator.contacts && 'select' in navigator.contacts;
  const more = !!(p && (p.note || (p.dueDate && !priv()))), used = p ? S.entries.filter(e => [e.personId, e.viaPersonId, e.spentOn].includes(p.id)).length : 0;
  openSheet(`${sheetHead(p ? 'Edit person' : 'New person')}
    ${!p && canPick ? `<button type="button" class="btn block" style="margin-bottom:14px" data-act="pickContact">${svgIcon('phone')} Pick from phone contacts</button>` : ''}
    <div class="pedit"><button type="button" id="pPhotoBtn" data-act="pickPhoto" aria-label="Choose a photo">${pPhotoHtml(p)}</button><span class="small muted">Tap to ${p && p.photo ? 'change' : 'add'} photo</span></div>
    <div class="field"><label for="pName">Name</label><input id="pName" value="${esc(p?.name || '')}" placeholder="Name, or office/company"></div>
    <div class="field"><label>Who is this?</label><input type="hidden" id="pKind" value="${kind0}">
      <div class="kind5 kindchips">${Object.keys(PERSON_KINDS).map(k => `<button type="button" class="chip ${kind0 === k ? 'on' : ''}" data-act="pickKind" data-v="${k}" aria-pressed="${kind0 === k}">${kindShort(k)}</button>`).join('')}</div>
      <div class="type-hint" id="pKindHint" style="margin-top:8px">${KIND_HINT[kind0]}</div></div>
    <div class="field" id="pRoleF" ${kind0 === 'staff' || p?.role ? '' : 'hidden'}><label for="pRole">Role</label><input id="pRole" value="${esc(p?.role || '')}" maxlength="40" placeholder="Driver, helper, shopkeeper"></div>
    <div class="field"><label for="pPhone">Phone</label><div class="pphone"><input id="pPhone" type="tel" value="${esc(p?.phone || '')}" placeholder="03xx xxxxxxx">${p && canPick ? `<button type="button" class="icon-btn pic" data-act="pickContact" aria-label="Pick from contacts">${svgIcon('users')}</button>` : ''}</div></div>
    ${p && !priv() ? `<label class="inline-check"><input type="checkbox" class="check" id="pOpen" ${p.open ? 'checked' : ''}> <span>Open without PIN<small class="muted" style="display:block">Anyone with your phone can see this account</small></span></label>` : ''}
    <details class="pmore" ${more ? 'open' : ''}><summary>More: note${p && !priv() ? ', promised date' : ''}</summary>
      <div class="field"><label for="pNote">Note</label><input id="pNote" value="${esc(p?.note || '')}" maxlength="120" placeholder="Anything to remember about them"></div>
      ${p && !priv() ? `<div class="field"><label for="pDue">Payment promised by (clear to remove)</label><input id="pDue" type="date" value="${esc(p.dueDate || '')}"></div>` : ''}</details>
    <button class="btn primary block" data-act="savePerson" data-id="${p?.id || ''}">Save</button>
    ${p ? (used ? `<p class="muted small" style="text-align:center;margin-top:12px">Has ${used} ${used === 1 ? 'entry' : 'entries'}, so it can't be deleted.</p>` : `<div class="linkrow minor"><button class="link danger" data-act="deletePerson" data-id="${p.id}">Delete person</button></div>`) : ''}`);
  if (!p) setTimeout(() => $('#pName')?.focus(), 50);
}
function pPhotoHtml(p) {
  return `<span class="ico av lg pav" style="--pc:${p ? personColor(p) : 'var(--muted)'}">${pPhoto.data ? `<img src="${pPhoto.data}" alt="">` : svgIcon('camera')}</span>`;
}
async function savePerson(id) {
  const name = $('#pName').value.trim();
  if (!name) { toast('Enter a name'); return; }
  if (S.people.some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) { toast('A person with this name exists'); return; }
  const data = { name, kind: $('#pKind').value, phone: normPhone($('#pPhone').value), role: $('#pRole').value.trim(), note: $('#pNote').value.trim() };
  const oldPhoto = id ? person(id).photo || '' : '';
  if (pPhoto.changed) {
    data.photo = '';
    if (pPhoto.data) { data.photo = 'img_' + uid(); await DB.put('img', data.photo, pPhoto.data); imgCache[data.photo] = pPhoto.data; }
    if (oldPhoto) { await DB.del('img', oldPhoto); delete imgCache[oldPhoto]; }
  }
  if ($('#pOpen')) data.open = $('#pOpen').checked;
  if ($('#pDue')) data.dueDate = $('#pDue').value || '';
  let pid = id;
  if (id) Object.assign(person(id), data);
  else { pid = uid(); S.people.push({ id: pid, ...data }); }
  await save();
  closeSheet();
  const fromForm = editorReturnField && cur.v === 'add';
  if (fromForm) { form[editorReturnField] = pid; if (editorReturnField === 'forId') { form.what = defaultWhat(pid, form.dir); applyWhat(); } }
  editorReturnField = null;
  toast('Saved');
  if (!id && !fromForm && cur.v === 'people') { go('person', pid); return; }
  render();
}
async function deletePerson(id) {
  const used = S.entries.filter(e => [e.personId, e.viaPersonId, e.spentOn].includes(id)).length;
  if (used) { toast(`Used in ${used} entries — cannot delete`); return; }
  if (!(await confirmBox('Delete person', 'Delete this person?', 'Delete', true))) return;
  { const ph = person(id)?.photo; if (ph) { await DB.del('img', ph); delete imgCache[ph]; } }
  S.people = S.people.filter(p => p.id !== id);
  await save(); toast('Deleted');
  if (cur.v === 'person') back(); else render();
}
function openAccountEditor(id) {
  const a = id ? acc(id) : null;
  openSheet(`${sheetHead(a ? 'Edit account' : 'New account')}
    <div class="field"><label>Name</label><input id="aName" value="${esc(a?.name || '')}" placeholder="e.g. Meezan Bank"></div>
    <div class="field"><label>Opening balance (when you started using the app)</label><input id="aOpen" inputmode="decimal" value="${a ? a.opening || 0 : ''}" placeholder="0"></div>
    <div class="field"><label>Icon</label><div class="iconpick" role="radiogroup">${ACC_ICONS.map(ic => `<button type="button" class="ipk ${accIconOf(a || { name: '' }) === ic && (a?.icon || a) ? 'on' : ''}" data-act="pickIcon" data-v="${ic}" aria-label="${ic}">${svgIcon(ic)}</button>`).join('')}</div><input type="hidden" id="sIcon" value="${esc(a?.icon || '')}"></div>
    <label class="inline-check"><input type="checkbox" class="check" id="aOffice" ${a?.office ? 'checked' : ''}> Office cash (not my money): kept apart, never counted as mine or as my spending</label>
    <div class="btn-row">${a ? `<button class="btn danger" data-act="deleteAccount" data-id="${a.id}">${S.entries.some(e => e.accountId === a.id || e.toAccountId === a.id) ? 'Remove from Hisaab' : 'Delete'}</button>` : ''}<button class="btn primary" data-act="saveAccount" data-id="${a?.id || ''}">Save</button></div>`);
}
async function saveAccount(id) {
  const name = $('#aName').value.trim();
  if (!name) { toast('Enter a name'); return; }
  const raw = $('#aOpen').value.trim();
  const opening = raw === '' ? 0 : evalAmount(raw);
  if (isNaN(opening)) { toast('Opening balance is not a valid number'); return; }
  const icon = $('#sIcon')?.value || '', office = !!$('#aOffice')?.checked;
  let nid = id;
  if (id) Object.assign(acc(id), { name, opening, office, ...(icon ? { icon } : {}) });
  else { nid = uid(); S.accounts.push({ id: nid, name, opening, office, ...(icon ? { icon } : {}) }); }
  if (cur.v === 'add' && ui.accFor && !id) { if (ui.accFor === 'paidFrom') form.paidFrom = 'a:' + nid; else form.accountId = nid; ui.accFor = ''; }
  await save(); closeSheet(); toast('Saved'); render();
}
async function deleteAccount(id) {
  const used = S.entries.filter(e => e.accountId === id || e.toAccountId === id).length;
  if (S.accounts.length <= 1) { toast('Keep at least one account'); return; }
  if (used) { openRemoveAccount(id); return; }
  if (!(await confirmBox('Delete account', 'Delete this account?', 'Delete', true))) return;
  S.accounts = S.accounts.filter(a => a.id !== id);
  await save(); toast('Deleted'); render();
}
function openWorkEditor(id, fromForm) {
  const w = id ? work(id) : null;
  editorReturnField = fromForm ? 'workId' : null;
  openSheet(`${sheetHead(w ? 'Edit project' : 'New project / site')}
    <div class="field"><label>Name</label><input id="wName" value="${esc(w?.name || '')}" placeholder="e.g. Office repair, Wedding, Site name"></div>
    <div class="field"><label>Reference (optional)</label><input id="wRef" value="${esc(w?.ref || '')}" placeholder="Estimate or project no."></div>
    <div class="field"><label>Estimate / budget (optional)</label><input id="wBudget" inputmode="decimal" value="${w?.budget ? esc(String(w.budget)) : ''}" placeholder="Total you expect to spend"></div>
    <label class="inline-check"><input type="checkbox" class="check" id="wVehicle" ${w?.vehicle ? 'checked' : ''}> This is a vehicle (fuel log: litres, km, km per litre)</label>
    ${w ? `<label class="inline-check"><input type="checkbox" class="check" id="wClosed" ${w.closed ? 'checked' : ''}> Finished (hide from the Add screen)</label>` : ''}
    <div class="btn-row">${w ? `<button class="btn danger" data-act="deleteWork" data-id="${w.id}">Delete</button>` : ''}<button class="btn primary" data-act="saveWork" data-id="${w?.id || ''}">Save</button></div>`);
  setTimeout(() => $('#wName')?.focus(), 50);
}
async function saveWork(id) {
  const name = $('#wName').value.trim();
  if (!name) { toast('Enter a name'); return; }
  const bud = evalAmount($('#wBudget')?.value || ''); const data = { name, ref: $('#wRef').value.trim(), budget: bud > 0 ? bud : 0, vehicle: !!$('#wVehicle')?.checked };
  if ($('#wClosed')) data.closed = $('#wClosed').checked;
  let wid = id;
  if (id) Object.assign(work(id), data);
  else { wid = uid(); S.works.push({ id: wid, closed: false, ...data }); }
  await save(); closeSheet();
  if (editorReturnField && cur.v === 'add') form.workId = wid;
  editorReturnField = null;
  toast('Saved'); render();
}
async function deleteWork(id) {
  const used = S.entries.filter(e => e.workId === id).length;
  if (used) { toast(`Used in ${used} entries. Mark it finished instead.`); return; }
  if (!(await confirmBox('Delete project', 'Delete this project?', 'Delete', true))) return;
  S.works = S.works.filter(w => w.id !== id);
  await save(); toast('Deleted');
  if (cur.v === 'work') back(); else render();
}
function openSimpleEditor(kind, id) {
  const arr = kind === 'book' ? S.books : S.categories;
  const x = id ? arr.find(i => i.id === id) : null;
  const what = kind === 'book' ? 'area' : kind === 'catbill' ? 'bill type' : 'category';
  const isCat = kind !== 'book';
  const col = (x && x.color) || PALETTE[S.categories.length % PALETTE.length];
  openSheet(`${sheetHead((x ? 'Edit ' : 'New ') + what)}
    <div class="field"><label>Name</label><input id="sName" value="${esc(x?.name || '')}"></div>
    ${isCat ? `<div class="field"><label>Icon</label><div class="iconpick" role="radiogroup">${CAT_ICON_CHOICES.map(ic => `<button type="button" class="ipk ${(x ? catIconOf(x) : '') === ic ? 'on' : ''}" data-act="pickIcon" data-v="${ic}" style="--cc:${col}" aria-label="${ic}">${svgIcon(ic)}</button>`).join('')}</div><input type="hidden" id="sIcon" value="${esc(x?.icon || '')}"></div>` : ''}
    ${kind === 'book' ? (() => { const hint = x && !x.official ? areaClaimHint(x.id) : '', cf = x?.claimFrom || hint;
      return `<label class="inline-check"><input type="checkbox" class="check" id="sOfficial" ${x?.official || hint ? 'checked' : ''} onchange="document.getElementById('sClaimRow').hidden=!this.checked"> Official: I pay now and claim it back later</label>
      <div class="field" id="sClaimRow" ${x?.official || hint ? '' : 'hidden'}><label>Claimed back from</label><select id="sClaimFrom"><option value="">Choose a person</option>${S.people.slice().sort((a, b) => (a.kind === 'org' ? -1 : 0) - (b.kind === 'org' ? -1 : 0) || a.name.localeCompare(b.name)).map(p => `<option value="${p.id}" ${cf === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
      <p class="muted small">New entries in this area are recorded as a claim from this person. You can switch it off for any entry.</p></div>
      ${hint && !x.official ? '<p class="muted small">Most entries in this area are claimed back, so this is ticked for you.</p>' : ''}
      <label class="inline-check"><input type="checkbox" class="check" id="sVehicle" ${x?.vehicle ? 'checked' : ''}> Track fuel &amp; km (car, bike, generator)</label>`; })() : ''}
    ${x && (kind === 'book' || kind === 'catout' || kind === 'catin' || kind === 'catbill') ? (() => { const others = arr.filter(o => o.id !== x.id && (kind === 'book' || o.kind === x.kind));
      return others.length ? `<details class="more-acts"><summary>Merge${kind === 'book' ? ' or turn into a project' : ''}</summary>
        <div class="field"><label>Merge into</label><div class="row-inline"><select id="sMerge">${others.map(o => `<option value="${o.id}">${esc(o.name)}</option>`).join('')}</select><button class="btn" data-act="mergeSimple" data-kind="${kind === 'book' ? 'book' : 'cat'}" data-id="${x.id}">Merge</button></div></div>
        ${kind === 'book' ? `<div class="field"><label>Turn into a project (for work that ends, e.g. a house repair)</label><div class="row-inline"><select id="sToArea"><option value="">Entries keep no area</option>${others.map(o => `<option value="${o.id}">Area: ${esc(o.name)}</option>`).join('')}</select><button class="btn" data-act="areaToProject" data-id="${x.id}">Turn into project</button></div></div>` : ''}
      </details>` : ''; })() : ''}
    <div class="btn-row">${x ? `<button class="btn danger" data-act="deleteSimple" data-kind="${kind}" data-id="${x.id}">Delete</button>` : ''}<button class="btn primary" data-act="saveSimple" data-kind="${kind}" data-id="${x?.id || ''}">Save</button></div>`);
  setTimeout(() => $('#sName')?.focus(), 50);
}
async function saveSimple(kind, id) {
  const name = $('#sName').value.trim();
  if (!name) { toast('Enter a name'); return; }
  if (kind === 'book') {
    const opt = { name, official: !!$('#sOfficial')?.checked, claimFrom: $('#sOfficial')?.checked ? ($('#sClaimFrom')?.value || '') : '', vehicle: !!$('#sVehicle')?.checked };
    if (opt.official && !opt.claimFrom) { toast('Choose who you claim it from'); return; }
    if (id) Object.assign(book(id), opt); else S.books.push({ id: uid(), ...opt });
  }
  else {
    const icon = $('#sIcon') ? $('#sIcon').value : '';
    const usedC = new Set(S.categories.map(c => c.color)), color = $('#sColor') ? $('#sColor').value : (id && cat(id) ? cat(id).color : (PALETTE.find(c => !usedC.has(c)) || PALETTE[S.categories.length % PALETTE.length]));
    if (id) { Object.assign(cat(id), { name, color }); if (icon) cat(id).icon = icon; }
    else { const nid = uid(); S.categories.push({ id: nid, name, kind: kind === 'catin' ? 'in' : 'out', color, ...(icon ? { icon } : {}), ...(kind === 'catbill' ? { bill: true } : {}) }); if (cur.v === 'add') form.categoryId = nid; }
  }
  await save(); closeSheet(); toast('Saved'); render();
}
async function deleteSimple(kind, id) {
  const key = kind === 'book' ? 'bookId' : 'categoryId';
  const used = S.entries.filter(e => e[key] === id).length + S.templates.filter(t => t.data[key] === id).length;
  if (used) { toast(`In use (${used}) — rename instead`); return; }
  if (!(await confirmBox('Delete', 'Delete this item?', 'Delete', true))) return;
  if (kind === 'book') S.books = S.books.filter(b => b.id !== id); else S.categories = S.categories.filter(c => c.id !== id);
  await save(); toast('Deleted'); render();
}

// ---------------- v42 ----------------
// Account icons and "office cash" (money you hold that is not yours)
const ACC_ICONS = ['wallet', 'bank', 'card', 'phone', 'brief', 'house'];
const accIconOf = a => a && a.icon ? a.icon : (/bank|mcb|hbl|ubl|meezan|alfalah|allied|nbp|faysal|askari/i.test(a?.name || '') ? 'bank' : /easypaisa|jazz|sadapay|nayapay|wallet|raast/i.test(a?.name || '') ? 'phone' : /card|visa|master/i.test(a?.name || '') ? 'card' : 'wallet');
const isOfficeAcc = id => !!acc(id)?.office;
const ownAccounts = () => S.accounts.filter(a => !a.office);
// Category icon + colour
const catIconOf = c => (c && c.icon) || catIcon(c?.name);
const CAT_ICON_CHOICES = ['basket', 'fork', 'fuel', 'wrench', 'bolt', 'flame', 'drop', 'wifi', 'phone', 'tv', 'car', 'heart', 'bag', 'scale', 'book', 'wallet', 'brief', 'house', 'users', 'receipt', 'shield', 'tag', 'gift', 'cash'];
// Account picker sheet (icons, balances, holders, + Add account)
function accSheet(field) {
  const f = form, ab = accountBalances(), cur = field === 'paidFrom' ? f.paidFrom : f.accountId;
  const pb = personBalances(), holders = new Set(live().filter(e => e.type === 'advance').map(e => e.personId));
  const hold = field === 'paidFrom' ? S.people.filter(p => holders.has(p.id) && (pb[p.id] || 0) > 0) : [];
  const val = a => field === 'paidFrom' ? 'a:' + a.id : a.id;
  const row = (v, icon, name, sub, on) => `<button class="opt prow ${on ? 'on' : ''}" data-act="accPick" data-k="${field}" data-v="${esc(v)}"><span class="ico sq">${svgIcon(icon)}</span><span class="grow"><b>${name}</b>${sub ? `<br><span class="small muted">${sub}</span>` : ''}</span>${on ? '<span class="tick">✓</span>' : ''}</button>`;
  const oldOk = field === 'paidFrom' ? f.type === 'recoverable' : ['lent', 'borrowed', 'advance', 'received', 'repaid'].includes(f.type);
  openSheet(`${sheetHead(field === 'paidFrom' ? 'Paid from' : f.type === 'income' ? 'Received in' : 'Account')}<div class="optlist">
    ${S.accounts.map(a => row(val(a), accIconOf(a), esc(a.name) + (a.office ? ' <span class="tag">office cash</span>' : ''), priv() ? '' : money(ab[a.id] || 0), cur === val(a) && !(field === 'paidFrom' && f.topPart))).join('')}
    ${field === 'paidFrom' && ['expense', 'recoverable'].includes(f.type) ? row('topup', 'plus', 'Top-up', 'money from outside Hisaab', cur === 'topup') + `<button class="opt prow" data-act="splitOpen"><span class="ico sq">${svgIcon('swap')}</span><span class="grow"><b>Part from Top-up</b><br><span class="small muted">${f.topPart && !(priv() && f.editingId) ? money(evalAmount(f.topPart)) + ' from Top-up' : 'the rest from an account'}</span></span></button>` : ''}
    ${hold.map(p => row('p:' + p.id, 'users', esc(p.name), priv() ? '' : 'holds ' + money(pb[p.id]) + ' of yours', cur === 'p:' + p.id)).join('')}
    ${oldOk ? row(field === 'paidFrom' ? 'old' : '__old', 'cal', 'Before Hisaab', 'paid before you started; no account', cur === 'old' || cur === '__old') : ''}
  </div><button class="btn block mt" data-act="accNew" data-k="${field}">+ Add account</button>`);
}
// Note suggestions: earlier entries whose note matches what you type
function noteSuggestions(q) {
  q = String(q || '').trim().toLowerCase(); if (q.length < 2 || (priv() && form.dir === 'in')) return [];
  const f = form, want = f.dir === 'in' ? ['income'] : ['expense', 'recoverable'], seen = new Set(), out = [];
  for (const e of [...live()].sort((a, b) => (b.date + (b.createdAt || '')).localeCompare(a.date + (a.createdAt || '')))) {
    if (!want.includes(e.type) || !e.note) continue;
    const n = e.note.trim(), k = n.toLowerCase();
    if (seen.has(k) || k === q || !k.split(/[\s,+&/-]+/).some(w => w.startsWith(q)) && !k.startsWith(q)) continue;
    seen.add(k); out.push(e); if (out.length >= 3) break;
  }
  return out;
}
function renderNoteSuggest() {
  const box = $('#nsug'); if (!box) return;
  const l = form.editingId ? [] : noteSuggestions(form.note);
  box.innerHTML = l.map(e => `<button type="button" class="nsg" data-act="noteUse" data-id="${e.id}"><b>${esc(e.note)}</b><span>${money(e.amount)}${e.categoryId ? ' · ' + esc(catName(e.categoryId)) : ''}</span></button>`).join('');
  box.hidden = !l.length;
}
function guessCatFromNote(note) {
  const w = String(note || '').toLowerCase().split(/[\s,+&/-]+/).filter(x => x.length >= 3); if (!w.length) return '';
  const want = form.dir === 'in' ? 'in' : 'out', n = {};
  live().forEach(e => { if (!e.categoryId || !e.note || cat(e.categoryId)?.kind !== want) return; const ew = e.note.toLowerCase(); if (w.some(x => ew.includes(x))) n[e.categoryId] = (n[e.categoryId] || 0) + 1; });
  const best = Object.entries(n).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= 1 ? best[0] : '';
}
// Regular payments: remembered by category + first word of the note
const regKey = e => (e.categoryId || '') + '|' + nm4(e.note);
const isRegular = e => e.type === 'expense' && (!!e.linkExpected || !!e.regular || !!(S.settings.regularKeys || {})[regKey(e)]);
// Claims: batches submitted together
function claimItems(pid, open = true) { const am = allocMap(); return live().filter(e => isClaim(e) && e.personId === pid && (!open || recInfo(e, am).remaining > 0)).sort(sortDesc); }
function claimSheet(pid) {
  const l = claimItems(pid).filter(e => !e.claimSub); if (!l.length) { toast('No new claims to submit'); return; }
  const am = allocMap();
  openSheet(`${sheetHead('Submit claim')}<p class="muted small" style="margin:-4px 0 10px">Tick the items you are claiming. They are marked as submitted; when the money comes, tap Received on the claim.</p>
    <div class="optlist">${l.map(e => `<label class="opt prow"><input type="checkbox" class="check" name="clm" value="${e.id}" checked><span class="grow"><b>${esc(entryTitle(e))}</b><br><span class="small muted">${fmtShort(e.date)}${e.bookId ? ' · ' + esc(bookName(e.bookId)) : ''}</span></span><b>${money(recInfo(e, am).remaining)}</b></label>`).join('')}</div>
    <div class="field mt"><label>Submitted on</label><input type="date" id="clmDate" value="${today()}"></div>
    <div class="btn-row"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="claimSubmit" data-p="${pid}">Mark submitted</button></div>`);
}
function claimBatches(pid) {
  const am = allocMap(), by = {};
  claimItems(pid).filter(e => e.claimSub).forEach(e => { const k = e.claimBatch || e.claimSub; (by[k] = by[k] || { date: e.claimSub, ids: [], rem: 0 }).ids.push(e.id); by[k].rem = r2(by[k].rem + recInfo(e, am).remaining); });
  return Object.entries(by).map(([k, v]) => ({ k, ...v })).sort((a, b) => b.date.localeCompare(a.date));
}
function claimListText(pid, ids) {
  const p = person(pid), am = allocMap(), l = (ids ? ids.map(id => S.entries.find(e => e.id === id)) : claimItems(pid)).filter(Boolean);
  const tot = r2(l.reduce((a, e) => a + recInfo(e, am).remaining, 0));
  return `Claim list\n${p.name}\n\n` + l.map((e, i) => `${i + 1}. ${fmtShort(e.date)} · ${entryTitle(e)}${e.bookId ? ' (' + bookName(e.bookId) + ')' : ''} · ${money(recInfo(e, am).remaining)}`).join('\n') + `\n\nTotal: ${money(tot)}${l[0]?.claimSub ? '\nSubmitted: ' + fmtDate(l[0].claimSub) : ''}`;
}
function printClaims(pid) {
  const p = person(pid), am = allocMap(), l = claimItems(pid), tot = r2(l.reduce((a, e) => a + recInfo(e, am).remaining, 0));
  printHTML(`Claim list: ${p.name}`, `As of ${fmtDate(today())} · ${l.length} item${l.length === 1 ? '' : 's'}`,
    [{ t: 'Date' }, { t: 'Item' }, { t: 'Area' }, { t: 'Submitted' }, { t: 'Amount', n: 1 }],
    l.map(e => [fmtDate(e.date), esc(entryTitle(e)), esc(e.bookId ? bookName(e.bookId) : ''), e.claimSub ? fmtShort(e.claimSub) : '', money(recInfo(e, am).remaining)]), `Total to claim: ${money(tot)}`);
}
function personalOwed(pid) { const b = personBalances()[pid] || 0; return r2(b - claimSplit(pid).claims); }
function reminderText(pid) {
  const p = person(pid), v = personalOwed(pid);
  return `Assalam o Alaikum ${p.name},\nA gentle reminder: ${money(v)} is pending from our personal account in Hisaab (as of ${fmtDate(today())}).\nThank you.`;
}
// Daily reminder in the phone calendar (reliable, no server)
function dailyReminderUrl(hhmm = '20:15') {
  const d = today().replace(/-/g, ''), [h, m] = hhmm.split(':'), t1 = `${d}T${h}${m}00`, mm = String((+m + 15) % 60).padStart(2, '0'), hh = String(+h + ((+m + 15) >= 60 ? 1 : 0)).padStart(2, '0');
  const p = new URLSearchParams({ action: 'TEMPLATE', text: 'Hisaab: add today\'s spending', dates: `${t1}/${d}T${hh}${mm}00`, details: 'Open Hisaab and add what you spent today: ' + location.origin + location.pathname + '?go=add', recur: 'RRULE:FREQ=DAILY' });
  try { p.set('ctz', Intl.DateTimeFormat().resolvedOptions().timeZone); } catch (e) { /* ignore */ }
  return 'https://calendar.google.com/calendar/render?' + p.toString();
}
function missedYesterday() {
  const y = addDays(today(), -1), L = live();
  if (L.filter(e => e.type !== 'expected').length < 5) return false;
  if ((S.settings.noSpend || []).includes(y) || (S.settings.nudgeOff || '') === y) return false;
  const first = L.reduce((a, e) => (e.type !== 'expected' && (!a || e.date < a) ? e.date : a), '');
  return first && first < y && !L.some(e => e.type !== 'expected' && e.date === y);
}
// Project timeline
function workTimeline(wid) {
  const es = live().filter(e => e.workId === wid && ['expense', 'recoverable', 'advance'].includes(e.type)).sort((a, b) => a.date.localeCompare(b.date));
  if (!es.length) return null;
  const start = es[0].date, days = Math.max(1, daysBetween(start, today()) + 1);
  let run = 0; const pts = es.map(e => ({ d: e.date, v: (run = r2(run + e.amount)) }));
  return { start, days, total: run, pts };
}
function runLine(pts) {
  if (pts.length < 2) return '';
  const W = 320, H = 110, T = 22, B = 20, t0 = new Date(pts[0].d).getTime(), t1 = Math.max(t0 + 864e5, new Date(pts[pts.length - 1].d).getTime()), max = pts[pts.length - 1].v || 1;
  const x = d => 6 + (new Date(d).getTime() - t0) / (t1 - t0) * (W - 12), y = v => H - B - v / max * (H - B - T);
  let dpath = `M${x(pts[0].d).toFixed(1)} ${y(0).toFixed(1)}`; pts.forEach(p => { dpath += ` H${x(p.d).toFixed(1)} V${y(p.v).toFixed(1)}`; });
  const lx = Math.min(W - 6, x(pts[pts.length - 1].d));
  return `<svg class="iv-run" viewBox="0 0 ${W} ${H}" role="img" aria-label="Running total ${esc(money(max))}"><line x1="6" x2="${W - 6}" y1="${H - B}" y2="${H - B}" class="rl-base"/><path d="${dpath}" class="iv-run-l"/><circle cx="${lx.toFixed(1)}" cy="${y(max).toFixed(1)}" r="3.5" class="rl-dot"/><text x="${W - 6}" y="13" text-anchor="end" class="rl-v">${esc(money(max))}</text><text x="6" y="${H - 5}" text-anchor="start" class="rl-t">${esc(fmtShort(pts[0].d))}</text><text x="${W - 6}" y="${H - 5}" text-anchor="end" class="rl-t">${esc(fmtShort(pts[pts.length - 1].d))}</text></svg>`;
}
// Entries calendar (month grid with daily own spending)
function entriesCalendar(ym) {
  const [Y, M] = ym.split('-').map(Number), first = new Date(Y, M - 1, 1), dim = new Date(Y, M, 0).getDate(), lead = (first.getDay() + 6) % 7, t = today();
  const tot = {}, cnt = {};
  live().forEach(e => { if (e.date.slice(0, 7) !== ym || e.type === 'expected' || hid(e)) return; cnt[e.date] = (cnt[e.date] || 0) + 1; if (e.type === 'expense') tot[e.date] = r2((tot[e.date] || 0) + e.amount); });
  const ns = new Set(S.settings.noSpend || []);
  let cells = '<div class="cal-h">' + 'Mon Tue Wed Thu Fri Sat Sun'.split(' ').map(d => `<span>${d}</span>`).join('') + '</div><div class="cal-g">' + '<span></span>'.repeat(lead);
  for (let i = 1; i <= dim; i++) {
    const d = `${ym}-${String(i).padStart(2, '0')}`, fut = d > t, has = cnt[d], v = tot[d] || 0;
    cells += `<button class="cal-d ${fut ? 'fut' : has ? 'has' : ns.has(d) ? 'ns' : 'miss'} ${d === t ? 'today' : ''}" data-act="calDay" data-d="${d}" ${fut ? 'disabled' : ''}><b>${i}</b><small>${has ? (v ? shortMoney(v) : '·') : ns.has(d) ? '0' : fut ? '' : '+'}</small></button>`;
  }
  return cells + '</div><p class="muted small" style="margin:8px 2px 0">Empty days show +. Tap a day to see or add its entries.</p>';
}

// ---------------- v41: official claims, data checks, bulk edit, merge ----------------
const isClaim = e => e.type === 'recoverable' && !!e.claim;
// The area a project's entries were last saved under, so a vehicle stays a vehicle whatever the category
function areaOfWork(wid) { const e = live().filter(x => x.workId === wid && x.bookId && book(x.bookId) && ['expense', 'recoverable'].includes(x.type)).sort(sortDesc)[0]; return e ? e.bookId : ''; }
function claimArea(bid) { const b = book(bid); return b && b.official && b.claimFrom && person(b.claimFrom) ? b : null; }
function claimOn(f) { return f.type === 'expense' && !f.forId && !f.viaFor && !f.linkExpected && !f.claimOff && !!claimArea(f.bookId); }
function claimSplit(pid) {
  const am = allocMap(); let claims = 0; const by = {};
  live().forEach(e => { if (isClaim(e) && e.personId === pid) { const r = recInfo(e, am).remaining; if (r > 0) { claims += r; const k = e.bookId && book(e.bookId) ? book(e.bookId).name : 'Other'; by[k] = r2((by[k] || 0) + r); } } });
  return { claims: r2(claims), by };
}
function firstAccDate() { let d = ''; for (const e of live()) if (e.accountId && !e.oldEntry && e.type !== 'expected' && (!d || e.date < d)) d = e.date; return d; }
function normPhone(s) {
  const raw = String(s || '').trim(); let d = raw.replace(/\D/g, '');
  if (!d) return raw;
  if (d.startsWith('0092')) d = d.slice(4); else if (d.startsWith('920')) d = d.slice(3); else if (d.startsWith('92')) d = d.slice(2); else if (d.startsWith('0')) d = d.slice(1);
  return /^3\d{9}$/.test(d) ? '+92' + d : raw;
}
const nm4 = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 4);
function billMatch(e) {
  if (!e || e.type !== 'expense' || e.linkExpected) return null;
  return live().filter(x => x.type === 'expected' && x.direction === 'out' && !expectedInfo(x).closed && Math.abs(daysBetween(x.date, e.date)) <= 15)
    .find(x => {
      const rem = expectedInfo(x).rem || x.amount, near = x.estimated || Math.abs(e.amount - rem) <= Math.max(1, rem * 0.25);
      const same = (x.categoryId && x.categoryId === e.categoryId) || (nm4(x.note).length >= 3 && nm4(x.note).slice(0, 3) === nm4(e.note).slice(0, 3));
      return near && same;
    }) || null;
}
const DC_PRED = {
  nocat: e => (e.type === 'expense' || isClaim(e)) && !e.categoryId && !e.draft,
  noarea: e => (e.type === 'expense' || isClaim(e)) && !e.bookId && !e.draft,
  old: e => { const fd = firstAccDate(); return !!(e.oldEntry && fd && e.date >= fd); },
  future: e => e.type !== 'expected' && e.date > today()
};
const DC_LBL = { nocat: 'No category', noarea: 'No area', old: 'Before Hisaab, dated after start', future: 'Future date' };
function dataChecks() {
  const out = [], ab = accountBalances(), L = live();
  if (L.length < 3) return out;
  const neg = S.accounts.filter(a => (ab[a.id] || 0) < 0), noOpen = S.accounts.every(a => !Number(a.opening));
  if (neg.length || noOpen) out.push({ t: neg.length ? `${neg.map(a => a.name).join(', ')} below zero` : 'Opening balances not set', s: 'Enter what each account held on your first day', act: 'data-act="go" data-v="accounts"' });
  for (const k of ['old', 'nocat', 'noarea', 'future']) {
    if (k === 'noarea' && !S.books.length) continue;
    const l = L.filter(DC_PRED[k]); if (!l.length) continue;
    const sum = money(r2(l.reduce((a, e) => a + e.amount, 0)));
    const t = { old: `${l.length} marked "Before Hisaab" but dated after you started`, nocat: `${l.length} expense${l.length > 1 ? 's or claims' : ' or claim'} without a category`, noarea: `${l.length} without an area`, future: `${l.length} dated in the future` }[k];
    const s = { old: `${sum} never left any account. Open each and choose the account.`, nocat: `${sum} missing from category totals`, noarea: `${sum} missing from area totals`, future: 'Check the date' }[k];
    out.push({ t, s, act: `data-act="dcList" data-k="${k}"` });
  }
  const used = new Set();
  L.filter(e => e.type === 'expense' && !e.linkExpected).forEach(e => { const x = billMatch(e); if (x && !used.has(x.id)) { used.add(x.id); out.push({ t: `${entryTitle(x)} bill looks paid`, s: `${entryTitle(e)} · ${money(e.amount)} on ${fmtShort(e.date)}. Tap to link them.`, act: `data-act="dcLink" data-x="${x.id}" data-e="${e.id}"` }); } });
  const ph = S.people.filter(p => p.phone && normPhone(p.phone) !== p.phone);
  if (ph.length) out.push({ t: `${ph.length} phone number${ph.length > 1 ? 's' : ''} to tidy`, s: `${ph.map(p => p.name).join(', ')}. Tap to save as +92…`, act: 'data-act="dcPhones"' });
  return out;
}
VIEWS.datacheck = () => {
  const l = dataChecks();
  return `<p class="muted small" style="margin:0 2px 10px">These make your totals wrong. Each one opens where you can fix it.</p>
    ${l.length ? l.map(x => `<button class="alert" ${x.act}><span class="grow"><b>${esc(x.t)}</b><br><span class="small">${esc(x.s)}</span></span>›</button>`).join('') : '<div class="empty">All clear. Your data has nothing to fix.</div>'}`;
};
function bulkTargets() { return [...(ui.sel || [])].map(id => S.entries.find(e => e.id === id)).filter(Boolean); }
function bulkSheet() {
  const n = bulkTargets().length; if (!n) { toast('Select entries first'); return; }
  const o = (list, none, keep = true) => `${keep ? '<option value="__keep">Keep as is</option>' : ''}${none ? `<option value="">${none}</option>` : ''}${list.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}`;
  openSheet(`${sheetHead(`Change ${n} entr${n === 1 ? 'y' : 'ies'}`)}
    ${S.books.length ? `<div class="field"><label>Area</label><select id="bkBook">${o(S.books, 'No area')}</select></div>` : ''}
    ${S.works.length ? `<div class="field"><label>Project</label><select id="bkWork">${o(S.works.filter(w => !w.closed), 'No project')}</select></div>` : ''}
    <div class="field"><label>Category</label><select id="bkCat">${o(S.categories.filter(c => !c.bill && c.kind === 'out'), '')}</select></div>
    <div class="field"><label>Who pays it back</label><select id="bkWho"><option value="__keep">Keep as is</option><option value="__own">Nobody: my own spending</option>${S.people.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></div>
    <label class="inline-check"><input type="checkbox" class="check" id="bkClaim"> Official claim (paid for work, claimed later)</label>
    <p class="muted small">Entries already partly paid back keep their person. Area, project and category apply to expenses and money to get back.</p>
    <div class="btn-row mt"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="bulkApply">Apply</button></div>`);
}
async function bulkApply() {
  const B = $('#bkBook')?.value ?? '__keep', W = $('#bkWork')?.value ?? '__keep', C = $('#bkCat').value, P = $('#bkWho').value, official = $('#bkClaim').checked;
  const am = allocMap(), now = new Date().toISOString(); let n = 0, skipped = 0;
  for (const e of bulkTargets()) {
    const before = { type: e.type, bookId: e.bookId, workId: e.workId, categoryId: e.categoryId, personId: e.personId, claim: !!e.claim };
    const spend = e.type === 'expense' || e.type === 'recoverable';
    if (spend && B !== '__keep') e.bookId = B;
    if (spend && W !== '__keep') e.workId = W;
    if (spend && C !== '__keep' && C) e.categoryId = C;
    if (P !== '__keep') {
      const untouched = e.type !== 'recoverable' || recInfo(e, am).remaining === e.amount;
      if (P === '__own') { if (e.type === 'recoverable' && untouched && !e.oldEntry && (e.accountId || e.viaPersonId)) { e.type = 'expense'; delete e.personId; delete e.claim; } else if (e.type === 'recoverable') skipped++; }
      else if (spend && untouched) { e.type = 'recoverable'; e.personId = P; delete e.spentOn; if (official) e.claim = true; else delete e.claim; }
      else skipped++;
    } else if (e.type === 'recoverable' && official) e.claim = true;
    const after = { type: e.type, bookId: e.bookId, workId: e.workId, categoryId: e.categoryId, personId: e.personId, claim: !!e.claim };
    const ch = {}; for (const k in after) if ((before[k] || '') !== (after[k] || '')) ch[k] = [before[k] || '', after[k] || ''];
    if (Object.keys(ch).length) { e.history = [...(e.history || []), { at: now, changes: ch }]; n++; }
  }
  await save(); closeSheet(); ui.selMode = false; ui.sel = new Set();
  toast(`${n} changed${skipped ? ` · ${skipped} skipped (already paid back or no account)` : ''}`); render();
}
async function mergeInto(kind, id, target) {
  if (!target || target === id) { toast('Choose where to merge it'); return; }
  const isBook = kind === 'book', key = isBook ? 'bookId' : 'categoryId', arr = isBook ? S.books : S.categories;
  const from = arr.find(x => x.id === id), to = arr.find(x => x.id === target); if (!from || !to) return;
  const n = S.entries.filter(e => e[key] === id).length;
  if (!(await confirmBox(`Merge "${from.name}" into "${to.name}"?`, `${n} entr${n === 1 ? 'y moves' : 'ies move'} to "${to.name}" and "${from.name}" is removed.`, 'Merge'))) return;
  S.entries.forEach(e => { if (e[key] === id) e[key] = target; });
  S.templates.forEach(t => { if (t.data && t.data[key] === id) t.data[key] = target; });
  const abc = S.settings.areaByCat || {};
  if (isBook) { for (const c in abc) if (abc[c] === id) abc[c] = target; if (S.budgets.book[id]) { S.budgets.book[target] = (S.budgets.book[target] || 0) + S.budgets.book[id]; delete S.budgets.book[id]; } S.books = S.books.filter(b => b.id !== id); }
  else { if (abc[id] && !abc[target]) abc[target] = abc[id]; delete abc[id]; if (S.budgets.cat[id]) { S.budgets.cat[target] = (S.budgets.cat[target] || 0) + S.budgets.cat[id]; delete S.budgets.cat[id]; } S.categories = S.categories.filter(c => c.id !== id); }
  await save(); closeSheet(); toast('Merged'); render();
}
async function areaToProject(id) {
  const b = book(id); if (!b) return;
  const to = $('#sToArea')?.value || '', n = S.entries.filter(e => e.bookId === id).length;
  if (!(await confirmBox(`Turn "${b.name}" into a project?`, `${n} entr${n === 1 ? 'y goes' : 'ies go'} to the new project "${b.name}"${to ? ` with area "${bookName(to)}"` : ' with no area'}. The area is removed.`, 'Turn into project'))) return;
  let w = S.works.find(x => x.name.toLowerCase() === b.name.toLowerCase());
  if (!w) { w = { id: uid(), name: b.name, closed: false, ref: '' }; S.works.push(w); }
  S.entries.forEach(e => { if (e.bookId === id) { e.bookId = to; if (!e.workId) e.workId = w.id; } });
  const abc = S.settings.areaByCat || {}; for (const c in abc) if (abc[c] === id) delete abc[c];
  delete S.budgets.book[id]; S.books = S.books.filter(x => x.id !== id);
  await save(); closeSheet(); toast('Now a project'); render();
}
function projectArea(wid) {
  const n = {}; let best = '', bv = 0;
  live().forEach(e => { if (e.workId === wid && e.bookId && book(e.bookId)) { n[e.bookId] = (n[e.bookId] || 0) + 1; if (n[e.bookId] > bv) { bv = n[e.bookId]; best = e.bookId; } } });
  return best;
}
function areaClaimHint(bid) {
  // An area whose entries are usually claimed back from one person: suggest marking it official
  const l = live().filter(e => e.bookId === bid && (e.type === 'expense' || e.type === 'recoverable'));
  const c = l.filter(e => e.type === 'recoverable'); if (l.length < 3 || c.length / l.length < 0.6) return '';
  const n = {}; c.forEach(e => { n[e.personId] = (n[e.personId] || 0) + 1; });
  return Object.entries(n).sort((a, b) => b[1] - a[1])[0][0];
}


// ---------------- App updates ----------------
// An installed app on Android resumes from memory instead of reloading, so it can keep showing an old version.
// On start and whenever it comes back to the screen, compare with the version on the server and offer a one-tap update.
const APP_BUILD = 'hisaab-v52';
let updShown = false, updLast = 0;
async function checkForUpdate() {
  if (!location.protocol.startsWith('http') || updShown || Date.now() - updLast < 60000) return;
  updLast = Date.now();
  try {
    const t = await fetch('sw.js?check=' + Date.now(), { cache: 'no-store' }).then(r => r.ok ? r.text() : '');
    const v = (t.match(/VERSION = '([^']+)'/) || [])[1];
    if (v && v !== APP_BUILD) showUpdateBar(v);
  } catch (e) { /* offline */ }
}
function showUpdateBar(v) {
  updShown = true;
  const bar = document.createElement('div');
  bar.className = 'updbar'; bar.setAttribute('role', 'status');
  bar.innerHTML = `<span>A new version of Hisaab is ready</span><button type="button" class="btn primary sm" id="updNow">Update</button>`;
  document.body.appendChild(bar);
  bar.querySelector('#updNow').onclick = async () => {
    if (cur.v === 'add' && evalAmount(form.amount || '') > 0 && !(await confirmBox('Update now?', 'The entry you are typing will not be saved.', 'Update'))) return;
    bar.querySelector('#updNow').textContent = 'Updating…';
    try { const reg = await navigator.serviceWorker?.getRegistration(); if (reg) { await reg.update(); } } catch (e) { /* ignore */ }
    try { const keys = await caches.keys(); await Promise.all(keys.filter(k => k !== v).map(k => caches.delete(k))); } catch (e) { /* ignore */ }
    location.reload();
  };
}

// ---------------- Sharing & reports ----------------
function waNumber(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('920')) d = '92' + d.slice(3);
  else if (d.startsWith('0')) d = '92' + d.slice(1);
  else if (d.length === 10 && d.startsWith('3')) d = '92' + d;
  return d;
}
function openWhatsApp(phone, text) {
  const n = waNumber(phone);
  const url = `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
  window.open(url, '_blank');
}
function personStatementText(pid) {
  const p = person(pid);
  const bal = personBalances()[pid] || 0;
  const lines = personLines(pid);
  const balTxt = bal > 0 ? `Balance: you owe me ${money(bal)}` : bal < 0 ? `Balance: I owe you ${money(-bal)}` : 'Balance: settled';
  const last = lines.slice(-15);
  const say = l => ({ 'You gave': 'I gave you', 'Advance given': 'Advance to you', 'You paid back': 'I paid you', 'They lent you': 'You gave me', 'They paid back': 'You paid me', 'They paid for you': 'You spent for me', 'You paid for them': 'I paid on your behalf', 'Written off': 'Waived' }[l.label] || (l.label.startsWith('Paid back:') ? 'You repaid' : l.label));
  const body = last.map(l => `${fmtShort(l.date)}: ${say(l)} ${money(Math.abs(l.v))}${l.e.note && !l.label.startsWith('Paid back:') ? ' (' + l.e.note + ')' : ''}`).join('\n');
  const due = p.dueDate && bal ? `\n${bal > 0 ? 'Promised by' : 'I will pay by'} ${fmtDate(p.dueDate)}` : '';
  return `Hisaab: ${p.name}\nAs of ${fmtDate(today())}\n${balTxt.replace('Balance: ', '').replace(/^./, c => c.toUpperCase())}${due}\n\n${lines.length > 15 ? 'Last 15 of ' + lines.length + ' entries:\n' : ''}${body || 'No entries'}`;
}
function printHTML(title, meta, headCols, rows, sumHtml) {
  $('#print').innerHTML = `<h1>${esc(title)}</h1><div class="meta">${meta}</div>${sumHtml ? `<div class="sum">${sumHtml}</div>` : ''}
    <table><thead><tr>${headCols.map(c => `<th class="${c.n ? 'n' : ''}">${esc(c.t)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td class="${headCols[i].n ? 'n' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table>
    <p class="meta" style="margin-top:4mm">Generated by Hisaab on ${new Date().toLocaleString('en-GB')}</p>`;
  setTimeout(() => window.print(), 50);
}
function printPerson(pid) {
  const p = person(pid); const bal = personBalances()[pid] || 0;
  const lines = personLines(pid);
  printHTML(`Statement: ${p.name}`, `${esc(PERSON_KINDS[p.kind] || '')}${p.phone ? ' · ' + esc(p.phone) : ''} · as of ${fmtDate(today())}`,
    [{ t: 'Date' }, { t: 'Detail' }, { t: 'Amount', n: 1 }, { t: 'Balance', n: 1 }],
    lines.map(l => [fmtDate(l.date), esc(l.label) + (l.e.note && !l.label.startsWith('Paid back:') ? ' — ' + esc(l.e.note) : '') + (work(l.e.workId) ? ' [' + esc(work(l.e.workId).name) + ']' : ''), money(l.v, true), money(l.bal)]),
    bal > 0 ? `${esc(p.name)} owes ${money(bal)}` : bal < 0 ? `Owed to ${esc(p.name)}: ${money(-bal)}` : 'Settled');
}
function workText(wid) {
  const w = work(wid); const st = workStats(wid);
  const lines = [...st.entries].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-20).map(e => `${fmtShort(e.date)} · ${typeLabel(e.type)} · ${entryTitle(e)} · ${money(e.amount)}`);
  return `Project: ${w.name}${w.ref ? ' (' + w.ref + ')' : ''}\nAs of ${fmtDate(today())}\nTotal spent: ${money(st.total)}\nTo be repaid: ${money(st.rec)} (still to get back ${money(st.recPending)})\nAdvances given: ${money(st.adv)}\n\n${lines.join('\n')}`;
}
function printWork(wid) {
  const w = work(wid); const st = workStats(wid); const am = allocMap();
  printHTML(`Project report: ${w.name}`, `${w.ref ? 'Ref: ' + esc(w.ref) + ' · ' : ''}as of ${fmtDate(today())}`,
    [{ t: 'Date' }, { t: 'Type' }, { t: 'Detail' }, { t: 'Status' }, { t: 'Amount', n: 1 }],
    [...st.entries].sort((a, b) => (a.date < b.date ? -1 : 1)).map(e => [fmtDate(e.date), esc(typeLabel(e.type)), esc(entryTitle(e)) + (person(e.viaPersonId) ? ' (paid by ' + esc(person(e.viaPersonId).name) + ')' : ''), e.type === 'recoverable' ? recInfo(e, am).status : '', money(e.amount)]),
    `Total spent ${money(st.total)} · To be repaid ${money(st.rec)} · Still to get back ${money(st.recPending)} · Given to spend ${money(st.adv)}`);
}

function monthSummaryText(ym) {
  const per = typeof ym === 'string' ? { from: ym + '-01', to: ym + '-31', label: monthLabel(ym), prev: { from: shiftYm(ym, -1) + '-01', to: shiftYm(ym, -1) + '-31', label: monthLabel(shiftYm(ym, -1)) } } : ym;
  const f = per.from, to = per.to, sp = ownSpending(f, to), inc = incomeIn(f, to), prev = per.prev ? ownSpending(per.prev.from, per.prev.to) : { total: 0 };
  const top = Object.entries(sp.byCat).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const areas = Object.entries(sp.byBook).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const ch = prev.total ? Math.round((sp.total - prev.total) / prev.total * 100) : null;
  const lines = [`*Hisaab · ${per.label}*`, `Spent: ${money(sp.total)}${ch === null ? '' : ` (${ch >= 0 ? '+' : ''}${ch}% vs ${per.prev.label}${per.isCurrent ? ' by this day' : ''})`}`];
  if (inc && !priv()) lines.push(`Income: ${money(inc)}`, `Saved: ${money(r2(inc - sp.total))}`);
  if (top.length) lines.push('', '*Top categories*', ...top.map(([id, v]) => `• ${catName(id)}: ${money(v)}`));
  if (areas.length > 1) lines.push('', '*By area*', ...areas.map(([id, v]) => `• ${bookName(id)}: ${money(v)}`));
  return lines.join('\n');
}

// ---------------- Export (Excel CSV / PDF) ----------------
function exportRows(opts) {
  if (opts.acc) {
    const id = opts.acc, ym = ui.accMonth || today().slice(0, 7), [f, to] = monthBounds(ym);
    const rows = live().filter(e => accEffect(e, id) !== 0 && e.date >= f && e.date <= to).sort((x, y) => (x.date < y.date ? -1 : 1));
    return { label: `${acc(id)?.name || 'Account'} · ${monthLabel(ym)}`, file: `hisaab-${(acc(id)?.name || 'account').toLowerCase().replace(/\W+/g, '-')}-${ym}`, list: rows, sign: e => accEffect(e, id) };
  }
  const F = ui.entryFilter || { month: today().slice(0, 7) };
  const list = filteredEntries(F).slice().reverse();
  const lbl = F.month ? monthLabel(F.month) : F.from ? (F.rangeLabel || F.from + ' – ' + F.to) : 'All dates';
  return { label: `Entries · ${lbl}`, file: `hisaab-${F.month || (F.from ? F.from + '_' + F.to : 'all')}`, list, sign: e => { const fl = entryFlow(e); return fl === 'in' ? e.amount : fl === 'out' ? -e.amount : 0; } };
}
function exportSheet(opts = {}) {
  ui.exportOpts = opts;
  const r = exportRows(opts);
  openSheet(`${sheetHead('Export')}<p class="muted small" style="margin-bottom:12px">${esc(r.label)} · ${r.list.length} entr${r.list.length === 1 ? 'y' : 'ies'}</p>
    <button class="btn primary block" data-act="exportCsv">Excel file (.csv)</button>
    <button class="btn block mt" data-act="exportPdf">PDF / print</button>
    <p class="muted small mt">The Excel file opens in Excel, Google Sheets or WPS. For PDF, choose “Save as PDF” in the print screen.</p>`);
}
async function exportCsv() {
  const r = exportRows(ui.exportOpts || {});
  const q = v => { const t = String(v ?? ''); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const head = ['Date', 'Type', 'Detail', 'Category', 'Area', 'Project', 'Person', 'Account', 'Out', 'In', 'Note', 'Transaction ID'];
  const lines = [head.join(',')].concat(r.list.map(e => { const v = r.sign(e); return [e.date, typeLabel(e.type), entryTitle(e), e.categoryId ? catName(e.categoryId) : '', e.bookId ? bookName(e.bookId) : '', work(e.workId)?.name || '', person(priv() ? e.spentOn : e.personId || e.viaPersonId || e.spentOn)?.name || '', priv() ? '' : e.topup ? 'Top-up' : (acc(e.accountId)?.name || '') + (topOf(e) ? ' + Top-up ' + topOf(e) : ''), v < 0 ? -v : '', v > 0 ? v : '', e.note || '', e.txId || ''].map(q).join(','); }));
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }), name = r.file + '.csv';
  let shared = false;
  try { const file = new File([blob], name, { type: 'text/csv' }); if (navigator.canShare && navigator.canShare({ files: [file] }) && /Android|iPhone|iPad/i.test(navigator.userAgent)) { await navigator.share({ files: [file], title: name }); shared = true; } } catch (e) { if (e && e.name === 'AbortError') return; }
  if (!shared) { const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000); }
  closeSheet(); toast('Exported ' + name);
}
function exportPdf() {
  const r = exportRows(ui.exportOpts || {});
  let o = 0, i = 0; r.list.forEach(e => { const v = r.sign(e); if (v < 0) o = r2(o - v); else i = r2(i + v); });
  closeSheet();
  printHTML(r.label, `as of ${fmtDate(today())}`, [{ t: 'Date' }, { t: 'Detail' }, { t: 'Type' }, { t: 'Out', n: 1 }, { t: 'In', n: 1 }],
    r.list.map(e => { const v = r.sign(e); return [fmtDate(e.date), esc(entryTitle(e)) + (e.txId ? ' <small>(' + esc(e.txId) + ')</small>' : ''), esc(typeLabel(e.type)), v < 0 ? money(-v) : '', v > 0 ? money(v) : '']; }),
    `Out ${money(o)} · In ${money(i)} · ${r.list.length} entries`);
}

// ---------------- Backup ----------------
async function exportBackup(lite = false) {
  const imgs = {};
  if (!lite) for (const k of await DB.keys('img')) imgs[k] = await DB.get('img', k);
  const payload = lite ? liteBackup() : { app: 'hisaab', version: 1, exportedAt: new Date().toISOString(), state: S, images: imgs };
  const json = JSON.stringify(payload);
  const name = `hisaab-${lite ? 'small' : 'backup'}-${today()}.json`;
  const blob = new Blob([json], { type: 'application/json' });
  let shared = false;
  try {
    const file = new File([blob], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      shared = true;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
  }
  if (!shared) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  if (lite) { toast('Small backup saved, without photos'); return; }
  S.settings.lastBackup = new Date().toISOString();
  await save();
  toast('Backup saved');
  render();
  if (ui.rmAcc && acc(ui.rmAcc)) openRemoveAccount(ui.rmAcc);
}
async function restoreFromFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) { toast('Not a valid backup file'); return; }
  if (!data || data.app !== 'hisaab' || !data.state || !Array.isArray(data.state.entries)) { toast('Not a Hisaab backup file'); return; }
  const n = data.state.entries.length;
  if (!(await confirmBox('Restore backup', `Replace all data on this device with the backup from ${data.exportedAt ? new Date(data.exportedAt).toLocaleString('en-GB') : 'unknown date'} (${n} entries)?`, 'Restore', true))) return;
  applyRestoredState(data.state, false);
  if (!data.noImages) {
    await DB.clear('img');
    for (const k in imgCache) delete imgCache[k];
    for (const [k, v] of Object.entries(data.images || {})) await DB.put('img', k, v);
  }
  await loadPhotos();
  await save();
  toast(data.noImages ? 'Restored. Photos already on this phone were kept.' : data.driveImages ? 'Restored (receipts are on Drive: use Restore from Google Drive to get them)' : 'Restored');
  setTab('home');
}
// Replace data with a backup, but keep this device's PIN and Google connection
function applyRestoredState(st, fromDrive) {
  const keep = { pinHash: S.settings.pinHash, pinSalt: S.settings.pinSalt, pinLen: S.settings.pinLen, googleClientId: S.settings.googleClientId };
  const curDrive = { ...S.settings.drive };
  S = normalizeState(st);
  Object.assign(S.settings, keep);
  fixBillAmounts();
  const d = S.settings.drive;
  d.connected = fromDrive ? true : curDrive.connected;
  d.email = curDrive.email || d.email;
  d.auto = curDrive.connected ? curDrive.auto : d.auto;
  d.needsReconnect = false;
  d.lastAttempt = 0;
  if (!fromDrive && !curDrive.connected) { d.folderId = curDrive.folderId; d.imgFolderId = curDrive.imgFolderId; d.imgs = curDrive.imgs || {}; d.lastFile = curDrive.lastFile; }
}
async function eraseAll() {
  if (!(await confirmBox('Erase everything', 'All entries, people, receipts and settings on this device will be deleted. Make a backup first if you need it.', 'Erase', true))) return;
  S = defaultState();
  await DB.clear('img');
  for (const k in imgCache) delete imgCache[k];
  await save();
  resetForm();
  toast('All data erased');
  setTab('home');
}

// ---------------- Receipts ----------------
function compressImage(file, max = 1280, q = 0.72) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      let w = img.naturalWidth, h = img.naturalHeight;
      const sc = Math.min(1, max / Math.max(w, h));
      w = Math.round(w * sc); h = Math.round(h * sc);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      res(c.toDataURL('image/jpeg', q));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read image')); };
    img.src = url;
  });
}
async function snapToDraft(file) {
  try {
    const data = await compressImage(file);
    const id = 'img_' + uid();
    await DB.put('img', id, data);
    imgCache[id] = data;
    S.entries.push({ id: uid(), type: 'expense', amount: 0, date: today(), draft: true, receipt: id, note: '', createdAt: new Date().toISOString(), history: [] });
    await save();
    toast('Receipt saved — fill details later');
    render();
  } catch (e) { toast(e.message || 'Could not save photo'); }
}

// ---------------- PIN lock ----------------
async function hashPin(pin, salt) {
  const str = salt + ':' + pin;
  if (window.crypto && crypto.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return 'sha256:' + [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return 'fnv:' + (h >>> 0).toString(16);
}
// ---------------- App lock: PIN keypad + fingerprint ----------------
let pinBuf = '', pinMode = null; // null = unlock, { step, first, len } = setting a PIN
const LOCK_MAX = 5, LOCK_WAIT = 30;
function lockFails() { try { return JSON.parse(localStorage.getItem('hisaab_pinfail') || '{"n":0,"until":0}'); } catch (e) { return { n: 0, until: 0 }; } }
function setLockFails(v) { try { localStorage.setItem('hisaab_pinfail', JSON.stringify(v)); } catch (e) { /* ignore */ } }
const B64 = { enc: buf => btoa(String.fromCharCode(...new Uint8Array(buf))), dec: s => Uint8Array.from(atob(s), c => c.charCodeAt(0)) };
async function bioAvailable() {
  const secure = location.protocol === 'https:' || location.hostname === 'localhost';
  try { return secure && !!window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(); } catch (e) { return false; }
}
async function bioEnable() {
  try {
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { name: 'Hisaab' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'Hisaab', displayName: 'Hisaab' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' }, timeout: 60000 } });
    if (!cred) return false;
    S.settings.bioId = B64.enc(cred.rawId); await save(); return true;
  } catch (e) { return false; }
}
async function bioUnlock() {
  if (!S.settings.bioId || $('#lock').hidden || pinMode) return;
  try {
    const ok = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), allowCredentials: [{ type: 'public-key', id: B64.dec(S.settings.bioId) }], userVerification: 'required', timeout: 60000 } });
    if (ok) unlockNow();
  } catch (e) { lockMsg('Use your PIN'); }
}
function lockMsg(t, bad) { const m = $('#lockMsg'); m.textContent = t || ''; m.classList.toggle('bad', !!bad); }
function unlockNow() {
  $('#lock').hidden = true; pinBuf = ''; lastHidden = 0; setLockFails({ n: 0, until: 0 });
  if (revealCb) { const f = revealCb; revealCb = null; if (revealOne) revealOne = false; else privShown = true; render(); f(); return; }
  render();
  if (pendingRestore) { pendingRestore = false; openDriveRestore(); }
  else if (pendingAutoSync) { pendingAutoSync = false; maybeAutoSync(); }
}
function showLock(reveal, noBio) {
  pinBuf = ''; pinMode = null;
  if (!reveal) { if (privShown && sheetOpen) closeSheet(); privShown = false; revealCb = null; markShown(false); }
  $('#lockTitle').textContent = reveal ? (revealOne ? 'PIN to open this account' : 'PIN to show balances') : 'Enter your PIN';
  lockMsg('');
  $('#lockAlt').textContent = reveal ? 'Cancel' : 'Forgot PIN?'; $('#lockAlt').dataset.act = reveal ? 'cancelReveal' : 'forgotPin'; $('#lockAlt').style.visibility = '';
  $('#lock').hidden = false;
  drawKeypad(); drawPin(); lockCooldown();
  if (S.settings.bioId && !noBio && !document.hidden) setTimeout(bioUnlock, 250);
}
function drawKeypad() {
  const left = pinMode ? `<button class="kp-txt" data-act="cancelPinSet">Cancel</button>`
    : S.settings.bioId ? `<button class="kp-bio" data-act="bioUnlock" aria-label="Unlock with fingerprint"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 11v3a8 8 0 0 1-1 4M8.5 8.5A5 5 0 0 1 17 12v1a14 14 0 0 1-.6 4M7 12a5 5 0 0 1 .3-1.7M5 18.5A12 12 0 0 0 7 13.5M15.5 20.5c.3-1 .5-2 .5-3M3.5 9.5a9.5 9.5 0 0 1 17 0M12 3a9 9 0 0 1 6 2.3M6 5.3A9 9 0 0 1 9 3.5"/></svg></button>`
    : '<span></span>';
  $('#keypad').innerHTML = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(k => `<button data-act="pinKey" data-k="${k}">${k}</button>`).join('')
    + left + `<button data-act="pinKey" data-k="0">0</button><button class="kp-txt" data-act="pinKey" data-k="⌫" aria-label="Delete"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 5H9l-6 7 6 7h12zM18 9l-6 6M12 9l6 6"/></svg></button>`;
}
function pinLenNow() { return pinMode ? pinMode.len : (S.settings.pinLen || 0); }
function drawPin() {
  const n = pinLenNow() || Math.max(4, pinBuf.length);
  $('#pinDots').innerHTML = Array.from({ length: n }, (_, i) => `<i class="${i < pinBuf.length ? 'f' : ''}"></i>`).join('');
}
function lockCooldown() {
  const f = lockFails(), left = Math.ceil((f.until - Date.now()) / 1000);
  const kp = $('#keypad'); if (!kp) return false;
  if (left > 0 && !pinMode) {
    kp.classList.add('off'); lockMsg(`Too many tries. Wait ${left} s`, true);
    clearTimeout(lockCooldown._t); lockCooldown._t = setTimeout(lockCooldown, 1000); return true;
  }
  if (kp.classList.contains('off')) { kp.classList.remove('off'); lockMsg(''); }
  return false;
}
async function pinKey(k) {
  if ($('#lock').hidden || (!pinMode && lockCooldown())) return;
  if (k === '⌫') pinBuf = pinBuf.slice(0, -1);
  else if (pinBuf.length < 8) pinBuf += k;
  drawPin();
  if (pinMode) { if (pinBuf.length === pinMode.len) setTimeout(pinSetStep, 120); return; }
  const need = S.settings.pinLen || 0;
  if (pinBuf.length >= 4 && (!need || pinBuf.length === need)) {
    const h = await hashPin(pinBuf, S.settings.pinSalt);
    if (h === S.settings.pinHash) unlockNow();
    else if (need || pinBuf.length === 8) failPin();
  }
}
function failPin() {
  const box = $('.lock-box');
  box.classList.remove('shake'); void box.offsetWidth; box.classList.add('shake');
  pinBuf = ''; drawPin();
  if (pinMode) return;
  const f = lockFails(); f.n++;
  if (f.n >= LOCK_MAX) { f.until = Date.now() + LOCK_WAIT * 1000; f.n = 0; setLockFails(f); lockCooldown(); return; }
  setLockFails(f);
  lockMsg(`Wrong PIN · ${LOCK_MAX - f.n} ${LOCK_MAX - f.n === 1 ? 'try' : 'tries'} left`, true);
  if (navigator.vibrate) navigator.vibrate(80);
}
function startSetPin(len = 4) {
  pinMode = { step: 1, first: '', len }; pinBuf = '';
  $('#lockTitle').textContent = 'Choose a PIN';
  lockMsg(`${len} digits`);
  $('#lockAlt').textContent = len === 4 ? 'Use 6 digits instead' : 'Use 4 digits instead'; $('#lockAlt').dataset.act = 'pinLenSwap'; $('#lockAlt').style.visibility = '';
  $('#lock').hidden = false;
  drawKeypad(); drawPin();
}
async function pinSetStep() {
  if (!pinMode || pinBuf.length !== pinMode.len) return;
  if (pinMode.step === 1) {
    pinMode = { ...pinMode, step: 2, first: pinBuf }; pinBuf = '';
    $('#lockTitle').textContent = 'Type it again'; lockMsg('To confirm'); $('#lockAlt').style.visibility = 'hidden';
    drawPin(); return;
  }
  if (pinBuf !== pinMode.first) { const len = pinMode.len; failPin(); startSetPin(len); lockMsg('PINs did not match. Choose again.', true); return; }
  S.settings.pinSalt = uid();
  S.settings.pinHash = await hashPin(pinBuf, S.settings.pinSalt);
  S.settings.pinLen = pinBuf.length;
  await save();
  pinMode = null; pinBuf = '';
  $('#lock').hidden = true; setLockFails({ n: 0, until: 0 });
  if (revealCb) { const f = revealCb; revealCb = null; if (revealOne) { revealOne = false; f(); } else privShown = true; }
  render();
  if (!S.settings.bioId && await bioAvailable() && await confirmBox('Use fingerprint too?', 'Unlock Hisaab with your fingerprint. Your PIN still works.', 'Use fingerprint')) {
    toast(await bioEnable() ? 'PIN and fingerprint set' : 'PIN set. Fingerprint not available.'); render();
  } else toast('PIN set');
}
let lastHidden = 0;
document.addEventListener('visibilitychange', () => {
  if (S && document.hidden && S.settings.drive.connected && S.settings.driveDirty && tokenValid()) { clearTimeout(driveTimer); driveBackup(false); }
  if (!S || !S.settings.pinHash) return;
  if (document.hidden) { lastHidden = Date.now(); if (privShown) markShown(true); }
  else if (lastHidden && S.settings.lockOpen && Date.now() - lastHidden > S.settings.lockAfter * 1000) showLock();
  else if (lastHidden && !S.settings.lockOpen && privShown && !revealCb && showMins() && Date.now() - lastHidden > showMins() * 60000) { lastHidden = 0; if (sheetOpen) closeSheet(); privShown = false; markShown(false); render(); }
  else if (!$('#lock').hidden && S.settings.bioId && !pinMode) setTimeout(bioUnlock, 250);
});

// ---------------- Event handling ----------------
const ACT = {
  jump: el => { const t = el.dataset.tab; if (t === 'bills') ui.billOpen = undefined; jump(t); },
  tab: el => { const t = el.dataset.tab; if (t === 'people') { ui.peopleF = 'all'; ui.peopleSettled = false; ui.peopleShow = false; } if (t === 'bills') { ui.billOpen = undefined; ui.billLater = false; }
    const ret = t === 'add' && cur.v !== 'add' && S.settings.onboarded ? { tab, stack: [...stack], cur: { ...cur } } : null;
    setTab(t); if (ret && ret.cur.v !== 'home') form.returnTo = ret; },
  go: el => (el.dataset.v === 'person' && person(el.dataset.p) ? openPersonPage(el.dataset.p) : go(el.dataset.v, el.dataset.p || null)),
  back: () => { if (stack.length) history.back(); else back(); },
  goPending: el => {
    if (el.dataset.seg === 'rec') { ui.peopleF = 'owed'; ui.peopleQ = ''; ui.peopleShow = true; jump('people'); }
    else { ui.billOpen = undefined; jump('bills'); }
  },
  peopleSeg: el => { ui.peopleSeg = el.dataset.seg; render(); },
  recFilt: el => { ui.recFilter = el.dataset.v; render(); },
  goSearch: () => { ui.entryFilter = { month: '', type: '', book: '', person: '', work: '', q: '', drafts: false, spentOnly: false }; go('entries'); setTimeout(() => $('[data-ef="q"]')?.focus(), 60); },
  pickCat: el => {
    const id = el.dataset.id;
    const prevName = cat(form.categoryId)?.name;
    if (form.topup) { form.topup = false; deriveType(); }
    form.categoryId = form.categoryId === id ? '' : id;
    if (form.type === 'expected' && form.direction === 'out' && (!form.note || form.note === prevName)) form.note = cat(form.categoryId)?.name || '';
    if (!form.bookTouched) form.bookId = areaForCat(form.categoryId);
    render();
  },
  toggleAddMore: async () => { S.settings.addMore = !S.settings.addMore; await saveRaw(); render(); },
  toggleAlerts: () => { ui.allAlerts = !ui.allAlerts; render(); },
  prefSheet: el => openPrefSheet(el.dataset.k),
  pickKind: el => { $('#pKind').value = el.dataset.v; $$('#sheet .kindchips .chip').forEach(c => c.classList.toggle('on', c === el)); $('#pKindHint').textContent = KIND_HINT[el.dataset.v] || ''; const rf = $('#pRoleF'); if (rf) rf.hidden = el.dataset.v !== 'staff' && !$('#pRole').value; },
  addAgain: el => { const d = JSON.parse(el.dataset.d); openFormWith({ type: 'expense', ...d }); },
  openMenu: () => openMenu(),
  closeMenu: () => closeMenu('tap'),
  streakOpen: () => openSheet(`${sheetHead('Recording streak')}${streakHtml()}`),
  streakDay: el => {
    const d = el.dataset.d, ok = coveredDays().has(d), ns = (S.settings.noSpend || []).includes(d);
    if (ok && !ns) { ui.entryFilter = { month: '', from: d, to: d, rangeLabel: fmtDate(d), type: '', book: '', person: '', work: '', q: '', drafts: false, spentOnly: false }; go('entries'); return; }
    openSheet(`${sheetHead(fmtDate(d))}<p class="muted" style="margin-bottom:12px">${ns ? 'Marked as a day with no spending.' : 'Nothing recorded for this day.'}</p>
      <button class="btn primary block" data-act="addForDay" data-d="${d}">Add spending for this day</button>
      ${ns ? `<button class="btn block mt" data-act="unNoSpend" data-d="${d}">Unmark</button>` : `<button class="btn block mt" data-act="noSpend" data-d="${d}">Nothing spent that day</button>`}`);
  },
  addForDay: el => { closeSheet(); openFormWith({ date: el.dataset.d }); },
  noSpend: async el => {
    const d = el.dataset.d; S.settings.noSpend = [...new Set([...(S.settings.noSpend || []), d])].sort().slice(-400);
    await saveRaw(); closeSheet(); toast(d === today() ? 'Marked: nothing spent today' : 'Marked: nothing spent ' + fmtShort(d)); render();
    if (d !== today()) openSheet(`${sheetHead('Recording streak')}${streakHtml()}`);
  },
  unNoSpend: async el => { S.settings.noSpend = (S.settings.noSpend || []).filter(x => x !== el.dataset.d); await saveRaw(); closeSheet(); render(); },
  editBudget: el => openBudgetSheet(el.dataset.k || '', el.dataset.id || ''),
  saveBudget: async () => {
    const key = $('#bFor').value, amt = evalAmount($('#bAmt').value || '0');
    if (!key) { toast('Choose what the budget is for'); return; }
    if (!(amt >= 0)) { toast('Enter an amount'); return; }
    const [k, id] = key.split(':'); const B = S.budgets;
    if (k === 'total') B.total = amt; else { B[k] = B[k] || {}; if (amt > 0) B[k][id] = amt; else delete B[k][id]; }
    await save(); closeSheet(); toast(amt > 0 ? 'Budget saved' : 'Budget removed'); render();
  },
  removeBudget: async el => {
    const k = el.dataset.k, id = el.dataset.id, B = S.budgets;
    if (k === 'total') B.total = 0; else if (B[k]) delete B[k][id];
    await save(); closeSheet(); toast('Budget removed'); render();
  },
  setPref: async el => {
    const k = el.dataset.k, v = el.dataset.v, st = S.settings;
    if (k === 'theme') st.theme = v;
    if (k === 'text') st.textSize = Number(v);
    if (k === 'cur') st.currency = v;
    if (k === 'num') st.numStyle = v;
    await saveRaw(); closeSheet(); render();
  },
  toggleNum: async () => { S.settings.numStyle = S.settings.numStyle === 'intl' ? 'lakh' : 'intl'; await saveRaw(); render(); },
  pickSwatch: el => { $('#sColor').value = el.dataset.c; $$('#sheet .swatch').forEach(b => b.classList.toggle('on', b === el)); },
  goEntries: el => {
    const f = el.dataset.filter;
    ui.entryFilter = { month: today().slice(0, 7), type: '', book: '', person: '', work: '', q: '', drafts: f === 'draft', spentOnly: f === 'spent' };
    if (f === '' || f === 'draft') ui.entryFilter.month = f === 'draft' ? '' : today().slice(0, 7);
    if (f === 'spent' && cur.v === 'home') { const per = periodOf(curPeriod()); Object.assign(ui.entryFilter, { month: '', from: per.from, to: per.to, rangeLabel: per.label, book: el.dataset.book && !el.dataset.book.startsWith('_') ? el.dataset.book : '' }); }
    go('entries');
  },
  clearEF: () => { ui.entryFilter = null; render(); },
  accSheet: el => accSheet(el.dataset.k),
  accPick: el => { const k = el.dataset.k, v = el.dataset.v; if (k === 'paidFrom') { form.paidFrom = v; form.topPart = ''; } else form.accountId = v; closeSheet(); render(); },
  accNew: el => { ui.accFor = el.dataset.k; closeSheet(); openAccountEditor(null); },
  noteUse: el => { const e = S.entries.find(x => x.id === el.dataset.id); if (!e) return; form.note = e.note; if (!evalAmount(form.amount || '')) form.amount = String(e.amount); if (e.categoryId && cat(e.categoryId)) form.categoryId = e.categoryId; if (e.bookId && !form.bookTouched) form.bookId = e.bookId; if (e.workId && !form.workId) form.workId = e.workId; if (e.regular) form.regular = true; render(); },
  claimSheet: el => claimSheet(el.dataset.p),
  claimSubmit: async el => { const ids = [...document.querySelectorAll('#sheet input[name=clm]:checked')].map(x => x.value), d = $('#clmDate')?.value || today(); if (!ids.length) { toast('Tick at least one item'); return; } const b = uid(); ids.forEach(id => { const e = S.entries.find(x => x.id === id); if (e) { e.claimSub = d; e.claimBatch = b; } }); await save(); closeSheet(); toast(`${ids.length} item${ids.length > 1 ? 's' : ''} marked as claimed`); render(); },
  claimReceived: el => { const bt = claimBatches(el.dataset.p).find(x => x.k === el.dataset.k); if (bt) openRecovery(bt.ids); },
  claimShare: el => { const pid = el.dataset.p; openSheet(`${sheetHead('Claim list')}<p class="muted small" style="margin:-4px 0 10px">A formal list of the items still to be paid back: date, item, area and amount.</p><button class="btn block" data-act="claimWA" data-p="${pid}">WhatsApp message</button><button class="btn block mt" data-act="claimPrint" data-p="${pid}">PDF / print</button>`); },
  claimWA: el => { closeSheet(); const p = person(el.dataset.p); openWhatsApp(p?.phone || '', claimListText(el.dataset.p)); },
  claimPrint: el => { closeSheet(); printClaims(el.dataset.p); },
  remindWA: el => { const p = person(el.dataset.p); openWhatsApp(p?.phone || '', reminderText(el.dataset.p)); },
  calDay: el => { const d = el.dataset.d; ui.entryFilter = { month: '', from: d, to: d, rangeLabel: fmtDate(d), type: '', book: '', person: '', work: '', q: '', drafts: false, spentOnly: false }; ui.entView = 'list'; if (!live().some(e => e.date === d && e.type !== 'expected')) { openFormWith({ date: d }); return; } render(); },
  entView: () => { ui.entView = ui.entView === 'cal' ? 'list' : 'cal'; render(); },
  dailyReminder: () => { closeMenu(); openSheet(`${sheetHead('Daily reminder')}<p class="muted">Your phone's calendar reminds you every evening at 8:15 pm to add the day's spending. Tapping the reminder opens Hisaab. Change the time or turn it off in Calendar like any other event.</p><a class="btn primary block" href="${dailyReminderUrl()}" target="_blank" rel="noopener" data-act="closeSheet">Set it in Google Calendar</a>`); },
  nudgeAdd: () => openFormWith({ date: addDays(today(), -1) }),
  nudgeNone: async () => { const d = addDays(today(), -1); S.settings.noSpend = [...new Set([...(S.settings.noSpend || []), d])].sort().slice(-400); await saveRaw(); toast('Marked: nothing spent yesterday'); render(); },
  checkUpdateNow: async () => { closeMenu(); updLast = 0; updShown = false; toast('Checking…'); await checkForUpdate(); if (!updShown) toast(`You have the latest version (${APP_BUILD.replace('hisaab-', '')})`); },
  pinWork: async el => { S.settings.pinnedWork = S.settings.pinnedWork === el.dataset.p ? '' : el.dataset.p; await saveRaw(); toast(S.settings.pinnedWork ? 'Pinned to Home' : 'Unpinned'); render(); },
  pickIcon: el => { document.querySelectorAll('#sheet .ipk').forEach(b => b.classList.toggle('on', b === el)); const h = $('#sIcon'); if (h) h.value = el.dataset.v; },
  regularToggle: () => { form.regular = !form.regular; closeSheet(); toast(form.regular ? 'Will be counted as a regular payment' : 'Not a regular payment'); },
  billDir: el => { if (form.editingId) return; const v = el.dataset.v; form.dir = v; form.direction = v; form.later = true; form.kind = v === 'out' ? 'me' : 'income'; form.categoryId = ''; deriveType(); render(); },
  billRemind: () => { form.remind = !form.remind; render(); },
  dcList: el => { ui.entryFilter = { month: '', from: '', to: '', type: '', book: '', person: '', work: '', q: '', drafts: false, spentOnly: false, special: el.dataset.k }; go('entries'); },
  dcLink: async el => { const e = S.entries.find(x => x.id === el.dataset.e), x = S.entries.find(y => y.id === el.dataset.x); if (!e || !x) return; e.linkExpected = x.id; e.history = [...(e.history || []), { at: new Date().toISOString(), changes: { linkExpected: ['', x.id] } }]; afterExpectedPayment(x.id); await save(); toast('Linked to the bill'); render(); },
  dcPhones: async () => { S.people.forEach(p => { if (p.phone) p.phone = normPhone(p.phone); }); await save(); toast('Phone numbers tidied'); render(); },
  selMode: () => { ui.selMode = !ui.selMode; ui.sel = new Set(); render(); },
  selToggle: el => { const s = ui.sel || (ui.sel = new Set()), id = el.dataset.id; if (s.has(id)) s.delete(id); else s.add(id); el.classList.toggle('on', s.has(id)); el.setAttribute('aria-pressed', s.has(id)); const b = $('.selbar b'); if (b) b.textContent = s.size + ' selected'; const c = $('.selbar [data-act="bulkSheet"]'); if (c) c.disabled = !s.size; },
  selAll: () => { const l = filteredEntries(ui.entryFilter); ui.sel = ui.sel && ui.sel.size === l.length ? new Set() : new Set(l.map(e => e.id)); render(); },
  bulkSheet: () => bulkSheet(),
  bulkApply: () => bulkApply(),
  mergeSimple: el => mergeInto(el.dataset.kind, el.dataset.id, $('#sMerge')?.value),
  areaToProject: el => areaToProject(el.dataset.id),
  toggleClaim: () => { form.claimOff = !form.claimOff; render(); },
  toggleClaimFlag: () => { form.claim = !form.claim; render(); },
  dateQuick: el => { form.date = addDays(today(), -Number(el.dataset.n)); render(); },
  kp: el => { if (kpHeld) { kpHeld = false; return; } kpPress(el.dataset.k); },
  noteOpen: () => { ui.noteOpen = true; render(); setTimeout(() => $('.addnote')?.focus(), 30); },
  addMoreSheet: () => addMoreSheet(),
  setLater: () => { closeSheet(); if (formLocked()) return; form.later = true; deriveType(); render(); },
  pDir: el => { if (el.disabled || formLocked() || form.dir === el.dataset.v) return; form.dir = el.dataset.v; if (form.forId) { form.what = defaultWhat(form.forId, form.dir); applyWhat(); } else { form.kind = form.dir === 'in' ? 'person' : 'back'; form.viaFor = true; deriveType(); } render(); },
  toMe: () => { if (formLocked()) return; const keep = { amount: form.amount, date: form.date, note: form.note }; Object.assign(form, { forId: '', what: '', viaFor: false, forcedType: '', recoverFrom: '', forOpen: false, kind: form.dir === 'in' ? 'income' : 'me' }, keep); applyWhat(); render(); },
  toPersonPick: () => {
    if (!S.people.length) { openPersonEditor(null, 'forId'); return; }
    openSheet(`${sheetHead(form.dir === 'in' ? 'Money from whom?' : 'Money for whom?')}<p class="muted small" style="margin:-4px 0 10px">The amount you typed is kept.</p><div class="optlist">${S.people.slice().sort((a, b) => a.name.localeCompare(b.name)).map(p => `<button class="opt prow" data-act="setFor" data-id="${p.id}">${personAvatar(p)}<span>${esc(p.name)}${p.role ? `<br><span class="small muted">${esc(p.role)}</span>` : ''}</span></button>`).join('')}</div>
      <button class="btn block mt" data-act="forNew">+ New person</button>`);
  },
  shareMonth: () => openWhatsApp('', monthSummaryText(insPer())),
  copyEntry: el => {
    const e = S.entries.find(x => x.id === el.dataset.id); if (!e) return;
    closeSheet();
    openFormWith({ type: e.type, amount: String(e.amount), topPart: e.topPart ? String(e.topPart) : '', date: today(), note: e.note || '', categoryId: e.categoryId || '', bookId: e.bookId || '', workId: e.workId || '',
      paidFrom: e.topup ? 'topup' : e.viaPersonId ? 'p:' + e.viaPersonId : e.accountId ? 'a:' + e.accountId : '', accountId: e.accountId || '', toAccountId: e.toAccountId || '',
      personId: e.type === 'recoverable' ? '' : (e.personId || ''), recoverFrom: e.type === 'recoverable' ? (e.personId || '') : e.type === 'expense' ? (e.spentOn || '') : '' });
    toast('Copied. Check the amount and Save.');
  },
  shareReceipt: async el => {
    const e = S.entries.find(x => x.id === el.dataset.id); if (!e || !e.receipt) return;
    try { const d = await loadImg(e.receipt); const blob = d instanceof Blob ? d : await (await fetch(d)).blob(); const f = new File([blob], `receipt-${e.date}.jpg`, { type: blob.type || 'image/jpeg' }); await navigator.share({ files: [f], title: entryTitle(e) }); } catch (err) { if (!err || err.name !== 'AbortError') toast('Could not share the photo'); }
  },
  exportEntries: () => exportSheet({}),
  exportCsv: () => exportCsv(),
  exportPdf: () => exportPdf(),
  restoreTrash: el => restoreTrash(el.dataset.id),
  emptyTrash: async () => {
    if (!(await confirmBox('Delete forever', `Remove ${S.trash.length} deleted entr${S.trash.length === 1 ? 'y' : 'ies'} for good? This cannot be undone.`, 'Delete forever', true))) return;
    for (const x of S.trash) if (x.receipt) { try { await DB.del('img', x.receipt); delete imgCache[x.receipt]; } catch (e) { /* ignore */ } }
    S.trash = []; await save(); toast('Emptied'); render();
  },
  accMonth: el => { if (el.disabled) return; ui.accMonth = shiftYm(ui.accMonth || today().slice(0, 7), Number(el.dataset.n)); if (ui.accMonth > today().slice(0, 7)) ui.accMonth = today().slice(0, 7); render(); },
  exportAcc: el => exportSheet({ acc: el.dataset.id }),
  openUnassigned: () => { ui.recFilter = 'open'; ui.recPerson = '_none'; go('pending'); },
  pinEdit: () => { ui.pinEdit = !ui.pinEdit; render(); },
  unpin: async el => { S.templates = S.templates.filter(t => t.id !== el.dataset.id); if (!S.templates.length) ui.pinEdit = false; await save(); render(); },
  pinEntry: async el => {
    const e = S.entries.find(x => x.id === el.dataset.id); if (!e) return;
    const name = entryTitle(e), have = S.templates.find(t => t.name.toLowerCase() === name.toLowerCase());
    if (have) { S.templates = S.templates.filter(t => t !== have); await save(); closeSheet(); toast('Removed from Add again'); render(); return; }
    S.templates.push({ id: uid(), name, data: { type: e.type, amount: String(e.amount), paidFrom: e.topup ? 'topup' : e.viaPersonId ? 'p:' + e.viaPersonId : e.accountId ? 'a:' + e.accountId : '', accountId: e.accountId || '', bookId: e.bookId || '', categoryId: e.categoryId || '', workId: e.workId || '', note: e.note || '' } });
    await save(); closeSheet(); toast('Pinned to Add again on Home'); render();
  },
  allCats: () => { ui.allCats = !ui.allCats; render(); },
  catEntries: el => { ui.entryFilter = { ...perFilter(nowPer()), cat: el.dataset.c }; go('entries'); },
  pasteSms: () => pasteSms(),
  smsFromBox: () => { const t = $('#smsText').value; closeSheet(); openFromSms(t); },
  smsDismiss: () => { form.sms = null; render(); },
  smsAttach: async el => {
    const x = S.entries.find(e => e.id === el.dataset.id); if (!x || !form.sms) return;
    if (form.sms.txId) { x.txId = form.sms.txId; x.history = [...(x.history || []), { at: new Date().toISOString(), changes: { txId: ['', form.sms.txId] } }]; }
    if (form.sms.digits && x.accountId) S.settings.acctDigits = { ...(S.settings.acctDigits || {}), [form.sms.digits]: x.accountId };
    await save(); form.sms = null; setTab('home'); toast(form.txId ? 'Transaction ID added to the existing entry' : 'Kept the existing entry'); openEntry(x.id);
  },
  copyRef: async el => { const v = (el.dataset.v || '').replace(/\s+/g, ''); try { await navigator.clipboard.writeText(v); toast('Copied ' + v); } catch (e) { toast(v); } },
  setBillAmt: el => {
    const x = S.entries.find(e => e.id === el.dataset.id); if (!x) return;
    openSheet(`${sheetHead('Amount on this bill')}<p class="muted small" style="margin-bottom:10px">${esc(entryTitle(x))} · ${monthLabel(x.date.slice(0, 7))}</p>
      <div class="field"><label>Amount</label><input id="billAmt" inputmode="decimal" value="${x.estimated ? '' : x.amount}" placeholder="${x.estimated ? 'From the bill' : x.amount}"></div>
      <div class="field"><label>Due date</label><input type="date" id="billDue" value="${x.date}"></div>
      <div class="btn-row mt"><button class="btn" data-act="closeSheet">Cancel</button><button class="btn primary" data-act="saveBillAmt" data-id="${x.id}">Save</button></div>`);
    setTimeout(() => $('#billAmt')?.focus(), 60);
  },
  saveBillAmt: async el => {
    const x = S.entries.find(e => e.id === el.dataset.id); if (!x) return;
    const v = evalAmount($('#billAmt').value || ''), d = $('#billDue').value;
    if (!(v > 0)) { toast('Enter the amount on the bill'); return; }
    const ch = {}; if (v !== x.amount) ch.amount = [x.amount, v]; if (d && d !== x.date) ch.date = [x.date, d];
    x.amount = v; if (d) x.date = d; x.estimated = false;
    if (Object.keys(ch).length) x.history = [...(x.history || []), { at: new Date().toISOString(), changes: ch }];
    await save(); closeSheet(); toast('Bill amount saved'); render();
  },
  efDrop: el => { const F = ui.entryFilter, k = el.dataset.k; F[k] = (k === 'drafts' || k === 'spentOnly') ? false : ''; if (k === 'drafts' && !F.month && !F.from) F.month = today().slice(0, 7); render(); },
  efMonth: el => { if (el.disabled) return; const F = ui.entryFilter; F.month = shiftYm(F.month || today().slice(0, 7), Number(el.dataset.n)); render(); },
  efAllTime: () => { const F = ui.entryFilter; F.month = ''; F.from = ''; F.to = ''; render(); },
  efThisMonth: () => { const F = ui.entryFilter; F.month = today().slice(0, 7); F.from = ''; F.to = ''; render(); },
  efSheet: () => openSheet(efSheetHtml()),
  efSpent: el => { ui.entryFilter.spentOnly = el.checked; render(); },
  efReset: () => { const F = ui.entryFilter; Object.assign(F, { type: '', book: '', person: '', work: '', cat: '', spentOnly: false }); openSheet(efSheetHtml()); render(); },
  seg: el => { ui.pendingSeg = el.dataset.seg; render(); },
  openEntry: el => openEntry(el.dataset.id),
  editEntry: el => editEntry(el.dataset.id),
  deleteEntry: el => deleteEntry(el.dataset.id),
  closeSheet: () => userCloseSheet(),
  keepEditing: () => $('#sheet .discardbar')?.remove(),
  discardSheet: () => closeSheet(),
  confirmOk: () => { const r = confirmBox._res; confirmBox._res = null; closeSheet(); if (r) r(true); },
  openInsights: () => { const P = curPeriod(); go('insights'); ui.insP = P.k === 'cycle' ? P.start : null; insMonth = insYm(); render(); },
  insTab: el => { ui.insTab = el.dataset.t; ui.insAllCats = false; render(); window.scrollTo(0, 0); },
  insAllCats: () => { ui.insAllCats = !ui.insAllCats; render(); },
  insClosed: () => { ui.insClosed = !ui.insClosed; render(); },
  insBook: el => { const b = el.dataset.b; ui.entryFilter = { ...perFilter(cur.v === 'insights' ? insPer() : nowPer()), book: b.startsWith('_') ? '' : b, spentOnly: true }; go('entries'); },
  perStep: el => {
    const P = curPeriod(), d = +el.dataset.d, t = today();
    if (P.k === 'week') { const ns = addDays(P.start, 7 * d); if (ns <= weekStart(t)) P.start = ns; }
    else if (P.k === 'month') { const ny = shiftYm(P.ym, d); if (ny <= t.slice(0, 7)) { P.ym = ny; P.auto = false; } }
    else if (P.k === 'cycle') { const c = cycles(), i = P.start ? c.indexOf(P.start) : c.length - 1, n = i + d; if (n >= 0 && n < c.length) P.start = n === c.length - 1 ? null : c[n]; }
    render();
  },
  perPick: () => {
    const t = today(), cy = t.slice(0, 7), P = curPeriod(), per = periodOf(P);
    const cy2 = cycles(), opts = [...(cy2.length ? [['c0', 'This salary']] : []), ...(cy2.length > 1 ? [['c1', 'Last salary']] : []), ['w0', 'This week'], ['m0', 'This month'], ...(cy2.length ? [] : [['m1', 'Last month']])];
    const known = opts.some(([, l]) => l === per.label);
    openSheet(`${sheetHead('Show spending for')}
      <div class="opt2">${opts.map(([k, l]) => `<button class="opt ${per.label === l ? 'on' : ''}" data-act="perSet" data-v="${k}">${l}</button>`).join('')}</div>
      <details class="pmore" ${known ? '' : 'open'}><summary>Other dates</summary>
      <div class="field"><label for="perMonth">A month</label><div class="row"><input class="inp grow" type="month" id="perMonth" max="${cy}" value="${P.k === 'month' ? P.ym : cy}"><button class="btn" data-act="perMonthGo">Show</button></div></div>
      <div class="two"><div class="field"><label for="perFrom">From</label><input type="date" id="perFrom" value="${P.k === 'custom' ? P.from : cy + '-01'}"></div><div class="field"><label for="perTo">To</label><input type="date" id="perTo" value="${P.k === 'custom' ? P.to : t}"></div></div>
      <button class="btn block" data-act="perCustom">Show these dates</button></details>`);
  },
  perSet: el => {
    const t = today(), v = el.dataset.v;
    ui.period = v === 'c0' ? { k: 'cycle', start: null } : v === 'c1' ? { k: 'cycle', start: cycles().at(-2) } : v === 'w0' ? { k: 'week', start: weekStart(t) } : v === 'w1' ? { k: 'week', start: addDays(weekStart(t), -7) } : v === 'm1' ? { k: 'month', ym: shiftYm(t.slice(0, 7), -1) } : { k: 'month', ym: t.slice(0, 7) };
    closeSheet(); render();
  },
  perMonthGo: () => { const v = $('#perMonth').value; if (!v) return; ui.period = { k: 'month', ym: v > today().slice(0, 7) ? today().slice(0, 7) : v }; closeSheet(); render(); },
  perCustom: () => {
    let f = $('#perFrom').value, to = $('#perTo').value;
    if (!f || !to) { toast('Pick both dates'); return; }
    if (f > to) [f, to] = [to, f];
    ui.period = { k: 'custom', from: f, to }; closeSheet(); render();
  },
  undoSave: async () => {
    if (!undoSnap) return;
    S = JSON.parse(undoSnap); undoSnap = null;
    await save(); toast('Undone'); render();
  },
  pickBillSug: el => {
    const name = el.dataset.name, ex = S.categories.find(c => c.bill && c.name.toLowerCase() === name.toLowerCase());
    let id = ex && ex.id;
    if (!id) { id = uid(); S.categories.push({ id, name, kind: 'out', bill: true, color: '#868e96' }); }
    ACT.pickCat({ dataset: { id } });
  },
  settleUp: el => {
    const pid = el.dataset.p, bal = personBalances()[pid] || 0;
    if (!bal) return;
    openForPerson(pid, bal > 0 ? 'in' : 'out');
    form.amount = String(Math.abs(bal)); form.pre = true; render();
  },

  sharePerson: el => { const pid = el.dataset.p, cl = claimSplit(pid).claims, pv = personalOwed(pid); openSheet(`${sheetHead('Share')}
    ${pv > 0 ? `<button class="btn block" data-act="remindWA" data-p="${pid}">Reminder on WhatsApp (personal ${money(pv)})</button>` : ''}
    ${cl ? `<button class="btn block mt" data-act="claimWA" data-p="${pid}">Claim list on WhatsApp</button><button class="btn block mt" data-act="claimPrint" data-p="${pid}">Claim list as PDF</button>` : ''}
    <div class="sec-title" style="margin-top:14px">Full statement</div><button class="btn block" data-act="shareWA" data-p="${pid}">WhatsApp message</button><button class="btn block mt" data-act="printPerson" data-p="${pid}">PDF / print</button>`); },
  setPDir: el => { if (el.disabled || formLocked() || form.dir === el.dataset.v) return; form.dir = el.dataset.v; form.kind = 'person'; deriveType(); render(); },
  setDir: el => {
    if (el.disabled || formLocked() || form.dir === el.dataset.v) return;
    form.topup = false; if (form.toAccountId === '__away') form.toAccountId = '';
    form.dir = el.dataset.v; form.kind = form.dir === 'out' ? 'me' : form.dir === 'in' ? 'income' : ''; form.later = false;
    Object.assign(form, { forId: '', what: '', viaFor: false, forcedType: '', recoverFrom: '' });
    deriveType(); render();
  },
  setFor: el => {
    if (el.disabled || formLocked()) return;
    const id = el.dataset.id || '';
    if (form.dir === 'move') form.dir = 'out';
    form.forId = id; form.what = id ? defaultWhat(id, form.dir) : ''; form.forOpen = !!id;
    closeSheet(); applyWhat(); render();
  },
  setDate: el => { form.date = el.dataset.v; render(); },
  useBill: el => {
    const x = S.entries.find(e => e.id === el.dataset.id); if (!x) return;
    const xi = expectedInfo(x);
    Object.assign(form, { linkExpected: x.id, categoryId: x.categoryId || form.categoryId, bookId: x.bookId || form.bookId, note: x.note || form.note });
    if (!form.amount && !x.estimated) form.amount = String(xi.rem);
    if (x.accountId && acc(x.accountId)) { form.paidFrom = 'a:' + x.accountId; }
    deriveType(); render();
  },
  unlinkBill: () => { form.linkExpected = null; render(); },
  setWhat: el => {
    if (el.disabled || formLocked()) return;
    if (el.dataset.v === 'paidforme') { const id = form.forId; Object.assign(form, { dir: 'out', kind: 'me', forId: '', what: '', viaFor: false, forcedType: '', forOpen: false, recoverFrom: '', paidFrom: 'p:' + id }); deriveType(); render(); toast('Record what they paid for. You will owe them.'); return; }
    form.what = el.dataset.v; applyWhat(); render();
  },
  forOpen: () => { form.forOpen = true; render(); },
  personMoney: el => openForPerson(el.dataset.p, el.dataset.dir),
  forOther: () => {
    openSheet(`${sheetHead(form.dir === 'in' ? 'From whom?' : 'For whom?')}<div class="optlist">${S.people.slice().sort((a, b) => a.name.localeCompare(b.name)).map(p => `<button class="opt prow ${form.forId === p.id ? 'on' : ''}" data-act="setFor" data-id="${p.id}">${personAvatar(p)}<span>${esc(p.name)}<br><span class="muted small">${esc(p.role || PERSON_KINDS[p.kind] || '')}</span></span></button>`).join('') || '<p class="muted">No people yet.</p>'}</div>
      <button class="btn block mt" data-act="forNew">+ New person</button>`);
  },
  spentOnList: el => { const ym = el.dataset.ym || today().slice(0, 7); ui.entryFilter = { month: ym, type: 'expense', book: '', person: el.dataset.p, work: '', q: '', drafts: false, spentOnly: false }; go('entries'); },
  forNew: () => { closeSheet(); openPersonEditor(null, 'forId'); },
  setKind: el => {
    if (el.disabled || formLocked() || form.kind === el.dataset.v) return;
    form.kind = el.dataset.v; deriveType(); render();
  },
  toggleLater: el => { if (formLocked()) return; form.later = el.checked; deriveType(); render(); },
  setField: el => { form[el.dataset.k] = el.dataset.val; if (el.dataset.k === 'direction') form.categoryId = ''; render(); },
  saveForm: () => saveForm(),
  saveNext: () => { if (sheetOpen) closeSheet(); saveForm(true); },
  wNext: () => {
    readWiz();
    if (wiz.step === 2) {
      const bad = wiz.accounts.find(a => (a.name || '').trim() && String(a.bal || '').trim() !== '' && isNaN(evalAmount(a.bal)));
      if (bad) { toast(`"${bad.bal}" is not a valid amount for ${bad.name}`); return; }
      if (!wiz.accounts.some(a => (a.name || '').trim())) { toast('Keep at least one account, e.g. Cash'); return; }
    }
    wiz.step = Math.min(4, wiz.step + 1); render(); window.scrollTo(0, 0);
  },
  wBack: () => { readWiz(); wiz.step = Math.max(1, wiz.step - 1); render(); },
  wAddAcc: () => { readWiz(); wiz.accounts.push({ id: '', name: '', bal: '' }); render(); const ins = $$('[data-wa="name"]'); ins[ins.length - 1]?.focus(); },
  wDelAcc: el => { readWiz(); wiz.accounts.splice(+el.dataset.i, 1); render(); },
  wToggleBook: el => { const b = wiz.books[+el.dataset.i]; b.on = !b.on; render(); },
  wAddBook: () => { const n = ($('#wNewBook').value || '').trim(); if (!n) return; wiz.books.push({ id: '', name: n, on: true }); render(); },
  wFinish: el => finishWelcome(!!el.dataset.connect),
  wRestore: async () => { S.settings.onboarded = true; wiz = null; await saveRaw(); setTab('home'); go('backup'); },
  wSkip: async () => { S.settings.onboarded = true; wiz = null; await save(); setTab('home'); },
  wSample: async () => { S = sampleState(); await DB.clear('img'); await saveRaw(); wiz = null; resetForm(); setTab('home'); toast('Sample data loaded. Tap around!'); },
  clearSample: async () => {
    if (!(await confirmBox('Start fresh', 'Remove all sample data and set up with your own accounts?', 'Start fresh'))) return;
    const keep = { googleClientId: S.settings.googleClientId, numStyle: S.settings.numStyle, theme: S.settings.theme, textSize: S.settings.textSize, currency: S.settings.currency };
    S = defaultState(); Object.assign(S.settings, keep);
    await DB.clear('img'); for (const k in imgCache) delete imgCache[k];
    await saveRaw(); wiz = null; resetForm(); render(); window.scrollTo(0, 0);
  },
  resetSample: async () => { S = sampleState(); await DB.clear('img'); await saveRaw(); resetForm(); toast('Sample data reset'); setTab('home'); },
  addBill: () => openFormWith({ type: 'expected', direction: 'out', repeat: 'monthly', accountId: '', billOnly: true }),
  insMove: el => {
    if (el.disabled) return; const d = Number(el.dataset.n), c = cycles();
    if (c.length) { const n = (ui.insP ? c.indexOf(ui.insP) : c.length - 1) + d; if (n >= 0 && n < c.length) ui.insP = n === c.length - 1 ? null : c[n]; }
    else { const m = shiftYm(insMonth || today().slice(0, 7), d); if (m <= today().slice(0, 7)) insMonth = m; }
    render();
  },
  insCat: el => { ui.entryFilter = { ...perFilter(insPer()), spentOnly: true, cat: el.dataset.c }; go('entries'); },
  amtOp: el => {
    const inp = $('#amt'); if (!inp) return;
    const v = inp.value.trim();
    if (!v || /[+\-*/]$/.test(v)) { inp.focus(); return; }
    inp.value = v + el.dataset.op; form.amount = inp.value; updateAmtPreview();
    inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length);
  },
  cancelForm: () => cancelForm(),
  pickReceipt: () => { if (sheetOpen) closeSheet(); $('#fileReceipt').click(); },
  removeReceipt: () => { if (sheetOpen) closeSheet(); form.receipt = ''; form.receiptData = ''; render(); },
  snap: () => { if (sheetOpen) closeSheet(); $('#fileSnap').click(); },
  useTpl: el => {
    const t = S.templates.find(x => x.id === el.dataset.id); if (!t) return;
    const d = t.data;
    openFormWith({ type: d.type, amount: d.amount || '', paidFrom: d.paidFrom || '', accountId: d.accountId || S.accounts[0]?.id || '', toAccountId: d.toAccountId || '', bookId: d.bookId || '', categoryId: d.categoryId || '', workId: d.workId || '', personId: d.personId || '', recoverFrom: d.recoverFrom || '', note: d.note || '', direction: d.direction || 'in', returnTo: null, bookTouched: !!d.bookId });
  },
  quickType: el => {
    const t = el.dataset.type, pid = el.dataset.p || '';
    if (t === 'spentBy') openFormWith({ type: 'expense', paidFrom: 'p:' + pid });
    else openFormWith({ type: t, personId: pid });
  },
  editPerson: el => openPersonEditor(el.dataset.id || null, el.dataset.fromform || null),
  savePerson: el => savePerson(el.dataset.id || null),
  deletePerson: el => deletePerson(el.dataset.id),
  editAccount: el => openAccountEditor(el.dataset.id || null),
  saveAccount: el => saveAccount(el.dataset.id || null),
  deleteAccount: el => deleteAccount(el.dataset.id),
  editWork: el => openWorkEditor(el.dataset.id || null, !!el.dataset.fromform),
  saveWork: el => saveWork(el.dataset.id || null),
  deleteWork: el => deleteWork(el.dataset.id),
  editSimple: el => openSimpleEditor(el.dataset.kind, el.dataset.id || null),
  saveSimple: el => saveSimple(el.dataset.kind, el.dataset.id || null),
  deleteSimple: el => deleteSimple(el.dataset.kind, el.dataset.id),
  balanceCheck: el => openBalanceCheck(el.dataset.id),
  saveBalanceCheck: el => saveBalanceCheck(el.dataset.id),
  toggleSel: el => { const id = el.dataset.id; if (el.checked) ui.sel.add(id); else ui.sel.delete(id); render(); },
  recordRecovery: () => openRecovery([...ui.sel]),
  recoverOne: el => openRecovery([el.dataset.id]),
  recoverForPerson: el => { const am = allocMap(); openRecovery(live().filter(e => e.type === 'recoverable' && e.personId === el.dataset.p && recInfo(e, am).remaining > 0).map(e => e.id)); },
  saveRecovery: () => saveRecovery(),
  writeOff: el => openWriteOff(el.dataset.id),
  saveWriteOff: el => saveWriteOff(el.dataset.id),
  undoWriteOff: async el => {
    const e = S.entries.find(x => x.id === el.dataset.id); if (!e || !e.writtenOff) return;
    e.history = [...(e.history || []), { at: new Date().toISOString(), changes: { writtenOff: [money(e.writtenOff.amount), ''] } }];
    delete e.writtenOff; await save(); closeSheet(); toast('Write-off removed'); render();
  },
  payExpected: el => {
    const x = S.entries.find(e => e.id === el.dataset.id); if (!x) return;
    const xi = expectedInfo(x);
    closeSheet();
    const pre = { type: x.direction === 'out' ? 'expense' : 'income', amount: x.estimated ? '' : String(xi.rem), categoryId: x.categoryId || '', bookId: x.bookId || areaForCat(x.categoryId), note: x.note || '', linkExpected: x.id };
    if (x.accountId && acc(x.accountId)) { pre.paidFrom = 'a:' + x.accountId; pre.accountId = x.accountId; }
    openFormWith(pre);
  },
  closeExp: async el => { const x = S.entries.find(e => e.id === el.dataset.id); if (!x) return; closeExpected(x); await save(); closeSheet(); toast('Marked done'); render(); },
  reopenExp: async el => { const x = S.entries.find(e => e.id === el.dataset.id); if (!x) return; x.closed = false; await save(); closeSheet(); render(); },
  toggleExpClosed: () => { ui.expShowClosed = !ui.expShowClosed; render(); },
  shareWA: el => { closeSheet(); const p = person(el.dataset.p); openWhatsApp(p.phone, personStatementText(p.id)); },
  printPerson: el => { closeSheet(); printPerson(el.dataset.p); },
  shareWork: el => openWhatsApp('', workText(el.dataset.p)),
  addToWork: el => { const b = areaOfWork(el.dataset.p); openFormWith({ type: 'expense', workId: el.dataset.p, ...(b ? { bookId: b, bookTouched: true } : {}) }); },
  giveForWork: el => { openFormWith({ type: 'expense', workId: el.dataset.p, forOpen: true, what: 'spend' }); },
  recoverWork: el => openRecovery(live().filter(e => e.type === 'recoverable' && e.workId === el.dataset.p && recInfo(e).remaining > 0).map(e => e.id), { returnTo: { tab, stack: [...stack], cur: { ...cur } } }),
  toggleWorkDone: async el => { const w = work(el.dataset.p); if (!w) return; w.closed = !w.closed; await save(); toast(w.closed ? 'Marked as finished' : 'Reopened'); render(); },
  projF: el => { ui.projF = el.dataset.v; render(); },
  pjF: el => { ui.pjF = el.dataset.v; render(); },
  printWork: el => printWork(el.dataset.p),
  renameTpl: async el => {
    const t = S.templates.find(x => x.id === el.dataset.id); if (!t) return;
    openSheet(`${sheetHead('Rename template')}<div class="field"><input id="tplName" value="${esc(t.name)}"></div><button class="btn primary block" data-act="saveTplName" data-id="${t.id}">Save</button>`);
  },
  saveTplName: async el => { const t = S.templates.find(x => x.id === el.dataset.id); const n = $('#tplName').value.trim(); if (!n) return toast('Enter a name'); t.name = n; await save(); closeSheet(); render(); },
  delTpl: async el => { if (!(await confirmBox('Delete template', 'Delete this template?', 'Delete', true))) return; S.templates = S.templates.filter(x => x.id !== el.dataset.id); await save(); render(); },
  exportBackup: el => { const lite = !!el.dataset.lite; if (S.settings.pinHash) withReveal(() => exportBackup(lite)); else exportBackup(lite); },
  pickRestore: () => $('#fileRestore').click(),
  eraseAll: () => eraseAll(),
  setPin: () => S.settings.pinHash ? withReveal(() => startSetPin()) : startSetPin(),
  cancelPinSet: () => { revealCb = null; revealOne = false; pinMode = null; pinBuf = ''; $('#lock').hidden = true; drawKeypad(); },
  pinLenSwap: () => startSetPin(pinMode && pinMode.len === 4 ? 6 : 4),
  bioUnlock: () => bioUnlock(),
  bioOn: () => withReveal(() => ACT.bioOnNow()),
  bioOnNow: async () => { toast(await bioEnable() ? 'Fingerprint unlock is on' : 'Fingerprint not available on this phone'); render(); },
  bioOff: async () => { S.settings.bioId = ''; await save(); toast('Fingerprint unlock is off'); render(); },
  removePin: () => withReveal(() => ACT.removePinNow()),
  removePinNow: async () => {
    if (!(await confirmBox('Turn off PIN', 'Anyone with your phone will be able to open the app.', 'Turn off', true))) return;
    S.settings.pinHash = ''; S.settings.pinSalt = ''; S.settings.pinLen = 0; S.settings.bioId = ''; await save(); toast('PIN turned off'); render();
  },
  lockNow: () => showLock(),
  pinKey: el => pinKey(el.dataset.k),
  pinOk: () => pinSetStep(),
  forgotPin: async () => {
    $('#lock').hidden = true;
    if (!(await confirmBox('Forgot PIN', 'The PIN cannot be recovered. You can erase all data on this device and then restore your latest backup file.', 'Erase data', true))) { showLock(); return; }
    const cidKeep = S.settings.googleClientId, emailKeep = S.settings.drive.email;
    S = defaultState(); S.settings.googleClientId = cidKeep; S.settings.drive.email = emailKeep;
    await DB.clear('img'); await saveRaw(); resetForm(); $('#lock').hidden = true; toast('Data erased. Restore from More → Backup.'); go('backup');
  },
  saveCid: async () => {
    const v = ($('#cidInp').value || '').trim();
    if (!/\.apps\.googleusercontent\.com$/.test(v)) { toast('That does not look like a Client ID (ends with .apps.googleusercontent.com)'); return; }
    S.settings.googleClientId = v; await saveRaw(); toast('Client ID saved'); render();
  },
  clearCid: async () => { S.settings.googleClientId = ''; await saveRaw(); render(); },
  driveConnect: () => driveAuth('connect', true),
  driveReconnect: () => driveAuth('backup', true),
  driveNow: async () => { if (tokenValid()) { toast('Backing up…'); const r = await driveBackup(true); if (r === 'noauth') driveAuth('backup', true); } else driveAuth('backup', true); },
  driveRestore: () => { if (tokenValid()) openDriveRestore(); else driveAuth('restore', true); },
  driveRestorePick: el => driveRestoreFile(el.dataset.id),
  driveAutoToggle: async el => { S.settings.drive.auto = el.checked; await saveRaw(); render(); },
  driveDisconnect: async () => {
    if (!(await confirmBox('Disconnect Google Drive', 'Automatic backup will stop. Backups already in your Drive are kept.', 'Disconnect', true))) return;
    if (driveToken) { try { fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(driveToken.v), { method: 'POST', mode: 'no-cors' }); } catch (e) { /* ignore */ } }
    driveToken = null; try { sessionStorage.removeItem('hisaab_tok'); } catch (e) { /* ignore */ }
    Object.assign(S.settings.drive, { connected: false, needsReconnect: false });
    await saveRaw(); toast('Disconnected'); render();
  }
};

// Note suggestions act on press, before the note box loses focus and re-renders the screen
let nsgSwallow = 0;
document.addEventListener('pointerdown', e => { const s = e.target.closest && e.target.closest('.nsg, [data-act=lastUse]'); if (!s) return; e.preventDefault(); nsgSwallow = Date.now() + 700; ACT[s.dataset.act](s); }, true);
document.addEventListener('click', e => { if (nsgSwallow && Date.now() < nsgSwallow) { nsgSwallow = 0; e.preventDefault(); e.stopPropagation(); } else nsgSwallow = 0; }, true);
document.addEventListener('click', e => {
  if (undoSnap && !e.target.closest('.tundo')) { $('#toast').classList.remove('show'); undoSnap = null; }
  const fromMenu = menuOpen && !!e.target.closest('#menuPanel [data-act]');
  if (fromMenu) closeMenu('item');
  const el = e.target.closest('[data-act]');
  if (!el) return;
  if (el.closest('#lock') === null && !$('#lock').hidden && el.dataset.act !== 'forgotPin') return;
  const fn = ACT[el.dataset.act];
  if (!fn) return;
  if (el.tagName === 'INPUT' && el.type === 'checkbox') { fn(el); return; }
  e.preventDefault();
  fn(el);
  if (fromMenu) setTimeout(() => { if (reuseHist) { reuseHist = false; dropHist(); } }, 0);
});

document.addEventListener('input', e => {
  const t = e.target;
  if (t.dataset.f) {
    const k = t.dataset.f;
    form[k] = t.type === 'checkbox' ? t.checked : t.value;
    if (k === 'amount') updateAmtPreview();
    if (k === 'note' && cur.v === 'add') { renderNoteSuggest(); const lh = $('#lasth'); if (lh) lh.innerHTML = lastHint(form, addMode()); }
    if (k === 'paidFromWho') return;
    if (k === 'bookId') form.bookTouched = true;
    if (k === 'personId' && form.type === 'lent') { render(); return; }
    if (k === 'saveTpl') render();
    return;
  }
  if (t.dataset.q === 'quick') { ui.quick = t.value; quickPreview(); return; }
  if (t.dataset.hq) { filterHelp(t.value); return; }
  if (t.dataset.ui) {
    ui[t.dataset.ui] = t.value;
    if (t.dataset.ui === 'peopleQ') { const pos = t.selectionStart; render(); const n = $('[data-ui="peopleQ"]'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } }
    else render();
    return;
  }
  if (t.dataset.ef) {
    ui.entryFilter[t.dataset.ef] = t.value;
    if (t.dataset.efsheet) { render(); return; }
    const isText = t.dataset.ef === 'q';
    const pos = t.selectionStart;
    render();
    if (isText) { const n = $('[data-ef="q"]'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } }
    return;
  }
  if (t.dataset.rc === 'amt') { autoDistribute(); return; }
  if (t.dataset.rc === 'alloc') { const v = evalAmount(t.value); recState.items[+t.dataset.i].alloc = isNaN(v) ? 0 : v; updateRecMsg(); return; }
  if (t.dataset.bc) {
    const v = evalAmount(t.value); const id = $('[data-act="saveBalanceCheck"]').dataset.id;
    const bal = accountBalances()[id] || 0;
    $('#bcMsg').innerHTML = isNaN(v) ? '' : r2(v - bal) === 0 ? '<span class="in">Matches</span>' : `Difference: <b>${money(r2(v - bal), true)}</b> (${v < bal ? 'unrecorded spending' : 'unrecorded income'})`;
  }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (!t.isConnected) return;
  if (t.dataset.qcat !== undefined) { ui.quickCats = { ...(ui.quickCats || {}), [t.dataset.qcat]: t.value }; quickPreview(); return; }
  if (t.dataset.li) { liEdit(t); return; }
  if (t.dataset.f === 'paidFromWho') { form.paidFrom = t.value ? 'p:' + t.value : 'ask'; render(); return; }
  if (t.dataset.f === 'date' && t.classList.contains('dpick')) { form.date = t.value || today(); render(); return; }
  if (t.dataset.actChange === 'workRange') { ui.workRange = t.value; render(); return; }
  if (t.dataset.f === 'note' && cur.v === 'add' && !form.categoryId && !form.editingId && form.type !== 'transfer') { form.note = t.value; const g = guessCatFromNote(t.value); if (g) { form.categoryId = g; if (!form.bookTouched && typeof areaForCat === 'function') { const a = areaForCat(g); if (a) form.bookId = a; } render(); return; } }
  if (t.dataset.f === 'workId' && t.value === '__new') { t.value = form.workId || ''; openWorkEditor(null, true); return; }
  if (t.dataset.f === 'workId' && t.value && !form.editingId && !form.bookTouched) { const b = areaOfWork(t.value); if (b) { form.bookId = b; form.bookTouched = true; } }
  if (t.dataset.f && (t.closest('.achips') || t.closest('.dchips'))) { // v40 chips: store and redraw so the chip shows the new choice
    const k = t.dataset.f; form[k] = k === 'date' ? (t.value || today()) : t.value;
    if (k === 'toAccountId') deriveType();
    if (k === 'bookId') { form.bookTouched = true; form.claimOff = false; }
    if (k === 'workId' && t.value && !form.bookTouched) { const pa = projectArea(t.value); if (pa) form.bookId = pa; }
    render(); return;
  }
  if (t.dataset.f && t.tagName === 'SELECT') {
    form[t.dataset.f] = t.value;
    if (t.dataset.f === 'paidFrom') { render(); return; }
    if (t.dataset.f === 'accountId') return;
  }
});

$('#fileReceipt').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try { form.receiptData = await compressImage(f); render(); } catch (err) { toast('Could not read image'); }
});
$('#fileSnap').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) snapToDraft(f);
});
$('#fileRestore').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) restoreFromFile(f);
});
document.addEventListener('keydown', e => {
  if (!$('#lock').hidden && (pinMode || S.settings.pinHash)) {
    if (/^[0-9]$/.test(e.key)) pinKey(e.key);
    else if (e.key === 'Backspace') pinKey('⌫');
    else if (e.key === 'Enter' && pinMode) pinSetStep();
    return;
  }
  if (e.key === 'Escape' && sheetOpen) closeSheet();
  if (e.key === 'Enter' && e.target.dataset && e.target.dataset.q === 'quick') { e.preventDefault(); ACT.quickSave(); return; }
  if (e.key === 'Enter' && e.target.id === 'liNew') { e.preventDefault(); ACT.liAdd(); return; }
  if (e.key === 'Enter' && cur.v === 'add' && e.target.dataset && e.target.dataset.f === 'amount') { e.preventDefault(); saveForm(); return; }
  // Add screen keypad from a physical keyboard (when not typing in another field)
  const tg = e.target, typing = tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA' || tg.tagName === 'SELECT');
  if (cur.v === 'add' && !sheetOpen && !typing && $('.keypad2') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const k = e.key === 'Backspace' ? '⌫' : e.key === 'Delete' ? 'C' : e.key;
    if (/^[0-9.+\-]$/.test(k) || k === '⌫' || k === 'C') { e.preventDefault(); kpPress(k); }
    else if (k === 'Enter') { e.preventDefault(); saveForm(); }
  }
});
// Hold ⌫ to clear the amount
let kpHold = null, kpHeld = false;
document.addEventListener('pointerdown', e => {
  const b = e.target.closest && e.target.closest('.kp[data-k="⌫"]'); if (!b) return;
  kpHeld = false; clearTimeout(kpHold);
  kpHold = setTimeout(() => { kpHeld = true; kpPress('C'); if (navigator.vibrate) try { navigator.vibrate(15); } catch (_) {} }, 500);
});
['pointerup', 'pointercancel', 'pointerleave'].forEach(t => document.addEventListener(t, () => clearTimeout(kpHold), true));

// ---------------- Google Drive auto-backup ----------------
// Uses Google's OAuth redirect (no popup, no library). Scope drive.file:
// the app can only see files it created itself, nothing else in your Drive.
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRV = 'https://www.googleapis.com/drive/v3';
const UPL = 'https://www.googleapis.com/upload/drive/v3';
const KEEP_DAILY = 15;
let driveToken = null;          // { v, exp } kept for this session only
let driveTimer = null;
let driveRunning = false, driveAgain = false;
let pendingAutoSync = false;

function driveClientId() { return ((window.HISAAB_CONFIG && window.HISAAB_CONFIG.googleClientId) || S.settings.googleClientId || '').trim(); }
function driveRedirectUri() { return location.origin + location.pathname.replace(/[^/]*$/, ''); }
function tokenValid() { return !!(driveToken && driveToken.exp > Date.now()); }
function latestBackup() {
  const a = S.settings.lastBackup, b = S.settings.drive.connected ? S.settings.drive.lastBackup : null;
  if (!a) return b; if (!b) return a; return a > b ? a : b;
}
function loadToken() {
  try { const t = JSON.parse(sessionStorage.getItem('hisaab_tok') || 'null'); if (t && t.exp > Date.now()) driveToken = t; } catch (e) { /* ignore */ }
}

function driveAuth(after, interactive) {
  const cid = driveClientId();
  if (!cid) { toast('Add your Google Client ID first (More → Backup)'); return; }
  if (location.protocol !== 'https:' && location.hostname !== 'localhost') { toast('Google Drive works only on the https:// link'); return; }
  if (!navigator.onLine) { toast('No internet connection'); return; }
  const st = uid();
  try {
    sessionStorage.setItem('hisaab_oauth', JSON.stringify({ state: st, after, interactive: !!interactive }));
    if (S.settings.pinHash && $('#lock').hidden) sessionStorage.setItem('hisaab_skiplock', String(Date.now()));
  } catch (e) { /* ignore */ }
  const p = new URLSearchParams({ client_id: cid, redirect_uri: driveRedirectUri(), response_type: 'token', scope: DRIVE_SCOPE, state: st, include_granted_scopes: 'true' });
  const email = S.settings.drive.email;
  if (!interactive) p.set('prompt', 'none');
  else if (!email) p.set('prompt', 'select_account');
  if (email) p.set('login_hint', email);
  location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + p.toString());
}

function readAuthReturn() {
  const hash = location.hash || '';
  if (!/(^#|&)(state|access_token|error)=/.test(hash)) return null;
  const h = new URLSearchParams(hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('hisaab_oauth') || 'null'); sessionStorage.removeItem('hisaab_oauth'); } catch (e) { /* ignore */ }
  if (!saved || saved.state !== h.get('state')) return { error: 'state_mismatch' };
  if (h.get('error') || !h.get('access_token')) return { error: h.get('error') || 'no_token', after: saved.after, interactive: saved.interactive };
  driveToken = { v: h.get('access_token'), exp: Date.now() + (Number(h.get('expires_in') || 3600) - 120) * 1000 };
  try { sessionStorage.setItem('hisaab_tok', JSON.stringify(driveToken)); } catch (e) { /* ignore */ }
  return { ok: true, after: saved.after, interactive: saved.interactive };
}

async function handleAuthReturn(ar) {
  const d = S.settings.drive;
  if (ar.ok) {
    d.connected = true; d.needsReconnect = false;
    if (!d.email) await driveWhoAmI();
    await saveRaw();
    render();
    if (ar.after === 'restore') { if ($('#lock').hidden) openDriveRestore(); else pendingRestore = true; return; }
    const r = await driveBackup(!!ar.interactive);
    if (ar.after === 'connect' && r === 'ok') toast('Google Drive connected. Auto backup is on.');
  } else {
    if (ar.error === 'state_mismatch') return;
    if (ar.interactive) toast(ar.error === 'access_denied' ? 'Google Drive permission was not given' : 'Google sign-in failed: ' + ar.error);
    else if (d.connected) { d.needsReconnect = true; await saveRaw(); }
    render();
  }
}
let pendingRestore = false;

class DriveAuthError extends Error {}
async function gapi(method, url, body, headers = {}) {
  if (!tokenValid()) throw new DriveAuthError('auth');
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + driveToken.v, ...headers }, body });
  if (r.status === 401) {
    driveToken = null; try { sessionStorage.removeItem('hisaab_tok'); } catch (e) { /* ignore */ }
    throw new DriveAuthError('auth');
  }
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    const e = new Error('Drive error ' + r.status + (t ? ': ' + t.slice(0, 140) : ''));
    e.status = r.status; throw e;
  }
  return r;
}
async function driveWhoAmI() {
  try { const r = await gapi('GET', DRV + '/about?fields=user(emailAddress)'); const j = await r.json(); S.settings.drive.email = (j.user && j.user.emailAddress) || S.settings.drive.email; } catch (e) { /* ignore */ }
}
async function driveList(q, extra = '') {
  const r = await gapi('GET', `${DRV}/files?q=${encodeURIComponent(q)}&spaces=drive&fields=${encodeURIComponent('nextPageToken,files(id,name,modifiedTime,size)')}${extra}`);
  return r.json();
}
async function findFolder(name, parent) {
  let q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  if (parent) q += ` and '${parent}' in parents`;
  const j = await driveList(q, '&pageSize=1');
  return (j.files && j.files[0] && j.files[0].id) || '';
}
async function createFolder(name, parent) {
  const meta = { name, mimeType: 'application/vnd.google-apps.folder' };
  if (parent) meta.parents = [parent];
  const r = await gapi('POST', DRV + '/files?fields=id', JSON.stringify(meta), { 'Content-Type': 'application/json' });
  return (await r.json()).id;
}
async function createFile(meta, blob) {
  const b = 'hisaab' + uid();
  const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${b}--`]);
  const r = await gapi('POST', UPL + '/files?uploadType=multipart&fields=id', body, { 'Content-Type': 'multipart/related; boundary=' + b });
  return (await r.json()).id;
}
async function updateFile(id, blob) {
  await gapi('PATCH', `${UPL}/files/${id}?uploadType=media`, blob, { 'Content-Type': blob.type || 'application/octet-stream' });
}
async function ensureFolders() {
  const d = S.settings.drive;
  if (!d.folderId) { d.folderId = (await findFolder('Hisaab Backups', null)) || (await createFolder('Hisaab Backups', null)); d.imgFolderId = ''; }
  if (!d.imgFolderId) d.imgFolderId = (await findFolder('receipts', d.folderId)) || (await createFolder('receipts', d.folderId));
}
async function uploadImages() {
  const d = S.settings.drive;
  for (const k of await DB.keys('img')) {
    if (d.imgs[k]) continue;
    const data = await DB.get('img', k);
    if (!data) continue;
    const blob = await (await fetch(data)).blob();
    d.imgs[k] = await createFile({ name: k + '.jpg', parents: [d.imgFolderId] }, blob);
    await saveRaw();
  }
}
async function uploadData() {
  const d = S.settings.drive, day = today();
  const blob = new Blob([JSON.stringify({ app: 'hisaab', version: 1, exportedAt: new Date().toISOString(), driveImages: true, state: S, images: {} })], { type: 'application/json' });
  if (d.lastFile && d.lastFile.date === day && d.lastFile.id) {
    try { await updateFile(d.lastFile.id, blob); return; } catch (e) { if (e.status !== 404) throw e; }
  }
  const id = await createFile({ name: `hisaab-${day}.json`, parents: [d.folderId], mimeType: 'application/json' }, blob);
  d.lastFile = { date: day, id };
  await pruneOld();
}
async function pruneOld() {
  try {
    const d = S.settings.drive;
    const j = await driveList(`'${d.folderId}' in parents and name contains 'hisaab-' and trashed=false`, '&orderBy=' + encodeURIComponent('name desc,modifiedTime desc') + '&pageSize=100');
    for (const f of (j.files || []).slice(KEEP_DAILY)) await gapi('DELETE', `${DRV}/files/${f.id}`);
  } catch (e) { if (e instanceof DriveAuthError) throw e; }
}
async function driveBackupOnce() {
  const d = S.settings.drive, seq = dirtySeq;
  try { await ensureFolders(); await uploadImages(); await uploadData(); }
  catch (e) {
    if (e.status !== 404) throw e;
    Object.assign(d, { folderId: '', imgFolderId: '', lastFile: null, imgs: {} });
    await ensureFolders(); await uploadImages(); await uploadData();
  }
  d.lastBackup = new Date().toISOString();
  d.needsReconnect = false;
  if (!d.email) { try { const j = await (await gapi('GET', `${DRV}/about?fields=user(emailAddress)`)).json(); if (j.user && j.user.emailAddress) d.email = j.user.emailAddress; } catch (e) { /* email is optional */ } }
  if (dirtySeq === seq) S.settings.driveDirty = false;
  await saveRaw();
}
async function driveBackup(manual) {
  if (!tokenValid()) return 'noauth';
  if (driveRunning) { driveAgain = true; return 'queued'; }
  driveRunning = true;
  let res = 'ok';
  try {
    do { driveAgain = false; await driveBackupOnce(); } while (driveAgain && tokenValid());
    if (manual) toast('Backed up to Google Drive');
  } catch (e) {
    if (e instanceof DriveAuthError) res = 'noauth';
    else { res = 'error'; if (manual) toast(navigator.onLine ? (e.message || 'Drive backup failed') : 'Drive backup failed: offline'); }
  } finally {
    driveRunning = false;
    if (['backup', 'home', 'more'].includes(cur.v) && !sheetOpen) render();
  }
  return res;
}
function scheduleUpload() {
  clearTimeout(driveTimer);
  driveTimer = setTimeout(async () => { const r = await driveBackup(false); if (r === 'noauth') maybeAutoSync(); }, 3000);
}
// Called after every change and on app open. Uploads silently while signed in;
// when the 1-hour Google token has expired, does a quick silent sign-in redirect.
function maybeAutoSync() {
  const d = S.settings.drive;
  if (!d.connected || !d.auto || !driveClientId() || !S.settings.driveDirty || S.settings.sample) return;
  if (tokenValid()) { scheduleUpload(); return; }
  if (d.needsReconnect || !navigator.onLine) return;
  if (!$('#lock').hidden) { pendingAutoSync = true; return; }
  if (Date.now() - (d.lastAttempt || 0) < 15 * 60 * 1000) return;
  clearTimeout(maybeAutoSync._t);
  maybeAutoSync._t = setTimeout(async () => {
    if (tokenValid()) { scheduleUpload(); return; }
    const busy = sheetOpen || !$('#lock').hidden || (cur.v === 'add' && String(form.amount || '').trim());
    if (busy || !navigator.onLine) return;   // try again after the next save
    d.lastAttempt = Date.now();
    await saveRaw();
    toast('Backing up to Google Drive…');
    setTimeout(() => driveAuth('backup', false), 600);
  }, 1500);
}

async function openDriveRestore() {
  openSheet(`${sheetHead('Restore from Google Drive')}<div class="empty">Loading backups…</div>`);
  try {
    const d = S.settings.drive;
    if (!d.folderId) d.folderId = await findFolder('Hisaab Backups', null);
    const files = d.folderId ? ((await driveList(`'${d.folderId}' in parents and name contains 'hisaab-' and trashed=false`, '&orderBy=' + encodeURIComponent('name desc,modifiedTime desc') + '&pageSize=' + KEEP_DAILY)).files || []) : [];
    if (!sheetOpen) return;
    $('#sheet').innerHTML = `${sheetHead('Restore from Google Drive')}
      ${files.length ? `<p class="muted small" style="margin-bottom:10px">Pick a backup. It replaces all data on this device.</p>
      <div class="card flush">${files.map(f => `<button class="list-item" data-act="driveRestorePick" data-id="${esc(f.id)}">
        <div class="li-main"><div class="li-title">${esc(f.name.replace(/^hisaab-|\.json$/g, ''))}</div><div class="li-sub">Saved ${f.modifiedTime ? new Date(f.modifiedTime).toLocaleString('en-GB') : ''}${f.size ? ' · ' + Math.max(1, Math.round(f.size / 1024)) + ' KB' : ''}</div></div>›</button>`).join('')}</div>`
      : '<div class="empty">No backups found in this Google account.</div>'}`;
  } catch (e) {
    if (e instanceof DriveAuthError) { closeSheet(); driveAuth('restore', true); return; }
    if (sheetOpen) $('#sheet').innerHTML = `${sheetHead('Restore from Google Drive')}<div class="empty danger">${esc(e.message || 'Could not load backups')}</div>`;
  }
}
async function driveRestoreFile(id) {
  try {
    const data = await (await gapi('GET', `${DRV}/files/${encodeURIComponent(id)}?alt=media`)).json();
    if (!data || data.app !== 'hisaab' || !data.state || !Array.isArray(data.state.entries)) { toast('Not a Hisaab backup'); return; }
    const ok = await confirmBox('Restore backup', `Replace all data on this device with the backup from ${data.exportedAt ? new Date(data.exportedAt).toLocaleString('en-GB') : 'unknown date'} (${data.state.entries.length} entries)?`, 'Restore', true);
    if (!ok) return;
    toast('Restoring…');
    applyRestoredState(data.state, true);
    await DB.clear('img');
    for (const k in imgCache) delete imgCache[k];
    for (const [k, v] of Object.entries(data.images || {})) await DB.put('img', k, v);
    const d = S.settings.drive;
    const need = [...new Set([...S.entries.map(e => e.receipt), ...S.people.map(p => p.photo)].filter(Boolean))];
    if (need.some(k => !d.imgs[k]) && d.imgFolderId) {
      let pageToken = '';
      do {
        const j = await driveList(`'${d.imgFolderId}' in parents and trashed=false`, '&pageSize=1000' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''));
        (j.files || []).forEach(f => { const k = f.name.replace(/\.jpg$/, ''); if (!d.imgs[k]) d.imgs[k] = f.id; });
        pageToken = j.nextPageToken || '';
      } while (pageToken);
    }
    let failed = 0;
    for (const k of need) {
      if (await DB.get('img', k)) continue;
      if (!d.imgs[k]) { failed++; continue; }
      try {
        const blob = await (await gapi('GET', `${DRV}/files/${encodeURIComponent(d.imgs[k])}?alt=media`)).blob();
        const url = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob); });
        await DB.put('img', k, url);
      } catch (e) { if (e instanceof DriveAuthError) throw e; failed++; }
    }
    S.settings.driveDirty = false;
    await loadPhotos();
    await saveRaw();
    resetForm();
    toast(failed ? `Restored. ${failed} receipt photo(s) could not be downloaded.` : 'Restored from Google Drive');
    setTab('home');
  } catch (e) {
    if (e instanceof DriveAuthError) { driveAuth('restore', true); return; }
    toast(e.message || 'Restore failed');
  }
}

// ---------------- v43: private view, top-ups, cash check, profiles, small backup ----------------
// Private view is on every time the app opens. Only spending shows until the PIN is entered.
let privShown = false, revealCb = null, revealOne = false;
// Once shown, balances stay shown for a while, even if the app is closed and opened again
function showMins() { return [10, 60, 0].includes(S.settings.showMins) ? S.settings.showMins : 10; }
function markShown(on) { try { if (on) localStorage.setItem('hisaab_shown', String(Date.now())); else localStorage.removeItem('hisaab_shown'); } catch (e) { /* ignore */ } }
function stillShown() {
  try { const t = Number(localStorage.getItem('hisaab_shown') || 0), m = showMins(); return !!(S.settings.pinHash && !S.settings.lockOpen && t && t <= Date.now() && (!m || Date.now() - t < m * 60000)); } catch (e) { return false; }
}
function eyePill() { const h = priv() || !ui.peopleShow; return `<button class="btn sm eyepill" data-act="peopleEye">${svgIcon(h ? 'eyeoff' : 'eye')}${h ? 'Show' : 'Hide'}</button>`; }
const PRIV_BLOCK = ['accounts', 'account', 'pending', 'trash', 'datacheck', 'works', 'work', 'workmore', 'templates'];
const priv = () => !privShown && !!S && S.settings.onboarded && !S.settings.sample;
const hid = e => priv() && !(cur.v === 'person' && ui.onePerson && [e.personId, e.viaPersonId, e.spentOn].includes(ui.onePerson)) && !(e.draft || e.type === 'expense' || (e.type === 'adjustment' && e.amount < 0) || (e.type === 'expected' && e.direction === 'out'));
const pm = v => (priv() ? '…' : money(v));
// Bills saved by older versions were all marked as estimates. One that is the same every time gets its amount back.
function fixBillAmounts() {
  if (S.settings.billFix45) return;
  for (const e of S.entries) if (e.type === 'expected' && e.direction === 'out' && e.estimated && !e.closed && !billUnitsOk(e)) {
    const last = billCycles(billSid(e)).filter(c => c.paid > 0).at(-1);
    if (last && Math.abs(last.paid - e.amount) < 10) { e.amount = last.paid; e.estimated = false; }
  }
  S.settings.billFix45 = true;
}
function privPanel() {
  return `<div class="privbox">${svgIcon('eyeoff')}<h3>Hidden in private view</h3><p class="muted">${S.settings.pinHash ? 'Enter your PIN to see this.' : 'Set a PIN to see this. Others will need it too.'}</p><button class="btn primary" data-act="privEye">${S.settings.pinHash ? 'Show' : 'Set a PIN'}</button></div>`;
}
// Says plainly that amounts are hidden, not deleted
function privNote() {
  return `<button class="privnote" data-act="privEye">${svgIcon('eyeoff')}<span class="grow">Balances are hidden</span><b>Show</b></button>`;
}
// Fingerprint straight from the eye: no lock page unless it fails
let bioBusy = false;
async function bioReveal() {
  if (bioBusy) return; bioBusy = true;
  let ok = null;
  try { ok = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), allowCredentials: [{ type: 'public-key', id: B64.dec(S.settings.bioId) }], userVerification: 'required', timeout: 60000 } }); } catch (e) { ok = null; }
  bioBusy = false;
  if (!revealCb) return;
  if (ok) unlockNow(); else showLock(true, true);
}
function withReveal(fn) {
  if (!priv()) { fn(); return; }
  revealCb = fn;
  if (S.settings.pinHash && S.settings.bioId) bioReveal(); else if (S.settings.pinHash) showLock(true); else { startSetPin(); lockMsg('It keeps your balances private'); }
}
// Household budget: what the family sees on Home
function homeBudget(per) {
  if (typeof per === 'string') per = { from: per + '-01', to: per + '-31' };
  const b = S.books.find(x => /\b(home|house|household|ghar)\b/i.test(x.name) && (S.budgets.book || {})[x.id] > 0); if (!b) return null;
  const lim = S.budgets.book[b.id], spent = ownSpending(per.from, per.to).byBook[b.id] || 0;
  return { b, lim, spent, left: r2(lim - spent) };
}
function homeArea() { return S.books.find(x => /\b(home|house|household|ghar)\b/i.test(x.name)); }
function homeBudgetCard(h) {
  return `<div class="summary"><button class="sum-main" data-act="goEntries" data-filter="spent" data-book="${h.b.id}">
    <span class="lbl">${esc(h.b.name)} budget</span><span class="big">${money(Math.abs(h.left))}</span>
    <span class="sub">${h.left >= 0 ? 'left' : 'over'} · ${money(h.spent)} spent of ${money(h.lim)}</span></button></div>`;
}
// Top-ups: money from outside the app. Never income.
function topupUsed(from, to) { return r2(live().filter(e => e.date >= from && e.date <= to).reduce((a, e) => a + (e.type === 'topup' ? e.amount : topOf(e)), 0)); }

// People in private view: who they are, no money
function personHead(p, share) {
  const tel = (p.phone || '').replace(/[^+\d]/g, '');
  return `<div class="phero">${personAvatar(p).replace('ico av', 'ico av lg')}
    <div class="grow"><h2>${esc(p.name)}</h2><div class="muted small">${esc([p.role, kindShort(p.kind)].filter(Boolean).join(' · '))}</div>${p.note ? `<div class="muted small">${esc(p.note)}</div>` : ''}</div>
    ${tel ? `<a class="icon-btn pic" href="tel:${esc(tel)}" aria-label="Call">${CALL_SVG()}</a><button class="icon-btn pic" data-act="waPerson" data-p="${p.id}" aria-label="WhatsApp">${WA_SVG()}</button>` : ''}
    ${priv() ? `<button class="icon-btn pic" data-act="editPerson" data-id="${p.id}" aria-label="Edit">${svgIcon('pencil')}</button>` : `<button class="icon-btn pic" data-act="personMenu" data-p="${p.id}" aria-label="More">⋯</button>`}</div>`;
}
function CALL_SVG() { return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.5h3l1.5 4-2 1.5a12 12 0 0 0 6 6l1.5-2 4 1.5v3a2 2 0 0 1-2.2 2A17 17 0 0 1 4.5 5.7a2 2 0 0 1 2-2.2z"/></svg>'; }
function WA_SVG() { return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1.2-4A8 8 0 1 1 8.2 19z M9 10h6 M9 13.5h4"/></svg>'; }
function privPeople() {
  const q = ui.peopleQ.trim().toLowerCase(), last = {};
  live().forEach(e => { for (const id of [e.personId, e.spentOn, e.viaPersonId]) if (id && (!last[id] || e.date > last[id])) last[id] = e.date; });
  const az = S.people.filter(p => !q || p.name.toLowerCase().includes(q)).sort((x, y) => x.name.localeCompare(y.name));
  const few = az.length <= 6, rec = az.filter(p => last[p.id]).sort((x, y) => (last[x.id] < last[y.id] ? 1 : last[x.id] > last[y.id] ? -1 : 0)).slice(0, 5);
  const row = p => `<button class="list-item" data-act="go" data-v="person" data-p="${p.id}">${personAvatar(p)}<div class="li-main"><div class="li-title">${esc(p.name)}</div><div class="li-sub">${esc(p.role || kindShort(p.kind))}</div></div><span class="chev" aria-hidden="true">›</span></button>`;
  const flat = q || few || !rec.length, open = !!ui.peopleSettled;
  return `<div class="bhead"><div><div class="ttl">People</div></div><div class="bhead-r"><button class="btn sm" data-act="editPerson" aria-label="Add person">+ Add</button></div></div>
  ${S.people.length > 10 || q ? `<input class="inp" style="width:100%;margin-bottom:6px" placeholder="Search people" value="${esc(ui.peopleQ)}" data-ui="peopleQ">` : ''}
  ${flat ? `<div class="list">${az.map(row).join('') || `<div class="empty">${q ? 'No match.' : 'No people yet.'}</div>`}</div>`
    : `<div class="sec-title">Recent</div><div class="list">${rec.map(row).join('')}</div><button class="foldrow" data-act="peopleSettled" aria-expanded="${open}"><span>All people (${az.length})</span><span aria-hidden="true">${open ? '▴' : '▾'}</span></button>${open ? `<div class="list">${az.map(row).join('')}</div>` : ''}`}${S.people.length && !q ? '<button class="foldrow" data-act="peopleEye"><span>All balances</span><span aria-hidden="true">›</span></button>' : ''}`;
}
async function loadPhotos() { for (const p of S.people) if (p.photo) { try { await loadImg(p.photo); } catch (e) { /* ignore */ } } }
function squarePhoto(file, size = 200) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), im = new Image();
    im.onload = () => {
      const m = Math.min(im.naturalWidth, im.naturalHeight), c = document.createElement('canvas'); c.width = c.height = size;
      c.getContext('2d').drawImage(im, (im.naturalWidth - m) / 2, (im.naturalHeight - m) / 2, m, m, 0, 0, size, size);
      URL.revokeObjectURL(url); res(c.toDataURL('image/jpeg', 0.8));
    };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read that photo')); };
    im.src = url;
  });
}
async function setPersonPhoto(file) {
  try { pPhoto = { data: await squarePhoto(file), changed: true }; const b = $('#pPhotoBtn'); if (b) b.innerHTML = pPhotoHtml(null); } catch (e) { toast(e.message); }
}
$('#filePhoto').addEventListener('change', async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await setPersonPhoto(f); });

// Cash: a withdrawal is a move from bank to cash, and in the evening the cash is counted
function cashAcc() { return S.accounts.find(a => !a.office && /\bcash\b/i.test(a.name) && !/jazz/i.test(a.name)) || null; }
const isCashOut = r => /\b(withdrawn|withdrawal|withdrew|cash\s*w\/?d)\b/i.test(r.text) || (r.via === 'ATM' && !r.party);
function cashCheckDue() {
  const c = cashAcc(); if (!c || S.settings.sample) return false;
  const K = S.settings.cashChk || {};
  if (new Date().getHours() < 20 || K.asked === today()) return false;
  const L = live(), since = addDays(today(), -45);
  if (!L.some(e => ((e.type === 'transfer' && e.toAccountId === c.id) || (e.type === 'topup' && e.accountId === c.id)) && e.date >= since)) return false;
  return L.some(e => accEffect(e, c.id) !== 0 && (e.createdAt || '') > (K.okAt || ''));
}
function cashCard() {
  return `<div class="card cashcard"><b>How much cash do you have now?</b>
    <div class="row"><input class="inp grow" id="cashNow" inputmode="numeric" placeholder="Count it, then type it here" aria-label="Cash you have now"><button class="btn primary" data-act="cashCount">Check</button></div>
    <button class="link small mt" data-act="cashLater">Later</button></div>`;
}
async function cashDone(matched) {
  S.settings.cashChk = { ...(S.settings.cashChk || {}), asked: today(), ...(matched ? { okAt: new Date(Date.now() + 1).toISOString() } : {}) };
  await save();
}
async function cashEntry(e) {
  S.entries.push({ id: uid(), createdAt: new Date().toISOString(), history: [], date: today(), ...e });
  await cashDone(true); closeSheet(); toast('Saved. Your cash matches now.'); render();
}
function cashGapSheet(gap) {
  ui.cashGap = gap;
  if (gap > 0) {
    const use = {}; live().forEach(e => { if (e.type === 'expense' && e.categoryId) use[e.categoryId] = (use[e.categoryId] || 0) + 1; });
    const cats = S.categories.filter(c => c.kind === 'out' && !c.bill).sort((a, b) => (use[b.id] || 0) - (use[a.id] || 0)).slice(0, 6);
    openSheet(`${sheetHead('Where did ' + money(gap) + ' go?')}<div class="ctiles">${cats.map(c => `<button type="button" class="ctile" data-act="cashCat" data-id="${c.id}" style="--cc:${c.color}">${svgIcon(catIconOf(c))}<span>${esc(c.name)}</span></button>`).join('')}</div>
      <button class="btn block mt" data-act="cashGave">Gave to someone</button><button class="btn block mt" data-act="cashSplit">Several things: add them one by one</button><button class="btn block mt" data-act="cashDunno">Don't know</button>`);
  } else {
    openSheet(`${sheetHead('You have ' + money(-gap) + ' extra')}<p class="muted small" style="margin:-4px 0 10px">Where did it come from?</p>
      <button class="btn block" data-act="cashBank">Withdrawn from the bank</button><button class="btn block mt" data-act="cashGot">Someone gave it to me</button><button class="btn block mt" data-act="cashTop">Top-up</button><button class="btn block mt" data-act="cashDunno">Don't know</button>`);
  }
}

// Stop tracking an account (for example private savings) without losing what was spent from it
function removePlan(id) {
  const P = { topup: 0, away: 0, spent: 0, people: 0, other: 0 };
  for (const e of S.entries) {
    if (e.type === 'transfer' && e.accountId === id) P.topup++;
    else if (e.type === 'transfer' && e.toAccountId === id) P.away++;
    else if (e.accountId !== id) continue;
    else if (['expense', 'recoverable'].includes(e.type)) P.spent++;
    else if (['lent', 'borrowed', 'received', 'repaid', 'advance', 'recovery'].includes(e.type)) P.people++;
    else if (['income', 'topup', 'putaway', 'adjustment'].includes(e.type)) P.other++;
  }
  return P;
}
function openRemoveAccount(id) {
  const a = acc(id); if (!a) return;
  ui.rmAcc = id;
  const P = removePlan(id), lb = [S.settings.lastBackup, S.settings.drive.connected ? S.settings.drive.lastBackup : ''].filter(Boolean).sort().at(-1), fresh = lb && Date.now() - new Date(lb) < 30 * 60000;
  const li = (n, t) => (n ? `<div class="dl"><span>${t}</span><span><b>${n}</b></span></div>` : '');
  openSheet(`${sheetHead('Remove ' + esc(a.name))}<p class="muted" style="margin-bottom:10px">The account and its balance leave Hisaab. Your spending stays.</p>
    <div class="card">${li(P.topup, 'Transfers out, become top-ups')}${li(P.away, 'Transfers in, become put away')}${li(P.spent, 'Expenses, kept as paid by top-up')}${li(P.people, 'With people, kept with no account')}${li(P.other, 'Income and corrections in it')}</div>
    ${P.other ? `<div class="field"><label>Income and corrections in this account</label><select id="rmOther"><option value="trash">Move to Recently deleted</option><option value="keep">Keep in my totals</option></select></div>` : ''}
    ${fresh ? '<p class="small in" style="margin-bottom:10px">Backup is saved.</p>' : '<button class="btn block" data-act="exportBackup">1. Save a backup first</button>'}
    <button class="btn danger block mt" data-act="removeAcc" data-id="${id}" ${fresh ? '' : 'disabled'}>${fresh ? '' : '2. '}Remove ${esc(a.name)}</button>`);
}
async function removeAccount(id, other) {
  if (!acc(id) || S.accounts.length <= 1) return;
  const now = new Date().toISOString(), gone = [];
  S.entries = S.entries.filter(e => {
    if (e.type === 'transfer' && e.accountId === id) { e.type = 'topup'; e.accountId = e.toAccountId; delete e.toAccountId; }
    else if (e.type === 'transfer' && e.toAccountId === id) { e.type = 'putaway'; delete e.toAccountId; }
    else if (e.accountId === id) {
      if (['income', 'topup', 'putaway', 'adjustment'].includes(e.type) && other !== 'keep') { gone.push(e); return false; }
      delete e.accountId;
      if (['expense', 'recoverable'].includes(e.type)) { e.topup = true; delete e.topPart; }
    }
    return true;
  });
  S.trash = [...gone.map(e => { const x = { ...e, deletedAt: now }; delete x.accountId; return x; }), ...(S.trash || [])].slice(0, 300);
  S.templates.forEach(t => { if (t.data.paidFrom === 'a:' + id) t.data.paidFrom = 'topup'; if (t.data.accountId === id) t.data.accountId = ''; });
  const L = S.settings.last || {}; if (L.paidFrom === 'a:' + id) L.paidFrom = ''; if (L.accountId === id) L.accountId = '';
  for (const [k, v] of Object.entries(S.settings.acctDigits || {})) if (v === id) delete S.settings.acctDigits[k];
  S.accounts = S.accounts.filter(a => a.id !== id);
  ui.rmAcc = ''; resetForm();
  await save(); closeSheet(); toast('Removed from Hisaab');
  if (cur.v === 'account') back(); else render();
}

// Small backup: every entry, no photos, no PIN, no Google details
function liteBackup() {
  const st = JSON.parse(JSON.stringify(S));
  for (const k of ['pinHash', 'pinSalt', 'bioId']) st.settings[k] = '';
  st.settings.pinLen = 0; st.settings.drive = defaultDrive();
  return { app: 'hisaab', version: 1, exportedAt: new Date().toISOString(), noImages: true, state: st, images: {} };
}
const sizeText = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
async function backupSizes() {
  const base = JSON.stringify(liteBackup()).length; let im = 0;
  for (const k of await DB.keys('img')) im += ((await DB.get('img', k)) || '').length;
  if ($('#bkLite')) { $('#bkLite').textContent = ' · ' + sizeText(base); $('#bkFull').textContent = ' · ' + sizeText(base + im); }
}

Object.assign(ACT, {
  privEye: () => { revealOne = false; if (privShown) { privShown = false; markShown(false); closeSheet(); render(); } else withReveal(() => {}); },
  cancelReveal: () => { if (!revealCb) return; revealCb = null; revealOne = false; pinBuf = ''; $('#lock').hidden = true; },
  pickTopup: () => { form.topup = !form.topup; form.categoryId = ''; deriveType(); render(); },
  waPerson: el => openWhatsApp(person(el.dataset.p)?.phone || '', ''),
  pickPhoto: () => $('#filePhoto').click(),
  pickContact: async () => {
    try {
      const props = ['name', 'tel'], can = navigator.contacts.getProperties ? await navigator.contacts.getProperties() : [];
      if (can.includes('icon')) props.push('icon');
      const [c] = await navigator.contacts.select(props, { multiple: false });
      if (!c) return;
      if (c.name && c.name[0]) $('#pName').value = c.name[0];
      if (c.tel && c.tel[0]) $('#pPhone').value = normPhone(c.tel[0]);
      if (c.icon && c.icon[0]) await setPersonPhoto(c.icon[0]);
    } catch (e) { toast(window.top !== window ? 'Contacts open only in the installed app' : 'Allow Contacts for this app, then try again'); }
  },
  cashLater: async () => { await cashDone(false); render(); },
  cashCount: async () => {
    const v = evalAmount($('#cashNow').value), c = cashAcc();
    if (!c || !$('#cashNow').value.trim() || isNaN(v)) { toast('Type the cash you have'); return; }
    const gap = r2((accountBalances()[c.id] || 0) - v);
    if (Math.abs(gap) <= 100) { await cashDone(true); toast('All matched'); render(); return; }
    cashGapSheet(gap);
  },
  cashCat: el => cashEntry({ type: 'expense', amount: ui.cashGap, accountId: cashAcc().id, categoryId: el.dataset.id, bookId: areaForCat(el.dataset.id), note: '' }),
  cashDunno: () => cashEntry({ type: 'adjustment', amount: -ui.cashGap, accountId: cashAcc().id, note: ui.cashGap > 0 ? 'Unrecorded spending (cash check)' : 'Unrecorded income (cash check)' }),
  cashTop: () => cashEntry({ type: 'topup', amount: -ui.cashGap, accountId: cashAcc().id, note: '' }),
  cashSplit: () => { closeSheet(); openFormWith({ type: 'expense', paidFrom: 'a:' + cashAcc().id }); toast('Add each one. The check comes back on Home.'); },
  cashGave: () => { closeSheet(); openFormWith({ type: 'expense', amount: String(ui.cashGap), paidFrom: 'a:' + cashAcc().id, accountId: cashAcc().id }); ACT.toPersonPick(); },
  cashGot: () => { closeSheet(); openFormWith({ type: 'income', amount: String(-ui.cashGap), accountId: cashAcc().id }); ACT.toPersonPick(); },
  cashBank: () => { const c = cashAcc(); closeSheet(); openFormWith({ type: 'transfer', amount: String(-ui.cashGap), accountId: (ownAccounts().find(a => a !== c && accIconOf(a) === 'bank') || {}).id || '', toAccountId: c.id }); },
  removeAcc: el => removeAccount(el.dataset.id, $('#rmOther')?.value)
});

// ---------------- v44: salary month, quick line, shopping lists, one-answer Insights ----------------
// A month starts on the date of a Salary income entry and runs until the next one.
const salaryCats = () => S.categories.filter(c => c.kind === 'in' && /salary|pension/i.test(c.name));
function cycles() {
  const ids = new Set(salaryCats().map(c => c.id)), t = today(), out = [];
  for (const e of live().filter(x => x.type === 'income' && ids.has(x.categoryId) && x.cycle !== false && x.date <= t).sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const p = out.at(-1);
    if (!p || (e.date !== p && (e.cycle === true || daysBetween(p, e.date) >= 20))) out.push(e.date);
  }
  return out;
}
function cycleStartFor(d) { const c = cycles(); return c.filter(x => x <= d).at(-1) || c[0]; }
function cyclePer(start) {
  const c = cycles(), i = start ? Math.max(0, c.indexOf(start)) : c.length - 1, from = c[i], isCurrent = i === c.length - 1, t = today();
  const next = isCurrent ? addMonths(from, 1) : c[i + 1], due = addDays(next, -1), to = isCurrent && t > due ? t : due;
  const gone = daysBetween(from, t) + 1, label = isCurrent ? 'This salary' : i === c.length - 2 ? 'Last salary' : `${fmtShort(from)} – ${fmtShort(to)}`;
  const pf = c[i - 1], pe = pf && addDays(from, -1), same = pf && addDays(pf, gone - 1);
  return { k: 'cycle', from, to, label, isCurrent, next, gone, dim: Math.max(1, daysBetween(from, next)), first: i === 0,
    ...(pf ? { prev: { from: pf, to: isCurrent && same < pe ? same : pe, label: isCurrent ? 'last salary' : 'the one before' } } : {}) };
}
function monthPer(ym) {
  const t = today(), isCurrent = ym === t.slice(0, 7), pm = shiftYm(ym, -1);
  return { k: 'month', from: ym + '-01', to: ym + '-' + String(daysInMonth(ym)).padStart(2, '0'), label: isCurrent ? 'This month' : monthLabel(ym), isCurrent, next: addMonths(ym + '-01', 1), gone: Number(t.slice(8, 10)), dim: daysInMonth(ym),
    prev: { from: pm + '-01', to: isCurrent ? pm + '-' + t.slice(8, 10) : pm + '-31', label: isCurrent ? 'last month' : monthLabel(pm) } };
}
const nowPer = () => (cycles().length ? cyclePer(null) : monthPer(today().slice(0, 7)));
const insPer = () => (cycles().length ? cyclePer(ui.insP) : monthPer(insMonth || today().slice(0, 7)));
const perFilter = per => ({ month: '', from: per.from, to: per.to, rangeLabel: per.label, type: '', book: '', person: '', work: '', q: '', drafts: false, spentOnly: false });
async function askCycle(e) {
  if (!salaryCats().some(c => c.id === e.categoryId)) return;
  e.cycle = await confirmBox('Start a new month?', `Start a new month from this salary, ${fmtShort(e.date)}? Choose No for arrears or an allowance.`, 'Yes, new month', false, 'No, extra income');
  ui.period = null; await save();
}
function salaryLate() {
  const c = cycles(); if (!c.length || S.settings.sample) return false;
  return daysBetween(c.at(-1), today()) >= 31 && (S.settings.salAsk || '') <= today();
}
// Bills whose amount is not known yet count as nothing, never as a guess
const knownRem = e => (e.estimated ? 0 : expectedInfo(e).rem);
const billSum = l => { const v = r2(l.reduce((a, e) => a + knownRem(e), 0)); return v ? ' · ' + money(v) : ''; };

// Fixed costs: linked to a bill, marked regular, or paid once in this month and once in the month before
function fixedIds(per) {
  const out = new Set(); if (!per) return out;
  const inP = (e, a, b) => e.type === 'expense' && !isOfficeAcc(e.accountId) && e.date >= a && e.date <= b, L = live();
  const c = cycles(), i = c.indexOf(per.from), pf = per.k === 'cycle' ? c[i - 1] : per.prev.from, pe = addDays(per.from, -1);
  const key = e => (e.note && nm4(e.note).length >= 3 ? (e.categoryId || '') + '|' + e.note.toLowerCase().replace(/[^\p{L}]/gu, '') : ''), n = {}, m = {}, no = S.settings.notFixed || {};
  if (pf) for (const e of L) { const k = key(e); if (k && inP(e, pf, pe)) n[k] = (n[k] || 0) + 1; }
  for (const e of L) { const k = key(e); if (k && inP(e, per.from, per.to)) m[k] = (m[k] || 0) + 1; }
  for (const e of L) if (inP(e, per.from, per.to)) { const k = key(e); if (isRegular(e) || (k && !no[k] && n[k] === 1 && m[k] === 1)) out.add(e.id); }
  return out;
}
function cycleStats(per) {
  const own = ownAccounts(), eff = e => own.reduce((a, x) => a + accEffect(e, x.id), 0), t = today(), end = per.to < t ? per.to : t;
  let bal = own.reduce((a, x) => a + (Number(x.opening) || 0), 0), top = 0, topDirect = 0, given = 0, ranOut = '';
  const by = {}, giveIds = [], ownIds = new Set(own.map(a => a.id));
  for (const e of live()) {
    if (e.type === 'expected' || e.date > end) continue;
    if (e.date < per.from) { bal += eff(e); continue; }
    (by[e.date] = by[e.date] || []).push(e);
    topDirect += topOf(e);
    if (ownIds.has(e.accountId)) {
      if (['recoverable', 'lent', 'advance'].includes(e.type)) { given += e.type === 'recoverable' ? accPart(e) : e.amount; giveIds.push(e.id); }
      if (['recovery', 'received'].includes(e.type)) { given -= e.amount; giveIds.push(e.id); }
    }
  }
  for (const d of Object.keys(by).sort()) {
    for (const e of by[d]) { bal += eff(e); if (e.type === 'topup' && ownIds.has(e.accountId)) top += e.amount; }
    if (!ranOut && bal - top <= 0 && by[d].some(e => eff(e) < 0)) ranOut = d;
  }
  bal = r2(bal); top = r2(top);
  const sp = ownSpending(per.from, per.to), fx = fixedIds(per), fixed = r2(live().filter(e => fx.has(e.id)).reduce((a, e) => a + e.amount, 0));
  const bills = per.isCurrent ? live().filter(e => e.type === 'expected' && e.direction === 'out' && !expectedInfo(e).closed && e.date < per.next) : [];
  const billsDue = r2(bills.reduce((a, e) => a + knownRem(e), 0)), free = r2(bal - billsDue), perDay = Math.max(0, r2(sp.total - fixed)) / Math.max(1, per.gone);
  return { left: bal, top, topAll: r2(top + topDirect), pot: r2(bal - top), given: r2(given), giveIds, ranOut, sp, fixed, fixedIds: [...fx], billsDue, unknown: bills.filter(e => e.estimated), free, perDay,
    lasts: perDay > 0 ? addDays(t, Math.max(0, Math.floor(free / perDay))) : '', daysTo: Math.max(0, daysBetween(t, per.next)), neg: own.find(a => (accountBalances()[a.id] || 0) < 0) };
}
// The one answer
function salaryAnswer(per, st) {
  const t = today(), salary = per.k === 'cycle', day = d => daysBetween(per.from, d) + 1;
  const topTxt = st.topAll ? `${money(st.topAll)} added from outside since` : '';
  if (st.ranOut) return { lbl: salary ? 'Your salary ran out on' : 'Your money ran out on', num: 'Day ' + day(st.ranOut), bad: true, sub: [fmtShort(st.ranOut), topTxt].filter(Boolean).join(' · '), line: `Ran out on day ${day(st.ranOut)}` };
  if (!per.isCurrent) return { lbl: 'It lasted the whole month', num: money(Math.max(0, st.left)), sub: 'left at the end', line: `${money(st.left)} was left` };
  const next = salary ? (per.next > t ? `next salary about ${fmtShort(per.next)}` : 'your next salary is due') : `month ends ${fmtShort(per.to)}`;
  const old = staleSince();
  if (old) return { lbl: 'Left, by your entries', num: money(st.left), sub: `No entries since ${fmtShort(old)}, so the real amount is probably lower.`, line: `No entries since ${fmtShort(old)}` };
  if (per.gone < 6 || !st.lasts) return { lbl: 'Left now', num: money(st.left), sub: `Day ${per.gone} · ${next}`, line: `${money(st.left)} left` };
  if (st.lasts >= per.next) return { lbl: 'Left now', num: money(st.left), sub: `At this pace it lasts. ${next[0].toUpperCase() + next.slice(1)}.`, line: `${money(st.left)} left · lasts` };
  return { lbl: 'At this pace, money lasts until', num: fmtShort(st.lasts), bad: true, sub: `${money(st.left)} left · ${next}${st.daysTo && st.free > 0 ? `<br>${money(Math.floor(st.free / st.daysTo))} a day would reach it` : ''}`, line: `${money(st.left)} left · lasts to about ${fmtShort(st.lasts)}` };
}
function salaryWarning(per, st) {
  if (st.neg) return `<button class="warn1 block" data-act="go" data-v="account" data-p="${st.neg.id}" style="width:100%;text-align:left"><b>${esc(st.neg.name)} is below zero</b>, so this answer may be wrong. Tap to correct its balance.</button>`;
  if (st.ranOut && st.given > 0) return `<div class="warn1">${st.pot + st.given > 0 ? `Without the <b>${money(st.given)}</b> you gave out, <b>${money(st.pot + st.given)}</b> would still be left.` : `<b>${money(st.given)}</b> you gave out made it finish sooner. Get it back first.`}</div>`;
  if (!per.prev || per.gone < 6) return '';
  const pv = ownSpending(per.prev.from, per.prev.to).byCat;
  const up = Object.entries(st.sp.byCat).filter(([id]) => !id.startsWith('_') && pv[id] > 0).map(([id, v]) => ({ id, d: r2(v - pv[id]), r: v / pv[id] })).filter(x => x.d >= 1000 && x.r >= 1.2).sort((a, b) => b.d - a.d)[0];
  return up ? `<button class="warn1" data-act="insCat" data-c="${esc(up.id)}" style="width:100%;text-align:left"><b>${esc(catName(up.id))}</b> is <b>${money(up.d)}</b> more than ${per.isCurrent ? 'by this day ' : ''}${esc(per.prev.label)}.</button>` : '';
}
function homeLine(P, per) {
  if (priv()) return `<button class="homeline" data-act="openInsights"><span></span><span class="go">Categories ›</span></button>`;
  if (P.k === 'cycle' || (P.k === 'month' && P.auto && P.ym === today().slice(0, 7))) { const pr = P.k === 'cycle' ? per : nowPer(); return `<button class="homeline" data-act="openInsights"><b>${salaryAnswer(pr, cycleStats(pr)).line}</b><span class="go">Why ›</span></button>`; }
  return `<button class="homeline" data-act="openInsights"><span></span><span class="go">Insights ›</span></button>`;
}
VIEWS.insights = () => {
  const per = insPer(), P = priv(), sp = ownSpending(per.from, per.to), open = !!ui.insAllCats;
  const nav = `<div class="iv-month"><button class="icon-btn" data-act="insMove" data-n="-1" aria-label="Previous" ${per.first ? 'disabled' : ''}>‹</button><b>${per.label}</b><button class="icon-btn" data-act="insMove" data-n="1" aria-label="Next" ${per.isCurrent ? 'disabled' : ''}>›</button>${P || S.settings.sample ? '' : `<button class="icon-btn inseye" data-act="privEye" aria-label="Hide balances">${svgIcon('eye')}</button>`}</div>`;
  const cats = Object.entries(sp.byCat).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const catBox = cats.length ? `<button class="btn block mt" data-act="insAllCats" aria-expanded="${open}">${open ? 'Hide categories' : 'See categories'}</button>
    ${open ? `<div class="iv-list" style="margin-top:8px">${cats.map(([id, v]) => `<button class="iv-row" data-act="insCat" data-c="${esc(id)}"><i class="iv-sw" style="background:${id.startsWith('_') ? 'var(--muted)' : cat(id)?.color || 'var(--muted)'}"></i><span class="grow"><span class="iv-rn">${esc(id === '_none' ? 'No category' : id === '_unrec' ? 'Not recorded' : catName(id))}</span></span><span class="iv-rv"><b>${money(v)}</b><span>${Math.round(v / sp.total * 100)}%</span></span></button>`).join('')}</div><button class="link mt" data-act="shareMonth">Share this summary on WhatsApp</button>` : ''}` : '';
  if (P) {
    const h = homeBudget(per);
    return `${nav}${privNote()}<div class="big1"><div class="lbl">${h ? esc(h.b.name) + ' budget' : 'Spent'}</div><div class="num">${money(h ? Math.abs(h.left) : sp.total)}</div><div class="sub">${h ? `${h.left >= 0 ? 'left' : 'over'} · ${money(h.spent)} spent of ${money(h.lim)}` : esc(per.label)}</div></div>${catBox}`;
  }
  const st = cycleStats(per), a = salaryAnswer(per, st), rest = r2(sp.total - st.fixed);
  if (!sp.total && !st.left && !st.given) return `${nav}<div class="iv-empty"><b>Nothing recorded yet</b><p>Add a few entries and this page shows how long your money lasts.</p><button class="btn primary" data-act="jump" data-tab="add">+ Add an entry</button></div>`;
  const row = (icon, t, sub, v, k) => `<button class="why" data-act="whyList" data-k="${k}">${svgIcon(icon)}<span class="grow">${t}<small>${sub}</small></span><b>${money(v)}</b></button>`;
  return `${nav}
  <div class="big1"><div class="lbl">${a.lbl}</div><div class="num ${a.bad ? 'bad' : ''}">${a.num}</div><div class="sub">${a.sub}</div></div>
  ${per.k === 'month' && per.isCurrent ? '<p class="muted small" style="text-align:center;margin:-8px 0 14px">Add your salary as Income → Salary and this follows your salary, not the 1st.</p>' : ''}
  <div class="iv-h">Where it went</div>
  ${row('cal', 'Fixed costs', 'bills and once-a-month payments', st.fixed, 'fixed')}
  ${st.given > 0 ? row('back', 'Office and lent', 'to get back', st.given, 'given') : ''}
  ${row('basket', 'Everything else', 'day-to-day spending', rest, 'rest')}
  ${st.topAll ? (() => { const out = r2(sp.total + Math.max(0, st.given)), ft = Math.min(st.topAll, out); return `<div class="iv-h" style="margin-top:20px">Paid with</div><div class="why still">${svgIcon('wallet')}<span class="grow">${per.k === 'cycle' ? 'From salary' : 'From your accounts'}</span><b>${money(r2(out - ft))}</b></div>${row('plus', 'From top-up', st.topAll > ft ? money(r2(st.topAll - ft)) + ' more added, not spent yet' : 'extra beyond your salary', ft, 'top')}`; })() : ''}
  ${st.unknown.length ? `<p class="muted small" style="margin-top:10px">Not counted: ${st.unknown.slice(0, 2).map(e => esc(entryTitle(e)) + ' due ' + fmtShort(e.date)).join(', ')}. The amount is not known yet.</p>` : ''}
  ${salaryWarning(per, st)}
  ${catBox}`;
};

// ---- Last time: one line from the previous purchase
function lastSame(note, catId, skip) {
  const w = String(note || '').toLowerCase().split(/[^\p{L}]+/u).filter(x => x.length >= 3)[0], L = live().filter(e => ['expense', 'recoverable'].includes(e.type) && e.id !== skip && e.date <= today()).sort(sortDesc);
  return (w && L.find(e => new RegExp('(^|[^\\p{L}])' + w, 'iu').test(e.note || ''))) || (catId && L.find(e => e.categoryId === catId)) || null;
}
function agoText(d) { const n = daysBetween(d, today()); return n === 0 ? 'today' : n === 1 ? 'yesterday' : n + ' days ago'; }
function lastHint(f, mode) {
  if (mode !== 'simple' || f.dir !== 'out' || f.type !== 'expense' || f.editingId || f.linkExpected || f.listId || (!f.categoryId && String(f.note || '').trim().length < 3)) return '';
  const e = lastSame(f.note, f.categoryId); if (!e) return '';
  return `<div class="lasth"><span>Last time: ${e.note ? esc(e.note) + ', ' : ''}${money(e.amount)}, ${agoText(e.date)}</span>${e.note && e.note !== f.note ? `<button type="button" class="link" data-act="lastUse" data-id="${e.id}">Use</button>` : ''}</div>`;
}

// ---- Quick line: "rice 350", "Ali returned 11000"
const Q_UNITS = 'kg|kgs|kilo|kilos|g|gm|gms|gram|grams|litre|litres|liter|liters|ltr|ltrs|l|ml|km|dozen|darjan|pcs|pc|piece|pieces|pack|packs|packet|packets|bottle|bottles|din|day|days|month|months|maund|pao';
const Q_WORDS = [[/\b(oil change|repair|mechanic|puncture|tyre|service)\b/i, /repair/i], [/\b(rice|atta|flour|sugar|dal|daal|oil|ghee|milk|doodh|egg|eggs|bread|chicken|meat|beef|mutton|fish|vegetables?|sabzi|fruits?|apples?|bananas?|oranges?|potato(es)?|onions?|tomato(es)?|grocery|groceries|tea|chai|chips|biscuits?|snacks?|chocolate|slanty)\b/i, /food|grocer/i], [/\b(petrol|diesel|fuel|cng)\b/i, /fuel/i], [/\b(medicine|doctor|hospital|clinic|dawai|tablets?)\b/i, /medical|health/i], [/\b(electricity|bijli|gas|lpg|water|internet|wifi)\b/i, /utilit/i], [/\b(rickshaw|taxi|bus|careem|yango|indrive|fare|toll)\b/i, /transport/i], [/\b(school|fee|fees|university|books?)\b/i, /educat/i], [/\b(clothes|shoes|shirt|suit)\b/i, /shopping/i]];
function quickCat(note) {
  const n = note.toLowerCase().trim(), w = n.split(/[^\p{L}]+/u).filter(x => x.length >= 3), c = {};
  if (w.length) for (const e of live()) { if (!e.note || !['expense', 'recoverable'].includes(e.type) || cat(e.categoryId)?.kind !== 'out') continue; const en = e.note.toLowerCase(), ew = en.split(/[^\p{L}]+/u); const v = en === n ? 5 : ew.includes(w[0]) ? 2 : w.some(x => ew.includes(x)) ? 1 : 0; if (v) c[e.categoryId] = (c[e.categoryId] || 0) + v; }
  const best = Object.entries(c).sort((a, b) => b[1] - a[1])[0]; if (best) return best[0];
  for (const [re, cn] of Q_WORDS) if (re.test(note)) { const x = S.categories.find(k => k.kind === 'out' && !k.bill && cn.test(k.name)); if (x) return x.id; }
  return '';
}
function quickNum(txt) {
  let s = txt.replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/(\d),(?=\d{2,3}(\D|$))/g, '$1').replace(/\b(rs\.?|pkr|rupees?|rupay|rupaye|روپے)(?=[\s\d]|$)/gi, ' ').replace(/\/-/g, ' ');
  s = s.replace(/(\d+(?:\.\d+)?)\s*(k|hazaa?r|thousand|ہزار)(?![\p{L}])/giu, (_, n) => String(Math.round(n * 1000))).replace(/(\d+(?:\.\d+)?)\s*(lakhs?|lacs?|لاکھ)(?![\p{L}])/giu, (_, n) => String(Math.round(n * 100000)));
  const un = new RegExp('^\\s*(' + Q_UNITS + ')(?![\\p{L}])', 'iu'), hits = [];
  for (const m of s.matchAll(/(?<![\p{L}\d.])\d+(?:\.\d+)?/gu)) { const after = s.slice(m.index + m[0].length); if (un.test(after) || /^\p{L}/u.test(after)) continue; hits.push(m); }
  const m = hits.at(-1); if (!m) return { v: 0, rest: s.replace(/\s+/g, ' ').trim() };
  return { v: Number(m[0]), rest: (s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length)).replace(/\s+/g, ' ').replace(/^[\s:,-]+|[\s:,-]+$/g, '').trim() };
}
const qCap = t => t.charAt(0).toUpperCase() + t.slice(1);
function quickAcc() { const k = (S.settings.last || {}).paidFrom || ''; return (k.startsWith('a:') && acc(k.slice(2)) && !isOfficeAcc(k.slice(2)) ? acc(k.slice(2)) : cashAcc() || ownAccounts()[0]) || null; }
function quickOne(txt) {
  const { v, rest } = quickNum(txt), q = { v, note: qCap(rest) }, low = ' ' + rest.toLowerCase() + ' ', A = quickAcc();
  if (!(v > 0)) return { ...q, err: 'Add the amount' };
  if (!A) return { ...q, err: 'Add an account first' };
  const base = { amount: v, date: today(), note: '' };
  if (/^\s*top ?-?ups?\b/.test(low)) return { ...q, label: 'Top-up into ' + A.name, e: { ...base, type: 'topup', accountId: A.id } };
  if (/\b(withdrew|withdrawn?|withdrawal|atm)\b/.test(low) && cashAcc()) { const c = cashAcc(), f = ownAccounts().find(a => a !== c && accIconOf(a) === 'bank') || ownAccounts().find(a => a !== c); if (f) return { ...q, label: `${f.name} → ${c.name}, not spending`, e: { ...base, type: 'transfer', accountId: f.id, toAccountId: c.id } }; }
  if (/^\s*(salary|pension|tankhwah?|تنخواہ)\b/.test(low) && salaryCats()[0]) { const b = ownAccounts().find(a => accIconOf(a) === 'bank') || A; return { ...q, label: `Salary into ${b.name}`, e: { ...base, type: 'income', accountId: b.id, categoryId: salaryCats()[0].id } }; }
  const verb = /\b(returned?|paid ?back|gave ?back|wapis|wapas|gave|give|lent|diya|diye|received|got|borrowed)\b/.exec(low);
  if (verb) {
    const has = p => low.includes(' ' + p.name.toLowerCase() + ' '), one = p => low.split(/[^\p{L}]+/u).includes(p.name.toLowerCase().split(/\s+/)[0]);
    let ps = S.people.filter(has); if (!ps.length) ps = S.people.filter(one);
    if (ps.length > 1) return { ...q, pick: ps, err: 'Which one?' };
    if (!ps.length && !/\b(got|give|return)\b/.test(verb[0])) return { ...q, err: 'Add this person first', addPerson: true };
    const p = ps[0];
    if (p) {
      const w = verb[1], pi = low.indexOf(p.name.toLowerCase().split(/\s+/)[0]), back = /return|back|wapis|wapas/.test(w), bal = personBalances()[p.id] || 0;
      const isIn = /received|got|borrowed/.test(w) || (back && pi < verb.index);
      if (isIn) {
        if (openItemsOf(p.id).length) return { ...q, label: `${p.name} paid you back`, open: { pid: p.id, dir: 'in' } };
        const left = r2(bal - v), known = bal > 0 && !/borrowed/.test(w);
        return { ...q, label: known ? `${p.name} paid you back${priv() ? '' : left > 0 ? `, ${money(left)} still to come` : left < 0 ? `, ${money(-left)} more than owed` : ', all settled'}` : `Borrowed from ${p.name}`, e: { ...base, type: known ? 'received' : 'borrowed', personId: p.id, accountId: A.id } };
      }
      if (bal < 0) return { ...q, label: `Paid back to ${p.name}`, e: { ...base, type: 'repaid', personId: p.id, accountId: A.id } };
      if (p.kind === 'family' && !/lent/.test(w)) return { ...q, label: `Given to ${p.name}, not coming back`, cat: quickCat(rest), needCat: true, e: { ...base, type: 'expense', spentOn: p.id, accountId: A.id, bookId: '', note: 'Given to ' + p.name } };
      return { ...q, label: p.kind === 'staff' ? `Given to ${p.name} to spend for you` : `Lent to ${p.name}`, e: { ...base, type: p.kind === 'staff' ? 'advance' : 'lent', personId: p.id, accountId: A.id } };
    }
  }
  if (!rest) return { ...q, err: 'Add what it was for' };
  const words = rest.split(/\s+/), bk = S.books.find(b => words.length > 1 && [words.at(-1), words[0]].some(x => x.toLowerCase() === b.name.toLowerCase()) || rest.toLowerCase().endsWith(' ' + b.name.toLowerCase()));
  const note = qCap(bk ? rest.replace(new RegExp('(^|\\s)' + bk.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s|$)', 'i'), ' ').trim() || rest : rest);
  return { ...q, note, book: bk ? bk.id : '', cat: quickCat(note), needCat: true, e: { ...base, type: 'expense', accountId: A.id, note } };
}
function quickParse(text) {
  const out = []; let hold = '';
  for (const part of String(text || '').split(/[\n;،]|,(?!\d{2,3}(?:\D|$))|,(?=\s)/)) {
    const t = (hold ? hold + ', ' : '') + part.trim(); if (!t.trim()) continue;
    if (quickNum(part).v > 0) { out.push(t); hold = ''; } else hold = t;
  }
  if (hold) out.push(hold);
  return out.slice(0, 8).map((t, i) => {
    const q = quickOne(t);
    if (q.needCat) {
      q.cat = (ui.quickCats || {})[i] || q.cat; q.e.categoryId = q.cat;
      if (!q.e.spentOn) { q.e.bookId = q.book || areaForCat(q.cat); const ca = claimArea(q.e.bookId); if (ca) { q.e.type = 'recoverable'; q.e.personId = ca.claimFrom; q.e.claim = true; q.claim = person(ca.claimFrom).name; } }
      if (!q.cat) q.err = 'Pick a category';
    }
    return q;
  });
}
function quickHtml() {
  return `<div class="qbox"><input class="inp" data-q="quick" id="quick" value="${esc(ui.quick || '')}" placeholder="What did you spend?" autocomplete="off" enterkeyhint="done" aria-label="Type or say an entry, for example rice 350">
    <button class="icon-btn" data-act="go" data-v="lists" aria-label="Shopping lists">${svgIcon('basket')}</button></div><div id="qprev" aria-live="polite">${ui.quick ? quickPrevHtml() : ''}</div>`;
}
function quickPrevHtml() {
  const l = quickParse(ui.quick); if (!l.length) return '';
  const cats = S.categories.filter(c => c.kind === 'out' && !c.bill), bad = l.some(q => q.err), op = l.length === 1 && l[0].open;
  const row = (q, i) => {
    const last = q.needCat && l.length === 1 ? lastSame(q.note, q.cat) : null;
    return `<div class="qr"><span class="grow">${esc(q.label || q.note || '…')}${q.claim ? `<br><span class="small muted">Claim from ${esc(q.claim)}</span>` : q.needCat && q.e.bookId ? `<br><span class="small muted">${esc(bookName(q.e.bookId))}</span>` : ''}${last ? `<br><span class="small muted">Last time ${money(last.amount)}, ${agoText(last.date)}</span>` : ''}
      ${q.pick ? `<span class="chips" style="margin-top:6px">${q.pick.map(p => `<button class="chip" data-act="quickWho" data-id="${p.id}">${esc(p.name)}</button>`).join('')}</span>` : ''}</span>
      ${q.needCat ? `<select data-qcat="${i}" aria-label="Category"><option value="">Category</option>${cats.map(c => `<option value="${c.id}" ${q.cat === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : ''}
      <b>${q.v ? money(q.v) : ''}</b></div>`;
  };
  return `<div class="qprev">${l.map(row).join('')}<div class="btn-row"><button class="btn" data-act="quickOpen">${l.length === 1 && !l[0].addPerson ? 'More' : 'Clear'}</button><button class="btn primary" data-act="quickSave">${bad ? l.find(q => q.err).err : op ? 'Choose what it covers' : l.length > 1 ? 'Save ' + l.length : 'Save'}</button></div></div>`;
}
function quickPreview() { const b = $('#qprev'); if (b) b.innerHTML = ui.quick ? quickPrevHtml() : ''; }
function quickClear() { ui.quick = ''; ui.quickCats = {}; }

// ---- Shopping lists: no prices, no schedule
const slist = id => S.lists.find(l => l.id === id);
const listItems = l => l.items.filter(i => i.on).map(i => i.t);
VIEWS.lists = () => `<div class="row" style="margin-bottom:12px"><input class="inp grow" id="slName" placeholder="New list, for example Vegetables" maxlength="40" aria-label="New list name"><button class="btn primary" data-act="slAdd">Add</button></div>
  <div class="list">${S.lists.map(l => `<button class="list-item" data-act="go" data-v="list" data-p="${l.id}"><span class="ico sq">${svgIcon('basket')}</span><div class="li-main"><div class="li-title">${esc(l.name)}</div><div class="li-sub">${l.items.length} item${l.items.length === 1 ? '' : 's'}${l.last ? ' · bought ' + agoText(l.last) : ''}</div></div><span class="chev" aria-hidden="true">›</span></button>`).join('') || '<div class="empty">Keep one list for each kind of shopping. Tick what you need, send it on WhatsApp, and type one total when it is bought.</div>'}</div>`;
VIEWS.list = id => {
  const l = slist(id); if (!l) return '<div class="empty">This list no longer exists.</div>';
  const n = listItems(l).length;
  return `<div class="row" style="margin-bottom:6px"><input class="inp grow" data-li="name" data-p="${id}" value="${esc(l.name)}" maxlength="40" aria-label="List name" style="font-weight:700"></div>
  ${l.last ? `<p class="muted small" style="margin:0 2px 8px">Last bought ${agoText(l.last)}${l.lastAmt ? ' for ' + money(l.lastAmt) : ''}</p>` : ''}
  <div class="row" style="margin:10px 0"><input class="inp grow" id="liNew" placeholder="Add items: potato 2 kg, onion" enterkeyhint="done" aria-label="Add items"><button class="btn" data-act="liAdd">Add</button></div>
  ${l.items.map((x, i) => `<div class="lirow ${x.on ? '' : 'off'}"><input type="checkbox" data-act="liTick" data-i="${i}" ${x.on ? 'checked' : ''} aria-label="Need ${esc(x.t)}"><input class="t" data-li="item" data-p="${id}" data-i="${i}" value="${esc(x.t)}" maxlength="60" aria-label="Item"><button class="icon-btn" data-act="liDel" data-i="${i}" aria-label="Remove ${esc(x.t)}">×</button></div>`).join('') || '<div class="empty">No items yet.</div>'}
  ${l.items.length ? `<div class="libar"><button class="btn primary block" data-act="liSend">Send ${n} on WhatsApp</button><button class="btn block" data-act="liBought">Bought: enter the total</button></div>` : ''}
  <button class="link danger mt" data-act="slDel">Delete this list</button>`;
};
function liEdit(t) {
  const l = slist(t.dataset.p), v = t.value.trim(); if (!l) return;
  if (t.dataset.li === 'name') { if (v) l.name = v; } else if (l.items[+t.dataset.i]) { if (v) l.items[+t.dataset.i].t = v; else l.items.splice(+t.dataset.i, 1); }
  save().then(() => { if (!v) render(); });
}
async function listBought(id, e) { const l = slist(id); if (!l) return; l.last = e.date; l.lastAmt = e.amount; l.catId = e.categoryId || l.catId || ''; l.bookId = e.bookId || l.bookId || ''; await save(); }

// Keep the quick line and its preview above the phone keyboard
document.addEventListener('focusin', e => { if (e.target.id === 'quick') setTimeout(() => { const b = $('.qbox'); if (b && document.activeElement && document.activeElement.id === 'quick') window.scrollTo({ top: b.getBoundingClientRect().top + window.scrollY - 12 }); }, 250); });

Object.assign(ACT, {
  whyList: el => {
    const per = insPer(), st = cycleStats(per), k = el.dataset.k, fx = new Set(st.fixedIds), inP = e => e.date >= per.from && e.date <= per.to;
    const ids = k === 'fixed' ? st.fixedIds : k === 'given' ? st.giveIds : live().filter(e => inP(e) && (k === 'top' ? e.type === 'topup' || topOf(e) > 0 : (e.type === 'expense' && !isOfficeAcc(e.accountId) && !fx.has(e.id)) || (e.type === 'adjustment' && e.amount < 0))).map(e => e.id);
    ui.entryFilter = { ...perFilter(per), ids, rangeLabel: { fixed: 'Fixed costs', given: 'Office and lent', rest: 'Everything else', top: 'Top-ups' }[k] + ' · ' + per.label }; go('entries');
  },
  notFixed: async el => { const e = S.entries.find(x => x.id === el.dataset.id); if (!e) return; S.settings.notFixed = { ...(S.settings.notFixed || {}), [(e.categoryId || '') + '|' + e.note.toLowerCase().replace(/[^\p{L}]/gu, '')]: true }; await save(); closeSheet(); toast('Counted as day-to-day spending'); render(); },
  salYes: () => openFormWith({ type: 'income', categoryId: salaryCats()[0]?.id || '', accountId: (ownAccounts().find(a => accIconOf(a) === 'bank') || ownAccounts()[0] || {}).id || '' }),
  salNo: async () => { S.settings.salAsk = addDays(today(), 1); await save(); render(); },
  lastUse: el => { const e = S.entries.find(x => x.id === el.dataset.id); if (!e) return; form.note = e.note || ''; if (!form.categoryId && e.categoryId) form.categoryId = e.categoryId; if (!form.bookTouched && !form.bookId) form.bookId = areaForCat(form.categoryId); render(); },
  quickWho: el => { const p = person(el.dataset.id); if (!p) return; const f = p.name.split(/\s+/)[0]; ui.quick = ui.quick.replace(new RegExp('(^|[^\\p{L}])' + f + '(?!\\p{L})', 'iu'), '$1' + p.name); $('#quick').value = ui.quick; quickPreview(); },
  quickOpen: () => {
    const l = quickParse(ui.quick), q = l[0]; if (!q || l.length > 1 || q.addPerson) { quickClear(); render(); return; }
    const e = q.e; quickClear();
    if (q.open) { openForPerson(q.open.pid, q.open.dir); form.amount = String(q.v); render(); return; }
    if (!e) { openFormWith({ type: 'expense', amount: q.v ? String(q.v) : '', note: q.note }); return; }
    if (e.personId && e.type !== 'recoverable') { openForPerson(e.personId, ['received', 'borrowed'].includes(e.type) ? 'in' : 'out'); form.amount = String(e.amount); render(); return; }
    openFormWith({ type: e.type === 'recoverable' ? 'expense' : e.type, amount: String(e.amount), note: e.note || '', categoryId: e.categoryId || '', bookId: e.bookId || '', bookTouched: !!q.book, accountId: e.accountId, toAccountId: e.toAccountId || '', paidFrom: 'a:' + e.accountId, ...(e.spentOn ? { recoverFrom: e.spentOn } : {}) });
  },
  quickSave: async () => {
    const l = quickParse(ui.quick); if (!l.length) return;
    const bad = l.find(q => q.err);
    if (bad) { if (bad.addPerson) { openPersonEditor(null); return; } toast(bad.err); if (bad.needCat) $('#qprev select')?.focus(); return; }
    if (l[0].open) { if (l.length > 1) { toast('Add this one by itself'); return; } ACT.quickOpen(); return; }
    const snap = JSON.stringify(S), now = Date.now();
    const add = l.map((q, i) => ({ id: uid(), createdAt: new Date(now + i).toISOString(), history: [], ...q.e }));
    if (add.length === 1) { const b = billMatch(add[0]); if (b && await confirmBox(`Is this the ${entryTitle(b)} bill?`, `${esc(entryTitle(b))}, due ${fmtShort(b.date)}, is still open. Link this payment to it?`, 'Yes, link it')) add[0].linkExpected = b.id; }
    S.entries.push(...add);
    for (const e of add) { if (e.linkExpected) afterExpectedPayment(e.linkExpected); if (e.categoryId && e.bookId) (S.settings.areaByCat = S.settings.areaByCat || {})[e.categoryId] = e.bookId; }
    quickClear(); await save();
    for (const e of add) if (e.type === 'income') await askCycle(e);
    if (document.activeElement) document.activeElement.blur();
    render();
    toast(priv() ? 'Saved' : 'Saved · ' + money(r2(ownAccounts().reduce((a, x) => a + (accountBalances()[x.id] || 0), 0))) + ' left', snap);
  },
  slAdd: async () => { const n = $('#slName').value.trim(); if (!n) { toast('Type a name for the list'); return; } const l = { id: uid(), name: n, items: [] }; S.lists.push(l); await save(); go('list', l.id); setTimeout(() => $('#liNew')?.focus(), 60); },
  slDel: async () => { const l = slist(cur.p); if (!l || !(await confirmBox('Delete list', `Delete "${esc(l.name)}"? Your past entries stay.`, 'Delete', true))) return; S.lists = S.lists.filter(x => x !== l); await save(); toast('Deleted'); back(); },
  liAdd: async () => { const l = slist(cur.p), v = $('#liNew').value; if (!l || !v.trim()) return; for (const t of v.split(/[,\n،]/).map(x => x.trim()).filter(Boolean)) { const old = l.items.find(i => i.t.toLowerCase() === t.toLowerCase()); if (old) old.on = true; else l.items.push({ t: t.slice(0, 60), on: true }); } await save(); render(); $('#liNew')?.focus(); },
  liTick: async el => { const l = slist(cur.p), x = l && l.items[+el.dataset.i]; if (!x) return; x.on = el.checked; await save(); render(); },
  liDel: async el => { const l = slist(cur.p); if (!l) return; const snap = JSON.stringify(S); l.items.splice(+el.dataset.i, 1); await save(); render(); toast('Removed', snap); },
  liSend: () => { const l = slist(cur.p), it = l ? listItems(l) : []; if (!it.length) { toast('Tick what you need first'); return; } openWhatsApp('', `*${l.name}*\n` + it.map(x => '• ' + x).join('\n')); },
  liBought: () => { const l = slist(cur.p), it = l ? listItems(l) : []; if (!it.length) { toast('Tick what was bought first'); return; } openFormWith({ type: 'expense', listId: l.id, note: l.name + ': ' + it.join(', '), categoryId: cat(l.catId) ? l.catId : quickCat(l.name), bookId: book(l.bookId) ? l.bookId : '' }); }
});

// ---------------- Init ----------------
async function init() {
  await load();
  if (!S.settings.billFix45) { fixBillAmounts(); await saveRaw(); }
  const ar = readAuthReturn();
  loadToken();
  resetForm();
  drawKeypad();
  history.replaceState({ h: 0, i: hpos }, '');
  const qs = new URLSearchParams(location.search);
  let shared = (qs.get('text') || qs.get('title')) ? [qs.get('title'), qs.get('text'), qs.get('url')].filter(Boolean).join(' ') : '';
  if (qs.get('shared')) { try { const c = await caches.open('hisaab-share'), r = await c.match('./msg'); if (r) shared = await r.text(); await c.delete('./msg'); } catch (e) { /* ignore */ } history.replaceState({ h: 0, i: hpos }, '', location.pathname); }
  await loadPhotos();
  if (shared) history.replaceState({ h: 0, i: hpos }, '', location.pathname);
  if (stillShown()) privShown = true;
  if (!qs.get('go') && !ar && !shared) restoreNav();
  render();
  let skip = false;
  try {
    const t = Number(sessionStorage.getItem('hisaab_skiplock') || 0);
    sessionStorage.removeItem('hisaab_skiplock');
    skip = !!ar && t > 0 && Date.now() - t < 3 * 60 * 1000;
  } catch (e) { /* ignore */ }
  const goParam = new URLSearchParams(location.search).get('go');
  if (goParam && S.settings.onboarded && ['add', 'bills', 'people'].includes(goParam)) { history.replaceState({ h: 0, i: hpos }, '', location.pathname); setTab(goParam); }
  if (shared && S.settings.onboarded) openFromSms(shared);
  if (skip) privShown = true;
  if (S.settings.pinHash && !skip && S.settings.lockOpen) showLock();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  setTimeout(checkForUpdate, 2500);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if (ar) await handleAuthReturn(ar);
  else maybeAutoSync();
}
window.Hisaab = { get S() { return S; }, accountBalances, personBalances, personLines, summary, recInfo, expectedInfo, evalAmount, ownSpending, workStats };
init();

// ================= v46: Bills, Home, People, person page, split payments =================
// Part of an entry paid from outside (top-up). The rest leaves the account.
function topOf(e) { return e.topup ? e.amount : e.topPart > 0 ? Math.min(e.amount, Number(e.topPart)) : 0; }
function accPart(e) { return r2(e.amount - (e.topup ? 0 : topOf(e))); }

// ---- Home: what is left, and how long it lasts
function lastRecorded() { const t = today(); return [...live().filter(e => e.type !== 'expected' && !e.draft && e.date <= t).map(e => e.date), ...(S.settings.noSpend || []).filter(d => d <= t)].reduce((a, d) => (d > a ? d : a), ''); }
function staleSince() { const d = lastRecorded(); return d && daysBetween(d, today()) >= 4 ? d : ''; }
function homeLeft(P, per) {
  if (priv()) return null;
  const now = P.k === 'cycle' ? per.isCurrent : P.k === 'month' && P.auto && P.ym === today().slice(0, 7);
  if (!now) return null;
  const pr = P.k === 'cycle' ? per : nowPer(), st = cycleStats(pr);
  if (st.left < 0 || (!st.left && !st.pot && !live().some(e => ['income', 'topup'].includes(e.type)))) return null;
  const sal = pr.k === 'cycle', t = today(), next = sal ? (pr.next > t ? `Next salary about ${fmtShort(pr.next)}` : 'Your next salary is due') : `Month ends ${fmtShort(pr.to)}`;
  const day = d => daysBetween(pr.from, d) + 1;
  const old = staleSince();
  const pace = old ? { bad: true, t: `No entries since ${fmtShort(old)}` } : st.ranOut ? { bad: true, t: `${sal ? 'Salary' : 'Money'} ran out on day ${day(st.ranOut)}` }
    : pr.gone < 6 || !st.lasts ? null : st.lasts >= pr.next ? { t: 'At this pace it lasts' } : { bad: true, t: `Lasts to about ${fmtShort(st.lasts)}` };
  return `<button class="hleft" data-act="openInsights"><span class="lbl">${old ? 'Left, by your entries' : sal && !st.topAll ? 'Left from this salary' : 'Left now'}</span><span class="big">${money(st.left)}</span>${pace ? `<span class="pace ${pace.bad ? 'bad' : ''}">${pace.t}</span>` : ''}<span class="sub">${next}</span></button>`;
}
function homeSpent(P, per, sp, topUsed, cmp) {
  if (!sp.total) return '';
  return `<div class="hspent"><button data-act="goEntries" data-filter="spent"><span>Spent so far${cmp ? `<small>${cmp}</small>` : ''}</span><b>${money(sp.total)}</b></button>${topUsed ? `<button data-act="openInsights"><span>From top-up</span><b>${money(topUsed)}</b></button>` : ''}</div>`;
}

// ---- Bills
function billGroups() {
  const t = today(), pr = nowPer(), lim = pr.next > t ? pr.next : addDays(t, 7);
  const open = live().filter(e => e.type === 'expected' && e.direction === 'out' && !expectedInfo(e).closed).sort((a, b) => (a.date < b.date ? -1 : 1));
  return { over: open.filter(e => e.date < t), next: open.filter(e => e.date >= t && e.date < lim), later: open.filter(e => e.date >= lim), open };
}
function billsList() {
  const t = today(), g = billGroups(), now = [...g.over, ...g.next], first = now[0];
  const any = S.entries.some(e => e.type === 'expected' && e.direction === 'out');
  const openId = ui.billOpen === undefined || (ui.billOpen && !g.open.some(e => e.id === ui.billOpen)) ? (first ? first.id : '') : ui.billOpen;
  const unk = now.filter(e => e.estimated), sum = r2(now.reduce((a, e) => a + knownRem(e), 0));
  const due = e => { const d = daysBetween(t, e.date); return d < 0 ? `<span class="danger">Due ${fmtShort(e.date)} · ${-d} day${d === -1 ? '' : 's'} late</span>` : d === 0 ? '<span class="warn">Due today</span>' : `Due ${fmtShort(e.date)}`; };
  const row = e => { const on = e.id === openId;
    return `<div class="brow ${on ? 'on' : ''}"><button class="brow-h" data-act="billOpen" data-id="${e.id}" aria-expanded="${on}">${entryIcon(e)}<span class="li-main"><span class="li-title">${esc(entryTitle(e))}</span><span class="li-sub">${due(e)}</span></span><span class="brow-a ${e.estimated ? 'muted' : ''}">${e.estimated ? 'amount not known' : money(expectedInfo(e).rem)}</span></button>
    ${on ? `<div class="brow-b"><div class="btn-row"><button class="btn primary" data-act="payExpected" data-id="${e.id}">Pay</button><button class="btn" data-act="billPaid" data-id="${e.id}">Already paid</button></div>
      <div class="hlinks"><button class="link" data-act="setBillAmt" data-id="${e.id}">${e.estimated ? 'Enter amount' : 'Change amount'}</button><span>·</span><button class="link" data-act="go" data-v="bill" data-p="${esc(billSid(e))}">Past months</button><span>·</span><button class="link danger" data-act="billStop" data-sid="${esc(billSid(e))}">Stop</button></div></div>` : ''}</div>`; };
  const later = !now.length || ui.billLater || g.later.some(e => e.id === ui.billOpen);
  const sec = (l, n, cls = '') => n.length ? `<div class="sec-title ${cls}">${l}</div><div class="bgroup">${n.map(row).join('')}</div>` : '';
  if (!any) return `<div class="empty">No bills yet. Add electricity, gas, internet, rent, or subscriptions like Netflix or ChatGPT.</div><button class="btn primary block" data-act="addBill">+ Add bill</button>${incomeDueHtml()}`;
  return `<div class="bhead"><div><div class="lbl">To pay now</div><div class="big">${sum || unk.length ? money(sum) : 'Nothing'}</div>${unk.length ? `<div class="sub">plus ${esc(unk.slice(0, 2).map(entryTitle).join(', '))}${unk.length > 2 ? ` and ${unk.length - 2} more` : ''}, amount not known</div>` : !now.length && g.later.length ? `<div class="sub">Next: ${esc(entryTitle(g.later[0]))}, ${fmtShort(g.later[0].date)}</div>` : ''}</div>
    <button class="btn sm" data-act="addBill" aria-label="Add bill">+ Add</button></div>
  ${sec('Overdue', g.over, 'danger')}${sec('Next', g.next)}
  ${g.later.length ? `<button class="foldrow" data-act="billLater" aria-expanded="${!!later}"><span>Later (${g.later.length})</span><span aria-hidden="true">${later ? '▴' : '▾'}</span></button>${later ? `<div class="bgroup">${g.later.map(row).join('')}</div>` : ''}` : ''}
  ${!g.open.length ? '<div class="empty">All bills paid ✓</div>' : ''}
  <button class="foldrow" data-act="go" data-v="billhist"><span>Paid bills and history</span><span aria-hidden="true">›</span></button>
  ${incomeDueHtml()}`;
}
VIEWS.billhist = () => {
  const ids = new Set(S.entries.filter(e => e.type === 'expected' && e.direction === 'out').map(e => e.id));
  const paid = live().filter(e => e.type === 'expense' && ids.has(e.linkExpected)).sort(sortDesc), p = nowPer(), m = r2(paid.filter(e => e.date >= p.from && e.date <= p.to).reduce((a, e) => a + e.amount, 0));
  return `<div class="psum">Paid ${p.k === 'cycle' ? 'this salary' : 'this month'} <b>${money(m)}</b></div><div class="sec-title">Each bill</div>${myBillsHtml()}
  <div class="sec-title">Payments</div>${paid.length ? `<div class="card flush">${paid.slice(0, 40).map(e => entryItem(e)).join('')}</div>` : '<div class="empty">No bill payments yet.</div>'}`;
};
// "Already paid": link a payment that is in Hisaab, or record one. Never both.
function paidCandidates(x) {
  const t = today(), rem = x.estimated ? 0 : expectedInfo(x).rem;
  return live().filter(e => e.type === 'expense' && !e.linkExpected && e.date <= t && e.date >= addDays(x.date, -25))
    .map(e => ({ e, s: (x.categoryId && x.categoryId === e.categoryId ? 2 : 0) + (nm4(x.note).length >= 3 && nm4(x.note).slice(0, 3) === nm4(e.note).slice(0, 3) ? 3 : 0) + (rem && Math.abs(e.amount - rem) <= 1 ? 2 : 0) }))
    .filter(o => o.s >= 2).sort((a, b) => b.s - a.s || sortDesc(a.e, b.e)).slice(0, 3).map(o => o.e);
}
function billPaidSheet(id) {
  const x = S.entries.find(e => e.id === id); if (!x) return;
  const c = paidCandidates(x), t = today(), la = (S.settings.last || {}).paidFrom || '', from = acc(x.accountId) ? x.accountId : la.startsWith('a:') && acc(la.slice(2)) ? la.slice(2) : S.accounts[0]?.id;
  openSheet(`${sheetHead(esc(entryTitle(x)) + ' · already paid')}
    ${c.length ? `<div class="sec-title" style="margin-top:0">Is it one of these?</div><div class="optlist">${c.map(e => `<button class="opt prow" data-act="billLink" data-id="${x.id}" data-e="${e.id}"><span class="grow"><b>${esc(entryTitle(e))}</b><br><span class="small muted">${fmtShort(e.date)}</span></span><b>${money(e.amount)}</b></button>`).join('')}</div><div class="sec-title">No, add the payment</div>` : ''}
    <div class="two"><div class="field"><label>Amount paid</label><input id="bpAmt" inputmode="decimal" value="${x.estimated ? '' : expectedInfo(x).rem}" placeholder="0"></div><div class="field"><label>Paid on</label><input id="bpDate" type="date" max="${t}" value="${x.date < t ? x.date : t}"></div></div>
    <div class="field"><label>Paid from</label><select id="bpFrom">${S.accounts.map(a => `<option value="${a.id}" ${a.id === from ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}<option value="topup">Top-up</option></select></div>
    <button class="btn primary block" data-act="billPaidSave" data-id="${x.id}">Save as paid</button>
    <div class="linkrow minor"><button class="link" data-act="billSkip" data-id="${x.id}">No bill this time</button></div>`);
}

// ---- Split: part from top-up, the rest from an account
function splitSheet() {
  const f = form, tot = evalAmount(f.amount || ''), from = (f.paidFrom || '').startsWith('a:') && acc(f.paidFrom.slice(2)) ? f.paidFrom.slice(2) : (quickAcc() || S.accounts[0] || {}).id;
  if (!(tot > 0)) { toast('Type the total amount first'); closeSheet(); return; }
  openSheet(`${sheetHead('Paid from both')}<p class="muted" style="margin:-4px 0 12px">Total <b>${money(tot)}</b></p>
    <div class="field"><label>From Top-up</label><input id="spTop" inputmode="decimal" data-sp="1" value="${esc(f.topPart || '')}" placeholder="0"></div>
    <div class="field"><label>The rest from</label><select id="spAcc">${S.accounts.map(a => `<option value="${a.id}" ${a.id === from ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
    <div id="spMsg" class="small muted" style="margin-bottom:12px" aria-live="polite">${splitMsg()}</div>
    <button class="btn primary block" data-act="splitSave">Done</button>`);
  setTimeout(() => $('#spTop')?.focus(), 60);
}
function splitMsg() {
  const tot = evalAmount(form.amount || ''), v = evalAmount(($('#spTop') ? $('#spTop').value : form.topPart) || '');
  if (!(v > 0)) return 'Type how much came from outside Hisaab.';
  return v >= tot ? '<span class="danger">This must be less than the total.</span>' : `${money(r2(tot - v))} from your account.`;
}
document.addEventListener('input', ev => { if (ev.target.dataset && ev.target.dataset.sp) { const m = $('#spMsg'); if (m) m.innerHTML = splitMsg(); } });

// ---- Person page
function personMain(p, bal, newClaims) {
  const b = (cls, act, x, l) => `<button class="btn ${cls}" data-act="${act}" data-p="${p.id}" ${x}>${l}</button>`;
  const gave = l => b('', 'personMoney', 'data-dir="out"', l), got = l => b('', 'personMoney', 'data-dir="in"', l);
  if (newClaims) return `${b('primary block', 'claimSheet', '', `Submit claim (${newClaims})`)}<div class="two">${gave('I gave')}${got('I received')}</div>`;
  if (bal > 0) return holdsForMe(p.id) && !openItemsOf(p.id).some(e => !isClaim(e))
    ? `${b('primary block', 'quickType', 'data-type="spentBy"', 'They spent it for me')}<div class="two">${b('', 'settleUp', '', 'They returned it')}${gave('I gave more')}</div>`
    : `${b('primary block', 'settleUp', '', 'They paid me back')}<div class="two">${gave('I gave more')}${got('I received')}</div>`;
  if (bal < 0) return `${b('primary block', 'settleUp', '', 'I paid them back')}<div class="two">${gave('I gave')}${got('They gave more')}</div>`;
  return `<div class="two">${b('primary', 'personMoney', 'data-dir="out"', 'I gave')}${got('I received')}</div>`;
}
function kindShort(k) { return { family: 'Family', friend: 'Friend', staff: 'Staff', org: 'Office', other: 'Other' }[k] || ''; }

Object.assign(ACT, {
  billOpen: el => { const id = el.dataset.id, on = el.getAttribute('aria-expanded') === 'true'; ui.billOpen = on ? '' : id; render(); },
  billLater: el => { ui.billLater = el.getAttribute('aria-expanded') !== 'true'; if (!ui.billLater) ui.billOpen = undefined; render(); },
  billPaid: el => billPaidSheet(el.dataset.id),
  billLink: async el => {
    const x = S.entries.find(e => e.id === el.dataset.id), e = S.entries.find(y => y.id === el.dataset.e); if (!x || !e || e.linkExpected) return;
    const snap = JSON.stringify(S);
    e.linkExpected = x.id; e.history = [...(e.history || []), { at: new Date().toISOString(), changes: { linkExpected: ['', x.id] } }];
    afterExpectedPayment(x.id); if (!x.closed) closeExpected(x);
    ui.billOpen = undefined; await save(); closeSheet(); toast('Marked as paid', snap); render();
  },
  billPaidSave: async el => {
    const x = S.entries.find(e => e.id === el.dataset.id); if (!x || expectedInfo(x).closed) return;
    const amt = evalAmount($('#bpAmt').value), d = $('#bpDate').value, from = $('#bpFrom').value;
    if (!(amt > 0)) return toast('Enter the amount you paid');
    if (!d || d > today()) return toast('Choose the day you paid');
    const snap = JSON.stringify(S);
    S.entries.push({ id: uid(), type: 'expense', amount: amt, date: d, note: x.note || '', categoryId: x.categoryId || '', bookId: x.bookId || areaForCat(x.categoryId) || '', workId: '', ...(from === 'topup' ? { topup: true } : { accountId: from }), linkExpected: x.id, receipt: '', createdAt: new Date().toISOString(), history: [] });
    afterExpectedPayment(x.id);
    ui.billOpen = undefined; await save(); closeSheet(); toast('Marked as paid', snap); render();
  },
  billSkip: async el => { const x = S.entries.find(e => e.id === el.dataset.id); if (!x) return; const snap = JSON.stringify(S); closeExpected(x); ui.billOpen = undefined; await save(); closeSheet(); toast('Skipped. Nothing was counted.', snap); render(); },
  splitOpen: () => splitSheet(),
  splitSave: () => {
    const v = evalAmount($('#spTop').value), tot = evalAmount(form.amount || '');
    if (!(v > 0)) return toast('Enter the Top-up part'); if (v >= tot) return toast('This must be less than the total');
    form.topPart = String(v); form.paidFrom = 'a:' + $('#spAcc').value; closeSheet(); render();
  },
  peopleSettled: () => { ui.peopleSettled = !ui.peopleSettled; render(); },
  personMenu: el => { const pid = el.dataset.p, p = person(pid), pv = personalOwed(pid), cl = claimSplit(pid).claims, o = (act, icon, l, x = `data-p="${pid}"`) => `<button class="opt" data-act="${act}" ${x}>${svgIcon(icon)} ${l}</button>`;
    openSheet(`${sheetHead(esc(p.name))}<div class="optlist moreopts">${o('editPerson', 'pencil', 'Edit person', `data-id="${pid}"`)}${pv > 0 && p.phone ? o('remindWA', 'phone', 'Remind on WhatsApp') : ''}${cl ? o('claimShare', 'brief', 'Claim list') : ''}${personLines(pid).length ? o('sharePerson', 'list', 'Share statement') : ''}${priv() ? '' : o('privEye', 'eyeoff', 'Hide balances')}</div>`); },
});

Object.assign(ACT, {
  homeBud: () => { const b = homeArea(); if (b) openBudgetSheet('book', b.id); },
  quitAdd: () => { closeSheet(); setTab('add'); },
  quitYes: () => { closeSheet(); try { window.close(); } catch (e) { /* not allowed on every phone */ } setTimeout(() => { if (!document.hidden) toast('Press Back once more to exit'); }, 350); }
});

// ================= v48: catch up after missed days =================
function catchSheet() {
  const ab = accountBalances(), l = ownAccounts();
  openSheet(`${sheetHead('Catch up')}<p class="muted" style="margin:-4px 0 14px">Type how much you have now. The difference is saved as spending you did not record. Log any bills or big items first.</p>
    ${l.map(a => `<div class="field"><label for="cu_${a.id}">${esc(a.name)} <span class="muted">(Hisaab says ${money(ab[a.id] || 0)})</span></label><input id="cu_${a.id}" class="cuin" data-id="${a.id}" inputmode="decimal" placeholder="Leave empty if not sure"></div>`).join('')}
    <button class="btn primary block" data-act="catchSave">Save</button>`);
}
Object.assign(ACT, {
  lockOpenT: () => withReveal(async () => { S.settings.lockOpen = !S.settings.lockOpen; await save(); toast(S.settings.lockOpen ? 'PIN is asked at every opening' : 'Opens without asking. Balances stay hidden.'); render(); }),
  catchUp: () => withReveal(() => catchSheet()),
  catchSave: async () => {
    const rows = [...document.querySelectorAll('#sheet .cuin')].filter(i => i.value.trim()).map(i => ({ id: i.dataset.id, v: evalAmount(i.value) }));
    if (!rows.length) return toast('Type at least one amount');
    if (rows.some(r => isNaN(r.v))) return toast('Check the amounts');
    const snap = JSON.stringify(S), ab = accountBalances(); let n = 0;
    for (const r of rows) { const d = r2(r.v - (ab[r.id] || 0)); if (!d) continue; n = r2(n + d); S.entries.push({ id: uid(), type: 'adjustment', amount: d, date: today(), accountId: r.id, note: d < 0 ? 'Unrecorded spending (balance check)' : 'Unrecorded income (balance check)', createdAt: new Date().toISOString(), history: [] }); }
    S.settings.noSpend = [...new Set([...(S.settings.noSpend || []), addDays(today(), -1)])].sort().slice(-400);
    await save(); closeSheet(); toast(n < 0 ? money(-n) + ' saved as not recorded' : 'Balances corrected', snap); render();
  }
});

Object.assign(ACT, {
  showMinsSet: el => withReveal(async () => { S.settings.showMins = Number(el.dataset.v); await save(); render(); })
});

// ================= v51: one person at a time, stop a bill =================
function openPersonPage(pid) {
  if (!priv()) ui.peopleShow = false;
  else ui.onePerson = person(pid).open ? pid : null;
  go('person', pid);
}
async function stopBill(sid) {
  const cyc = billCycles(sid); if (!cyc.length) return;
  const name = entryTitle(cyc.at(-1).b), paid = cyc.some(x => x.paid > 0), open = cyc.some(x => x.open);
  if (!(await confirmBox(open ? 'Stop this bill?' : 'Delete this bill?', `${esc(name)} will not ask to be paid again.${paid ? ' Payments you already recorded stay in your entries.' : ''}`, open ? 'Stop' : 'Delete', true, open ? 'Keep it' : 'Cancel'))) return;
  const snap = JSON.stringify(S), now = new Date().toISOString(), rm = new Set();
  for (const x of cyc) {
    if (x.open && x.paid > 0) { x.b.closed = true; x.b.spawned = true; }
    else if (x.open || !paid || !open) { if (!x.paid) rm.add(x.b.id); }
  }
  if (!open && paid) for (const x of cyc) { for (const e of x.pays) delete e.linkExpected; rm.add(x.b.id); }
  S.trash = [...S.entries.filter(e => rm.has(e.id)).map(e => ({ ...e, deletedAt: now, relink: [] })), ...(S.trash || [])].slice(0, 300);
  S.entries = S.entries.filter(e => !rm.has(e.id));
  ui.billOpen = undefined; await save();
  if (cur.v === 'bill' && !billSeries(sid).length) { if (stack.length) stepBack(); else setTab('bills'); } else render();
  toast(`${name} ${open ? 'stopped' : 'deleted'}`, snap);
}
Object.assign(ACT, {
  personShow: el => { const pid = el.dataset.p; revealOne = true; withReveal(() => { ui.onePerson = pid; render(); }); },
  billStop: el => stopBill(el.dataset.sid),
  peopleEye: () => { revealOne = false; if (priv()) { withReveal(() => { ui.peopleShow = true; render(); }); return; } if (ui.peopleShow) { ui.peopleShow = false; ACT.privEye(); return; } ui.peopleShow = true; render(); },
  entMore: () => openSheet(`${sheetHead('All entries')}<div class="optlist moreopts"><button class="opt" data-act="entView">${svgIcon(ui.entView === 'cal' ? 'list' : 'cal')} ${ui.entView === 'cal' ? 'Show as list' : 'Show as calendar'}</button><button class="opt" data-act="exportEntries">${svgIcon('receipt')} Export</button></div>`)
});
{ const ev0 = ACT.entView; ACT.entView = el => { closeSheet(); ev0(el); }; }
