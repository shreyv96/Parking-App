// Valet Parking — front end. Bundled with esbuild into public/app.js (npm run build).
import { initializeApp } from 'firebase/app';
import {
  getAuth, connectAuthEmulator, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signOut, sendPasswordResetEmail, updateProfile,
} from 'firebase/auth';
import {
  initializeFirestore, connectFirestoreEmulator, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, getDocFromCache, setDoc, updateDoc, collection, query, where, orderBy, limit,
  onSnapshot, runTransaction, writeBatch, serverTimestamp, Timestamp, getDocs, deleteDoc,
} from 'firebase/firestore';
import { compressPhoto, formatBytes } from './photo.js';
import { SEED_SPOTS } from './seed.js';

// ---------------- Firebase setup ----------------
let config = window.FIREBASE_CONFIG || {};
const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);
const useEmulators = isLocal && (!config.projectId || config.projectId.startsWith('demo-'));
if (useEmulators) config = { apiKey: 'demo-key', authDomain: 'localhost', projectId: 'demo-valet', appId: 'demo' };

const $app = document.getElementById('app');
const configured = !!(config.apiKey && config.projectId);
let auth, db;
if (configured) {
  const fbApp = initializeApp(config);
  auth = getAuth(fbApp);
  db = initializeFirestore(fbApp, {
    // Keeps a copy on the phone: faster loading, fewer reads, and photos are only downloaded once.
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  });
  if (useEmulators) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }
}

// ---------------- state ----------------
const GARAGES = {
  VIP: { name: 'VIP Garage', sub: 'Max height 2.2 m' },
  REGULAR: { name: 'Regular Garage', sub: 'Max height 2.0 m' },
};
const DAY = 864e5;
const state = {
  uid: null,
  user: null,
  pending: 0,
  tab: safeGet('tab') || 'VIP',
  spots: [],
  parked: [],
  live: true,
  sheet: null,
  history: { q: '', from: isoDay(new Date(Date.now() - 29 * DAY)), to: isoDay(new Date()), garage: '', status: 'out', rows: [], shown: 50, loading: false, capped: false },
};
const unsubs = { user: null, data: [], history: null };

// ---------------- utils ----------------
function safeGet(k) { try { return localStorage.getItem('valet.' + k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem('valet.' + k, v); } catch {} }
function isoDay(d) { return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); }
const todayISO = () => isoDay(new Date());
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toDate = (v) => (v && typeof v.toDate === 'function' ? v.toDate() : v ? new Date(v) : null);
const normPlate = (s) => String(s || '').toUpperCase().replace(/[\s-]/g, '');
const clip = (v, max) => String(v ?? '').trim().slice(0, max);

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}

function fmtDateTime(v) {
  const d = toDate(v);
  if (!d) return '—';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
function fmtDate(ymd) {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}
function ago(v) {
  const d = toDate(v);
  if (!d) return 'just now';
  const mins = Math.round((Date.now() - d) / 6e4);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
const isLead = () => state.user && ['supervisor', 'manager'].includes(state.user.role);
const isManager = () => state.user && state.user.role === 'manager';
const where_ = (p) => `${p.garage === 'VIP' ? 'VIP' : 'Regular'} P${p.spotLabel}`;

function friendlyError(e) {
  const code = e?.code || '';
  const map = {
    'auth/invalid-credential': 'Wrong email or password.',
    'auth/wrong-password': 'Wrong email or password.',
    'auth/user-not-found': 'Wrong email or password.',
    'auth/invalid-email': 'Please enter a valid email address.',
    'auth/email-already-in-use': 'An account with this email already exists. Try signing in.',
    'auth/weak-password': 'Password must be at least 8 characters.',
    'auth/too-many-requests': 'Too many attempts. Please wait a few minutes and try again.',
    'auth/network-request-failed': 'No internet connection.',
    'permission-denied': "You don't have permission to do that.",
    unavailable: 'No connection to the server. Check your internet and try again.',
  };
  return map[code] || e?.message || 'Something went wrong. Please try again.';
}

const icons = {
  menu: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>',
  camera: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>',
};

// ---------------- photos (compressed, stored in Firestore, cached on the phone) ----------------
const imageCache = new Map();
async function loadImage(kind, id) {
  const key = kind + '/' + id;
  if (imageCache.has(key)) return imageCache.get(key);
  const p = (async () => {
    const ref = doc(db, kind, id);
    let snap;
    try { snap = await getDocFromCache(ref); } catch { snap = await getDoc(ref); }
    return snap.exists() ? snap.data().data : null;
  })();
  imageCache.set(key, p);
  p.catch(() => imageCache.delete(key));
  return p;
}
// Fill <img data-img="thumbs/ID"> placeholders after rendering.
function hydrateImages(root = document) {
  root.querySelectorAll('img[data-img]').forEach(async (img) => {
    const [kind, id] = img.dataset.img.split('/');
    img.removeAttribute('data-img');
    try {
      let src = await loadImage(kind, id);
      if (!src && kind === 'photos') {
        src = await loadImage('thumbs', id); // full photo was cleaned up – fall back to thumbnail
        if (src) img.insertAdjacentHTML('afterend', '<div class="notice info" style="margin-top:6px">Full-size photo was archived; showing the small version.</div>');
      }
      if (src) { img.src = src; img.classList.add('loaded'); }
    } catch {}
  });
}

// ---------------- auth screens ----------------
function renderNotConfigured() {
  $app.innerHTML = `<div class="auth"><div class="card stack">
    <div class="brand"><img src="/icon.svg" alt=""><div><h1>Valet Parking</h1><p>Setup needed</p></div></div>
    <div class="notice info">Firebase isn't connected yet. Add your project's settings to <b>firebase-config.js</b> (see README) and deploy again.</div>
  </div></div>`;
}

function renderAuth(mode = 'login', message = '') {
  $app.innerHTML = `
  <div class="auth">
    <form class="card stack" id="authForm" novalidate>
      <div class="brand">
        <img src="/icon.svg" alt="">
        <div><h1>Valet Parking</h1><p>Team access only</p></div>
      </div>
      ${message ? `<div class="notice info">${esc(message)}</div>` : ''}
      ${mode === 'register' ? '<label class="field"><span>Full name</span><input name="name" autocomplete="name" required></label>' : ''}
      <label class="field"><span>Work email</span><input name="email" type="email" autocomplete="email" required></label>
      ${mode !== 'reset' ? `<label class="field"><span>Password</span><input name="password" type="password" autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}" minlength="8" required></label>` : ''}
      <div class="error" id="authErr"></div>
      <button class="btn dark block" type="submit">${{ register: 'Request access', login: 'Sign in', reset: 'Send reset link' }[mode]}</button>
      <p style="text-align:center;margin:4px 0 0;color:var(--ink-2);font-size:14px">
        ${mode === 'login'
          ? 'New to the team? <button type="button" class="link" data-mode="register">Create an account</button><br><button type="button" class="link" data-mode="reset" style="margin-top:8px;font-weight:500">Forgot password?</button>'
          : 'Already approved? <button type="button" class="link" data-mode="login">Sign in</button>'}
      </p>
      ${mode === 'register' ? '<p style="margin:0;color:var(--ink-3);font-size:13px;text-align:center">A supervisor or manager must approve your account before you can use the app.</p>' : ''}
    </form>
  </div>`;
  $app.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => renderAuth(b.dataset.mode)));
  $app.querySelector('#authForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const err = $app.querySelector('#authErr');
    const btn = e.target.querySelector('button[type=submit]');
    err.textContent = '';
    const email = clip(f.email, 120).toLowerCase();
    if (mode === 'register' && !clip(f.name, 80)) return (err.textContent = 'Please enter your name.');
    if (mode !== 'reset' && (f.password || '').length < 8) return (err.textContent = 'Password must be at least 8 characters.');
    btn.disabled = true;
    try {
      if (mode === 'register') {
        const name = clip(f.name, 80);
        registration = (async () => {
          const cred = await createUserWithEmailAndPassword(auth, email, f.password);
          await updateProfile(cred.user, { displayName: name });
          await ensureUserDoc(cred.user, name);
        })();
        try { await registration; } finally { registration = null; }
      } else if (mode === 'reset') {
        await sendPasswordResetEmail(auth, email);
        renderAuth('login', 'If that email has an account, a password reset link is on its way.');
      } else {
        await signInWithEmailAndPassword(auth, email, f.password);
      }
    } catch (ex) {
      err.textContent = friendlyError(ex);
      btn.disabled = false;
    }
  };
}

// While the sign-up form is creating the account + profile, the auth listener waits for it.
let registration = null;

// Create the team-member profile. The very first person becomes the manager; everyone else waits for approval.
async function ensureUserDoc(fbUser, name) {
  const ref = doc(db, 'users', fbUser.uid);
  const existing = await getDoc(ref);
  if (existing.exists()) return existing.data();
  const base = { name: name || fbUser.displayName || fbUser.email.split('@')[0], email: fbUser.email, createdAt: serverTimestamp() };
  const boot = await getDoc(doc(db, 'meta', 'bootstrap'));
  if (!boot.exists()) {
    try {
      const batch = writeBatch(db);
      batch.set(ref, { ...base, role: 'manager', status: 'approved' });
      batch.set(doc(db, 'meta', 'bootstrap'), { uid: fbUser.uid, at: serverTimestamp() });
      await batch.commit();
      return;
    } catch { /* someone else got there first – fall through to a normal request */ }
  }
  await setDoc(ref, { ...base, role: 'staff', status: 'pending' });
}

function renderWaiting(user) {
  const msg = {
    pending: `Thanks, ${esc(user.name)}! Your request has been sent. A supervisor or manager needs to approve it – this page will open automatically once they do.`,
    rejected: 'Your request for access was declined. Please speak to a manager.',
    disabled: 'Your account has been disabled. Please speak to a manager.',
  }[user.status] || 'Your account is not active.';
  $app.innerHTML = `<div class="auth"><div class="card stack">
    <div class="brand"><img src="/icon.svg" alt=""><div><h1>Valet Parking</h1><p>${esc(user.email)}</p></div></div>
    <div class="notice ${user.status === 'pending' ? 'info' : ''}">${msg}</div>
    <button class="btn block" id="outBtn">Sign out</button>
  </div></div>`;
  $app.querySelector('#outBtn').onclick = () => signOut(auth);
}

// ---------------- session lifecycle ----------------
function stopData() {
  unsubs.data.forEach((u) => u());
  unsubs.data = [];
  unsubs.history?.();
  unsubs.history = null;
}

function startAuth() {
  onAuthStateChanged(auth, async (fbUser) => {
    unsubs.user?.();
    unsubs.user = null;
    stopData();
    closeSheet();
    state.user = null;
    state.uid = fbUser?.uid || null;
    if (!fbUser) return renderAuth('login');
    $app.innerHTML = '<div class="auth"><div class="card empty-state">Loading…</div></div>';
    if (registration) await registration.catch(() => {});
    try { await ensureUserDoc(fbUser); } catch (e) { return renderAuth('login', friendlyError(e)); }
    watchMe(fbUser);
  });
}

function watchMe(fbUser) {
  let wasApproved = false;
  unsubs.user = onSnapshot(doc(db, 'users', fbUser.uid), (snap) => {
    if (!snap.exists()) return;
    const u = { id: snap.id, ...snap.data() };
    const approved = u.status === 'approved';
    state.user = u;
    if (!approved) {
      if (wasApproved) { stopData(); closeSheet(); }
      wasApproved = false;
      return renderWaiting(u);
    }
    if (!wasApproved) { wasApproved = true; startData(); }
    else updateMenuBadge();
  }, (e) => renderAuth('login', friendlyError(e)));
}

// ---------------- realtime data ----------------
function startData() {
  stopData();
  state.spots = [];
  state.parked = [];
  let gotSpots = false, gotParked = false;
  renderShell();
  if (isManager()) seedSpotsIfNeeded();

  unsubs.data.push(onSnapshot(query(collection(db, 'spots'), where('active', '==', true)), (snap) => {
    state.spots = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.sortOrder - b.sortOrder) || a.label.localeCompare(b.label, undefined, { numeric: true }));
    gotSpots = true;
    if (gotParked) redraw();
  }, onListenError));

  let first = true;
  unsubs.data.push(onSnapshot(query(collection(db, 'parkings'), where('status', '==', 'parked')), { includeMetadataChanges: true }, (snap) => {
    state.parked = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
    setLive(!snap.metadata.fromCache);
    if (!first && !snap.metadata.hasPendingWrites) announce(snap.docChanges());
    first = false;
    gotParked = true;
    if (gotSpots) redraw();
  }, onListenError));

  if (isLead()) {
    unsubs.data.push(onSnapshot(query(collection(db, 'users'), where('status', '==', 'pending')), (snap) => {
      state.pending = snap.size;
      updateMenuBadge();
    }, () => {}));
  }
  if (state.tab === 'HISTORY') watchHistory();
}

function onListenError(e) {
  if (e.code === 'permission-denied') return; // account disabled mid-session – watchMe handles it
  toast(friendlyError(e));
}

// Pop-up when a teammate parks, edits or checks out a car.
function announce(changes) {
  for (const c of changes) {
    const p = c.doc.data();
    if (c.type === 'added' && p.createdByUid !== state.uid) {
      toast(`${p.createdByName} parked a car in ${where_(p)}`);
      flashSpot(p.spotId);
    } else if (c.type === 'modified' && p.updatedByUid && p.updatedByUid !== state.uid) {
      toast(`${p.updatedByName} updated ${where_(p)}`);
      flashSpot(p.spotId);
    } else if (c.type === 'removed') {
      // The car left the "parked" list – look up who checked it out.
      getDoc(doc(db, 'parkings', c.doc.id)).then((s) => {
        const d = s.data();
        if (d?.status === 'out' && d.checkedOutByUid !== state.uid) toast(`${d.checkedOutByName} checked out ${where_(d)}`);
      }).catch(() => {});
    }
    // If I'm looking at a car someone else just changed, refresh it so I don't act on stale info.
    if (state.sheet?.parkingId === c.doc.id && state.sheet.kind === 'detail' && c.type !== 'added') {
      openDetail(c.doc.id);
    }
  }
}
function flashSpot(spotId) {
  setTimeout(() => document.querySelector(`[data-spot="${spotId}"]`)?.classList.add('flash'), 50);
}

function setLive(on) {
  state.live = on;
  const live = document.getElementById('live');
  if (live) {
    live.className = 'live' + (on ? ' on' : '');
    live.innerHTML = `<i></i>${on ? 'Live' : 'Offline'}`;
  }
}

function spotsWithCars() {
  const bySpot = new Map(state.parked.map((p) => [p.spotId, p]));
  return state.spots.map((s) => ({ ...s, parking: bySpot.get(s.id) || null }));
}

async function seedSpotsIfNeeded() {
  try {
    const ref = doc(db, 'meta', 'spotsSeeded');
    if ((await getDoc(ref)).exists()) return;
    const batch = writeBatch(db);
    for (const [garage, list] of Object.entries(SEED_SPOTS)) {
      list.forEach(([label, info = ''], i) => {
        batch.set(doc(collection(db, 'spots')), { garage, label, info, sortOrder: (i + 1) * 10, active: true, currentParkingId: null });
      });
    }
    batch.set(ref, { at: serverTimestamp() });
    await batch.commit();
  } catch (e) { console.warn('Seeding spots failed', e); }
}

// ---------------- main shell ----------------
function renderShell() {
  $app.innerHTML = `
  <div class="wrap">
    <header class="topbar">
      <div class="topbar-row">
        <span class="live on" id="live"><i></i>Live</span>
        <div class="title">Valet Parking</div>
        <button class="round-btn" id="menuBtn" aria-label="Menu">${icons.menu}</button>
      </div>
      <nav class="tabs" role="tablist">
        ${[['VIP', 'VIP'], ['REGULAR', 'Regular'], ['HISTORY', 'History']].map(([k, l]) => `
          <button class="tab" role="tab" data-tab="${k}" aria-selected="${state.tab === k}">${l}${k !== 'HISTORY' ? '<span class="count"></span>' : ''}</button>`).join('')}
      </nav>
    </header>
    <main id="view"><div class="card empty-state">Loading…</div></main>
  </div>`;
  $app.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));
  $app.querySelector('#menuBtn').onclick = openMenu;
  updateMenuBadge();
}

function updateMenuBadge() {
  const btn = document.getElementById('menuBtn');
  if (btn) btn.innerHTML = icons.menu + (isLead() && state.pending ? `<span class="badge-dot">${state.pending}</span>` : '');
}

function switchTab(tab) {
  state.tab = tab;
  safeSet('tab', tab);
  $app.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === tab));
  if (tab === 'HISTORY') { renderHistory(); watchHistory(); }
  else { unsubs.history?.(); unsubs.history = null; renderGarage(); }
}

function redraw() {
  const spots = spotsWithCars();
  $app.querySelectorAll('[data-tab]').forEach((b) => {
    const c = b.querySelector('.count');
    if (!c) return;
    const s = spots.filter((x) => x.garage === b.dataset.tab);
    c.textContent = `${s.filter((x) => x.parking).length}/${s.length}`;
  });
  if (state.tab === 'HISTORY') { if (state.history.status !== 'out') renderHistoryRows(); }
  else renderGarage();
}

// ---------------- garage grid ----------------
function renderGarage() {
  const view = document.getElementById('view');
  if (!view) return;
  const garage = state.tab;
  const spots = spotsWithCars().filter((s) => s.garage === garage);
  const taken = spots.filter((s) => s.parking).length;
  const today = todayISO();
  view.innerHTML = `
    <div class="garage-head">
      <div><h2>${GARAGES[garage].name}</h2><div class="sub">${GARAGES[garage].sub}</div></div>
      <div class="meter"><b>${spots.length - taken}</b> free of ${spots.length}
        <div class="bar"><span style="width:${spots.length ? (taken / spots.length) * 100 : 0}%"></span></div></div>
    </div>
    ${spots.length === 0 ? `<div class="card empty-state">No spots set up for this garage yet.${isManager() ? ' Use the menu → Manage parking spots to add them.' : ''}</div>` : `
    <div class="lot">
      ${spots.map((s) => {
        const p = s.parking;
        if (!p) {
          return `<button class="spot empty" data-spot="${s.id}" aria-label="Spot ${esc(s.label)}, available">
            <span class="tag">P${esc(s.label)}</span>
            <span class="center"><span class="avail">Available</span>${s.info ? `<span class="info">${esc(s.info)}</span>` : ''}</span>
          </button>`;
        }
        const due = p.departureDate && p.departureDate <= today;
        return `<button class="spot taken" data-spot="${s.id}" aria-label="Spot ${esc(s.label)}, ${esc(p.registration)}, ${esc(p.guestName)}">
          ${p.photoId ? `<img data-img="thumbs/${esc(p.photoId)}" alt="">` : ''}
          <span class="tag">P${esc(s.label)}</span>
          ${due ? `<span class="flag">${p.departureDate < today ? 'Overdue' : 'Leaves today'}</span>` : ''}
          <span class="shade">
            <span class="plate">${esc(p.registration)}</span>
            <div class="guest">${esc(p.guestName)}${p.roomNumber ? ` · ${esc(p.roomNumber)}` : ''}</div>
          </span>
        </button>`;
      }).join('')}
    </div>
    <div class="legend">
      <span><i style="background:repeating-linear-gradient(135deg,var(--hatch-a) 0 3px,var(--hatch-b) 3px 6px);border:1px dashed #cdd2d8"></i>Available – tap to park</span>
      <span><i style="background:#2a2d31"></i>Occupied – tap to check out</span>
    </div>`}`;
  view.querySelectorAll('[data-spot]').forEach((b) => (b.onclick = () => openSpot(b.dataset.spot)));
  hydrateImages(view);
}

function openSpot(spotId) {
  const spot = spotsWithCars().find((s) => s.id === spotId);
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

// ---------------- photo picker ----------------
function photoPicker(existingImgAttr) {
  return `
    <div class="photo-pick ${existingImgAttr ? 'has' : ''}" id="photoPick">
      ${existingImgAttr ? `<img ${existingImgAttr} alt="Car photo">` : ''}
      <div class="photo-actions">
        <label class="btn dark small">${icons.camera}<span>${existingImgAttr ? 'Retake' : 'Take photo'}</span>
          <input type="file" accept="image/*" capture="environment" hidden data-photo></label>
        <label class="btn small" style="background:#fff">From library
          <input type="file" accept="image/*" hidden data-photo></label>
      </div>
    </div>
    <div class="photo-meta" id="photoMeta"></div>`;
}
function wirePhotoPicker(root, onPhoto) {
  const meta = root.querySelector('#photoMeta');
  root.querySelectorAll('[data-photo]').forEach((input) => {
    input.onchange = async () => {
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      meta.textContent = 'Compressing photo…';
      onPhoto(null, true);
      try {
        const photo = await compressPhoto(file);
        onPhoto(photo, false);
        const pick = root.querySelector('#photoPick');
        pick.classList.add('has');
        let img = pick.querySelector('img');
        if (!img) { img = document.createElement('img'); img.alt = 'Car photo'; pick.prepend(img); }
        img.src = photo.full;
        pick.querySelector('label span').textContent = 'Retake';
        meta.textContent = `Compressed ${formatBytes(photo.originalBytes)} → ${formatBytes(photo.fullBytes + photo.thumbBytes)}`;
      } catch (e) {
        onPhoto(null, false);
        meta.textContent = '';
        toast(e.message);
      }
    };
  });
}

// Upload compressed photo + thumbnail; returns the photo id.
async function uploadPhoto(photo, parkingId) {
  const id = doc(collection(db, 'photos')).id;
  const batch = writeBatch(db);
  const common = { parkingId, createdByUid: state.uid, createdAt: serverTimestamp() };
  batch.set(doc(db, 'photos', id), { ...common, data: photo.full });
  batch.set(doc(db, 'thumbs', id), { ...common, data: photo.thumb });
  await batch.commit();
  imageCache.set('photos/' + id, Promise.resolve(photo.full));
  imageCache.set('thumbs/' + id, Promise.resolve(photo.thumb));
  return id;
}
async function discardPhoto(id) {
  await Promise.allSettled([deleteDoc(doc(db, 'photos', id)), deleteDoc(doc(db, 'thumbs', id))]);
}

// ---------------- park / edit form ----------------
function parkingFormFields(p = {}, spotOptions = '') {
  return `
    <label class="field"><span>Guest name *</span><input name="guestName" required value="${esc(p.guestName)}" autocomplete="off"></label>
    <div class="grid-2">
      <label class="field"><span>Room no.</span><input name="roomNumber" value="${esc(p.roomNumber)}" autocomplete="off"></label>
      <label class="field"><span>Licence plate *</span><input name="registration" required value="${esc(p.registration)}" autocomplete="off" style="text-transform:uppercase;font-weight:700;letter-spacing:.04em"></label>
    </div>
    <div class="grid-2">
      <label class="field"><span>Car brand / model</span><input name="carBrand" value="${esc(p.carBrand)}" list="brands" autocomplete="off"></label>
      <label class="field"><span>Departure date</span><input name="departureDate" type="date" value="${esc(p.departureDate)}"></label>
    </div>
    <div class="grid-2">
      <label class="field"><span>Who parked?</span><input name="parkedBy" value="${esc(p.parkedBy ?? state.user.name)}" list="parkers" autocomplete="off"></label>
      <label class="field"><span>Charged?</span><input name="charged" value="${esc(p.charged)}" list="charges" autocomplete="off" placeholder="e.g. Charged to room"></label>
    </div>
    ${spotOptions}
    <label class="field"><span>Notes</span><textarea name="notes" placeholder="Damage, keys, special requests…">${esc(p.notes)}</textarea></label>
    <datalist id="parkers"><option value="${esc(state.user.name)}"><option value="Guest"></datalist>
    <datalist id="charges"><option value="Charged to room"><option value="Complimentary"><option value="Not charged yet"><option value="Paid at desk"></datalist>
    <datalist id="brands">${['Audi', 'BMW', 'Mercedes-Benz', 'Porsche', 'Tesla', 'Volvo', 'Volkswagen', 'Toyota', 'Range Rover', 'Bentley', 'Ferrari', 'Lamborghini'].map((b) => `<option value="${b}">`).join('')}</datalist>`;
}

function readForm(form) {
  const f = Object.fromEntries(new FormData(form));
  const out = {
    guestName: clip(f.guestName, 120),
    roomNumber: clip(f.roomNumber, 20),
    registration: clip(f.registration, 20).toUpperCase(),
    carBrand: clip(f.carBrand, 80),
    departureDate: /^\d{4}-\d{2}-\d{2}$/.test(f.departureDate || '') ? f.departureDate : '',
    parkedBy: clip(f.parkedBy, 80),
    charged: clip(f.charged, 120),
    notes: clip(f.notes, 1000),
  };
  out.registrationNorm = normPlate(out.registration);
  out.search = [out.guestName, out.roomNumber, out.carBrand, out.parkedBy, out.notes].join(' ').toLowerCase();
  if (!out.guestName || !out.registration) return { error: 'Guest name and licence plate are required.' };
  return { data: out, spotId: f.spotId };
}

function openParkForm(spot) {
  let photo = null, busy = false;
  const sheet = openSheet(`
    ${sheetHead(`Park in P${esc(spot.label)}`, `${GARAGES[spot.garage].name}${spot.info ? ' · ' + esc(spot.info) : ''}`)}
    <form class="stack" id="parkForm" novalidate>
      ${photoPicker(null)}
      ${parkingFormFields()}
      <div class="error" id="formErr"></div>
      <button class="btn primary block" type="submit">Park car</button>
    </form>`, { kind: 'park', spotId: spot.id });
  wirePhotoPicker(sheet, (p, b) => { photo = p; busy = b; });
  sheet.querySelector('#parkForm').onsubmit = async (e) => {
    e.preventDefault();
    const err = sheet.querySelector('#formErr');
    err.textContent = '';
    if (busy) return (err.textContent = 'Still compressing the photo – one moment.');
    if (!photo) return (err.textContent = 'Please take a photo of the car first.');
    const { data, error } = readForm(e.target);
    if (error) return (err.textContent = error);
    const btn = e.target.querySelector('[type=submit]');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    const parkingRef = doc(collection(db, 'parkings'));
    let photoId = null;
    try {
      photoId = await uploadPhoto(photo, parkingRef.id);
      await runTransaction(db, async (tx) => {
        const spotRef = doc(db, 'spots', spot.id);
        const s = await tx.get(spotRef);
        if (!s.exists() || !s.data().active) throw new Error('This spot no longer exists.');
        if (s.data().currentParkingId) throw new Error('Someone just parked a car in this spot. Please pick another.');
        tx.set(parkingRef, {
          ...data, parkedBy: data.parkedBy || state.user.name,
          spotId: spot.id, garage: spot.garage, spotLabel: spot.label, photoId,
          status: 'parked', parkedAt: serverTimestamp(),
          createdByUid: state.uid, createdByName: state.user.name,
        });
        tx.update(spotRef, { currentParkingId: parkingRef.id });
      });
      closeSheet();
      toast(`Parked in ${spot.garage === 'VIP' ? 'VIP' : 'Regular'} P${spot.label}`);
    } catch (ex) {
      if (photoId) discardPhoto(photoId);
      err.textContent = friendlyError(ex);
      btn.disabled = false;
      btn.textContent = 'Park car';
    }
  };
}

function openEditForm(p) {
  let photo = null, busy = false;
  const spots = spotsWithCars();
  const freeSpots = spots.filter((s) => !s.parking || s.id === p.spotId);
  const spotSelect = `<label class="field"><span>Spot</span><select name="spotId">
    ${['VIP', 'REGULAR'].map((g) => `<optgroup label="${GARAGES[g].name}">${freeSpots.filter((s) => s.garage === g)
      .map((s) => `<option value="${s.id}" ${s.id === p.spotId ? 'selected' : ''}>P${esc(s.label)}${s.id === p.spotId ? ' (current)' : ''}</option>`).join('')}</optgroup>`).join('')}
    </select></label>`;
  const sheet = openSheet(`
    ${sheetHead('Edit details', `${GARAGES[p.garage].name} · P${esc(p.spotLabel)}`)}
    <form class="stack" id="editForm" novalidate>
      ${photoPicker(p.photoId ? `data-img="thumbs/${esc(p.photoId)}"` : null)}
      ${parkingFormFields(p, spotSelect)}
      <div class="error" id="formErr"></div>
      <button class="btn dark block" type="submit">Save changes</button>
      <button class="btn block" type="button" data-back>Cancel</button>
    </form>`, { kind: 'edit', parkingId: p.id });
  hydrateImages(sheet);
  wirePhotoPicker(sheet, (ph, b) => { photo = ph; busy = b; });
  sheet.querySelector('[data-back]').onclick = () => openDetail(p.id);
  sheet.querySelector('#editForm').onsubmit = async (e) => {
    e.preventDefault();
    const err = sheet.querySelector('#formErr');
    err.textContent = '';
    if (busy) return (err.textContent = 'Still compressing the photo – one moment.');
    const { data, spotId, error } = readForm(e.target);
    if (error) return (err.textContent = error);
    const btn = e.target.querySelector('[type=submit]');
    btn.disabled = true;
    let newPhotoId = null;
    try {
      if (photo) newPhotoId = await uploadPhoto(photo, p.id);
      await runTransaction(db, async (tx) => {
        const pRef = doc(db, 'parkings', p.id);
        const cur = await tx.get(pRef);
        if (!cur.exists() || cur.data().status !== 'parked') throw new Error('This car has already been checked out.');
        const oldSpotId = cur.data().spotId;
        const update = { ...data, updatedAt: serverTimestamp(), updatedByUid: state.uid, updatedByName: state.user.name };
        if (newPhotoId) update.photoId = newPhotoId;
        if (spotId && spotId !== oldSpotId) {
          const newRef = doc(db, 'spots', spotId);
          const ns = await tx.get(newRef);
          if (!ns.exists() || !ns.data().active) throw new Error('That spot no longer exists.');
          if (ns.data().currentParkingId) throw new Error('That spot was just taken. Pick another.');
          Object.assign(update, { spotId, garage: ns.data().garage, spotLabel: ns.data().label });
          tx.update(newRef, { currentParkingId: p.id });
          tx.update(doc(db, 'spots', oldSpotId), { currentParkingId: null });
        }
        tx.update(pRef, update);
      });
      if (newPhotoId && p.photoId) discardPhoto(p.photoId); // best effort: remove the replaced photo
      toast('Saved');
      openDetail(p.id);
    } catch (ex) {
      if (newPhotoId) discardPhoto(newPhotoId);
      err.textContent = friendlyError(ex);
      btn.disabled = false;
    }
  };
}

// ---------------- detail / checkout ----------------
async function openDetail(parkingId) {
  let p;
  try {
    const snap = await getDoc(doc(db, 'parkings', parkingId));
    if (!snap.exists()) return toast('Record not found.');
    p = { id: snap.id, ...snap.data({ serverTimestamps: 'estimate' }) };
  } catch (e) { return toast(friendlyError(e)); }
  const active = p.status === 'parked';
  const today = todayISO();
  const fact = (label, val, full) => `<div class="fact ${full ? 'full' : ''}"><small>${label}</small><div>${val || '—'}</div></div>`;
  const sheet = openSheet(`
    ${sheetHead(`${GARAGES[p.garage].name} · P${esc(p.spotLabel)}`, active ? `Parked ${ago(p.parkedAt)}` : `Checked out ${fmtDateTime(p.checkedOutAt)}`)}
    ${p.photoId ? `<img class="detail-photo" data-img="photos/${esc(p.photoId)}" alt="Photo of the car">` : ''}
    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:14px;gap:10px;flex-wrap:wrap">
      <div><div style="font-size:20px;font-weight:800">${esc(p.guestName)}</div>
      <div style="color:var(--ink-2)">${p.roomNumber ? 'Room ' + esc(p.roomNumber) : 'No room number'}</div></div>
      <span class="plate-lg">${esc(p.registration)}</span>
    </div>
    ${active && p.departureDate && p.departureDate <= today ? `<div class="notice" style="margin-top:12px">${p.departureDate < today ? 'Departure date has passed' : 'Guest departs today'}</div>` : ''}
    <div class="facts">
      ${fact('Car', esc(p.carBrand))}
      ${fact('Departure', fmtDate(p.departureDate))}
      ${fact('Who parked', esc(p.parkedBy))}
      ${fact('Charged?', esc(p.charged))}
      ${fact('Parked at', fmtDateTime(p.parkedAt))}
      ${fact('Logged by', esc(p.createdByName))}
      ${!active ? fact('Checked out', fmtDateTime(p.checkedOutAt)) + fact('Checked out by', esc(p.checkedOutByName)) : ''}
      ${p.notes ? fact('Notes', esc(p.notes).replace(/\n/g, '<br>'), true) : ''}
      ${p.updatedAt ? fact('Last edited', `${fmtDateTime(p.updatedAt)} by ${esc(p.updatedByName)}`, true) : ''}
    </div>
    ${active ? `
      <div class="stack">
        <button class="btn primary block" id="checkoutBtn">Check out – car returned to guest</button>
        <button class="btn block" id="editBtn">Edit details / move spot</button>
      </div>` : ''}`, { kind: 'detail', parkingId: p.id });
  hydrateImages(sheet);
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
      await runTransaction(db, async (tx) => {
        const pRef = doc(db, 'parkings', p.id);
        const cur = await tx.get(pRef);
        if (!cur.exists() || cur.data().status !== 'parked') throw new Error('This car was already checked out.');
        const spotRef = doc(db, 'spots', cur.data().spotId);
        const s = await tx.get(spotRef);
        tx.update(pRef, { status: 'out', checkedOutAt: serverTimestamp(), checkedOutByUid: state.uid, checkedOutByName: state.user.name });
        if (s.exists() && s.data().currentParkingId === p.id) tx.update(spotRef, { currentParkingId: null });
      });
      closeSheet();
      toast(`${p.registration} checked out – moved to History`);
    } catch (ex) {
      toast(friendlyError(ex));
      closeSheet();
    }
  };
}

// ---------------- history ----------------
function watchHistory() {
  unsubs.history?.();
  unsubs.history = null;
  const h = state.history;
  if (h.status === 'parked') { h.rows = []; renderHistoryRows(); return; }
  const from = h.from ? new Date(h.from + 'T00:00:00') : new Date(2000, 0, 1);
  const to = h.to ? new Date(h.to + 'T23:59:59.999') : new Date(Date.now() + DAY);
  const MAX = 2000;
  h.loading = true;
  renderHistoryRows();
  unsubs.history = onSnapshot(query(collection(db, 'parkings'),
    where('checkedOutAt', '>=', Timestamp.fromDate(from)), where('checkedOutAt', '<=', Timestamp.fromDate(to)),
    orderBy('checkedOutAt', 'desc'), limit(MAX)), (snap) => {
    h.rows = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
    h.capped = snap.size >= MAX;
    h.loading = false;
    renderHistoryRows();
  }, onListenError);
}

function renderHistory() {
  const view = document.getElementById('view');
  if (!view) return;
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
        ${[['today', 'Today'], ['yesterday', 'Yesterday'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['all', 'All time']]
          .map(([k, l]) => `<button class="chip" data-range="${k}">${l}</button>`).join('')}
      </div>
    </div>
    <div class="result-meta"><span id="hcount">Loading…</span>
      <button class="btn small" id="hcsv">Export CSV</button></div>
    <div id="hresults"></div>`;

  const text = view.querySelector('#hq');
  text.addEventListener('input', () => { h.q = text.value; h.shown = 50; renderHistoryRows(); });
  view.querySelector('#hgarage').onchange = (e) => { h.garage = e.target.value; h.shown = 50; renderHistoryRows(); };
  const requery = () => {
    h.from = view.querySelector('#hfrom').value;
    h.to = view.querySelector('#hto').value;
    h.status = view.querySelector('#hstatus').value;
    h.shown = 50;
    watchHistory();
  };
  ['#hfrom', '#hto', '#hstatus'].forEach((s) => view.querySelector(s).addEventListener('change', requery));
  view.querySelectorAll('[data-range]').forEach((b) => (b.onclick = () => {
    const d = new Date();
    const r = b.dataset.range;
    if (r === 'all') { h.from = ''; h.to = ''; }
    else if (r === 'today') { h.from = h.to = isoDay(d); }
    else if (r === 'yesterday') { d.setDate(d.getDate() - 1); h.from = h.to = isoDay(d); }
    else { h.to = isoDay(d); d.setDate(d.getDate() - Number(r) + 1); h.from = isoDay(d); }
    view.querySelector('#hfrom').value = h.from;
    view.querySelector('#hto').value = h.to;
    h.shown = 50;
    watchHistory();
  }));
  view.querySelector('#hcsv').onclick = exportCsv;
  renderHistoryRows();
}

function filteredHistory() {
  const h = state.history;
  let rows = h.status === 'out' ? h.rows : h.status === 'parked' ? [...state.parked] : [...state.parked, ...h.rows];
  if (h.status !== 'out') {
    // Still-parked cars: filter by when they were parked.
    const to = h.to ? new Date(h.to + 'T23:59:59.999') : null;
    rows = rows.filter((r) => r.status === 'out' || !to || toDate(r.parkedAt) <= to);
  }
  if (h.garage) rows = rows.filter((r) => r.garage === h.garage);
  const q = h.q.trim().toLowerCase();
  if (q) {
    const plate = normPlate(q);
    rows = rows.filter((r) => (r.search || '').includes(q) || (plate && (r.registrationNorm || '').includes(plate))
      || `p${r.spotLabel}`.toLowerCase() === q);
  }
  const key = (r) => toDate(r.checkedOutAt || r.parkedAt)?.getTime() || 0;
  return rows.sort((a, b) => key(b) - key(a));
}

function renderHistoryRows() {
  const box = document.getElementById('hresults');
  if (!box) return;
  const h = state.history;
  const count = document.getElementById('hcount');
  if (h.loading && h.status !== 'parked') { count.textContent = 'Loading…'; box.innerHTML = ''; return; }
  const rows = filteredHistory();
  count.textContent = `${rows.length} ${rows.length === 1 ? 'record' : 'records'}${h.capped ? ' (showing latest 2000 – narrow the dates)' : ''}`;
  if (!rows.length) { box.innerHTML = '<div class="card empty-state">No records match these filters.</div>'; return; }
  const visible = rows.slice(0, h.shown);
  box.innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr><th></th><th>Guest</th><th>Plate</th><th>Room</th><th>Spot</th><th>Car</th><th>Parked</th><th>Checked out</th><th>By</th></tr></thead>
      <tbody>${visible.map((r) => `
        <tr data-id="${r.id}">
          <td>${r.photoId ? `<img class="thumb" data-img="thumbs/${esc(r.photoId)}" alt="">` : ''}</td>
          <td><b>${esc(r.guestName)}</b></td>
          <td>${esc(r.registration)}</td>
          <td>${esc(r.roomNumber) || '—'}</td>
          <td><span class="pill ${r.garage === 'VIP' ? 'vip' : 'reg'}">${r.garage === 'VIP' ? 'VIP' : 'REG'}</span> P${esc(r.spotLabel)}</td>
          <td>${esc(r.carBrand) || '—'}</td>
          <td>${fmtDateTime(r.parkedAt)}</td>
          <td>${r.status === 'out' ? fmtDateTime(r.checkedOutAt) : '<span class="pill parked">Parked</span>'}</td>
          <td>${esc(r.checkedOutByName || r.createdByName)}</td>
        </tr>`).join('')}</tbody>
    </table></div>
    ${rows.length > visible.length ? `<div class="pager"><button class="btn small" id="more">Show more (${rows.length - visible.length} left)</button></div>` : ''}`;
  box.querySelectorAll('tr[data-id]').forEach((tr) => (tr.onclick = () => openDetail(tr.dataset.id)));
  box.querySelector('#more')?.addEventListener('click', () => { h.shown += 50; renderHistoryRows(); });
  hydrateImages(box);
}

function exportCsv() {
  const rows = filteredHistory();
  const cols = [
    ['Garage', (r) => r.garage], ['Spot', (r) => r.spotLabel], ['Guest', (r) => r.guestName], ['Room', (r) => r.roomNumber],
    ['Plate', (r) => r.registration], ['Car', (r) => r.carBrand], ['Departure date', (r) => r.departureDate],
    ['Who parked', (r) => r.parkedBy], ['Charged', (r) => r.charged], ['Notes', (r) => r.notes],
    ['Parked at', (r) => toDate(r.parkedAt)?.toLocaleString()], ['Logged by', (r) => r.createdByName],
    ['Checked out at', (r) => toDate(r.checkedOutAt)?.toLocaleString()], ['Checked out by', (r) => r.checkedOutByName],
  ];
  const cell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // prevent spreadsheet formula injection
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [cols.map((c) => c[0]).join(','), ...rows.map((r) => cols.map(([, f]) => cell(f(r))).join(','))].join('\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `parking-history-${todayISO()}.csv` });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------- menu, team approvals, spot management ----------------
function openMenu() {
  const sheet = openSheet(`
    ${sheetHead(esc(state.user.name), `${esc(state.user.email)} · ${esc(state.user.role)}`)}
    <div class="menu-list">
      ${isLead() ? `<button class="menu-item" id="mTeam">Team & approvals ${state.pending ? `<span class="badge-dot" style="position:static">${state.pending}</span>` : '<span>›</span>'}</button>` : ''}
      ${isManager() ? '<button class="menu-item" id="mSpots">Manage parking spots <span>›</span></button>' : ''}
      ${isManager() ? '<button class="menu-item" id="mStorage">Photo storage <span>›</span></button>' : ''}
      <button class="menu-item" id="mOut" style="color:var(--danger)">Sign out <span>›</span></button>
    </div>`, { kind: 'menu' });
  sheet.querySelector('#mTeam')?.addEventListener('click', openTeam);
  sheet.querySelector('#mSpots')?.addEventListener('click', openSpotsAdmin);
  sheet.querySelector('#mStorage')?.addEventListener('click', openStorage);
  sheet.querySelector('#mOut').onclick = () => { closeSheet(); signOut(auth); };
}

async function openTeam() {
  let users;
  try {
    const snap = await getDocs(collection(db, 'users'));
    const order = { pending: 0, approved: 1 };
    users = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => ((order[a.status] ?? 2) - (order[b.status] ?? 2)) || a.name.localeCompare(b.name));
  } catch (e) { return toast(friendlyError(e)); }
  const pending = users.filter((u) => u.status === 'pending');
  const others = users.filter((u) => u.status !== 'pending');
  const row = (u) => {
    const self = u.id === state.uid;
    const canEdit = !self && (isManager() || u.role === 'staff');
    return `<div class="user-row">
      <div class="who"><b>${esc(u.name)}</b>${self ? ' (you)' : ''}<small>${esc(u.email)}</small>
        <small>${u.status === 'pending' ? 'Requested ' + fmtDateTime(u.createdAt) : esc(u.status) + (u.reviewedBy ? ' by ' + esc(u.reviewedBy) : '')}</small></div>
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
    ${sheetHead('Team & approvals', 'Approve new staff before they can use the app')}
    <div class="section-title">Waiting for approval (${pending.length})</div>
    ${pending.length ? pending.map(row).join('') : '<p style="color:var(--ink-2);margin:6px 0">No pending requests.</p>'}
    <div class="section-title">Team</div>
    ${others.map(row).join('')}`, { kind: 'team' });
  const update = async (id, body, msg) => {
    try {
      await updateDoc(doc(db, 'users', id), { ...body, reviewedBy: state.user.name, reviewedAt: serverTimestamp() });
      toast(msg);
      openTeam();
    } catch (e) { toast(friendlyError(e)); }
  };
  sheet.querySelectorAll('[data-act]').forEach((b) => (b.onclick = () =>
    update(b.dataset.id, { status: b.dataset.act }, { approved: 'Approved', rejected: 'Request rejected', disabled: 'Account disabled' }[b.dataset.act])));
  sheet.querySelectorAll('[data-role]').forEach((s) => (s.onchange = () => update(s.dataset.role, { role: s.value }, 'Role updated')));
}

function openSpotsAdmin() {
  const spots = spotsWithCars();
  const section = (g) => `
    <div class="section-title">${GARAGES[g].name}</div>
    ${spots.filter((s) => s.garage === g).map((s) => `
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
  const taken = (garage, label, exceptId) => state.spots.some((s) => s.garage === garage && s.label.toLowerCase() === label.toLowerCase() && s.id !== exceptId);
  const save = async (id, body) => {
    try { await updateDoc(doc(db, 'spots', id), body); toast('Saved'); } catch (e) { toast(friendlyError(e)); }
  };
  sheet.querySelectorAll('[data-label]').forEach((i) => (i.onchange = () => {
    const s = state.spots.find((x) => x.id === i.dataset.label);
    const label = clip(i.value, 20);
    if (!label || taken(s.garage, label, s.id)) { i.value = s.label; return toast('That spot number is empty or already used.'); }
    save(s.id, { label });
  }));
  sheet.querySelectorAll('[data-info]').forEach((i) => (i.onchange = () => save(i.dataset.info, { info: clip(i.value, 300) })));
  sheet.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!confirm('Remove this spot?')) return;
    try {
      await runTransaction(db, async (tx) => {
        const ref = doc(db, 'spots', b.dataset.del);
        const s = await tx.get(ref);
        if (s.data()?.currentParkingId) throw new Error('Check the car out of this spot first.');
        tx.update(ref, { active: false });
      });
      setTimeout(openSpotsAdmin, 150);
    } catch (e) { toast(friendlyError(e)); }
  }));
  sheet.querySelectorAll('[data-add]').forEach((f) => (f.onsubmit = async (e) => {
    e.preventDefault();
    const garage = f.dataset.add;
    const label = clip(f.label.value, 20);
    if (!label) return;
    if (taken(garage, label)) return toast(`Spot ${label} already exists in this garage.`);
    const max = Math.max(0, ...state.spots.filter((s) => s.garage === garage).map((s) => s.sortOrder || 0));
    try {
      await setDoc(doc(collection(db, 'spots')), { garage, label, info: clip(f.info.value, 300), sortOrder: max + 10, active: true, currentParkingId: null });
      setTimeout(openSpotsAdmin, 150);
    } catch (ex) { toast(friendlyError(ex)); }
  }));
}

// Firestore's free plan includes 1 GB. Each car uses roughly 150–200 KB (photo + thumbnail).
// Managers can archive old full-size photos; small thumbnails are always kept in History.
function openStorage() {
  const sheet = openSheet(`
    ${sheetHead('Photo storage', 'Keep within the free Firebase plan')}
    <div class="notice info">Every photo is compressed on the phone before upload (about 150 KB each, plus a small ~15 KB thumbnail).
    The free Firebase plan includes 1 GB, which is roughly 5,000–6,000 cars. When you need space, archive old full-size photos here –
    the small thumbnails stay in History, and cars that are still parked are never touched.</div>
    <label class="field" style="margin-top:14px"><span>Archive full-size photos of cars checked out more than…</span>
      <select id="age"><option value="90">3 months ago</option><option value="180" selected>6 months ago</option><option value="365">1 year ago</option></select></label>
    <div class="error" id="stErr" style="margin-top:8px"></div>
    <button class="btn dark block" id="archive" style="margin-top:8px">Archive old photos</button>`, { kind: 'storage' });
  sheet.querySelector('#archive').onclick = async (e) => {
    const btn = e.target;
    const days = Number(sheet.querySelector('#age').value);
    if (!confirm(`Delete full-size photos for cars checked out more than ${days} days ago? Thumbnails are kept.`)) return;
    btn.disabled = true;
    btn.textContent = 'Archiving…';
    try {
      const cutoff = Timestamp.fromDate(new Date(Date.now() - days * DAY));
      const snap = await getDocs(query(collection(db, 'parkings'), where('checkedOutAt', '<', cutoff)));
      const ids = snap.docs.map((d) => d.data().photoId).filter(Boolean);
      let removed = 0;
      for (let i = 0; i < ids.length; i += 400) {
        const batch = writeBatch(db);
        ids.slice(i, i + 400).forEach((id) => batch.delete(doc(db, 'photos', id)));
        await batch.commit();
        removed += Math.min(400, ids.length - i);
      }
      toast(`Archived ${removed} photos`);
      closeSheet();
    } catch (ex) {
      sheet.querySelector('#stErr').textContent = friendlyError(ex);
      btn.disabled = false;
      btn.textContent = 'Archive old photos';
    }
  };
}

// ---------------- boot ----------------
if (!['VIP', 'REGULAR', 'HISTORY'].includes(state.tab)) state.tab = 'VIP';
if (!configured) renderNotConfigured();
else startAuth();
