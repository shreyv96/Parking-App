'use strict';

// ---------------- state ----------------
const GARAGES = {
  VIP: { name: 'VIP Garage', sub: 'Max height 2.2 m' },
  REGULAR: { name: 'Regular Garage', sub: 'Max height 2.0 m' },
};
const state = {
  user: null,
  pending: 0,
  tab: safeGet('tab') || 'VIP',
  spots: [],
  live: false,
  sheet: null, // { kind, parkingId?, spotId? }
  history: { q: '', from: '', to: '', garage: '', status: 'out', page: 1, rows: [], total: 0, pageSize: 50 },
};
let events = null;

const $app = document.getElementById('app');

// ---------------- utils ----------------
function safeGet(k) { try { return localStorage.getItem('valet.' + k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem('valet.' + k, v); } catch {} }

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401 && !path.startsWith('/api/auth')) { signedOut(); }
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
}

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
}

const todayISO = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); };
function fmtDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
function fmtDate(ymd) {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}
function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso)) / 6e4);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
const isStaffLead = () => state.user && ['supervisor', 'manager'].includes(state.user.role);
const isManager = () => state.user && state.user.role === 'manager';

const icons = {
  menu: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>',
  camera: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>',
};

// ---------------- auth screens ----------------
function renderAuth(mode = 'login', message = '') {
  closeEvents();
  $app.innerHTML = `
  <div class="auth">
    <form class="card stack" id="authForm" novalidate>
      <div class="brand">
        <img src="/icon.svg" alt="">
        <div><h1>Valet Parking</h1><p>Team access only</p></div>
      </div>
      ${message ? `<div class="notice info">${esc(message)}</div>` : ''}
      ${mode === 'register' ? `<label class="field"><span>Full name</span><input name="name" autocomplete="name" required></label>` : ''}
      <label class="field"><span>Work email</span><input name="email" type="email" autocomplete="email" required></label>
      <label class="field"><span>Password</span><input name="password" type="password" autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}" minlength="8" required></label>
      <div class="error" id="authErr"></div>
      <button class="btn dark block" type="submit">${mode === 'register' ? 'Request access' : 'Sign in'}</button>
      <p style="text-align:center;margin:4px 0 0;color:var(--ink-2);font-size:14px">
        ${mode === 'register'
          ? 'Already approved? <button type="button" class="link" data-mode="login">Sign in</button>'
          : 'New to the team? <button type="button" class="link" data-mode="register">Create an account</button>'}
      </p>
      ${mode === 'register' ? '<p style="margin:0;color:var(--ink-3);font-size:13px;text-align:center">A supervisor or manager must approve your account before you can sign in.</p>' : ''}
    </form>
  </div>`;
  $app.querySelector('[data-mode]').onclick = (e) => renderAuth(e.target.dataset.mode);
  $app.querySelector('#authForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const err = $app.querySelector('#authErr');
    const btn = e.target.querySelector('button[type=submit]');
    err.textContent = '';
    btn.disabled = true;
    try {
      if (mode === 'register') {
        const { user } = await api('/api/auth/register', { method: 'POST', body: f });
        if (user.status === 'approved') return boot();
        renderAuth('login', `Thanks, ${user.name}! Your request has been sent. You can sign in once a supervisor or manager approves it.`);
      } else {
        await api('/api/auth/login', { method: 'POST', body: f });
        boot();
      }
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
}

function signedOut() {
  state.user = null;
  closeSheet();
  renderAuth('login', 'Your session ended. Please sign in again.');
}

// ---------------- main shell ----------------
function renderShell() {
  const counts = (g) => {
    const s = state.spots.filter((x) => x.garage === g);
    return `${s.filter((x) => x.parking).length}/${s.length}`;
  };
  $app.innerHTML = `
  <div class="wrap">
    <header class="topbar">
      <div class="topbar-row">
        <span class="live ${state.live ? 'on' : ''}" id="live" title="${state.live ? 'Live – updates instantly' : 'Reconnecting…'}"><i></i>${state.live ? 'Live' : 'Offline'}</span>
        <div class="title">Valet Parking</div>
        <button class="round-btn" id="menuBtn" aria-label="Menu">${icons.menu}${state.pending ? `<span class="badge-dot">${state.pending}</span>` : ''}</button>
      </div>
      <nav class="tabs" role="tablist">
        ${[['VIP', 'VIP'], ['REGULAR', 'Regular'], ['HISTORY', 'History']].map(([k, l]) => `
          <button class="tab" role="tab" data-tab="${k}" aria-selected="${state.tab === k}">${l}${k !== 'HISTORY' ? `<span class="count">${counts(k)}</span>` : ''}</button>`).join('')}
      </nav>
    </header>
    <main id="view"></main>
  </div>`;
  $app.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));
  $app.querySelector('#menuBtn').onclick = openMenu;
  renderView();
}

function switchTab(tab) {
  state.tab = tab;
  safeSet('tab', tab);
  $app.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === tab));
  renderView();
  if (tab === 'HISTORY') loadHistory();
}

function renderView() {
  const view = document.getElementById('view');
  if (!view) return;
  if (state.tab === 'HISTORY') return renderHistory(view);
  renderGarage(view, state.tab);
}

function updateTabCounts() {
  $app.querySelectorAll('[data-tab]').forEach((b) => {
    const c = b.querySelector('.count');
    if (!c) return;
    const s = state.spots.filter((x) => x.garage === b.dataset.tab);
    c.textContent = `${s.filter((x) => x.parking).length}/${s.length}`;
  });
  const live = document.getElementById('live');
  if (live) {
    live.className = 'live' + (state.live ? ' on' : '');
    live.innerHTML = `<i></i>${state.live ? 'Live' : 'Offline'}`;
  }
}

// ---------------- garage grid ----------------
function renderGarage(view, garage) {
  const spots = state.spots.filter((s) => s.garage === garage);
  const taken = spots.filter((s) => s.parking).length;
  const today = todayISO();
  view.innerHTML = `
    <div class="garage-head">
      <div><h2>${GARAGES[garage].name}</h2><div class="sub">${GARAGES[garage].sub}</div></div>
      <div class="meter"><b>${spots.length - taken}</b> free of ${spots.length}
        <div class="bar"><span style="width:${spots.length ? (taken / spots.length) * 100 : 0}%"></span></div></div>
    </div>
    ${spots.length === 0 ? `<div class="card empty-state">No spots set up for this garage yet.${isManager() ? ' Use the menu → Manage spots to add them.' : ''}</div>` : `
    <div class="lot">
      ${spots.map((s) => {
        const p = s.parking;
        if (!p) {
          return `<button class="spot empty" data-spot="${s.id}" aria-label="Spot ${esc(s.label)}, available">
            <span class="tag">P${esc(s.label)}</span>
            <span class="center"><span class="avail">Available</span>${s.info ? `<span class="info">${esc(s.info)}</span>` : ''}</span>
          </button>`;
        }
        const due = p.departure_date && p.departure_date <= today;
        return `<button class="spot taken" data-spot="${s.id}" aria-label="Spot ${esc(s.label)}, ${esc(p.registration)}, ${esc(p.guest_name)}">
          ${p.photo ? `<img src="/photos/${esc(p.photo)}" alt="" loading="lazy">` : ''}
          <span class="tag">P${esc(s.label)}</span>
          ${due ? `<span class="flag">${p.departure_date < today ? 'Overdue' : 'Leaves today'}</span>` : ''}
          <span class="shade">
            <span class="plate">${esc(p.registration)}</span>
            <div class="guest">${esc(p.guest_name)}${p.room_number ? ` · ${esc(p.room_number)}` : ''}</div>
          </span>
        </button>`;
      }).join('')}
    </div>
    <div class="legend">
      <span><i style="background:repeating-linear-gradient(135deg,var(--hatch-a) 0 3px,var(--hatch-b) 3px 6px);border:1px dashed #cdd2d8"></i>Available – tap to park</span>
      <span><i style="background:#2a2d31"></i>Occupied – tap to check out</span>
    </div>`}`;
  view.querySelectorAll('[data-spot]').forEach((b) => (b.onclick = () => openSpot(Number(b.dataset.spot))));
}

async function loadSpots() {
  const { spots } = await api('/api/spots');
  state.spots = spots;
}

function openSpot(spotId) {
  const spot = state.spots.find((s) => s.id === spotId);
  if (!spot) return;
  if (spot.parking) openDetail(spot.parking.id);
  else openParkForm(spot);
}

// ---------------- bottom sheet ----------------
function openSheet(html, meta) {
  closeSheet();
  state.sheet = meta;
  const bg = document.createElement('div');
  bg.className = 'sheet-bg';
  bg.id = 'sheet';
  bg.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><div class="grabber"></div>${html}</div>`;
  bg.addEventListener('click', (e) => { if (e.target === bg) closeSheet(); });
  bg.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeSheet));
  document.body.appendChild(bg);
  document.body.style.overflow = 'hidden';
  return bg;
}
function closeSheet() {
  document.getElementById('sheet')?.remove();
  document.body.style.overflow = '';
  state.sheet = null;
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

const sheetHead = (title, sub) => `
  <div class="sheet-head"><div><h3>${title}</h3>${sub ? `<div class="sub">${sub}</div>` : ''}</div>
  <button class="x" data-close aria-label="Close">✕</button></div>`;

// ---------------- photo capture ----------------
function compressImage(file, max = 1400, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that photo.')); };
    img.src = url;
  });
}

function photoPicker(existing) {
  return `
    <div class="photo-pick ${existing ? 'has' : ''}" id="photoPick">
      ${existing ? `<img src="${esc(existing)}" alt="Car photo">` : ''}
      <div class="photo-actions">
        <label class="btn dark small">${icons.camera}${existing ? 'Retake' : 'Take photo'}
          <input type="file" accept="image/*" capture="environment" hidden data-photo></label>
        <label class="btn small" style="background:#fff">From library
          <input type="file" accept="image/*" hidden data-photo></label>
      </div>
    </div>`;
}
function wirePhotoPicker(root, onPhoto) {
  root.querySelectorAll('[data-photo]').forEach((input) => {
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return;
      try {
        const dataUrl = await compressImage(file);
        onPhoto(dataUrl);
        const pick = root.querySelector('#photoPick');
        pick.classList.add('has');
        let img = pick.querySelector('img');
        if (!img) { img = document.createElement('img'); img.alt = 'Car photo'; pick.prepend(img); }
        img.src = dataUrl;
        pick.querySelector('label').childNodes[1].textContent = 'Retake';
      } catch (e) { toast(e.message); }
    };
  });
}

// ---------------- park / edit form ----------------
function parkingFormFields(p = {}, spotOptions = '') {
  return `
    <label class="field"><span>Guest name *</span><input name="guest_name" required value="${esc(p.guest_name)}" autocomplete="off"></label>
    <div class="grid-2">
      <label class="field"><span>Room no.</span><input name="room_number" value="${esc(p.room_number)}" autocomplete="off"></label>
      <label class="field"><span>Licence plate *</span><input name="registration" required value="${esc(p.registration)}" autocomplete="off" style="text-transform:uppercase;font-weight:700;letter-spacing:.04em"></label>
    </div>
    <div class="grid-2">
      <label class="field"><span>Car brand / model</span><input name="car_brand" value="${esc(p.car_brand)}" list="brands" autocomplete="off"></label>
      <label class="field"><span>Departure date</span><input name="departure_date" type="date" value="${esc(p.departure_date)}"></label>
    </div>
    <div class="grid-2">
      <label class="field"><span>Who parked?</span><input name="parked_by" value="${esc(p.parked_by ?? state.user.name)}" list="parkers" autocomplete="off"></label>
      <label class="field"><span>Charged?</span><input name="charged" value="${esc(p.charged)}" list="charges" autocomplete="off" placeholder="e.g. Charged to room"></label>
    </div>
    ${spotOptions}
    <label class="field"><span>Notes</span><textarea name="notes" placeholder="Damage, keys, special requests…">${esc(p.notes)}</textarea></label>
    <datalist id="parkers"><option value="${esc(state.user.name)}"><option value="Guest"></datalist>
    <datalist id="charges"><option value="Charged to room"><option value="Complimentary"><option value="Not charged yet"><option value="Paid at desk"></datalist>
    <datalist id="brands">${['Audi', 'BMW', 'Mercedes-Benz', 'Porsche', 'Tesla', 'Volvo', 'Volkswagen', 'Toyota', 'Range Rover', 'Bentley', 'Ferrari', 'Lamborghini'].map((b) => `<option value="${b}">`).join('')}</datalist>`;
}

function openParkForm(spot) {
  let photo = null;
  const sheet = openSheet(`
    ${sheetHead(`Park in P${esc(spot.label)}`, `${GARAGES[spot.garage].name}${spot.info ? ' · ' + esc(spot.info) : ''}`)}
    <form class="stack" id="parkForm" novalidate>
      ${photoPicker(null)}
      ${parkingFormFields()}
      <div class="error" id="formErr"></div>
      <button class="btn primary block" type="submit">Park car</button>
    </form>`, { kind: 'park', spotId: spot.id });
  wirePhotoPicker(sheet, (d) => (photo = d));
  sheet.querySelector('#parkForm').onsubmit = async (e) => {
    e.preventDefault();
    const err = sheet.querySelector('#formErr');
    const body = Object.fromEntries(new FormData(e.target));
    if (!photo) return (err.textContent = 'Please take a photo of the car first.');
    if (!body.guest_name.trim() || !body.registration.trim()) return (err.textContent = 'Guest name and licence plate are required.');
    const btn = e.target.querySelector('[type=submit]');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      await api('/api/parkings', { method: 'POST', body: { ...body, spot_id: spot.id, photo } });
      closeSheet();
      toast(`Parked in ${spot.garage === 'VIP' ? 'VIP' : 'Regular'} P${spot.label}`);
      await refresh();
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
      btn.textContent = 'Park car';
    }
  };
}

async function openEditForm(p) {
  let photo = null;
  const freeSpots = state.spots.filter((s) => !s.parking || s.id === p.spot_id);
  const spotSelect = `<label class="field"><span>Spot</span><select name="spot_id">
    ${['VIP', 'REGULAR'].map((g) => `<optgroup label="${GARAGES[g].name}">${freeSpots.filter((s) => s.garage === g)
      .map((s) => `<option value="${s.id}" ${s.id === p.spot_id ? 'selected' : ''}>P${esc(s.label)}${s.id === p.spot_id ? ' (current)' : ''}</option>`).join('')}</optgroup>`).join('')}
    </select></label>`;
  const sheet = openSheet(`
    ${sheetHead('Edit details', `${GARAGES[p.garage].name} · P${esc(p.spot_label)}`)}
    <form class="stack" id="editForm" novalidate>
      ${photoPicker(p.photo ? '/photos/' + p.photo : null)}
      ${parkingFormFields(p, spotSelect)}
      <div class="error" id="formErr"></div>
      <button class="btn dark block" type="submit">Save changes</button>
      <button class="btn block" type="button" data-back>Cancel</button>
    </form>`, { kind: 'edit', parkingId: p.id });
  wirePhotoPicker(sheet, (d) => (photo = d));
  sheet.querySelector('[data-back]').onclick = () => openDetail(p.id);
  sheet.querySelector('#editForm').onsubmit = async (e) => {
    e.preventDefault();
    const err = sheet.querySelector('#formErr');
    const body = Object.fromEntries(new FormData(e.target));
    const btn = e.target.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      await api(`/api/parkings/${p.id}`, { method: 'PATCH', body: { ...body, spot_id: Number(body.spot_id), photo } });
      toast('Saved');
      await refresh();
      openDetail(p.id);
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
}

// ---------------- detail / checkout ----------------
async function openDetail(parkingId) {
  let p;
  try { ({ parking: p } = await api(`/api/parkings/${parkingId}`)); } catch (e) { return toast(e.message); }
  const active = !p.checked_out_at;
  const today = todayISO();
  const fact = (label, val, full) => `<div class="fact ${full ? 'full' : ''}"><small>${label}</small><div>${val || '—'}</div></div>`;
  const sheet = openSheet(`
    ${sheetHead(`${GARAGES[p.garage].name} · P${esc(p.spot_label)}`, active ? `Parked ${ago(p.parked_at)}` : `Checked out ${fmtDateTime(p.checked_out_at)}`)}
    ${p.photo ? `<img class="detail-photo" src="/photos/${esc(p.photo)}" alt="Photo of the car">` : ''}
    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:14px;gap:10px;flex-wrap:wrap">
      <div><div style="font-size:20px;font-weight:800">${esc(p.guest_name)}</div>
      <div style="color:var(--ink-2)">${p.room_number ? 'Room ' + esc(p.room_number) : 'No room number'}</div></div>
      <span class="plate-lg">${esc(p.registration)}</span>
    </div>
    ${active && p.departure_date && p.departure_date <= today ? `<div class="notice" style="margin-top:12px">${p.departure_date < today ? 'Departure date has passed' : 'Guest departs today'}</div>` : ''}
    <div class="facts">
      ${fact('Car', esc(p.car_brand))}
      ${fact('Departure', fmtDate(p.departure_date))}
      ${fact('Who parked', esc(p.parked_by))}
      ${fact('Charged?', esc(p.charged))}
      ${fact('Parked at', fmtDateTime(p.parked_at))}
      ${fact('Logged by', esc(p.created_by_name))}
      ${!active ? fact('Checked out', fmtDateTime(p.checked_out_at)) + fact('Checked out by', esc(p.checked_out_by_name)) : ''}
      ${p.notes ? fact('Notes', esc(p.notes).replace(/\n/g, '<br>'), true) : ''}
      ${p.updated_at ? fact('Last edited', `${fmtDateTime(p.updated_at)} by ${esc(p.updated_by_name)}`, true) : ''}
    </div>
    ${active ? `
      <div class="stack">
        <button class="btn primary block" id="checkoutBtn">Check out – car returned to guest</button>
        <button class="btn block" id="editBtn">Edit details / move spot</button>
      </div>` : ''}`, { kind: 'detail', parkingId: p.id });

  if (!active) return;
  sheet.querySelector('#editBtn').onclick = () => openEditForm(p);
  const btn = sheet.querySelector('#checkoutBtn');
  let armed = false;
  btn.onclick = async () => {
    // Two taps to avoid accidental check-outs.
    if (!armed) {
      armed = true;
      btn.classList.replace('primary', 'dark');
      btn.textContent = `Tap again to confirm check-out of ${p.registration}`;
      setTimeout(() => {
        if (!btn.isConnected || btn.disabled) return;
        armed = false;
        btn.classList.replace('dark', 'primary');
        btn.textContent = 'Check out – car returned to guest';
      }, 4000);
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Checking out…';
    try {
      await api(`/api/parkings/${p.id}/checkout`, { method: 'POST', body: {} });
      closeSheet();
      toast(`${p.registration} checked out – moved to History`);
      await refresh();
    } catch (ex) {
      toast(ex.message);
      closeSheet();
      refresh();
    }
  };
}

// ---------------- history ----------------
function renderHistory(view) {
  const h = state.history;
  view.innerHTML = `
    <div class="card">
      <div class="filters">
        <label class="field full"><span>Search</span><input id="hq" type="search" placeholder="Name, plate, room, car…" value="${esc(h.q)}"></label>
        <label class="field"><span>From</span><input id="hfrom" type="date" value="${esc(h.from)}"></label>
        <label class="field"><span>To</span><input id="hto" type="date" value="${esc(h.to)}"></label>
        <label class="field"><span>Garage</span><select id="hgarage">
          <option value="">Both</option><option value="VIP" ${h.garage === 'VIP' ? 'selected' : ''}>VIP</option>
          <option value="REGULAR" ${h.garage === 'REGULAR' ? 'selected' : ''}>Regular</option></select></label>
        <label class="field"><span>Status</span><select id="hstatus">
          <option value="out" ${h.status === 'out' ? 'selected' : ''}>Checked out</option>
          <option value="parked" ${h.status === 'parked' ? 'selected' : ''}>Still parked</option>
          <option value="all" ${h.status === 'all' ? 'selected' : ''}>All</option></select></label>
      </div>
      <div class="chips">
        ${[['today', 'Today'], ['yesterday', 'Yesterday'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['clear', 'Clear filters']]
          .map(([k, l]) => `<button class="chip" data-range="${k}">${l}</button>`).join('')}
      </div>
    </div>
    <div class="result-meta"><span id="hcount">Loading…</span>
      <a class="btn small" id="hcsv" href="#" download>Export CSV</a></div>
    <div id="hresults"></div>`;

  let t;
  const onChange = () => {
    h.q = view.querySelector('#hq').value;
    h.from = view.querySelector('#hfrom').value;
    h.to = view.querySelector('#hto').value;
    h.garage = view.querySelector('#hgarage').value;
    h.status = view.querySelector('#hstatus').value;
    h.page = 1;
    clearTimeout(t);
    t = setTimeout(loadHistory, 250);
  };
  view.querySelectorAll('input, select').forEach((el) => el.addEventListener('input', onChange));
  view.querySelectorAll('[data-range]').forEach((b) => (b.onclick = () => {
    const d = new Date();
    const iso = (x) => new Date(x - x.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
    const r = b.dataset.range;
    if (r === 'clear') { h.q = ''; h.from = ''; h.to = ''; h.garage = ''; h.status = 'out'; }
    else if (r === 'today') { h.from = h.to = iso(d); }
    else if (r === 'yesterday') { d.setDate(d.getDate() - 1); h.from = h.to = iso(d); }
    else { h.to = iso(d); d.setDate(d.getDate() - Number(r) + 1); h.from = iso(d); }
    h.page = 1;
    renderHistory(view);
    loadHistory();
  }));
  renderHistoryRows();
}

function historyParams() {
  const h = state.history;
  const p = new URLSearchParams();
  if (h.q) p.set('q', h.q);
  // Convert local calendar days to exact instants so the server compares correctly.
  if (h.from) p.set('from', new Date(h.from + 'T00:00:00').toISOString());
  if (h.to) p.set('to', new Date(h.to + 'T23:59:59.999').toISOString());
  if (h.garage) p.set('garage', h.garage);
  p.set('status', h.status);
  return p;
}

async function loadHistory() {
  const p = historyParams();
  p.set('page', state.history.page);
  try {
    const data = await api('/api/history?' + p);
    Object.assign(state.history, { rows: data.rows, total: data.total, pageSize: data.pageSize });
    renderHistoryRows();
  } catch (e) { toast(e.message); }
}

function renderHistoryRows() {
  const box = document.getElementById('hresults');
  if (!box) return;
  const h = state.history;
  const csv = document.getElementById('hcsv');
  if (csv) csv.href = '/api/history.csv?' + historyParams();
  document.getElementById('hcount').textContent = `${h.total} ${h.total === 1 ? 'record' : 'records'}`;
  if (!h.rows.length) { box.innerHTML = '<div class="card empty-state">No records match these filters.</div>'; return; }
  const pages = Math.ceil(h.total / h.pageSize);
  box.innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr><th></th><th>Guest</th><th>Plate</th><th>Room</th><th>Spot</th><th>Car</th><th>Parked</th><th>Checked out</th><th>By</th></tr></thead>
      <tbody>${h.rows.map((r) => `
        <tr data-id="${r.id}">
          <td>${r.photo ? `<img class="thumb" src="/photos/${esc(r.photo)}" alt="">` : ''}</td>
          <td><b>${esc(r.guest_name)}</b></td>
          <td>${esc(r.registration)}</td>
          <td>${esc(r.room_number) || '—'}</td>
          <td><span class="pill ${r.garage === 'VIP' ? 'vip' : 'reg'}">${r.garage === 'VIP' ? 'VIP' : 'REG'}</span> P${esc(r.spot_label)}</td>
          <td>${esc(r.car_brand) || '—'}</td>
          <td>${fmtDateTime(r.parked_at)}</td>
          <td>${r.checked_out_at ? fmtDateTime(r.checked_out_at) : '<span class="pill parked">Parked</span>'}</td>
          <td>${esc(r.checked_out_by_name || r.created_by_name)}</td>
        </tr>`).join('')}</tbody>
    </table></div>
    ${pages > 1 ? `<div class="pager">
      <button class="btn small" data-page="${h.page - 1}" ${h.page <= 1 ? 'disabled' : ''}>‹ Prev</button>
      <span>Page ${h.page} of ${pages}</span>
      <button class="btn small" data-page="${h.page + 1}" ${h.page >= pages ? 'disabled' : ''}>Next ›</button></div>` : ''}`;
  box.querySelectorAll('tr[data-id]').forEach((tr) => (tr.onclick = () => openDetail(Number(tr.dataset.id))));
  box.querySelectorAll('[data-page]').forEach((b) => (b.onclick = () => { h.page = Number(b.dataset.page); loadHistory(); }));
}

// ---------------- menu, team approvals, spot management ----------------
function openMenu() {
  const sheet = openSheet(`
    ${sheetHead(esc(state.user.name), `${esc(state.user.email)} · ${esc(state.user.role)}`)}
    <div class="menu-list">
      ${isStaffLead() ? `<button class="menu-item" id="mTeam">Team & approvals ${state.pending ? `<span class="badge-dot" style="position:static">${state.pending}</span>` : '<span>›</span>'}</button>` : ''}
      ${isManager() ? '<button class="menu-item" id="mSpots">Manage parking spots <span>›</span></button>' : ''}
      <button class="menu-item" id="mOut" style="color:var(--danger)">Sign out <span>›</span></button>
    </div>`, { kind: 'menu' });
  sheet.querySelector('#mTeam')?.addEventListener('click', openTeam);
  sheet.querySelector('#mSpots')?.addEventListener('click', openSpotsAdmin);
  sheet.querySelector('#mOut').onclick = async () => {
    await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    closeSheet();
    state.user = null;
    renderAuth('login');
  };
}

async function openTeam() {
  let users;
  try { ({ users } = await api('/api/users')); } catch (e) { return toast(e.message); }
  const pending = users.filter((u) => u.status === 'pending');
  const others = users.filter((u) => u.status !== 'pending');
  const row = (u) => {
    const self = u.id === state.user.id;
    const canEdit = !self && (isManager() || u.role === 'staff');
    return `<div class="user-row">
      <div class="who"><b>${esc(u.name)}</b>${self ? ' (you)' : ''}<small>${esc(u.email)}</small>
        <small>${u.status === 'pending' ? 'Requested ' + fmtDateTime(u.created_at) : esc(u.status) + (u.reviewed_by ? ' by ' + esc(u.reviewed_by) : '')}</small></div>
      ${u.status === 'pending' ? `
        <button class="btn primary small" data-act="approved" data-id="${u.id}">Approve</button>
        <button class="btn danger small" data-act="rejected" data-id="${u.id}">Reject</button>` : canEdit ? `
        ${isManager() ? `<select data-role="${u.id}">${['staff', 'supervisor', 'manager'].map((r) => `<option ${u.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select>` : `<span class="pill reg">${esc(u.role)}</span>`}
        ${u.status === 'approved'
          ? `<button class="btn danger small" data-act="disabled" data-id="${u.id}">Disable</button>`
          : `<button class="btn small" data-act="approved" data-id="${u.id}">Re-activate</button>`}` : `<span class="pill reg">${esc(u.role)}</span>`}
    </div>`;
  };
  const sheet = openSheet(`
    ${sheetHead('Team & approvals', 'Approve new staff before they can sign in')}
    <div class="section-title">Waiting for approval (${pending.length})</div>
    ${pending.length ? pending.map(row).join('') : '<p style="color:var(--ink-2);margin:6px 0">No pending requests.</p>'}
    <div class="section-title">Team</div>
    ${others.map(row).join('')}`, { kind: 'team' });
  const update = async (id, body, msg) => {
    try { await api(`/api/users/${id}`, { method: 'PATCH', body }); toast(msg); await refreshMe(); openTeam(); } catch (e) { toast(e.message); }
  };
  sheet.querySelectorAll('[data-act]').forEach((b) => (b.onclick = () =>
    update(b.dataset.id, { status: b.dataset.act }, { approved: 'Approved', rejected: 'Request rejected', disabled: 'Account disabled' }[b.dataset.act])));
  sheet.querySelectorAll('[data-role]').forEach((s) => (s.onchange = () => update(s.dataset.role, { role: s.value }, 'Role updated')));
}

function openSpotsAdmin() {
  const section = (g) => `
    <div class="section-title">${GARAGES[g].name}</div>
    ${state.spots.filter((s) => s.garage === g).map((s) => `
      <div class="spot-row">
        <input value="${esc(s.label)}" data-label="${s.id}" aria-label="Spot number">
        <input value="${esc(s.info)}" data-info="${s.id}" placeholder="Spot info (e.g. Narrow lot)" aria-label="Spot info">
        <button class="btn danger small" data-del="${s.id}" ${s.parking ? 'disabled title="Occupied"' : ''} aria-label="Remove spot">✕</button>
      </div>`).join('')}
    <form class="spot-row" data-add="${g}">
      <input name="label" placeholder="No." required>
      <input name="info" placeholder="Spot info (optional)">
      <button class="btn dark small" type="submit">Add</button>
    </form>`;
  const sheet = openSheet(`
    ${sheetHead('Manage parking spots', 'Changes save automatically')}
    ${section('VIP')}${section('REGULAR')}`, { kind: 'spots' });
  const save = async (id, body) => {
    try { await api(`/api/spots/${id}`, { method: 'PATCH', body }); toast('Saved'); await refresh(); } catch (e) { toast(e.message); }
  };
  sheet.querySelectorAll('[data-label]').forEach((i) => (i.onchange = () => save(i.dataset.label, { label: i.value })));
  sheet.querySelectorAll('[data-info]').forEach((i) => (i.onchange = () => save(i.dataset.info, { info: i.value })));
  sheet.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!confirm('Remove this spot?')) return;
    try { await api(`/api/spots/${b.dataset.del}`, { method: 'DELETE' }); await refresh(); openSpotsAdmin(); } catch (e) { toast(e.message); }
  }));
  sheet.querySelectorAll('[data-add]').forEach((f) => (f.onsubmit = async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(f));
    try { await api('/api/spots', { method: 'POST', body: { ...body, garage: f.dataset.add } }); await refresh(); openSpotsAdmin(); } catch (ex) { toast(ex.message); }
  }));
}

// ---------------- realtime sync ----------------
async function refresh() {
  try {
    await loadSpots();
  } catch { return; }
  updateTabCounts();
  if (state.tab === 'HISTORY') loadHistory();
  else renderView();
}

async function refreshMe() {
  try {
    const me = await api('/api/me');
    state.user = me.user;
    state.pending = me.pendingApprovals;
    const btn = document.getElementById('menuBtn');
    if (btn) btn.innerHTML = icons.menu + (state.pending ? `<span class="badge-dot">${state.pending}</span>` : '');
  } catch {}
}

function connectEvents() {
  closeEvents();
  events = new EventSource('/api/events');
  events.onopen = () => {
    state.live = true;
    updateTabCounts();
    refresh(); // catch up on anything missed while disconnected
  };
  events.onerror = () => {
    state.live = false;
    updateTabCounts();
    if (events.readyState === EventSource.CLOSED) setTimeout(() => state.user && connectEvents(), 5000);
  };
  events.addEventListener('change', async (e) => {
    let msg = {};
    try { msg = JSON.parse(e.data); } catch {}
    if (msg.type === 'users') return refreshMe();
    const sheet = state.sheet;
    await refresh();
    const mine = msg.by === state.user?.name;
    if (msg.by && !mine) {
      const where = `${msg.garage === 'VIP' ? 'VIP' : 'Regular'} P${msg.label}`;
      toast({ parked: `${msg.by} parked a car in ${where}`, checkout: `${msg.by} checked out ${where}`, updated: `${msg.by} updated ${where}` }[msg.type] || 'Updated');
      const spot = state.spots.find((s) => s.garage === msg.garage && s.label === msg.label);
      document.querySelector(`[data-spot="${spot?.id}"]`)?.classList.add('flash');
    }
    // If someone else checked out the car I'm looking at, don't leave a stale "Check out" button.
    if (!mine && sheet?.kind === 'detail' && document.getElementById('sheet') && msg.type !== 'parked') {
      openDetail(sheet.parkingId);
    }
  });
}
function closeEvents() {
  if (events) { events.close(); events = null; }
  state.live = false;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.user) {
    if (!events || events.readyState === EventSource.CLOSED) connectEvents();
    else refresh();
  }
});
// Safety net in case a proxy silently drops the live connection.
setInterval(() => { if (state.user && document.visibilityState === 'visible' && !state.sheet) refresh(); }, 60e3);

// ---------------- boot ----------------
async function boot() {
  try {
    const me = await api('/api/me');
    state.user = me.user;
    state.pending = me.pendingApprovals;
  } catch {
    return renderAuth('login');
  }
  if (!['VIP', 'REGULAR', 'HISTORY'].includes(state.tab)) state.tab = 'VIP';
  await loadSpots().catch(() => {});
  renderShell();
  if (state.tab === 'HISTORY') loadHistory();
  connectEvents();
}

boot();
