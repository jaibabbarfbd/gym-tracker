/* Gym Tracker UI: renders each tab from saved state, handles actions, fires reminders. */
(function () {
  'use strict';
  const L = window.GymLogic;
  const STORE_KEY = 'gymbros.v1'; // the app's original name; kept so existing data still loads
  const MEAL_TYPES = ['Breakfast', 'Lunch', 'Snack', 'Pre-workout', 'Post-workout', 'Dinner'];
  const AUTO_LOCK_MS = 15 * 60 * 1000;
  // Reminder notifications (water, supplements, gym fees, rest over) and their settings and calendar
  // export are switched off for now. true brings them all back; the in-app timers and checklists stay either way.
  const REMINDERS = false;

  // ---------- Storage ----------
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function defaultProfile(name) {
    return {
      id: uid(),
      name,
      pass: null,
      friendCode: null, // created the first time Friends is opened
      lead: false, // 👑 friends can sync the exercises I add
      follow: null, // friend code whose workout I sync
      friends: [], // { code, name, status, fetchedAt }
      pub: { lastSent: 0, sendError: false, sent: '', wDate: null },
      goals: { cal: 2500, protein: 150, water: 3000, glass: 250, steps: 10000 },
      waterRem: { on: true, every: 60, from: '08:00', to: '22:00' },
      membership: { end: '', fee: '', months: 1, warnDays: 3, payments: [] },
      meals: [],
      products: [], // { id, name, brand, serving, cal, protein, code } foods you added or scanned
      water: [],
      workouts: [],
      days: {},
      steps: {}, // date → { phone, manual, health, live }
      hr: {}, // date → { sum, n, min, max } heart-rate samples from a watch
      body: [], // { id, date, weight, waist, chest, arms, thighs, hips, fat } one per date
      photos: [], // { id: date_angle, date, angle, ts, size, path, synced } progress photos (blobs live in IndexedDB + Firebase Storage)
      plans: [], // { id, name, type, ex: [exercise ids] }
      restTimer: { on: true, secs: 90 },
      tut: { on: false, trimStart: 3, trimEnd: 3 }, // time under tension: Start/Stop set timer, minus setup and re-rack
      goalPlan: null, // { goal: cut|bulk|maintain, sex, age, height, weight, activity, target, start } from the goal questions
      goalAsked: false, // goal questions answered or skipped (synced, so it's once per account)
      supps: [],
      suppLog: [],
      exCfg: {},
      exNotes: {}, // exId → pinned form cue / machine setting
      barbell: { bar: 20, plates: [25, 20, 15, 10, 5, 2.5, 1.25] }, // plate calculator config
      macros: { on: false, carbs: 250, fat: 70 }, // optional carbs & fats tracking
      mealCombos: [], // { id, name, cal, protein, carbs?, fat?, type } saved meal combos
      dumbbells: [], // kg weights the user said their gym has (logged ones are known anyway)
      dbGaps: {}, // from kg → next kg: jumps the user confirmed have no dumbbell in between
      customEx: [],
      notified: { day: '', keys: {}, water: 0 },
    };
  }

  // Fills in anything missing from older saves or imported files.
  function normalizeProfile(p) {
    const d = defaultProfile(p.name || 'Lifter');
    const out = {
      ...d,
      ...p,
      goals: { ...d.goals, ...p.goals },
      waterRem: { ...d.waterRem, ...p.waterRem },
      membership: { ...d.membership, ...p.membership },
      notified: { ...d.notified, ...p.notified },
      pub: { ...d.pub, ...p.pub },
      restTimer: { ...d.restTimer, ...p.restTimer },
      tut: { ...d.tut, ...p.tut },
      barbell: { ...d.barbell, ...p.barbell },
      macros: { ...d.macros, ...p.macros },
      exNotes: { ...d.exNotes, ...p.exNotes },
      mealCombos: Array.isArray(p.mealCombos) ? p.mealCombos : [],
    };
    // Phones linked with the old one-way sync code become friends: the leader keeps
    // their code as a friend code, the follower gets the leader as a friend.
    if (p.sync?.code) {
      if (p.sync.role === 'lead') Object.assign(out, { friendCode: out.friendCode || p.sync.code, lead: true });
      else if (!out.friends.some((f) => f.code === p.sync.code)) {
        out.friends = [...out.friends, { code: p.sync.code, name: p.sync.leadName || 'Friend', status: null, fetchedAt: 0 }];
        out.follow = out.follow || p.sync.code;
      }
    }
    delete out.sync;
    return out;
  }

  function loadDb() {
    let raw = null;
    try {
      raw = localStorage.getItem(STORE_KEY);
      const d = JSON.parse(raw);
      if (d && Array.isArray(d.profiles)) return { activeId: d.activeId, hideInstall: !!d.hideInstall, restRun: d.restRun || null, cloud: d.cloud || null, profiles: d.profiles.map(normalizeProfile) };
    } catch (e) {
      // Keep an unreadable save aside instead of overwriting it on the next save.
      try { if (raw) localStorage.setItem(`${STORE_KEY}.unreadable-${Date.now()}`, raw); } catch (_) { /* storage unavailable */ }
    }
    return { profiles: [], activeId: null, hideInstall: false, cloud: null };
  }

  function save(upload = true) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(db));
    } catch (e) {
      toast('Could not save. Is browser storage full or blocked?');
    }
    queueNativeReminders(); // app: keep Android's scheduled reminders in step with the data
    if (typeof schedulePwaTriggers === 'function') schedulePwaTriggers();
    if (upload) queueSync(); // signed in: back it up shortly
  }

  let db = loadDb();
  if (db.profiles.length && !db.profiles.some((p) => p.id === db.activeId)) db.activeId = db.profiles[0].id;
  const ui = {
    tab: 'today', date: L.ymd(), openEx: null, pickGroup: 'All', mealType: null, foods: [],
    foodCat: 'All', foodPick: null, foodQty: 1, foodPieces: null, foodUnit: 'serving',
    foodGroup: 'indian', foodView: 'list', foodQuery: '', foodNote: '', web: null, productDraft: null, productNote: '', // food sheet
    unlocked: new Set(), hiddenAt: 0,
    setWarmup: {}, setRir: {}, // per-entry set form choices (Main vs Warm-up, optional RIR)
    friendsAt: 0, friendsBusy: false, // last time friends' statuses were fetched
    progressEx: null, progressDaily: 'protein', progressTab: 'body', // Progress tab choices
    photoAngle: 'front', photoCam: null, photoFacing: 'user', photoTimer: 0, photoGhost: true, photoCountdown: 0, photoSyncStatus: '', photoSyncError: '',
    nativeNotif: 'default', // app: Android notification permission, in notifState() terms
    cloudStatus: 'idle', cloudError: '', // account backup: 'idle' | 'syncing' | 'ok' | 'error'
  };
  let installEvt = null;
  let wakeLock = null;
  // Phone step counting (works only while the app is open) and a Bluetooth heart-rate watch.
  const hrm = { device: null, status: 'off', bpm: 0, name: '', pid: null, lastSave: 0 };

  // ---------- Helpers ----------
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const today = () => L.ymd();
  const me = () => db.profiles.find((p) => p.id === db.activeId);
  const isLocked = (p) => !!p.pass && !ui.unlocked.has(p.id);
  const myStreak = (p) => L.streakInfo(p.workouts, p.days, today());
  const followed = (p) => p.friends.find((f) => f.code === p.follow) || null;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const initial = (name) => (name.trim()[0] || '?').toUpperCase();
  const allExercises = (p) => [...L.EXERCISES, ...p.customEx];
  const exById = (p, id) => allExercises(p).find((e) => e.id === id) || { id, name: 'Deleted exercise', group: '', fields: 'wr' };
  const fieldsOf = (ex) => (L.FIELDS.includes(ex?.fields) ? ex.fields : 'wr');
  // Dumbbell exercises: the gym's known dumbbells and confirmed jumps (see L.overloadTargets).
  // null for anything else.
  const dbGym = (p, ex) => (L.isDumbbell(ex)
    ? { weights: L.dumbbellWeights(p.workouts, (id) => L.isDumbbell(exById(p, id)), p.dumbbells || []), gaps: p.dbGaps || {} }
    : null);
  // "60 kg × 8", "BW × 12", "1000 m in 4:05", "50 m @ 152 kg in 1:40", "1:05" (hold)
  function setText(s, ex) {
    const f = fieldsOf(ex);
    if (f === 'wr') return s.w > 0 ? `${L.fmtW(s.w)} kg × ${s.r}` : `BW × ${s.r}`;
    if (f === 't') return L.fmtDur(s.t);
    const work = [
      f.includes('d') ? `${s.d} m` : '',
      f.includes('r') ? `${s.r} ${ex.unit || 'reps'}` : '',
      f.includes('w') && s.w > 0 ? `@ ${L.fmtW(s.w)} kg` : '',
    ].filter(Boolean).join(' ');
    return `${work} in ${L.fmtDur(s.t)}`;
  }
  const rirLabel = (r) => (r >= 4 ? '4+' : String(r));
  const rirText = (s) => (s?.rir != null ? `RIR ${rirLabel(s.rir)}` : '');
  const setCountText = (sets) => {
    const work = L.workingSets(sets).length;
    const warm = sets.length - work;
    if (warm && work) return `${warm} warm-up + ${plural(work, 'set')}`;
    if (warm) return `${warm} warm-up ${warm === 1 ? 'set' : 'sets'}`;
    return plural(work, 'set');
  };
  const topSet = (sets, ex) => L.bestSet(sets, fieldsOf(ex));

  const DAY_META = {
    rest: { icon: '💤', short: 'Rest', label: 'Rest day', hint: 'Recover & refuel' },
    strength: { icon: '🏋️', short: 'Strength', label: 'Strength training', hint: 'Weights & muscle' },
    hybrid: { icon: '🔥', short: 'Hybrid', label: 'Hybrid (HYROX)', hint: 'HYROX, runs & conditioning' },
  };
  // A day's type is whatever was picked; otherwise it's guessed from the exercises logged.
  function dayType(p, date) {
    if (p.days[date]) return p.days[date];
    const entries = p.workouts.filter((w) => w.date === date);
    if (!entries.length) return null;
    return entries.some((e) => L.HYBRID_GROUPS.includes(exById(p, e.exId).group)) ? 'hybrid' : 'strength';
  }

  const toFoods = (cats, group) => Object.entries(cats).flatMap(([cat, list]) => list.map(([name, serving, cal, protein]) => ({ name, serving, cal, protein, cat, group })));
  const FOOD_LIST = [...toFoods(L.FOODS, 'indian'), ...toFoods(L.PACKAGED, 'packaged')];
  const IFCT_LIST = (window.GymIFCT || []).map(L.ifctFood).filter(Boolean);
  const IFCT_CATS = Object.fromEntries([...new Set(IFCT_LIST.map((f) => f.groupName))].map((g) => [g, true]));
  const FOOD_GROUPS = { indian: ['🍛 Indian', L.FOODS], packaged: ['🍫 Packaged', L.PACKAGED], ifct: ['🇮🇳 IFCT', IFCT_CATS], mine: ['⭐ Mine', null] };
  const foodName = (f) => (f.brand && !f.name.toLowerCase().includes(f.brand.toLowerCase()) ? `${f.brand} ${f.name}` : f.name);
  const localHint = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 2).join(', ');
  const IFCT_SEARCH_CAP = 20;
  // A supplement with calories / protein (whey, gainer) is logged to Diet when ticked off.
  const suppFood = (s) => s.cal != null && s.protein != null && (s.cal > 0 || s.protein > 0);
  const SUPP_LIST = Object.entries(L.SUPPLEMENTS).flatMap(([cat, list]) => list.map(([name, dose, times, note]) => ({ name, dose, times, note, cat })));
  const waterOn = (p, d) => p.water.filter((w) => w.date === d).reduce((t, w) => t + w.ml, 0);
  const lastWaterTs = (p) => p.water.reduce((m, w) => Math.max(m, w.ts), 0);
  const isTyping = () => /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
  // 'granted' | 'denied' | 'default' | 'unsupported'. The app uses Android notifications instead of the web ones.
  const notifState = () => (GymNative.isNative ? ui.nativeNotif : 'Notification' in window ? Notification.permission : 'unsupported');
  const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const buzz = (pattern = 10) => {
    if (navigator.userActivation?.hasBeenActive === false) return;
    try { navigator.vibrate?.(pattern); } catch (e) { /* no haptics */ }
  };

  function defaultMealType() {
    const h = new Date().getHours();
    return h < 11 ? 'Breakfast' : h < 16 ? 'Lunch' : h < 19 ? 'Snack' : 'Dinner';
  }
  function greeting() {
    const h = new Date().getHours();
    return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  }

  // ---------- Shared pieces ----------
  // `plan` (calories only): 'cut' flags going over the target, 'bulk' nudges to eat the rest.
  function macroBar(label, val, goal, unit, cls, plan) {
    const pct = goal ? Math.min(100, (val / goal) * 100) : 0;
    const left = L.round2(goal - val);
    let foot = left > 0 ? `${left} ${unit} to go` : `Goal hit 💪${left < 0 ? ` (+${-left} ${unit})` : ''}`;
    let warn = false;
    if (plan === 'cut' && left < 0) [foot, warn] = [`${-left} ${unit} over your cut target`, true];
    else if (plan === 'bulk' && left > 0) foot = `${left} ${unit} more to keep bulking`;
    return `<div class="macro ${cls}">
      <div class="macro-row"><span>${label}</span><span><b>${val}</b> / ${goal} ${unit}</span></div>
      <div class="bar"><span style="width:${pct}%"></span></div>
      <div class="small ${warn ? 'warn-text' : 'muted'}">${foot}</div>
    </div>`;
  }

  function dateNav(d) {
    const t = today();
    const sub = d === t ? `<span class="muted small">${L.fmtDate(d)}</span>` : `<button class="link small" data-action="day-today">Back to today</button>`;
    return `<div class="date-nav">
      <button class="icon-btn" data-action="day" data-n="-1" aria-label="Previous day">‹</button>
      <div class="date-label"><b>${d === t ? 'Today' : L.fmtDate(d)}</b>${sub}</div>
      <button class="icon-btn" data-action="day" data-n="1" aria-label="Next day" ${d >= t ? 'disabled' : ''}>›</button>
    </div>`;
  }

  // ---------- Theme (Settings → Theme) ----------
  // Saved per phone, outside the synced data, so index.html can apply it before the first paint.
  const THEME_KEY = 'gymtracker.theme';
  const lightQuery = matchMedia('(prefers-color-scheme: light)');
  function themePref() {
    if (ui.theme) return ui.theme;
    try { return localStorage.getItem(THEME_KEY) || 'dark'; } catch (e) { return 'dark'; }
  }
  function applyTheme() {
    const t = themePref();
    const light = t === 'light' || (t === 'system' && lightQuery.matches);
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
    $('meta[name="theme-color"]')?.setAttribute('content', light ? '#f2f2f7' : '#000000');
    GymNative.setBarStyle(light);
  }
  lightQuery.addEventListener?.('change', applyTheme);
  applyTheme();

  // ---------- Update banner ----------
  // Build number baked in at CI time via version.json inside the bundle.
  // 0 means a local / dev build — no update checks.
  let _myBuild = 0;
  let _latestBuild = 0;
  let _updateDismissed = false;

  let _updateReady = false; // website: a newer version is downloaded and needs a refresh
  async function checkForUpdate() {
    try {
      // Our own build number: read once, when this copy of the app started. (On the website it's the
      // same file as the latest one, so re-reading it later would always match and hide updates.)
      if (!_myBuild) {
        const selfRes = await fetch('./version.json?t=' + Date.now(), { cache: 'no-store' });
        if (!selfRes.ok) return;
        _myBuild = (await selfRes.json()).build || 0;
      }
      if (!_myBuild) return; // local / dev build, skip

      // Latest published build — always served from GitHub Pages (main branch).
      const remoteRes = await fetch(
        'https://jaibabbarfbd.github.io/gym-tracker/version.json?t=' + Date.now(),
        { cache: 'no-store' }
      );
      if (!remoteRes.ok) return;
      const remote = await remoteRes.json();
      _latestBuild = remote.build || 0;

      if (_latestBuild > _myBuild) render();
    } catch (_) { /* network unavailable — silently skip */ }
  }

  function updateBanner() {
    if (_updateDismissed || (_latestBuild <= _myBuild && !_updateReady)) return '';
    // Website / installed web app: refreshing loads the new version.
    if (!GymNative.isNative) {
      return `<div class="banner info" id="update-banner">
        <span>🆕 A new version is ready</span>
        <div class="row nowrap">
          <button class="btn small primary" data-action="update-reload">Refresh</button>
          <button class="icon-btn small" data-action="dismiss-update" aria-label="Dismiss">✕</button>
        </div>
      </div>`;
    }
    const apkUrl = 'https://github.com/jaibabbarfbd/gym-tracker/releases/latest/download/gym-tracker.apk';
    return `<div class="banner info" id="update-banner">
      <span>🆕 Update available (build ${_latestBuild})</span>
      <div class="row nowrap">
        <a class="btn small primary" href="${apkUrl}" target="_blank" rel="noopener">Download</a>
        <button class="icon-btn small" data-action="dismiss-update" aria-label="Dismiss">✕</button>
      </div>
    </div>`;
  }

  // Kick off the update check shortly after startup (non-blocking).
  setTimeout(checkForUpdate, 4000);

  function installBanner() {
    if (db.hideInstall || isStandalone() || GymNative.isNative) return '';
    const dismiss = '<button class="icon-btn small" data-action="hide-install" aria-label="Dismiss">✕</button>';
    if (installEvt) {
      return `<div class="banner info"><span>📲 Install Gym Tracker as an app</span>
        <div class="row nowrap"><button class="btn small primary" data-action="install">Install</button>${dismiss}</div></div>`;
    }
    if (/iphone|ipad|ipod/i.test(navigator.userAgent)) {
      return `<div class="banner info"><span>📲 Install: tap <b>Share</b>, then <b>Add to Home Screen</b></span>${dismiss}</div>`;
    }
    return '';
  }

  function notifBanner() {
    if (!REMINDERS || notifState() !== 'default') return '';
    return `<div class="banner info"><span>🔔 Turn on reminders for water, supplements and gym fees</span>
      <button class="btn small primary" data-action="enable-notifs">Enable</button></div>`;
  }

  function membershipBanner(p, ms) {
    if (ms.state !== 'due' && ms.state !== 'expired') return '';
    const fee = p.membership.fee ? ` (${esc(p.membership.fee)})` : '';
    const msg =
      ms.state === 'expired' ? `Gym membership expired ${plural(-ms.daysLeft, 'day')} ago`
        : ms.daysLeft === 0 ? 'Gym membership expires today'
          : `Gym fees due in ${plural(ms.daysLeft, 'day')}`;
    return `<div class="banner ${ms.state === 'expired' ? 'danger' : 'warn'}"><span>💳 ${msg}${fee}</span>
      <button class="btn small" data-action="renew">Mark paid</button></div>`;
  }

  function nextWaterText(p) {
    if (!REMINDERS) return '';
    if (!p.waterRem.on) return 'Reminders off';
    const { next } = L.waterReminder(p.waterRem, lastWaterTs(p), p.notified.water, Date.now());
    return next ? `Next reminder ${L.fmtClock(next)}` : 'No more reminders today';
  }

  function waterCard(p, d) {
    const ml = waterOn(p, d);
    const { water: goal, glass } = p.goals;
    const filled = Math.floor(ml / glass);
    const glasses = Math.min(Math.max(Math.ceil(goal / glass), filled), 20);
    return `<section class="card">
      <div class="card-head"><h2>Water</h2><span class="muted small">${nextWaterText(p)}</span></div>
      <div class="water-amount"><b>${L.fmtL(ml)}</b> / ${L.fmtL(goal)} L</div>
      <div class="glasses" aria-hidden="true">${Array.from({ length: glasses }, (_, i) => `<span class="glass ${i < filled ? 'full' : ''}"></span>`).join('')}</div>
      <div class="row">
        <button class="btn water" data-action="water-add" data-ml="${glass}">+ ${glass} ml</button>
        <button class="btn" data-action="water-add" data-ml="500">+ 500 ml</button>
        <button class="btn ghost" data-action="water-undo" ${ml ? '' : 'disabled'}>Undo</button>
      </div>
    </section>`;
  }

  const fmtInt = (n) => Math.round(n).toLocaleString();
  const fmtShort = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(Math.round(n)));

  // Today at a glance: one ring per daily goal, each named underneath.
  function ringsCard(p, t) {
    const tot = L.dayTotals(p.meals, t);
    const water = waterOn(p, t);
    const steps = L.stepsTotal(p.steps[t]);
    const g = p.goals;
    const rings = [
      ['Calories', 'cal', tot.cal, g.cal, fmtShort(tot.cal), `${fmtInt(tot.cal)} of ${fmtInt(g.cal)} kcal`],
      ['Protein', 'protein', tot.protein, g.protein, `${Math.round(tot.protein)}g`, `${tot.protein} of ${g.protein} g`],
      ['Water', 'water', water, g.water, `${L.fmtL(water)}L`, `${L.fmtL(water)} of ${L.fmtL(g.water)} L`],
      ['Steps', 'steps', steps, g.steps, fmtShort(steps), `${fmtInt(steps)} of ${fmtInt(g.steps)} steps`],
    ];
    const R = 34;
    const C = 2 * Math.PI * R;
    return `<section class="card rings-card" id="rings"><div class="rings">${rings.map(([label, key, val, goal, shown, full]) => {
      const pct = goal ? Math.min(1, val / goal) : 0;
      return `<div class="ring" style="--c: var(--${key})" role="img" aria-label="${label}: ${full}" title="${label}: ${full}">
        <div class="ring-dial">
          <svg viewBox="0 0 80 80" aria-hidden="true">
            <circle class="ring-track" cx="40" cy="40" r="${R}"/>
            ${pct > 0 ? `<circle class="ring-fill" cx="40" cy="40" r="${R}" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${(C * (1 - pct)).toFixed(2)}"/>` : ''}
          </svg>
          <b class="ring-val">${shown}</b>
        </div>
        <span class="ring-label">${label}</span>
        <span class="ring-pct">${pct >= 1 ? 'Done ✓' : `${Math.round(pct * 100)}%`}</span>
      </div>`;
    }).join('')}</div></section>`;
  }

  function stepsCard(p, t) {
    const rec = p.steps[t] || {};
    const total = L.stepsTotal(rec);
    const goal = p.goals.steps;
    const left = goal - total;
    const week = Array.from({ length: 7 }, (_, i) => L.addDays(t, i - 6)).map((d) => ({ d, n: L.stepsTotal(p.steps[d]) })).filter((x) => x.n);
    const best = week.reduce((a, b) => (b.n > (a?.n || 0) ? b : a), null);
    const avg = week.length ? week.reduce((s, x) => s + x.n, 0) / week.length : 0;
    const appleHealth = GymNative.isIosPwa ? '<button class="btn" data-action="ios-health">📱 Open Apple Health</button>' : '';
    return `<section class="card" id="steps-card">
      <div class="card-head"><h2>Steps</h2>${total ? '<span class="muted small">✏️ Entered by you</span>' : ''}</div>
      <div class="water-amount"><b>${fmtInt(total)}</b> / ${fmtInt(goal)}</div>
      <div class="bar steps"><span style="width:${Math.min(100, (total / goal) * 100)}%"></span></div>
      <div class="muted small">${left > 0 ? `${fmtInt(left)} to go` : 'Goal hit 💪'} · about ${L.round2((total * 0.75) / 1000)} km</div>
      <div class="row steps-actions">
        <button class="btn primary" data-action="steps-manual">✏️ ${total ? 'Update' : 'Enter'} today's steps</button>
        ${appleHealth}
      </div>
      <p class="muted small week-steps">Automatic step counting isn't supported yet. Copy today's steps from your phone's Health / Fit app or your watch.</p>
      ${week.length > 1 ? `<p class="muted small week-steps">Last 7 days: avg ${fmtInt(avg)} · best ${fmtInt(best.n)} (${L.fmtDate(best.d).slice(0, 3)})</p>` : ''}
    </section>`;
  }

  // Workout tab: live and average heart rate when a watch has been connected.
  function hrLine(p, d) {
    const rec = p.hr[d];
    const live = hrm.status === 'on' && hrm.pid === p.id && d === today();
    let html = '';
    if (live || rec) {
      html = `❤️ ${live ? `<b>${hrm.bpm || '--'} bpm</b> now` : ''}${live && rec ? ' · ' : ''}${rec ? `avg ${Math.round(rec.sum / rec.n)} · max ${rec.max} today` : ''}`;
    } else if (d === today() && navigator.bluetooth) {
      html = '<button class="link small" data-action="hr-connect">⌚ Connect a heart-rate watch</button>';
    }
    return `<p class="lead-note hr-line" id="hr-line">${html}</p>`;
  }

  function watchSection() {
    if (GymNative.isNative) {
      return `<p class="muted small">Automatic step counting isn't supported yet. Copy the steps from your watch's app with <b>✏️ Enter today's steps</b> on the Today screen.</p>
        <p class="muted small">Live heart rate over Bluetooth works in the web version: open the app's website in Chrome.</p>`;
    }
    const status = {
      off: 'Not connected.',
      connecting: `Connecting to ${esc(hrm.name)}…`,
      lost: `Lost ${esc(hrm.name)}. Reconnecting…`,
      on: `✅ Connected to <b>${esc(hrm.name)}</b>${hrm.bpm ? ` · ❤️ ${hrm.bpm} bpm` : ''}`,
    }[hrm.status];
    const button = !navigator.bluetooth ? ''
      : hrm.status === 'off'
        ? '<button class="btn primary block" data-action="hr-connect">Connect heart-rate watch</button>'
        : '<button class="btn block" data-action="hr-disconnect">Disconnect</button>';
    return `<p>${navigator.bluetooth ? status : '⚠️ Bluetooth isn\'t available in this browser. It works in Chrome on Android, Windows and Mac; iPhone browsers don\'t support it.'}</p>
      ${button}
      <p class="muted small">Shows your live heart rate during workouts and saves the day's average and max. Works with watches and chest straps that broadcast heart rate over Bluetooth: Garmin ("Broadcast heart rate"), Polar, Coros, Amazfit / Mi Band ("Heart rate sharing"), and most chest straps. Many other watches, like Apple Watch, Galaxy Watch and most budget watches, don't broadcast without an extra app.</p>
      <p class="muted small">Steps from any watch: copy today's number from its app with <b>⌚ Enter from watch</b> on the Today screen.</p>`;
  }

  function suppChecklist(p, t) {
    const slots = L.suppSlots(p.supps);
    if (!slots.length) return `<p class="muted">No supplements yet. <button class="link" data-action="tab" data-tab="supps">Add your stack →</button></p>`;
    const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
    return `<ul class="checklist">${slots.map(({ supp, slot }) => {
      const taken = L.findTaken(p.suppLog, supp.id, slot, t);
      const due = !taken && slot && L.hmToMin(slot) <= nowMin;
      const when = slot ? L.fmt12(slot) : 'Any time';
      const status = taken ? ` · taken ${L.fmtClock(taken.ts)}` : due ? ' · <span class="warn-text">due now</span>' : '';
      return `<li class="${taken ? 'done' : ''}">
        <button class="check" data-action="supp-toggle" data-id="${esc(supp.id)}" data-slot="${slot}" aria-pressed="${!!taken}" aria-label="Mark ${esc(supp.name)} taken">${taken ? '✓' : ''}</button>
        <div class="grow"><b>${esc(supp.name)}</b> <span class="muted">${esc(supp.dose)}</span>
          <div class="muted small">${when}${status}</div></div>
      </li>`;
    }).join('')}</ul>`;
  }

  // ---------- Friends ----------
  const streakText = (n) => (n ? `🔥 ${plural(n, 'day')}` : 'No streak');

  function lastActiveText(last) {
    if (!last) return 'No workouts yet';
    const n = L.daysBetween(last, today());
    return n === 0 ? 'Active today ✓' : n === 1 ? 'Active yesterday' : `Last active ${L.relDay(last, today())}`;
  }

  // Today: everyone's streak at a glance.
  function friendsCard(p) {
    const mine = myStreak(p);
    const rows = [
      `<li><span class="avatar">${esc(initial(p.name))}</span><div class="grow"><b>You</b><div class="muted small">${lastActiveText(mine.last)}</div></div><span class="streak ${mine.count ? 'on' : ''}">${streakText(mine.count)}</span></li>`,
      ...p.friends.map((f) => {
        const n = L.streakNow(f.status, today());
        return `<li><span class="avatar friend">${esc(initial(f.name))}</span><div class="grow"><b>${esc(f.name)}</b>${f.code === p.follow ? ' <span class="muted small">· syncing</span>' : ''}
          <div class="muted small">${f.status ? lastActiveText(f.status.last) : 'Waiting for them to open the app'}</div></div>
          <span class="streak ${n ? 'on' : ''}">${streakText(n)}</span></li>`;
      }),
    ];
    return `<section class="card" id="friends-card">
      <div class="card-head"><h2>Streaks</h2><button class="link" data-action="open-friends">${p.friends.length ? 'Friends →' : '+ Add friend'}</button></div>
      <ul class="list friends-list">${rows.join('')}</ul>
      ${p.friends.length ? '' : '<p class="muted small">Add a friend to see each other\'s streaks and sync workouts.</p>'}
    </section>`;
  }

  function friendsSheet(p) {
    const mine = myStreak(p);
    const pub = p.pub;
    const leadNote = !p.lead ? 'Friends who sync with you get the exercises you add.'
      : pub.sendError ? '⚠️ Couldn\'t share your latest changes (offline?). Retrying automatically.'
        : pub.lastSent ? `Shared at ${L.fmtClock(pub.lastSent)}. Exercises you add are sent automatically.`
          : 'Exercises you add are sent automatically.';
    return `<div class="sheet-head"><h2>Friends</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <div class="friend-hero"><span class="streak big ${mine.count ? 'on' : ''}">${streakText(mine.count)}</span>
        <p class="muted small">Your streak: a workout logged or a rest day marked, every day.</p></div>

      <div class="field-label">Your friend code</div>
      <div class="sync-code">${p.friendCode}</div>
      <div class="row"><button class="btn grow" data-action="code-share">Share code</button><button class="btn grow" data-action="code-copy">Copy</button></div>

      <form data-form="friend-add" class="row add-friend" autocomplete="off">
        <input name="code" placeholder="Friend's code, e.g. 7K3P-9QXM-4D2A" maxlength="20" autocapitalize="characters" spellcheck="false" aria-label="Friend's code">
        <button class="btn primary">Add</button>
      </form>

      <label class="switch lead-switch"><input type="checkbox" data-pref="lead" ${p.lead ? 'checked' : ''}><span><b>👑 I lead workouts</b><span class="muted small block">${leadNote}</span></span></label>

      ${p.friends.length ? `<ul class="list friend-manage">${p.friends.map((f) => {
      const n = L.streakNow(f.status, today());
      const syncing = f.code === p.follow;
      const canSync = f.status?.lead;
      return `<li>
          <span class="avatar friend">${esc(initial(f.name))}</span>
          <div class="grow"><b>${esc(f.name)}</b><div class="muted small">${streakText(n)}${f.status?.lead ? ' · 👑 leads' : ''}</div></div>
          ${syncing ? `<button class="btn small on" data-action="friend-unfollow">✓ Syncing</button>`
          : `<button class="btn small" data-action="friend-follow" data-code="${f.code}" ${canSync ? '' : 'disabled'} title="${canSync ? '' : 'They need to turn on “I lead workouts”'}">⟳ Sync workout</button>`}
          <button class="icon-btn small" data-action="friend-remove" data-code="${f.code}" aria-label="Remove ${esc(f.name)}">✕</button>
        </li>`;
    }).join('')}</ul>` : '<p class="muted small">Share your code with a friend, and add theirs. Each of you sees the other\'s streak.</p>'}
      ${p.friends.some((f) => !f.status?.lead) ? '<p class="muted small">"Sync workout" works once that friend turns on 👑 I lead workouts.</p>' : ''}
      <p class="muted small">Only your name, streak and (when leading) the day's exercise list are shared. Nothing else leaves your phone.</p>`;
  }

  // Workout tab, when syncing a friend's workout.
  function followCard(p) {
    const f = followed(p);
    if (!f) return '';
    const s = f.status;
    const w = s?.w;
    let status = ui.friendsBusy && !s ? 'Checking…' : '';
    let fresh = 0;
    if (!s) status = status || `${esc(f.name)} hasn't opened the app in the last 12 hours.`;
    else if (!s.lead) status = `${esc(f.name)} isn't leading workouts right now.`;
    else if (!w || (!w.ex.length && !w.type)) status = `${esc(f.name)} hasn't picked today's plan yet.`;
    else {
      const day = w.date === today() ? 'Today' : L.fmtDate(w.date);
      const meta = DAY_META[w.type];
      const typeNew = !!w.type && p.days[w.date] !== w.type;
      fresh = w.ex.filter((x) => !p.workouts.some((e) => e.date === w.date && e.exId === x.id)).length + (typeNew ? 1 : 0);
      const names = w.ex.map((x) => x.name || exById(p, x.id).name);
      const what = w.type === 'rest' ? 'Rest day'
        : names.length ? `${esc(names.slice(0, 3).join(', '))}${names.length > 3 ? ` +${names.length - 3}` : ''}`
          : `${meta ? meta.short : 'Workout'}, no exercises yet`;
      status = `${day}: ${meta ? meta.icon + ' ' : ''}${what} · ${fresh ? '<b class="accent-text">new</b>' : '✓ up to date'}`;
    }
    return `<section class="card sync-card" id="follow-card">
      <div class="grow"><b>👑 ${esc(f.name)}'s workout</b><div class="muted small">${status}</div></div>
      <button class="btn small ${fresh ? 'primary' : ''}" data-action="sync-pull" ${ui.friendsBusy ? 'disabled' : ''}>${ui.friendsBusy ? 'Syncing…' : '⟳ Sync'}</button>
    </section>`;
  }

  function leadLine(p) {
    if (!p.lead || !p.friendCode) return '';
    const pub = p.pub;
    const text = pub.sendError ? '⚠️ Couldn\'t share your latest changes. Retrying…'
      : pub.lastSent ? `👑 You're leading · shared ${L.fmtClock(pub.lastSent)}` : '👑 You\'re leading. Friends can sync what you add.';
    return `<p class="lead-note" id="lead-line">${text}</p>`;
  }

  // Redraw the friend pieces in place (no full render, so typing isn't interrupted).
  function refreshFriendsUI() {
    const p = me();
    if (!p || isLocked(p)) return;
    const swap = (sel, html) => { const el = $(sel); if (el) el.outerHTML = html; };
    swap('#friends-card', friendsCard(p));
    swap('#follow-card', followCard(p));
    swap('#lead-line', leadLine(p));
    const chip = $('#profile-chip');
    if (chip) chip.innerHTML = chipHtml(p);
    if (isSheetOpen() && $('#sheet .friend-hero')) $('#sheet').firstElementChild.innerHTML = friendsSheet(p);
  }

  const chipHtml = (p) => {
    const n = myStreak(p).count;
    return `<span class="avatar">${esc(initial(p.name))}</span><span>${n ? `🔥 ${n}` : esc(p.name)}</span>`;
  };

  // Rest day / Strength / Hybrid. `go` jumps to the Workout tab after picking (used on Today).
  function dayTypePicker(p, d, go) {
    const type = dayType(p, d);
    return `<div class="day-types ${type ? '' : 'big'}" role="group" aria-label="Type of day">${L.DAY_TYPES.map((t) => `
      <button class="day-type ${t === type ? 'active' : ''}" data-action="day-type" data-type="${t}" ${go ? 'data-go="1"' : ''} aria-pressed="${t === type}">
        <span class="day-icon">${DAY_META[t].icon}</span><b>${DAY_META[t].short}</b>${type ? '' : `<span class="muted small">${DAY_META[t].hint}</span>`}
      </button>`).join('')}</div>`;
  }

  // ---------- Weekly split ----------
  // What you usually train on each weekday, learned from your last four weeks (see L.weeklySplit).
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const weekdayOf = (date) => L.parseYmd(date).getDay();
  const usualFor = (p, date) => L.weeklySplit(p.workouts, p.days, date)[weekdayOf(date)] || null;
  const usualType = (p, u) => u.type || (u.ex.some((id) => L.HYBRID_GROUPS.includes(exById(p, id).group)) ? 'hybrid' : 'strength');
  const exNames = (p, ids, max) => {
    const names = ids.map((id) => exById(p, id).name);
    return names.slice(0, max).join(', ') + (names.length > max ? ` +${names.length - max}` : '');
  };

  // "Usually on Mondays: …" with one tap to load those exercises. Rest days only show while the day is still unplanned.
  function usualCard(p, d) {
    const u = usualFor(p, d);
    const day = WEEKDAYS[weekdayOf(d)];
    if (!u || (u.type === 'rest' && dayType(p, d))) return '';
    if (u.type === 'rest') return `<p class="usual-rest muted small">💤 ${day}s are usually a rest day for you.</p>`;
    return `<div class="usual">
      <div class="muted small">${DAY_META[usualType(p, u)].icon} Usually on ${day}s · last done ${L.fmtDate(u.date)}</div>
      <div class="usual-ex">${esc(exNames(p, u.ex, 4))}</div>
      <button class="btn primary block" data-action="load-usual" data-date="${d}">Load ${plural(u.ex.length, 'exercise')}</button>
    </div>`;
  }

  // The next six days of your split, so you can see what's coming.
  function weekAhead(p, t) {
    const split = L.weeklySplit(p.workouts, p.days, t);
    const rows = [];
    for (let i = 1; i <= 6; i++) {
      const date = L.addDays(t, i);
      const u = split[weekdayOf(date)];
      if (!u) continue;
      rows.push(`<li><span class="usual-day">${i === 1 ? 'Tmrw' : WEEKDAYS[weekdayOf(date)].slice(0, 3)}</span>
        <span class="grow">${u.type === 'rest' ? '💤 Rest' : `${DAY_META[usualType(p, u)].icon} ${esc(exNames(p, u.ex, 3))}`}</span></li>`);
    }
    return rows.length ? `<div class="sub muted small">Coming up</div><ul class="list compact week-ahead">${rows.join('')}</ul>` : '';
  }

  function trainingCard(p, t, done) {
    const type = dayType(p, t);
    const head = `<div class="card-head"><h2>Training</h2>${type ? `<span class="pill">${DAY_META[type].icon} ${DAY_META[type].short}</span>` : ''}</div>`;
    const usual = done.length ? '' : usualCard(p, t);
    if (!type) return `<section class="card">${head}${usual}<p class="muted">What's the plan today?</p>${dayTypePicker(p, t, true)}${weekAhead(p, t)}</section>`;
    if (type === 'rest') {
      return `<section class="card">${head}
        <p class="muted">Rest day. Recover, hit your protein and sleep well.</p>
        <button class="btn block" data-action="tab" data-tab="workout">Change plan</button>
        ${weekAhead(p, t)}
      </section>`;
    }
    return `<section class="card">${head}
      ${done.length
        ? `<ul class="list compact">${done.map((e) => {
          const ex = exById(p, e.exId);
          const hasWork = L.workingSets(e.sets).length > 0;
          return `<li><span class="grow">${esc(ex.name)}</span><span class="muted small">${setCountText(e.sets)}${hasWork ? ` · best ${setText(topSet(e.sets, ex), ex)}` : ''}</span></li>`;
        }).join('')}</ul>`
        : usual || '<p class="muted">Nothing logged yet today.</p>'}
      <button class="btn ${usual ? '' : 'primary '}block" data-action="tab" data-tab="workout">${done.length ? 'Continue workout' : usual ? 'Do something else' : 'Start workout'}</button>
      ${weekAhead(p, t)}
    </section>`;
  }

  function restCard(p, d) {
    const tips = [];
    if (d === today()) {
      const proteinLeft = L.round2(p.goals.protein - L.dayTotals(p.meals, d).protein);
      const waterLeft = p.goals.water - waterOn(p, d);
      tips.push(proteinLeft > 0 ? `Hit your protein: <b>${proteinLeft} g</b> to go` : 'Protein goal done ✓');
      tips.push(waterLeft > 0 ? `Drink water: <b>${L.fmtL(waterLeft)} L</b> to go` : 'Water goal done ✓');
    }
    tips.push('A light walk or 10 minutes of stretching', 'Sleep 7–9 hours');
    return `<section class="card rest-card">
      <div class="empty-icon">💤</div>
      <h2>Rest day</h2>
      <p class="muted">Muscles grow while you recover.</p>
      <ul class="tips">${tips.map((x) => `<li>${x}</li>`).join('')}</ul>
    </section>`;
  }

  function hybridCard(entries) {
    const total = entries.reduce((sum, e) => sum + e.sets.reduce((s, x) => s + (x.t || 0), 0), 0);
    const hasSim = L.HYROX_SIM.every((id) => entries.some((e) => e.exId === id));
    return `<section class="card hybrid-card">
      <div class="card-head"><h2>🔥 Hybrid session</h2>${total ? `<span class="pill ok">⏱ ${L.fmtDur(total)}</span>` : ''}</div>
      ${hasSim
        ? '<p class="muted small">HYROX simulation: log each 1 km run as a set on "Run 1 km", and each station once.</p>'
        : `<p class="muted small">Stations and runs are logged as distance (or reps) + time. The goal is to be a little faster each time.</p>
          <button class="btn block" data-action="hyrox-sim">Add full HYROX simulation (8 runs + 8 stations)</button>`}
    </section>`;
  }

  // ---------- Views ----------
  function todayView(p) {
    const t = today();
    const tot = L.dayTotals(p.meals, t);
    const ms = L.membershipStatus(p.membership, t);
    const done = p.workouts.filter((w) => w.date === t && w.sets.length);
    const m = p.membership;
    const memberBadge =
      ms.state === 'expired' ? `Expired ${plural(-ms.daysLeft, 'day')} ago`
        : ms.daysLeft === 0 ? 'Expires today'
          : `${plural(ms.daysLeft, 'day')} left`;

    return `${updateBanner()}${installBanner()}${notifBanner()}${membershipBanner(p, ms)}
      <h1 class="page-title">${greeting()}, ${esc(p.name)}<span class="muted small">${L.fmtDate(t)}</span></h1>

      ${ringsCard(p, t)}

      ${weighInNudge(p, t)}

      ${friendsCard(p)}

      <section class="card">
        <div class="card-head"><h2>Nutrition${goalPill(p)}</h2><button class="link" data-action="tab" data-tab="diet">Log meal →</button></div>
        ${macroBar('Calories', tot.cal, p.goals.cal, 'kcal', 'cal', p.goalPlan?.goal)}
        ${macroBar('Protein', tot.protein, p.goals.protein, 'g', 'protein')}
        ${p.macros.on ? `${macroBar('Carbs', tot.carbs, p.macros.carbs, 'g', 'carbs')}${macroBar('Fat', tot.fat, p.macros.fat, 'g', 'fat')}` : ''}
      </section>

      ${waterCard(p, t)}

      ${stepsCard(p, t)}

      <section class="card">
        <div class="card-head"><h2>Supplements</h2><button class="link" data-action="tab" data-tab="supps">Manage →</button></div>
        ${suppChecklist(p, t)}
      </section>

      ${trainingCard(p, t, done)}

      <section class="card">
        <div class="card-head"><h2>Gym membership</h2>${ms.state === 'none' ? '' : `<span class="pill ${ms.state}">${memberBadge}</span>`}</div>
        ${ms.state === 'none'
        ? `<p class="muted">Add your fee expiry date and you'll see a warning here before it runs out.</p><button class="btn block" data-action="tab" data-tab="more" data-open="gym">Set expiry date</button>`
        : `<p class="muted">Paid until ${L.fmtDate(m.end)}${m.fee ? ` · fee ${esc(m.fee)}` : ''}</p>`}
      </section>`;
  }

  function dietView(p) {
    const d = ui.date;
    const yest = L.addDays(d, -1);
    const yestMeals = p.meals.filter((m) => m.date === yest);
    const tot = L.dayTotals(p.meals, d);
    const meals = p.meals.filter((m) => m.date === d);
    const type = ui.mealType || defaultMealType();
    ui.foods = L.savedFoods(p.meals);
    const macroText = (m) => {
      if (!p.macros.on || (m.carbs == null && m.fat == null)) return '';
      const parts = [];
      if (m.carbs != null) parts.push(`C ${L.round2(m.carbs)}g`);
      if (m.fat != null) parts.push(`F ${L.round2(m.fat)}g`);
      return parts.length ? ` · ${parts.join(' ')}` : '';
    };

    const groups = MEAL_TYPES.filter((t) => meals.some((m) => m.type === t)).map((t) => {
      const items = meals.filter((m) => m.type === t);
      const sub = L.dayTotals(items, d);
      return `<div class="meal-group">
        <div class="meal-group-head"><b>${t}</b><span class="muted small">${sub.cal} kcal · ${sub.protein} g${p.macros.on && (sub.carbs || sub.fat) ? ` · C ${sub.carbs}g F ${sub.fat}g` : ''}</span></div>
        <ul class="list">${items.map((m) => `<li>
          <span class="grow">${esc(m.name)}</span>
          <span class="muted small nowrap">${m.cal} kcal · ${m.protein} g${macroText(m)}</span>
          <button class="icon-btn small" data-action="combo-save" data-id="${m.id}" title="Save as combo" aria-label="Save ${esc(m.name)} as combo">☆</button>
          <button class="icon-btn small" data-action="del-meal" data-id="${m.id}" aria-label="Delete ${esc(m.name)}">✕</button>
        </li>`).join('')}</ul>
      </div>`;
    });

    return `<h1 class="page-title">Diet</h1>
      ${dateNav(d)}
      <section class="card">
        ${macroBar('Calories', tot.cal, p.goals.cal, 'kcal', 'cal', p.goalPlan?.goal)}
        ${macroBar('Protein', tot.protein, p.goals.protein, 'g', 'protein')}
        ${p.macros.on ? `${macroBar('Carbs', tot.carbs, p.macros.carbs, 'g', 'carbs')}${macroBar('Fat', tot.fat, p.macros.fat, 'g', 'fat')}` : ''}
      </section>

      <section class="card">
        <h2>Add food</h2>
        <div class="row search-btn">
          <button class="btn primary grow" data-action="open-foods">🔍 Search foods & brands</button>
          <button class="btn" data-action="food-scan">📷 Scan</button>
        </div>
        ${yestMeals.length ? `<button class="btn small block copy-yest-btn" data-action="copy-yesterday">↺ Copy yesterday's meals (${plural(yestMeals.length, 'item')})</button>` : ''}
        ${p.mealCombos.length ? `<div class="sub muted small">Saved combos</div>
          <div class="chips scroll">${p.mealCombos.map((c) => `<span class="chip-wrap"><button class="chip" data-action="combo-add" data-id="${esc(c.id)}">⭐ ${esc(c.name)} <span class="muted">${c.cal} kcal · ${c.protein} g</span></button><button class="chip-x" data-action="combo-del" data-id="${esc(c.id)}" aria-label="Remove combo ${esc(c.name)}">✕</button></span>`).join('')}</div>` : ''}
        ${ui.foods.length ? `<div class="sub muted small">Quick add: tap to log again</div>
          <div class="chips scroll">${ui.foods.map((f, i) => `<button class="chip" data-action="quick-food" data-i="${i}">${esc(f.name)} <span class="muted">${f.cal} kcal · ${f.protein} g</span></button>`).join('')}</div>` : ''}
        <div class="sub muted small">Or type it in</div>
        <form data-form="meal" class="stack" autocomplete="off">
          <label>Meal<select name="type" id="meal-type">${MEAL_TYPES.map((t) => `<option ${t === type ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
          <label>Food<input name="name" autocomplete="off" list="foods-dl" required maxlength="60" placeholder="e.g. 4 eggs + 2 rotis" enterkeyhint="next"></label>
          <div class="grid2">
            <label>Calories<input name="cal" type="number" inputmode="numeric" min="0" max="10000" step="1" required enterkeyhint="next"></label>
            <label>Protein (g)<input name="protein" type="number" inputmode="decimal" min="0" max="1000" step="0.1" required enterkeyhint="${p.macros.on ? 'next' : 'done'}"></label>
          </div>
          ${p.macros.on ? `<div class="grid2">
            <label>Carbs (g, optional)<input name="carbs" type="number" inputmode="decimal" min="0" max="1000" step="0.1" enterkeyhint="next"></label>
            <label>Fat (g, optional)<input name="fat" type="number" inputmode="decimal" min="0" max="1000" step="0.1" enterkeyhint="done"></label>
          </div>` : ''}
          <button class="btn">Add to ${d === today() ? 'today' : L.fmtDate(d)}</button>
        </form>
        <datalist id="foods-dl">${ui.foods.map((f) => `<option value="${esc(f.name)}">`).join('')}</datalist>
      </section>

      <section class="card">
        <h2>Meals</h2>
        ${groups.length ? groups.join('') : '<p class="muted">No meals logged.</p>'}
      </section>`;
  }

  function weightHint(p, entry, raw) {
    if (raw === '' || raw == null || isNaN(+raw)) return '';
    const w = L.round2(+raw);
    const label = w > 0 ? `${L.fmtW(w)} kg` : 'bodyweight';
    const { last, best } = L.repsAtWeight(p.workouts, entry.exId, w, entry.date);
    if (!last) return `No history at ${label} yet. New territory 💪`;
    const ex = exById(p, entry.exId);
    const cfg = L.exerciseCfg(ex, p.exCfg[entry.exId]);
    const top = Math.max(...last.reps);
    const t = w > 0 && top >= cfg.repMax ? L.overloadTargets({ sets: [{ w, r: top }] }, cfg, dbGym(p, ex))[0] : null;
    const tip = t?.up ? ` Range topped out here, ready for ${t.ask === 'next' ? 'the next dumbbell up' : `${L.fmtW(t.w)} kg × ${t.r}`}.`
      : t?.build ? ` Next dumbbell (${L.fmtW(t.build.w)} kg) is a big jump: build to ${t.build.at} reps here first.` : '';
    return `At ${label} on ${L.fmtDate(last.date)}: <b>${last.reps.join(', ')} reps</b>${best.r > top ? ` (best ever ${best.r})` : ''}.${tip}`;
  }

  function stepper(id, name, label, value, step, attrs, type = 'number') {
    return `<div class="field">
      <label for="${id}">${label}</label>
      <div class="stepper">
        <button type="button" data-action="step" data-d="-${step}" aria-label="Decrease ${label}">−</button>
        <input id="${id}" name="${name}" type="${type}" value="${value}" ${attrs}>
        <button type="button" data-action="step" data-d="${step}" aria-label="Increase ${label}">+</button>
      </div>
    </div>`;
  }

  // Best timed effort so far, shown under hybrid / hold exercises.
  function timedHint(p, entry, ex, fields) {
    const best = L.bestTimed(p.workouts, entry.exId, fields, entry.date);
    if (!best) return 'First time: log it, and next session you\'ll get a time to beat.';
    return `${fields === 't' ? 'Longest' : 'Best'}: <b>${setText(best.set, ex)}</b> (${L.fmtDate(best.date)})`;
  }

  // ---------- Time under tension (Settings → Time under tension) ----------
  // Start set → Stop set; logging the set saves the time minus the setup and re-rack trims.
  // Kept in memory only: a set doesn't outlive the app being closed.
  function tutLabel(id) {
    const r = ui.setRun?.id === id ? ui.setRun : null;
    if (!r) return '▶ Start set';
    const p = me();
    if (!r.end) return `⏹ Stop set · ${L.fmtDur(Math.floor((Date.now() - r.start) / 1000))}`;
    return `⏱ ${L.tutSecs(r.end - r.start, p.tut.trimStart, p.tut.trimEnd)}s under tension · tap to redo`;
  }
  function tickSet() {
    const r = ui.setRun;
    const el = r && $(`#tut-${r.id}`);
    if (!el) return;
    el.textContent = tutLabel(r.id);
    el.classList.toggle('running', !r.end);
  }
  function stopSetTimer() {
    clearInterval(ui.setTick);
    ui.setTick = null;
  }

  function supersetTags(entries) {
    const map = {};
    const groups = {};
    for (const e of entries) {
      if (!e.superset) continue;
      (groups[e.superset] ||= []).push(e.id);
    }
    for (const [k, ids] of Object.entries(groups)) {
      if (ids.length < 2) continue;
      ids.forEach((id, i) => { map[id] = `${k}${i + 1}`; });
    }
    return { map, groups };
  }

  function exerciseCard(p, entry, dayEntries = []) {
    const ex = exById(p, entry.exId);
    const cfg = L.exerciseCfg(ex, p.exCfg[ex.id]);
    const f = cfg.fields;
    const lift = f === 'wr';
    const last = L.lastSession(p.workouts, ex.id, entry.date);
    const gym = lift ? dbGym(p, ex) : null;
    const targets = L.overloadTargets(last, cfg, gym);
    const tutOn = lift && p.tut.on;
    const tutText = (s) => (tutOn && s.tut != null ? ` · ⏱ ${s.tut}s` : '');
    const { map: ssMap } = supersetTags(dayEntries);
    const ssTag = ssMap[entry.id] ? `<span class="badge ss">${esc(ssMap[entry.id])}</span> ` : '';
    const pinnedNote = p.exNotes?.[ex.id] || '';
    const hintObj = lift ? L.deloadHint(p.workouts, ex.id, entry.date) : null;

    const workSets = L.workingSets(entry.sets);
    const warmCount = entry.sets.length - workSets.length;
    const isWarm = !!ui.setWarmup[entry.id];
    const selRir = ui.setRir[entry.id] ?? null;

    if (ui.openEx !== entry.exId) {
      const tutTotal = tutOn ? workSets.reduce((a, s) => a + (s.tut || 0), 0) : 0;
      const summary = entry.sets.length
        ? `${setCountText(entry.sets)}${workSets.length ? ` · best ${setText(topSet(entry.sets, ex), ex)}` : ''}${tutTotal ? ` · ⏱ ${L.fmtDur(tutTotal)} under tension` : ''}`
        : 'No sets yet';
      return `<section class="card ex-card${ssTag ? ' in-ss' : ''}" id="ex-${esc(entry.exId)}">
        <button class="ex-head" data-action="toggle-ex" data-ex="${esc(entry.exId)}">
          <div><h3>${ssTag}${esc(ex.name)}</h3><div class="muted small">${summary}</div></div><span class="chev">▾</span>
        </button>
      </section>`;
    }

    // Prefill with the next working set's goal; first time ever, use the exercise's defaults.
    const next = targets[workSets.length] || workSets[workSets.length - 1] || targets[targets.length - 1] || entry.sets[entry.sets.length - 1]
      || { w: ex.w ?? '', r: ex.r ?? '', d: ex.d ?? '', t: '' };
    const bumped = targets.find((t) => t.up);
    const build = targets.find((t) => t.build)?.build;
    const goalNote = lift
      ? (build
        ? `🧱 The next dumbbell, ${L.fmtW(build.w)} kg, is a big jump. Keep adding reps here: at ${build.at} reps you're ready for ${L.fmtW(build.w)} kg × ${build.r}.`
        : bumped
          ? (gym
            ? `⬆ You hit ${cfg.repMax} reps last time, so move up to the next dumbbell${bumped.r < cfg.repMin ? `. It's a bigger jump than usual, so aim for ${bumped.r} reps there` : ` and restart at ${cfg.repMin}`}.`
            : `⬆ You hit ${cfg.repMax} reps last time, so add ${L.fmtW(cfg.inc)} kg and restart at ${cfg.repMin}.`)
          : `Beat each set by 1 rep. Reach ${cfg.repMax} reps and the weight goes up.`)
      : f === 't' ? 'Hold each one a little longer than last time.' : 'Same work, a little faster than last time.';
    // Not sure what dumbbells the gym has: ask about the lightest unsure jump first.
    const askI = targets.findIndex((t) => t.ask);
    let askForm = '';
    if (askI >= 0) {
      const from = last.sets[askI].w;
      const n = L.nextWeight(from, cfg.inc, gym);
      askForm = n.ask === 'next'
        ? `<form class="row db-ask" data-form="db-next" data-from="${from}" autocomplete="off">
            <label class="grow small">What's the next dumbbell after ${L.fmtW(from)} kg at your gym?
              <input name="w" type="number" inputmode="decimal" step="any" min="0" max="1000" value="${L.fmtW(n.w)}" required></label>
            <button class="btn small primary">Save</button>
          </form>`
        : `<div class="db-ask">
            <div class="small">Is there a dumbbell between ${L.fmtW(from)} and ${L.fmtW(n.w)} kg at your gym?</div>
            <button type="button" class="btn small" data-action="db-nogap" data-from="${from}" data-to="${n.w}">No, ${L.fmtW(n.w)} kg is next</button>
            <form class="row" data-form="db-next" data-from="${from}" data-to="${n.w}" autocomplete="off">
              <input name="w" type="number" inputmode="decimal" step="any" min="0" max="1000" placeholder="Yes, the closest one (kg)" aria-label="Closest dumbbell after ${L.fmtW(from)} kg" required>
              <button class="btn small primary">Save</button>
            </form>
          </div>`;
    }

    const rirHintBanner = hintObj?.kind === 'deload'
      ? `<div class="banner warn rir-banner"><span>😮‍💨 Stalled 3 sessions with RIR 0 grinding. Consider a light deload (~70–80% weight for 1 session).</span></div>`
      : hintObj?.kind === 'grinder'
        ? `<p class="muted small rir-tip">⚡ Last session hit RIR 0 (failure). Keep form crisp before jumping weight.</p>`
        : '';

    const reference = last
      ? `<div class="ref">
          <div class="ref-label">Last time · ${L.fmtDate(last.date)} <span class="muted">(${L.relDay(last.date, entry.date)})</span></div>
          <div class="sets-line">${last.sets.map((s) => `<span class="set-pill${s.warmup ? ' warmup' : ''}">${s.warmup ? 'W ' : ''}${setText(s, ex)}${s.rir != null ? ` · ${rirText(s)}` : ''}${tutText(s)}</span>`).join('')}</div>
        </div>
        <div class="ref goal">
          <div class="ref-label">🎯 Today's goal</div>
          <div class="sets-line">${targets.map((t) => `<span class="set-pill goal ${t.up ? 'up' : ''}">${setText(t, ex)}${t.up ? ' ⬆' : ''}${tutOn && t.tut ? ` · ⏱ ${t.tut}s+` : ''}</span>`).join('')}</div>
          <div class="muted small">${goalNote}${tutOn && targets.some((t) => t.tut) ? ' ⏱ Also beat last time\'s time under tension.' : ''}</div>
          ${askForm}
        </div>`
      : `<div class="ref"><div class="muted">First time logging this. Set a baseline and next session you'll get a target to beat.</div></div>`;

    let workIdx = 0;
    let warmIdx = 0;
    const sets = entry.sets.map((s, i) => {
      if (s.warmup) {
        warmIdx++;
        return `<li class="is-warmup"><span class="set-no warmup">W</span>
          <button type="button" class="set-edit-btn grow" data-action="edit-set" data-id="${entry.id}" data-i="${i}" aria-label="Edit warm-up set ${warmIdx}"><b>${setText(s, ex)}${tutText(s)}</b></button>
          <span class="badge warmup">Warm-up</span>
          <button class="icon-btn small" data-action="del-set" data-id="${entry.id}" data-i="${i}" aria-label="Delete warm-up set ${warmIdx}">✕</button></li>`;
      }
      const wi = workIdx++;
      const c = L.compareSet(s, targets[wi], f);
      const badge = c ? `<span class="badge ${c}">${{ beat: 'Beat ▲', hit: 'Hit ✓', miss: 'Missed ▼' }[c]}</span>` : '';
      const ct = tutOn ? L.compareTut(s, targets[wi]) : null;
      const tutBadge = ct ? `<span class="badge ${ct}" title="Time under tension vs last time">⏱ ${{ beat: '▲', hit: '✓', miss: '▼' }[ct]}</span>` : '';
      const rirBadge = s.rir != null ? `<span class="badge rir" title="Reps in reserve">${rirText(s)}</span>` : '';
      return `<li><span class="set-no">${wi + 1}</span>
        <button type="button" class="set-edit-btn grow" data-action="edit-set" data-id="${entry.id}" data-i="${i}" aria-label="Edit set ${wi + 1}"><b>${setText(s, ex)}${tutText(s)}</b></button>
        ${rirBadge}${badge}${tutBadge}
        <button class="icon-btn small" data-action="del-set" data-id="${entry.id}" data-i="${i}" aria-label="Delete set ${wi + 1}">✕</button></li>`;
    }).join('');

    const id = entry.id;
    const inputs = [];
    if (f.includes('w')) inputs.push(stepper(`w-${id}`, 'w', 'Weight (kg)', next.w ?? '', lift ? cfg.inc || 2.5 : 2.5, 'inputmode="decimal" step="any" min="0" max="1000" placeholder="BW"'));
    if (f.includes('d')) inputs.push(stepper(`d-${id}`, 'd', 'Distance (m)', next.d ?? '', (next.d || ex.d || 0) >= 400 ? 100 : 10, 'inputmode="numeric" step="1" min="1" max="100000" required'));
    if (f.includes('r')) inputs.push(stepper(`r-${id}`, 'r', ex.unit === 'cal' ? 'Calories' : 'Reps', next.r ?? '', 1, 'inputmode="numeric" step="1" min="1" max="1000" required'));
    if (f.includes('t')) inputs.push(stepper(`t-${id}`, 't', 'Time (m:ss)', next.t ? L.fmtDur(next.t) : '', 5, 'inputmode="numeric" placeholder="4:05" required data-time', 'text'));
    const subtitle = lift ? `${cfg.repMin}–${cfg.repMax} reps${cfg.inc ? (gym ? ' · next dumbbell up' : ` · +${L.fmtW(cfg.inc)} kg steps`) : ''}` : f === 't' ? 'Time' : 'For time';
    const rirRow = lift ? `<div class="rir-row" id="rir-row-${id}"${isWarm ? ' hidden' : ''}>
      <span class="muted small">RIR <span class="rir-sub">(optional)</span></span>
      <div class="rir-chips" role="group" aria-label="Reps in reserve">
        ${[0, 1, 2, 3, 4].map((v) => `<button type="button" class="rir-chip${selRir === v ? ' active' : ''}" data-action="set-rir" data-id="${id}" data-v="${v}" aria-pressed="${selRir === v}">${rirLabel(v)}</button>`).join('')}
      </div>
    </div>` : '';
    const logLabel = isWarm ? `Log warm-up W${warmCount + 1}` : `Log set ${workSets.length + 1}`;
    const toolsRow = lift ? `<div class="ex-tools">
      <button type="button" class="btn small grow" data-action="warmup-open" data-id="${id}">🔥 Warm-up ramp</button>
      <button type="button" class="btn small grow" data-action="plates-open" data-id="${id}">🏋️ Plates</button>
    </div>` : '';

    return `<section class="card ex-card open${ssTag ? ' in-ss' : ''}" id="ex-${esc(entry.exId)}">
      <button class="ex-head" data-action="toggle-ex" data-ex="${esc(entry.exId)}">
        <div><h3>${ssTag}${esc(ex.name)}</h3><div class="muted small">${esc(ex.group)} · ${subtitle}</div></div>
        <span class="chev">▴</span>
      </button>
      ${ex.note ? `<p class="muted small ex-note">${esc(ex.note)}</p>` : ''}
      ${pinnedNote ? `<button type="button" class="pinned-note" data-action="ex-note" data-ex="${esc(ex.id)}">📝 ${esc(pinnedNote)}</button>` : ''}
      ${rirHintBanner}
      ${reference}
      ${sets ? `<ol class="set-list">${sets}</ol><div class="muted small set-edit-hint">Tap a logged set to edit it</div>` : ''}
      <form class="set-form" data-form="set" data-id="${id}" autocomplete="off">
        ${inputs.join('')}
        <input type="hidden" name="warmup" id="warmup-${id}" value="${isWarm ? '1' : '0'}">
        ${lift ? `<input type="hidden" name="rir" id="rir-${id}" value="${selRir ?? ''}">` : ''}
        <div class="set-mode-row" role="group" aria-label="Set type">
          <button type="button" class="mode-chip${!isWarm ? ' active' : ''}" data-action="set-mode" data-id="${id}" data-mode="main" aria-pressed="${!isWarm}">Main set</button>
          <button type="button" class="mode-chip warmup${isWarm ? ' active' : ''}" data-action="set-mode" data-id="${id}" data-mode="warmup" aria-pressed="${isWarm}">Warm-up</button>
        </div>
        ${rirRow}
        ${tutOn ? `<button type="button" class="btn tut-btn${ui.setRun?.id === id && !ui.setRun.end ? ' running' : ''}" id="tut-${id}" data-action="tut-toggle" data-id="${id}">${tutLabel(id)}</button>` : ''}
        <button class="btn ${isWarm ? 'warmup-log' : 'primary'} log-btn" id="log-btn-${id}" data-work="${workSets.length + 1}" data-warm="${warmCount + 1}">${logLabel}</button>
      </form>
      ${toolsRow}
      <div class="hint small" id="hint-${id}">${lift ? weightHint(p, entry, next.w) : timedHint(p, entry, ex, f)}</div>
      <div class="ex-actions">
        <button class="link small" data-action="ex-history" data-ex="${esc(ex.id)}">History & PRs</button>
        <button class="link small" data-action="ex-note" data-ex="${esc(ex.id)}">${pinnedNote ? 'Edit note' : 'Form note'}</button>
        ${dayEntries.length >= 2 ? `<button class="link small" data-action="superset-open" data-id="${id}">${ssTag ? `Superset ${esc(ssMap[entry.id])}` : 'Superset'}</button>` : ''}
        ${lift ? `<button class="link small" data-action="ex-settings" data-ex="${esc(ex.id)}">Rep range</button>` : ''}
        <button class="link small danger" data-action="del-entry" data-id="${id}">Remove</button>
      </div>
    </section>`;
  }

  function workoutView(p) {
    const d = ui.date;
    const type = dayType(p, d);
    const entries = p.workouts.filter((w) => w.date === d).sort((a, b) => a.ts - b.ts);
    const doneIds = new Set(entries.map((e) => e.exId));

    // Recent exercises and recent training days, to repeat with one tap.
    const recentEx = new Map();
    const recentDays = new Map();
    for (const w of p.workouts) {
      if (w.date >= d || !w.sets.length || L.daysBetween(w.date, d) > 21) continue;
      if (!doneIds.has(w.exId) && (recentEx.get(w.exId) || '') < w.date) recentEx.set(w.exId, w.date);
      if (!recentDays.has(w.date)) recentDays.set(w.date, []);
      if (!recentDays.get(w.date).includes(w.exId)) recentDays.get(w.date).push(w.exId);
    }
    const exChips = [...recentEx].sort((a, b) => b[1].localeCompare(a[1])).slice(0, 10);
    const dayChips = [...recentDays].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 4);
    const dayLabel = (ids) => {
      const names = ids.map((id) => exById(p, id).name);
      return names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2}` : '');
    };

    let body = '';
    if (!type) {
      body = `${usualCard(p, d)}<p class="plan-q">What's the plan ${d === today() ? 'today' : 'for this day'}?</p>
        <button class="btn block plan-start-btn" data-action="open-plans">📋 Or start from a workout plan</button>`;
    } else if (type === 'rest') {
      body = restCard(p, d) + entries.map((e) => exerciseCard(p, e, entries)).join('');
    } else {
      const anyLogged = entries.some((e) => e.sets.length);
      body = `${type === 'hybrid' ? hybridCard(entries) : ''}
        ${entries.map((e) => exerciseCard(p, e, entries)).join('')}
        ${entries.length ? '' : usualCard(p, d) || `<section class="card empty">
          <div class="empty-icon">${DAY_META[type].icon}</div>
          <h2>No exercises ${d === today() ? 'yet today' : 'on this day'}</h2>
          <p class="muted">${type === 'hybrid'
            ? 'Add HYROX stations, runs or conditioning. You\'ll see your last time and a time to beat.'
            : 'Pick an exercise. You\'ll see what you lifted last time and today\'s target to beat it.'}</p>
        </section>`}
        <div class="row add-row">
          <button class="btn primary grow" data-action="pick-exercise">+ Add exercise</button>
          <button class="btn" data-action="open-plans">📋 Plans</button>
        </div>
        ${anyLogged ? `<button class="btn block summary-btn" data-action="workout-summary">🏁 Finish & share workout</button>` : ''}
        ${!entries.length && dayChips.length ? `<div class="sub muted small">Repeat a recent workout</div>
          <div class="chips scroll">${dayChips.map(([date, ids]) => `<button class="chip" data-action="repeat-day" data-date="${date}">${DAY_META[dayType(p, date)]?.icon || ''} <b>${L.fmtDate(date)}</b> <span class="muted">${esc(dayLabel(ids))}</span></button>`).join('')}</div>` : ''}
        ${exChips.length ? `<div class="sub muted small">Recent exercises</div>
          <div class="chips scroll">${exChips.map(([id, date]) => `<button class="chip" data-action="add-ex" data-id="${esc(id)}">${esc(exById(p, id).name)} <span class="muted">${L.relDay(date, d)}</span></button>`).join('')}</div>` : ''}`;
    }

    return `<h1 class="page-title">Workout</h1>
      ${leadLine(p)}
      ${followCard(p)}
      ${dateNav(d)}
      ${dayTypePicker(p, d)}
      ${type && type !== 'rest' ? hrLine(p, d) : ''}
      ${body}`;
  }

  // ---------- Goal (cut / bulk / maintain) ----------
  // Questions in a sheet (new users, and once for existing ones), then goal-aware Today and Progress.
  const GOALS = { cut: ['🔥', 'Cut', 'Lose fat, keep your muscle'], bulk: ['💪', 'Bulk', 'Build muscle and strength'], maintain: ['⚖️', 'Maintain', 'Stay at this weight, get stronger'] };
  const GOAL_ING = { cut: 'Cutting', bulk: 'Bulking', maintain: 'Maintaining' };
  const ACTIVITY_DAYS = [['little', '0–1 days'], ['light', '1–3 days'], ['moderate', '3–5 days'], ['very', '6–7 days']];
  const round1 = (n) => Math.round(n * 10) / 10;

  const goalPill = (p) => (p.goalPlan ? ` <span class="pill">${GOALS[p.goalPlan.goal][0]} ${GOAL_ING[p.goalPlan.goal]}</span>` : '');

  // Opens the goal questions once: not over the lock or sign-in screens, nor over another sheet.
  function maybeAskGoal() {
    const p = me();
    if (!p || p.goalAsked || ui.goalShown || isLocked(p) || needsSignIn() || isSheetOpen()) return;
    ui.goalShown = true;
    ui.goalQ = { step: 1 };
    openSheet(goalSheet());
  }

  function goalSheet() {
    const p = me();
    const q = ui.goalQ;
    const prev = p.goalPlan || {};
    const series = L.bodySeries(p.body, 'weight');
    const head = (title) => `<div class="sheet-head"><h2 class="grow">${title}</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <div class="goal-step muted small">Step ${q.step} of 3</div>`;
    const foot = `<div class="row goal-foot">
        ${q.step > 1 ? '<button type="button" class="link" data-action="goal-back">← Back</button>' : ''}
        <span class="grow"></span>
        <button type="button" class="link small" data-action="goal-skip">Skip for now</button>
      </div>`;
    if (q.step === 1) {
      return `${head('What\'s your goal?')}
        <p class="muted">Your calories, protein and progress tracking are set up around it.</p>
        <div class="goal-choices">${Object.entries(GOALS).map(([k, [icon, name, desc]]) => `
          <button type="button" class="goal-choice ${(q.goal || prev.goal) === k ? 'active' : ''}" data-action="goal-pick" data-g="${k}">
            <span class="gi" aria-hidden="true">${icon}</span><span class="grow"><b>${name}</b><span class="muted small">${desc}</span></span>
          </button>`).join('')}</div>
        ${foot}`;
    }
    if (q.step === 2) {
      const v = (k, d = '') => q[k] ?? prev[k] ?? d;
      const weight = v('weight', series.length ? series[series.length - 1].y : '');
      return `${head('About you')}
        <p class="muted small">Used to work out your calories. Stays in your account.</p>
        <form data-form="goal-about" class="stack" autocomplete="off">
          <div class="grid2">
            <label>Sex<select name="sex" required>
              <option value="m" ${v('sex') === 'm' ? 'selected' : ''}>Male</option>
              <option value="f" ${v('sex') === 'f' ? 'selected' : ''}>Female</option>
            </select></label>
            <label>Age<input name="age" type="number" inputmode="numeric" min="13" max="90" value="${v('age')}" required></label>
          </div>
          <div class="grid2">
            <label>Height (cm)<input name="height" type="number" inputmode="decimal" step="any" min="120" max="230" value="${v('height')}" required></label>
            <label>Weight (kg)<input name="weight" type="number" inputmode="decimal" step="any" min="30" max="300" value="${weight}" required></label>
          </div>
          <label>Training days a week<select name="activity" required>${ACTIVITY_DAYS.map(([k, label]) => `<option value="${k}" ${v('activity', 'moderate') === k ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
          ${q.goal === 'maintain' ? '' : `<label>Target weight (kg, optional)<input name="target" type="number" inputmode="decimal" step="any" min="30" max="300" value="${v('target') ?? ''}" placeholder="${q.goal === 'cut' ? 'e.g. 72' : 'e.g. 80'}"></label>`}
          <button class="btn primary block">Next</button>
        </form>
        ${foot}`;
    }
    const sug = L.suggestGoals(q);
    const how = { cut: `about 20 % under your maintenance of ~${sug.maint} kcal, to lose around 0.5 % of your weight a week`, bulk: `about 10 % over your maintenance of ~${sug.maint} kcal, for a slow, lean gain`, maintain: 'your maintenance calories' }[q.goal];
    return `${head('Your daily targets')}
      <p class="muted small">Calories are ${how}. Protein is ${q.goal === 'cut' ? '2.2' : '1.8'} g per kg of bodyweight. Change anything you like.</p>
      <form data-form="goal-finish" class="stack" autocomplete="off">
        <div class="grid3">
          <label>Calories<input name="cal" type="number" inputmode="numeric" min="800" max="10000" value="${sug.cal}" required></label>
          <label>Protein (g)<input name="protein" type="number" inputmode="numeric" min="10" max="500" value="${sug.protein}" required></label>
          <label>Water (ml)<input name="water" type="number" inputmode="numeric" min="500" max="10000" step="50" value="${sug.water}" required></label>
        </div>
        <button class="btn primary block">Start ${GOAL_ING[q.goal].toLowerCase()}</button>
      </form>
      ${foot}`;
  }

  // On Today when there's a goal but no weigh-in in the last week.
  function weighInNudge(p, t) {
    if (!p.goalPlan || p.body.some((b) => b.weight > 0 && b.date > L.addDays(t, -7))) return '';
    const what = { cut: 'your cut', bulk: 'your bulk', maintain: 'your weight' }[p.goalPlan.goal];
    return `<section class="card nudge">
        <div class="row"><span class="grow">⚖️ Weigh in this week to track ${what}.</span>
        <button class="btn small primary" data-action="weigh-in">Log weight</button></div>
      </section>`;
  }

  const PACE_BADGE = { on: ['ok', 'On track ✓'], fast: ['due', 'Too fast'], slow: ['due', 'Too slow'], wrong: ['expired', 'Wrong way'] };
  const PACE_TIP = {
    cut: { on: 'Right on pace. Keep it up.', fast: 'Losing this fast can cost muscle: eat about 200 kcal more a day.', slow: 'Eat about 200 kcal less a day, or walk 2–3k more steps.', wrong: 'You\'re gaining. Check your logged calories against your target, and weigh in at the same time each morning.' },
    bulk: { on: 'Right on pace. Keep it up.', fast: 'Gaining this fast is mostly fat: eat about 200 kcal less a day.', slow: 'Eat about 200 kcal more a day.', wrong: 'You\'re losing weight: eat about 300 kcal more a day.' },
    maintain: { on: 'Steady. Keep it up.', fast: 'You\'re gaining: eat about 200 kcal less a day.', wrong: 'You\'re losing: eat about 200 kcal more a day.' },
  };

  // Progress: where you are against your goal, your pace this month, and when you'll hit the target.
  function goalCard(p, t) {
    const plan = p.goalPlan;
    if (!plan) {
      return `<section class="card"><h2>Your goal</h2>
        <p class="muted">Choose cut, bulk or maintain and the app tracks your pace here.</p>
        <button class="btn block" data-action="goal-redo">Set my goal</button></section>`;
    }
    const series = L.bodySeries(p.body, 'weight');
    const now = series.length ? series[series.length - 1].y : plan.weight;
    const trend = L.weightTrend(p.body, t);
    const pace = L.GOAL_PACE[plan.goal];
    const range = plan.goal === 'maintain'
      ? `within ±${L.fmtW(round1(now * 0.0025))} kg a week`
      : `${plan.goal === 'cut' ? 'lose' : 'gain'} ${L.fmtW(round1((now * Math.abs(plan.goal === 'cut' ? pace.max : pace.min)) / 100))}–${L.fmtW(round1((now * Math.abs(plan.goal === 'cut' ? pace.min : pace.max)) / 100))} kg a week`;
    const status = trend == null ? null : L.paceStatus(plan.goal, trend, now);
    let target = '';
    if (plan.target) {
      const togo = L.round2(plan.target - now);
      const eta = trend == null ? null : L.targetEta(now, plan.target, trend, t);
      target = Math.abs(togo) < 0.1
        ? `<p>🎉 Target of ${L.fmtW(plan.target)} kg reached. Time for a new goal?</p>`
        : `<p>🎯 <b>${L.fmtW(Math.abs(togo))} kg</b> to go to ${L.fmtW(plan.target)} kg${eta ? ` <span class="muted small">· about ${L.fmtDate(eta)} at this pace</span>` : ''}</p>`;
    }
    return `<section class="card" id="goal-card">
      <div class="card-head"><h2>${GOALS[plan.goal][0]} ${GOAL_ING[plan.goal]}</h2>${status ? `<span class="pill ${PACE_BADGE[status][0]}">${PACE_BADGE[status][1]}</span>` : ''}</div>
      <p><b>${L.fmtW(plan.weight)} → ${L.fmtW(now)} kg</b> <span class="muted small">${signed(L.round2(now - plan.weight), 'kg')} since ${L.fmtDate(plan.start)}</span></p>
      ${status
        ? `<p>This month: <b>${signed(trend, 'kg')} a week</b> <span class="muted small">(healthy: ${range})</span></p>
           <p class="muted small">${PACE_TIP[plan.goal][status]}</p>`
        : `<p class="muted small">Weigh in 3 or more times over a week to see your pace. Healthy: ${range}.</p>`}
      ${target}
      <button class="link small" data-action="goal-redo">Change goal</button>
    </section>`;
  }

  // ---------- Progress tab ----------
  const BODY_FIELDS = [['waist', 'Waist', 'cm'], ['chest', 'Chest', 'cm'], ['arms', 'Arms', 'cm'], ['thighs', 'Thighs', 'cm'], ['hips', 'Hips', 'cm'], ['fat', 'Body fat', '%']];
  const signed = (n, unit) => `${n > 0 ? '+' : n < 0 ? '−' : '±'}${L.fmtW(Math.abs(n))} ${unit}`;

  function bodyCard(p, t) {
    const series = L.bodySeries(p.body, 'weight');
    const latest = series[series.length - 1];
    const change = L.bodyChange(p.body, 'weight', t, 30);
    const todays = p.body.find((b) => b.date === t) || {};
    const measured = BODY_FIELDS.map(([key, name, unit]) => {
      const s = L.bodySeries(p.body, key);
      if (!s.length) return '';
      const last = s[s.length - 1];
      const diff = s.length > 1 ? ` <span class="muted small">${signed(L.round2(last.y - s[0].y), unit)} since ${L.fmtDate(s[0].x)}</span>` : '';
      return `<li><span class="grow">${name}</span><b>${L.fmtW(last.y)} ${unit}</b>${diff}</li>`;
    }).join('');
    return `<section class="card" id="body-card">
      <div class="card-head"><h2>Body weight</h2>${change ? `<span class="pill">${signed(change.change, 'kg')} in 30 days</span>` : ''}</div>
      <div class="water-amount"><b>${latest ? L.fmtW(latest.y) : '–'}</b> kg${latest ? ` <span class="muted small">· ${latest.x === t ? 'today' : L.relDay(latest.x, t)}</span>` : ''}</div>
      ${series.length >= 2
        ? GymCharts.line({ points: series.slice(-90), color: 'var(--water)', fmtY: (v) => `${L.fmtW(L.round2(v))} kg`, label: 'Body weight over time' })
        : '<p class="muted small">Log your weight on a few days to see the trend. Same time of day (e.g. in the morning) gives the fairest comparison.</p>'}
      <form data-form="body" class="stack body-form" autocomplete="off">
        ${stepper('bw-weight', 'weight', 'Today\'s weight (kg)', todays.weight ?? latest?.y ?? '', 0.1, 'inputmode="decimal" step="any" min="20" max="400"')}
        <details class="measure" ${BODY_FIELDS.some(([k]) => todays[k]) ? 'open' : ''}>
          <summary>Measurements (optional)</summary>
          <div class="grid2">${BODY_FIELDS.map(([key, name, unit]) => `<label>${name} (${unit})<input name="${key}" type="number" inputmode="decimal" step="any" min="0" max="${key === 'fat' ? 70 : 300}" value="${todays[key] ?? ''}"></label>`).join('')}</div>
        </details>
        <button class="btn primary block">Save for today</button>
      </form>
      ${measured ? `<div class="sub muted small">Latest measurements</div><ul class="list compact">${measured}</ul>` : ''}
    </section>`;
  }

  function liftCard(p) {
    const recent = new Map();
    for (const w of p.workouts) if (L.workingSets(w.sets).length && (recent.get(w.exId) || '') < w.date) recent.set(w.exId, w.date);
    const ids = [...recent].sort((a, b) => b[1].localeCompare(a[1])).map(([id]) => id);
    if (!ids.length) {
      return '<section class="card"><h2>Strength</h2><p class="muted">Log a workout and your strength trend shows up here.</p></section>';
    }
    const exId = ids.includes(ui.progressEx) ? ui.progressEx : ids[0];
    const ex = exById(p, exId);
    const f = fieldsOf(ex);
    const series = L.liftSeries(p.workouts, exId, f);
    const weighted = f === 'wr' && p.workouts.some((w) => w.exId === exId && L.workingSets(w.sets).some((s) => s.w > 0));
    const fmtY = f === 'wr' ? (weighted ? (v) => `${L.fmtW(Math.round(v * 10) / 10)} kg` : (v) => `${Math.round(v)} reps`) : (v) => L.fmtDur(v);
    const lowerBetter = L.isForTime(f);
    const caption = f === 'wr'
      ? (weighted ? 'Estimated 1-rep max per session, from your best set.' : 'Most reps in one set, per session.')
      : lowerBetter ? 'Best time per session. Lower is better.' : 'Longest time per session.';
    const ys = series.map((s) => s.y);
    const best = lowerBetter ? Math.min(...ys) : Math.max(...ys);
    const delta = series.length > 1 ? series[series.length - 1].y - series[0].y : 0;
    const better = lowerBetter ? delta < 0 : delta > 0;
    const trend = series.length > 1 && delta
      ? `<span class="pill ${better ? 'ok' : ''}">${better ? '▲' : '▼'} ${lowerBetter ? L.fmtDur(Math.abs(delta)) + (better ? ' faster' : ' slower') : signed(Math.round(delta * 10) / 10, weighted ? 'kg' : 'reps')}</span>` : '';
    return `<section class="card">
      <div class="card-head"><h2>Strength</h2>${trend}</div>
      <label>Exercise<select name="progress-ex" data-pref="progress-ex">${ids.map((id) => `<option value="${esc(id)}" ${id === exId ? 'selected' : ''}>${esc(exById(p, id).name)}</option>`).join('')}</select></label>
      <p class="muted small chart-caption">${caption} Best: <b>${fmtY(best)}</b> · ${plural(series.length, 'session')}.</p>
      ${series.length >= 2 ? GymCharts.line({ points: series, color: 'var(--accent)', fmtY, label: `${ex.name}: ${caption}` }) : '<p class="muted small">Log this exercise once more to see a trend.</p>'}
    </section>`;
  }

  function volumeCard(p, t) {
    const weeks = L.weeklyVolume(p.workouts, t, 8);
    const fmtKg = (v) => (v >= 1000 ? `${L.fmtW(Math.round(v / 100) / 10)}k kg` : `${Math.round(v)} kg`);
    const thisWeek = weeks[weeks.length - 1].y;
    const lastWeek = weeks[weeks.length - 2].y;
    return `<section class="card">
      <div class="card-head"><h2>Weekly volume</h2><span class="muted small">This week ${fmtKg(thisWeek)}${lastWeek ? ` · last ${fmtKg(lastWeek)}` : ''}</span></div>
      <p class="muted small chart-caption">Total weight lifted (kg × reps) each week. The last bar is this week so far.</p>
      ${weeks.some((w) => w.y > 0)
        ? GymCharts.bars({ points: weeks, color: 'var(--cal)', fmtY: fmtKg, fmtX: (x) => `${+x.slice(8)} ${L.fmtDate(x).slice(-3)}`, label: 'Weekly training volume', dim: true })
        : '<p class="muted small">Log weighted sets and your weekly volume shows up here.</p>'}
    </section>`;
  }

  function dailyCard(p, t) {
    const kinds = {
      protein: { name: 'Protein', color: 'var(--protein)', goal: p.goals.protein, unit: 'g', value: (d) => L.dayTotals(p.meals, d).protein },
      cal: { name: 'Calories', color: 'var(--cal)', goal: p.goals.cal, unit: 'kcal', value: (d) => L.dayTotals(p.meals, d).cal },
      steps: { name: 'Steps', color: 'var(--steps)', goal: p.goals.steps, unit: 'steps', value: (d) => L.stepsTotal(p.steps[d]) },
    };
    const k = kinds[ui.progressDaily] ? ui.progressDaily : 'protein';
    const kind = kinds[k];
    const points = L.dailySeries(14, t, kind.value);
    const fmtY = (v) => (v >= 10000 ? `${L.fmtW(Math.round(v / 100) / 10)}k` : `${fmtInt(v)}`) + (kind.unit === 'steps' ? '' : ` ${kind.unit}`);
    const logged = points.filter((x) => x.y > 0);
    const hit = logged.filter((x) => x.y >= kind.goal).length;
    const avg = logged.length ? logged.reduce((s, x) => s + x.y, 0) / logged.length : 0;
    return `<section class="card">
      <div class="card-head"><h2>Last 14 days</h2></div>
      <div class="seg" role="group" aria-label="Show">${Object.entries(kinds).map(([key, v]) => `<button class="seg-btn ${key === k ? 'active' : ''}" data-action="progress-daily" data-k="${key}" aria-pressed="${key === k}">${v.name}</button>`).join('')}</div>
      <p class="muted small chart-caption">${logged.length ? `Average ${fmtY(avg)} on logged days · goal hit on ${plural(hit, 'day')}.` : `Nothing logged in the last 14 days.`}</p>
      ${logged.length ? GymCharts.bars({ points, color: kind.color, fmtY, goal: kind.goal, goalLabel: `Goal ${fmtY(kind.goal)}`, label: `${kind.name} per day, last 14 days`, dim: true }) : ''}
    </section>`;
  }

  // Progress at a glance: four numbers and the overall strength line (see L.strengthIndex).
  function overviewCard(p, t) {
    const from30 = L.addDays(t, -29);
    const sessions = new Set(p.workouts.filter((w) => w.sets.length && w.date >= from30 && w.date <= t).map((w) => w.date)).size;
    const index = L.strengthIndex(p.workouts, t, 12);
    const strength = index.length ? index[index.length - 1].y : null;
    const weight = L.bodyChange(p.body, 'weight', t, 30);
    const days = L.dailySeries(14, t, (d) => L.dayTotals(p.meals, d).protein);
    const proteinHit = days.filter((x) => x.y >= p.goals.protein).length;
    const pct = (v) => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${L.fmtW(Math.abs(Math.round(v * 10) / 10))} %`;
    const tile = (label, value, sub) => `<div class="tile"><span class="muted small">${label}</span><b>${value}</b><span class="muted small">${sub}</span></div>`;
    return `<section class="card">
      <div class="card-head"><h2>Overview</h2><span class="streak ${myStreak(p).count ? 'on' : ''}">${streakText(myStreak(p).count)}</span></div>
      <div class="tiles tiles-4">
        ${tile('Workouts', sessions, 'last 30 days')}
        ${tile('Strength', strength == null ? '–' : pct(strength), 'since you started')}
        ${tile('Weight', weight ? signed(weight.change, 'kg') : '–', '30 days')}
        ${tile('Protein goal', `${proteinHit}/14`, 'days hit')}
      </div>
      <h3 class="chart-title">Overall strength</h3>
      <p class="muted small chart-caption">Average gain of all your weighted lifts (estimated 1-rep max) since each one's first session, week by week.</p>
      ${index.length >= 2
        ? GymCharts.line({ points: index, color: 'var(--accent)', fmtY: pct, label: 'Overall strength gain, last 12 weeks' })
        : '<p class="muted small">Do the same lifts in two or more sessions and your overall strength line shows up here.</p>'}
    </section>`;
  }

  // ---------- Progress photos ----------
  function weightOnDate(p, date) {
    const rec = (p.body || []).find((b) => b.date === date && b.weight > 0);
    return rec ? `${L.fmtW(rec.weight)} kg` : '';
  }

  function photoImgHtml(p, ph, cls = '', alt = '') {
    if (!ph) return '';
    const url = GymPhotos.getCachedUrl(p.id, ph.path);
    const label = alt || `${GymPhotos.angleInfo(ph.angle).label} photo from ${L.fmtDate(ph.date)}`;
    return `<img class="${cls}" data-photo-path="${esc(ph.path)}" data-photo-id="${esc(ph.id)}" alt="${esc(label)}" ${url ? `src="${url}"` : 'hidden'} loading="lazy">`;
  }

  function photosTodayCard(p, t) {
    const day = L.photosOnDate(p.photos, t);
    const done = GymPhotos.ANGLES.filter((a) => !!day[a.id]).length;
    const pills = GymPhotos.ANGLES.map((a) => {
      const ok = !!day[a.id];
      return `<button class="photo-slot ${ok ? 'done' : ''}" data-action="photo-open-cam" data-angle="${a.id}" data-guided="0">
        <span>${ok ? '✓' : '○'}</span><b>${a.label}</b>
      </button>`;
    }).join('');
    return `<section class="card">
      <div class="card-head">
        <h2>Progress photos</h2>
        <button class="link" data-action="photo-goto">Compare →</button>
      </div>
      <div class="photo-today-row">${pills}</div>
      <p class="muted small">${done === 3 ? 'All 3 angles logged today ✓' : `${done} of 3 angles logged today. Same lighting & distance makes comparisons clear.`}</p>
      <button class="btn ${done === 3 ? '' : 'primary '}block" data-action="photo-open-cam" data-guided="1">
        📷 ${done === 3 ? 'Retake today\'s photos' : done ? 'Finish today\'s photos' : 'Take today\'s photos'}
      </button>
    </section>`;
  }

  function photosView(p, t) {
    const angle = L.PHOTO_ANGLES.includes(ui.photoAngle) ? ui.photoAngle : 'front';
    const pair = L.photoComparePair(p.photos, angle);
    const day = L.photosOnDate(p.photos, t);
    const dates = L.photoDates(p.photos);
    const unsynced = (p.photos || []).filter((ph) => !ph.synced).length;

    let compareBody;
    if (!pair) {
      compareBody = `<p class="muted small">No <b>${GymPhotos.angleInfo(angle).label}</b> photo logged yet. Take your first one today to start your comparison.</p>`;
    } else if (pair.same) {
      const w = weightOnDate(p, pair.first.date);
      compareBody = `<div class="photo-compare">
        <button class="photo-cmp-item" data-action="photo-view" data-id="${esc(pair.first.id)}">
          <div class="photo-frame">${photoImgHtml(p, pair.first)}<div class="photo-ph" data-photo-ph="${esc(pair.first.path)}">Loading…</div></div>
          <span class="photo-tag">First</span>
          <span class="muted small">${L.fmtDate(pair.first.date)}${w ? ` · ${w}` : ''}</span>
        </button>
        <div class="photo-cmp-item photo-cmp-empty">
          <button class="photo-frame photo-frame-btn" data-action="photo-open-cam" data-angle="${angle}" data-guided="0">
            <span class="photo-add-ico">📷</span>
            <span class="muted small">Log another ${GymPhotos.angleInfo(angle).label.toLowerCase()} photo on a later day to compare</span>
          </button>
          <span class="photo-tag">Latest</span>
          <span class="muted small">Waiting…</span>
        </div>
      </div>`;
    } else {
      const w1 = weightOnDate(p, pair.first.date);
      const w2 = weightOnDate(p, pair.latest.date);
      compareBody = `<p class="muted small photo-span"><b>${plural(pair.days, 'day')}</b> apart · ${plural(pair.count, 'photo')} total</p>
      <div class="photo-compare">
        <button class="photo-cmp-item" data-action="photo-view" data-id="${esc(pair.first.id)}">
          <div class="photo-frame">${photoImgHtml(p, pair.first)}<div class="photo-ph" data-photo-ph="${esc(pair.first.path)}">Loading…</div></div>
          <span class="photo-tag">First</span>
          <span class="muted small">${L.fmtDate(pair.first.date)}${w1 ? ` · ${w1}` : ''}</span>
        </button>
        <button class="photo-cmp-item" data-action="photo-view" data-id="${esc(pair.latest.id)}">
          <div class="photo-frame">${photoImgHtml(p, pair.latest)}<div class="photo-ph" data-photo-ph="${esc(pair.latest.path)}">Loading…</div></div>
          <span class="photo-tag latest">Latest</span>
          <span class="muted small">${L.fmtDate(pair.latest.date)}${w2 ? ` · ${w2}` : ''}</span>
        </button>
      </div>`;
    }

    const syncNote = !db.cloud?.uid || !GymCloud.configured
      ? 'Saved on this phone. Sign in under <b>More → Account & backup</b> to sync photos to the cloud.'
      : ui.photoSyncStatus === 'syncing' ? '☁️ Syncing photos…'
        : ui.photoSyncStatus === 'error' ? `<span class="warn-text">⚠️ ${esc(ui.photoSyncError)}</span> Photos are still saved safely on this phone.`
          : unsynced ? `☁️ ${plural(unsynced, 'photo')} waiting to upload.`
            : (p.photos || []).length ? '☁️ All photos synced to your account.' : '';

    const gallery = dates.length
      ? `<section class="card">
          <h2>History</h2>
          ${dates.map((d) => {
        const slots = L.photosOnDate(p.photos, d);
        const w = weightOnDate(p, d);
        return `<div class="photo-day">
              <div class="photo-day-head"><b>${L.fmtDate(d)}</b><span class="muted small">${w || L.relDay(d, t)}</span></div>
              <div class="photo-day-grid">${GymPhotos.ANGLES.map((a) => {
          const ph = slots[a.id];
          if (!ph) {
            return d === t
              ? `<button class="photo-thumb empty" data-action="photo-open-cam" data-angle="${a.id}" data-guided="0"><span>+</span><small>${a.short}</small></button>`
              : `<div class="photo-thumb missing"><small>${a.short}</small></div>`;
          }
          return `<button class="photo-thumb" data-action="photo-view" data-id="${esc(ph.id)}">
                  ${photoImgHtml(p, ph)}<div class="photo-ph" data-photo-ph="${esc(ph.path)}">…</div>
                  <span class="photo-thumb-lbl">${a.short}${ph.synced ? '' : ' •'}</span>
                </button>`;
        }).join('')}</div>
            </div>`;
      }).join('')}
        </section>`
      : '';

    return `<section class="card">
        <div class="card-head"><h2>First vs Latest</h2>${pair && !pair.same ? `<span class="pill ok">${plural(pair.days, 'day')}</span>` : ''}</div>
        <div class="seg" role="group" aria-label="Angle">${GymPhotos.ANGLES.map((a) => `<button class="seg-btn ${a.id === angle ? 'active' : ''}" data-action="photo-angle" data-angle="${a.id}" aria-pressed="${a.id === angle}">${a.label}</button>`).join('')}</div>
        ${compareBody}
      </section>
      <section class="card">
        <div class="card-head"><h2>Today's check-in</h2><span class="muted small">${L.fmtDate(t)}</span></div>
        <div class="photo-angle-list">${GymPhotos.ANGLES.map((a) => {
      const ok = !!day[a.id];
      return `<div class="photo-angle-row">
            <div class="grow">
              <b>${ok ? '✓ ' : ''}${a.label}</b>
              <p class="muted small">${a.tip}</p>
            </div>
            <button class="btn small ${ok ? '' : 'primary'}" data-action="photo-open-cam" data-angle="${a.id}" data-guided="0">${ok ? 'Retake' : 'Take'}</button>
          </div>`;
    }).join('')}</div>
        <button class="btn primary block" data-action="photo-open-cam" data-guided="1">📷 Start guided session (Front → Side → Back)</button>
        ${syncNote ? `<p class="muted small photo-sync-note">${syncNote}${db.cloud?.uid && GymCloud.configured && ui.photoSyncStatus !== 'syncing' ? ' <button class="link small" data-action="photo-sync">Sync now</button>' : ''}</p>` : ''}
      </section>
      ${gallery}`;
  }

  function muscleVolumeCard(p, t) {
    const rows = L.muscleSets(p.workouts, (id) => exById(p, id).group, t, 7);
    if (!rows.length) return '';
    const max = Math.max(16, ...rows.map((r) => r.sets));
    return `<section class="card">
      <div class="card-head"><h2>Weekly sets by muscle</h2><span class="muted small">Last 7 days</span></div>
      <p class="muted small chart-caption">Working sets only (warm-ups excluded). Most lifters grow best around 6–16 sets per muscle/week.</p>
      <div class="muscle-bars">${rows.map((r) => {
      const pct = Math.min(100, Math.round((r.sets / max) * 100));
      const zone = r.sets < 6 ? 'low' : r.sets <= 16 ? 'ok' : 'high';
      return `<div class="muscle-row">
          <span class="muscle-name">${esc(r.group)}</span>
          <div class="muscle-track"><span class="muscle-fill ${zone}" style="width:${pct}%"></span></div>
          <span class="muscle-val ${zone}">${r.sets}</span>
        </div>`;
    }).join('')}</div>
    </section>`;
  }

  const PROGRESS_TABS = { body: 'Body', photos: 'Photos', strength: 'Strength', volume: 'Volume', food: 'Nutrition' };
  function progressView(p) {
    const t = today();
    const k = PROGRESS_TABS[ui.progressTab] ? ui.progressTab : 'body';
    const detail = { body: () => bodyCard(p, t), photos: () => photosView(p, t), strength: () => liftCard(p) + muscleVolumeCard(p, t), volume: () => volumeCard(p, t), food: () => dailyCard(p, t) }[k]();
    return `<h1 class="page-title">Progress</h1>
      ${k === 'photos' ? '' : photosTodayCard(p, t)}
      ${overviewCard(p, t)}
      ${goalCard(p, t)}
      <div class="seg progress-tabs" role="group" aria-label="Details">${Object.entries(PROGRESS_TABS).map(([key, label]) => `<button class="seg-btn ${key === k ? 'active' : ''}" data-action="progress-tab" data-k="${key}" aria-pressed="${key === k}">${label}</button>`).join('')}</div>
      ${detail}`;
  }

  function suppsView(p) {
    const t = today();
    const days = Array.from({ length: 7 }, (_, i) => L.addDays(t, i - 6));
    const slots = L.suppSlots(p.supps);
    const grid = `<div class="table-wrap"><table class="grid-table">
      <thead><tr><th></th>${days.map((d) => `<th>${L.fmtDate(d).slice(0, 3)}<br><span class="muted">${L.parseYmd(d).getDate()}</span></th>`).join('')}</tr></thead>
      <tbody>${slots.map(({ supp, slot }) => `<tr><th>${esc(supp.name)}${slot ? `<div class="muted small">${L.fmt12(slot)}</div>` : ''}</th>${days.map((d) => {
      if (d < (supp.created || '')) return '<td class="na">–</td>';
      if (L.findTaken(p.suppLog, supp.id, slot, d)) return '<td class="yes">✓</td>';
      return `<td class="no">${d === t ? '' : '✕'}</td>`;
    }).join('')}</tr>`).join('')}</tbody>
    </table></div>`;

    return `<h1 class="page-title">Supplements</h1>
      <section class="card">
        <div class="card-head"><h2>Today</h2><span class="muted small">${L.fmtDate(t)}</span></div>
        ${suppChecklist(p, t)}
      </section>
      ${slots.length ? `<section class="card"><h2>Last 7 days</h2>${grid}</section>` : ''}
      <section class="card">
        <h2>Your stack</h2>
        <button class="btn primary block search-btn" data-action="open-supps">📋 Choose from ${SUPP_LIST.length} supplements</button>
        ${p.supps.length ? `<ul class="list">${p.supps.map((s) => `<li>
          <div class="grow"><b>${esc(s.name)}</b> <span class="muted">${esc(s.dose)}</span>
            ${s.brand || suppFood(s) ? `<div class="muted small">${esc(s.brand || '')}${s.brand && suppFood(s) ? ' · ' : ''}${suppFood(s) ? `${s.cal} kcal · ${s.protein} g protein, added to Diet when taken` : ''}</div>` : ''}
            <div class="muted small">${s.times.length ? s.times.map(L.fmt12).join(' & ') : `Any time${REMINDERS ? ', no reminder' : ''}`}</div></div>
          <button class="icon-btn small" data-action="del-supp" data-id="${esc(s.id)}" aria-label="Delete ${esc(s.name)}">✕</button>
        </li>`).join('')}</ul>` : ''}
        <form data-form="supp" class="stack" autocomplete="off">
          <div class="grid2">
            <label>Name<input name="name" autocomplete="off" required maxlength="30" placeholder="Creatine"></label>
            <label>Dose<input name="dose" maxlength="20" placeholder="5 g"></label>
          </div>
          <div class="grid2">
            <label>${REMINDERS ? 'Reminder time' : 'Time'}<input name="t1" type="time" value="09:00"></label>
            <label>2nd time (optional)<input name="t2" type="time"></label>
          </div>
          <details class="measure supp-food">
            <summary>🍽️ Brand, calories & protein (whey, gainers…)</summary>
            <div class="stack">
              <label>Product<select name="product">
                <option value="">Pick a brand to fill these in</option>
                ${p.products.length ? `<optgroup label="My products">${p.products.map((f, i) => `<option value="mine:${i}">${esc(foodName(f))} · ${esc(f.serving)}</option>`).join('')}</optgroup>` : ''}
                ${['Protein powders', 'Mass gainers', 'Protein bars'].map((cat) => `<optgroup label="${cat}">${FOOD_LIST.map((f, i) => (f.cat === cat ? `<option value="list:${i}">${esc(f.name)}</option>` : '')).join('')}</optgroup>`).join('')}
              </select></label>
              <label>Brand<input name="brand" maxlength="60" placeholder="e.g. MuscleBlaze Biozyme"></label>
              <div class="grid2">
                <label>Calories per dose<input name="cal" type="number" inputmode="numeric" min="0" max="3000" step="1"></label>
                <label>Protein per dose (g)<input name="protein" type="number" inputmode="decimal" min="0" max="300" step="0.1"></label>
              </div>
              <p class="muted small">Ticking it off adds these to Diet, so your calories and protein stay exact.</p>
            </div>
          </details>
          <button class="btn">Add supplement</button>
        </form>
      </section>`;
  }

  function notifSection() {
    const s = notifState();
    const status = {
      granted: GymNative.isNative ? '✅ Notifications are on. Reminders fire even with the app closed.' : '✅ Notifications are on.',
      denied: GymNative.isNative ? '🚫 Notifications are blocked. Allow them in Android Settings → Apps → Gym Tracker → Notifications.' : '🚫 Notifications are blocked. Allow them in your browser\'s site settings.',
      default: '🔕 Notifications are off.',
      unsupported: GymNative.isIos && !GymNative.isIosPwa
        ? '📲 Add this app to your Home Screen (Share → Add to Home Screen) to enable notifications.'
        : '🚫 This browser can\'t show notifications.',
    }[s];
    return `<p>${status}</p>
      ${s === 'default' ? '<button class="btn primary block" data-action="enable-notifs">Enable notifications</button>' : ''}
      ${s === 'granted' ? '<button class="btn" data-action="test-notif">Send a test notification</button>' : ''}`;
  }

  function moreView(p) {
    const { goals: g, waterRem: r, membership: m } = p;
    const ms = L.membershipStatus(m, today());
    const msText = {
      none: 'No expiry date set.',
      ok: `Paid until ${m.end && L.fmtDate(m.end)} (${plural(ms.daysLeft, 'day')} left).`,
      due: `Fees due: ends ${m.end && L.fmtDate(m.end)}.`,
      expired: `Expired on ${m.end && L.fmtDate(m.end)}.`,
    }[ms.state];
    const others = db.profiles.filter((x) => x.id !== p.id);

    const theme = themePref();
    const themeName = { dark: 'Dark', light: 'Light', system: 'Follows phone' }[theme];
    const streak = myStreak(p).count;
    return `<h1 class="page-title">Settings</h1>
      ${accountCard()}

      ${setGroup('You', [
      setRow('goals', '🎯', 'Profile & daily goals', `${p.goalPlan ? `${GOAL_ING[p.goalPlan.goal]} · ` : `${esc(p.name)} · `}${g.cal} kcal · ${g.protein} g protein`, `
        <div class="row goal-summary">
          <span class="grow">${p.goalPlan
          ? `${GOALS[p.goalPlan.goal][0]} <b>${GOAL_ING[p.goalPlan.goal]}</b>${p.goalPlan.target ? ` · target ${L.fmtW(p.goalPlan.target)} kg` : ''}`
          : '<span class="muted">No goal set yet</span>'}</span>
          <button type="button" class="btn small" data-action="goal-redo">${p.goalPlan ? 'Redo goal questions' : 'Set my goal'}</button>
        </div>
        <form data-form="goals" class="stack">
          <label>Name<input name="name" autocomplete="off" value="${esc(p.name)}" required maxlength="24"></label>
          <div class="grid2">
            <label>Calories (kcal)<input name="cal" type="number" inputmode="numeric" min="500" max="10000" value="${g.cal}" required></label>
            <label>Protein (g)<input name="protein" type="number" inputmode="numeric" min="10" max="500" value="${g.protein}" required></label>
          </div>
          <div class="grid2">
            <label>Water (ml)<input name="water" type="number" inputmode="numeric" min="500" max="10000" step="50" value="${g.water}" required></label>
            <label>Glass size (ml)<input name="glass" type="number" inputmode="numeric" min="50" max="2000" step="50" value="${g.glass}" required></label>
          </div>
          <label>Steps / day<input name="steps" type="number" inputmode="numeric" min="1000" max="50000" step="500" value="${g.steps}" required></label>
          <button class="btn primary">Save</button>
        </form>
        <p class="muted small">Rule of thumb for lifters: 1.6–2.2 g protein per kg of bodyweight.</p>
`),
      setRow('macros', '🥑', 'Carbs & fats tracking', p.macros.on ? `On · ${p.macros.carbs} g C · ${p.macros.fat} g F` : 'Off (calories & protein only)', `
        <form data-form="macros-cfg" class="stack">
          <label class="switch"><input type="checkbox" name="on" ${p.macros.on ? 'checked' : ''}><span>Track carbs & fats alongside calories and protein</span></label>
          <div class="grid2">
            <label>Carbs goal (g)<input name="carbs" type="number" inputmode="numeric" min="0" max="1000" value="${p.macros.carbs}" required></label>
            <label>Fat goal (g)<input name="fat" type="number" inputmode="numeric" min="0" max="500" value="${p.macros.fat}" required></label>
          </div>
          <button class="btn primary">Save</button>
        </form>
        <p class="muted small">Foods from Open Food Facts and USDA automatically fill carbs & fat when available.</p>
`),
    ])}

      ${setGroup('Training', [
      setRow('rest', '⏱', 'Rest timer', p.restTimer.on ? `On · ${L.fmtDur(p.restTimer.secs)} after each set` : 'Off', `
        <form data-form="rest-cfg" class="stack">
          <label class="switch"><input type="checkbox" name="on" ${p.restTimer.on ? 'checked' : ''}><span>Start a rest timer after each set</span></label>
          ${stepper('rest-secs', 'secs', 'Rest (seconds)', p.restTimer.secs, 15, 'inputmode="numeric" step="1" min="15" max="900" required')}
          <button class="btn primary">Save</button>
        </form>
        <p class="muted small">Common rests: 60–90 s for isolation work, 2–3 min for heavy compound lifts.</p>
`),
      setRow('tut', '⏳', 'Time under tension', p.tut.on ? `On · trims ${p.tut.trimStart} s + ${p.tut.trimEnd} s` : 'Off', `
        <form data-form="tut-cfg" class="stack">
          <label class="switch"><input type="checkbox" name="on" ${p.tut.on ? 'checked' : ''}><span>Time each set with a Start set button</span></label>
          <div class="grid2">
            ${stepper('tut-start', 'trimStart', 'Trim at start (s)', p.tut.trimStart, 1, 'inputmode="numeric" step="1" min="0" max="15" required')}
            ${stepper('tut-end', 'trimEnd', 'Trim at end (s)', p.tut.trimEnd, 1, 'inputmode="numeric" step="1" min="0" max="15" required')}
          </div>
          <button class="btn primary">Save</button>
        </form>
        <p class="muted small">Tap Start set, lift, tap Stop. The trims take off getting into position and re-racking, so only the working time counts. Each set then gets a time to beat next session.</p>
`),
      setRow('friends', '👥', 'Friends & workout sync', p.friends.length ? `${plural(p.friends.length, 'friend')}${streak ? ` · ${streakText(streak)}` : ''}` : 'See each other\'s streaks', `
        <p class="muted small">${p.friends.length ? `${plural(p.friends.length, 'friend')}${p.lead ? ' · 👑 you lead workouts' : ''}${followed(p) ? ` · syncing ${esc(followed(p).name)}'s workout` : ''}` : 'Add friends to see each other\'s streaks and sync workouts.'}</p>
        <button class="btn primary block" data-action="open-friends">Friends & workout sync</button>
`),
    ])}

      ${setGroup('Gym', [
      setRow('gym', '🏋️', 'Gym membership', msText, `
        <p class="${ms.state === 'ok' || ms.state === 'none' ? 'muted' : 'warn-text'}">${msText}</p>
        <form data-form="membership" class="stack">
          <div class="grid2">
            <label>Fees paid until<input name="end" type="date" value="${m.end}"></label>
            <label>Fee amount<input name="fee" inputmode="decimal" maxlength="12" value="${esc(m.fee)}" placeholder="1500"></label>
          </div>
          <div class="grid2">
            <label>Plan length (months)<input name="months" type="number" inputmode="numeric" min="1" max="24" value="${m.months}" required></label>
            <label>${REMINDERS ? 'Remind' : 'Warn'} days before<input name="warnDays" type="number" inputmode="numeric" min="0" max="30" value="${m.warnDays}" required></label>
          </div>
          <button class="btn primary">Save membership</button>
        </form>
        ${m.end ? `<button class="btn block" data-action="renew">Mark fees paid (+${plural(m.months, 'month')})</button>` : ''}
        ${m.payments.length ? `<div class="sub muted small">Payments</div><ul class="list compact">${m.payments.slice(0, 6).map((x) => `<li><span class="grow">${L.fmtDate(x.date)}</span><span class="muted small">${x.amount ? esc(x.amount) + ' · ' : ''}until ${L.fmtDate(x.until)}</span></li>`).join('')}</ul>` : ''}
`),
    ])}

      ${setGroup('App', [
      setRow('theme', '🌗', 'Theme', themeName, `
        <div class="seg" role="group" aria-label="Theme">${[['dark', '🌙 Dark'], ['light', '☀️ Light'], ['system', '📱 Phone']].map(([t, label]) => `<button class="seg-btn ${t === theme ? 'active' : ''}" data-action="theme" data-t="${t}" aria-pressed="${t === theme}">${label}</button>`).join('')}</div>
        <p class="muted small">${theme === 'system' ? 'Follows your phone\'s light / dark setting.' : 'Phone = follow your phone\'s light / dark setting.'}</p>
`),
      setRow('lock', '🔒', 'App lock', p.pass ? 'On' : 'Off', `
        <p class="muted small">${p.pass
          ? '🔒 The app asks for your password when it opens, or after 15 minutes in the background.'
          : 'Optional: set a password so nobody else using your phone can open your data.'}</p>
        <form data-form="password" class="stack" autocomplete="off">
          ${p.pass ? '<label>Current password<input name="current" type="password" required autocomplete="current-password"></label>' : ''}
          <div class="grid2">
            <label>${p.pass ? 'New password' : 'Password'}<input name="next" type="password" minlength="4" maxlength="64" autocomplete="new-password" ${p.pass ? '' : 'required'}></label>
            <label>Confirm<input name="confirm" type="password" maxlength="64" autocomplete="new-password" ${p.pass ? '' : 'required'}></label>
          </div>
          <button class="btn primary">${p.pass ? 'Change password' : 'Set password'}</button>
        </form>
        ${p.pass ? '<p class="muted small">To remove the password, enter the current one and leave the new fields empty.</p>' : '<p class="muted small">At least 4 characters. It can\'t be recovered if forgotten.</p>'}
`),
      setRow('watch', '⌚', 'Watch & heart rate', { off: 'Not connected', connecting: 'Connecting…', on: 'Connected', lost: 'Connection lost' }[hrm.status] || '', watchSection()),
      REMINDERS ? setRow('reminders', '🔔', 'Reminders', r.on ? `Water every ${r.every} min` : 'Water reminders off', `
        ${notifSection()}
        ${GymNative.isIos ? `<div class="sub-card">
          <h3>📱 iPhone Tips</h3>
          <ul class="muted small">
            <li><b>Steps:</b> Open Apple Health, check steps, then tap "Enter from watch".</li>
            <li><b>Notifications:</b> Work when the app is installed to your Home Screen.</li>
            <li><b>Heart rate:</b> Bluetooth watch sync is not supported in iOS browsers.</li>
            <li><b>Updates:</b> Close and reopen the app to apply the latest build.</li>
          </ul>
        </div>` : ''}
        <form data-form="water-rem" class="stack">
          <label class="switch"><input type="checkbox" name="on" ${r.on ? 'checked' : ''}><span>Water reminders</span></label>
          <div class="grid3">
            <label>Every (min)<input name="every" type="number" inputmode="numeric" min="15" max="240" step="5" value="${r.every}" required></label>
            <label>From<input name="from" type="time" value="${r.from}" required></label>
            <label>Until<input name="to" type="time" value="${r.to}" required></label>
          </div>
          <button class="btn primary">Save</button>
        </form>
        <div class="sub-card accent">
          <h3>⏰ Guaranteed Lockscreen Alarms</h3>
          <p class="muted small">Browser PWAs pause background timers when closed or locked. Tap below to sync your water and supplement schedule directly to your phone's <b>Calendar app</b> (Apple Calendar / Google Calendar) — alarms will ring with sound even with your phone locked or the app completely closed!</p>
          <button class="btn primary block" data-action="ics">📲 Sync Alarms to Phone Calendar</button>
        </div>
`) : '',
    ])}

      ${setGroup('Data', [
      setRow('data', '💾', 'Backup & restore', db.cloud?.uid ? 'Backed up to your account' : 'Export or restore a file', `
        <p class="muted small">${db.cloud?.uid
          ? 'Your logs are backed up to your account automatically. You can also keep a file copy.'
          : 'Your data lives on this phone only. Sign in at the top to back it up, or export a file now and then.'} Restoring a file on a new phone also keeps your friend code, so friends stay connected.</p>
        <div class="row">
          <button class="btn" data-action="export">Export backup</button>
          <label class="btn">Restore backup<input type="file" name="backup" accept="application/json,.json" data-import hidden></label>
        </div>
        ${others.length ? `<div class="sub muted small">Also saved on this phone from the earlier two-person version:</div>
          <ul class="list compact">${others.map((x) => `<li><span class="grow">${esc(x.name)}${x.pass ? ' 🔒' : ''}</span>
            ${x.pass ? '' : `<button class="btn small" data-action="export-other" data-id="${x.id}">Export</button>`}
            <button class="btn small" data-action="remove-other" data-id="${x.id}">Remove</button></li>`).join('')}</ul>` : ''}
        <button class="link small danger" data-action="del-profile">Erase all my data</button>
`),
    ])}`;
  }

  // Settings: titled groups of rows; tapping a row opens it (one at a time, ui.setOpen).
  const setGroup = (title, rows) => `<div class="set-group">${esc(title)}</div>${rows.join('')}`;
  function setRow(key, icon, title, summary, body) {
    const open = ui.setOpen === key;
    return `<section class="card ex-card set-row ${open ? 'open' : ''}" id="set-${key}">
        <button class="ex-head" data-action="set-open" data-k="${key}" aria-expanded="${open}">
          <span class="set-ico" aria-hidden="true">${icon}</span>
          <div class="grow"><h3>${title}</h3><div class="muted small">${summary}</div></div>
          <span class="chev">${open ? '▴' : '▾'}</span>
        </button>
        ${open ? `<div class="set-body">${body}</div>` : ''}
      </section>`;
  }

  function lockView(p) {
    return `<section class="lock">
      <span class="avatar xl">${esc(initial(p.name))}</span>
      <h1>${esc(p.name)}</h1>
      <p class="muted">Enter your password to open the app.</p>
      <form data-form="unlock" class="stack" autocomplete="off">
        <input name="pw" type="password" required autocomplete="current-password" aria-label="Password" placeholder="Password" enterkeyhint="go">
        <button class="btn primary">Unlock</button>
      </form>
      <button class="link small danger forgot" data-action="forgot-pass">Forgot password?</button>
    </section>`;
  }

  // First screen while accounts are on and nobody is signed in: sign in (or create an account)
  // first, so logs are backed up from day one. Skipping lasts until the app is closed.
  const needsSignIn = () => GymCloud.configured && !db.cloud?.uid && !ui.loginSkipped;
  function signInView(p) {
    return `<section class="onboard">
      <img class="onboard-mark" src="icons/icon.svg" alt="" width="88" height="88">
      <h1>${p ? `Welcome back, ${esc(p.name)}` : 'Train. Track. Progress.'}</h1>
      <p class="muted">${p
        ? 'Sign in so your logs are backed up. Change phones and everything comes back when you sign in.'
        : 'Sign in to keep your workouts, meals and progress safe in your account, on any phone.'}</p>
      <div class="card">${accountForm(false)}</div>
      <button class="link" data-action="login-skip">${p ? 'Not now' : 'Use without an account'}</button>
    </section>`;
  }

  function onboardingView() {
    return `<section class="onboard">
      <img class="onboard-mark" src="icons/icon.svg" alt="" width="88" height="88">
      <h1>Train. Track. Progress.</h1>
      <p class="muted">Workouts with progressive overload, meals and protein, water, steps, supplements and gym fees, all in one place.</p>
      <form data-form="onboard" class="card stack">
        <label>Your name<input name="a" required maxlength="24" placeholder="e.g. Jai" autocomplete="given-name"></label>
        <button class="btn primary">Let's go</button>
      </form>
      ${googleBtn()}
      ${GymCloud.configured ? '<button class="btn block" data-action="cloud-signin-sheet">I already have an account: sign in</button>' : ''}
      <p class="muted small">Training with friends? Add them later to see each other's streaks and sync workouts.</p>
    </section>`;
  }

  // ---------- Sheets ----------
  // Hybrid days list HYROX, running and conditioning first.
  const pickerGroups = (type) => (type === 'hybrid' ? [...L.HYBRID_GROUPS, ...L.STRENGTH_GROUPS] : [...L.STRENGTH_GROUPS, ...L.HYBRID_GROUPS]);

  function pickListHtml(p, q) {
    const query = (q || '').trim().toLowerCase();
    const order = pickerGroups(dayType(p, ui.date));
    const rank = (g) => (order.includes(g) ? order.indexOf(g) : -1);
    // A search looks through every group; otherwise the selected group chip filters.
    const list = allExercises(p)
      .filter((e) => (query ? e.name.toLowerCase().includes(query) : ui.pickGroup === 'All' || e.group === ui.pickGroup))
      .sort((a, b) => rank(a.group) - rank(b.group));
    if (!list.length) return '<li class="muted pad">No match. Add it as a custom exercise below.</li>';
    let lastGroup = null;
    return list.map((e) => {
      const head = ui.pickGroup === 'All' && !query && e.group !== lastGroup ? `<li class="pick-head">${esc(e.group || 'Custom')}</li>` : '';
      lastGroup = e.group;
      const last = L.lastSession(p.workouts, e.id, ui.date);
      const info = last ? `${L.relDay(last.date, ui.date)} · ${setText(topSet(last.sets, e), e)}` : e.group;
      return `${head}<li><button class="pick ${last ? 'has-history' : ''}" data-action="add-ex" data-id="${esc(e.id)}"><span>${esc(e.name)}</span><span class="muted small">${esc(info)}</span></button></li>`;
    }).join('');
  }

  function pickerSheet(p) {
    const groups = ['All', ...pickerGroups(dayType(p, ui.date))];
    return `<div class="sheet-head"><h2>Add exercise</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <input class="search" type="search" id="ex-search" placeholder="Search ${allExercises(p).length} exercises" autocomplete="off" enterkeyhint="search">
      <div class="chips scroll" id="ex-groups">${groups.map((g) => `<button class="chip ${g === ui.pickGroup ? 'active' : ''}" data-action="pick-group" data-g="${g}">${g}</button>`).join('')}</div>
      <ul class="pick-list" id="ex-list">${pickListHtml(p, '')}</ul>
      <form data-form="custom-ex" class="custom-ex" autocomplete="off">
        <div class="muted small">Not in the list? Add your own:</div>
        <input name="name" autocomplete="off" placeholder="Exercise name" required maxlength="40">
        <div class="grid2">
          <select name="group" aria-label="Muscle group">${L.GROUPS.map((g) => `<option>${g}</option>`).join('')}</select>
          <select name="fields" aria-label="How it's logged">
            <option value="wr">Weight × reps</option>
            <option value="dt">Distance + time</option>
            <option value="rt">Reps + time</option>
            <option value="t">Time only</option>
          </select>
        </div>
        <button class="btn block">Add custom exercise</button>
      </form>`;
  }

  function historySheet(p, exId) {
    const ex = exById(p, exId);
    const f = fieldsOf(ex);
    const sessions = p.workouts.filter((w) => w.exId === exId && w.sets.length).sort((a, b) => b.date.localeCompare(a.date) || b.ts - a.ts);
    const tile = (label, val, sub) => `<div class="tile"><div class="muted small">${label}</div><b>${val}</b><div class="muted small">${sub}</div></div>`;
    let tiles = '';
    if (sessions.length && f === 'wr') {
      const pb = L.personalBests(p.workouts, exId);
      if (pb.heaviest) {
        tiles = tile('Heaviest', setText(pb.heaviest, ex), L.fmtDate(pb.heaviest.date))
          + (pb.best1rm ? tile('Est. 1-rep max', `${L.fmtW(pb.best1rm.v)} kg`, setText(pb.best1rm, ex)) : '')
          + tile('Most reps', setText(pb.mostReps, ex), L.fmtDate(pb.mostReps.date));
      }
    } else if (sessions.length) {
      const best = L.bestTimed(p.workouts, exId, f, '9999-12-31');
      const totalSets = sessions.reduce((n, s) => n + L.workingSets(s.sets).length, 0);
      tiles = (best ? tile(f === 't' ? 'Longest' : 'Best', setText(best.set, ex), L.fmtDate(best.date)) : '')
        + tile('Sessions', sessions.length, plural(totalSets, 'set'))
        + tile('Last', L.relDay(sessions[0].date, today()), L.fmtDate(sessions[0].date));
    }
    const body = sessions.length
      ? `${tiles ? `<div class="tiles">${tiles}</div>` : ''}
        <ul class="history">${sessions.map((s) => `<li>
          <div class="history-date"><b>${L.fmtDate(s.date)}</b><span class="muted small">${L.relDay(s.date, today())}</span></div>
          <div class="sets-line">${s.sets.map((x) => `<span class="set-pill${x.warmup ? ' warmup' : ''}">${x.warmup ? 'W ' : ''}${setText(x, ex)}${x.rir != null ? ` · ${rirText(x)}` : ''}</span>`).join('')}</div>
        </li>`).join('')}</ul>`
      : '<p class="muted">No sets logged yet.</p>';
    return `<div class="sheet-head"><h2>${esc(ex.name)}</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>${body}`;
  }

  function foodRow(f, src, i) {
    const missing = f.cal == null || f.protein == null;
    // Countable foods show calories per piece ("54 kcal / biscuit"); the rest per serving.
    const pc = !missing && L.pieceInfo(f.serving);
    const each = pc && pc.count > 1;
    const hint = src === 'ifct' && f.local ? ` · ${localHint(f.local)}` : '';
    return `<li><button class="pick" data-action="food-pick" data-src="${src}" data-i="${i}">
        <span>${esc(foodName(f))}<span class="muted small block">${each ? `1 ${esc(pc.one)}${pc.size ? ` (${pc.size} ${pc.unit})` : ''}` : esc(f.serving + hint)}</span></span>
        <span class="muted small nowrap">${missing ? 'Add from label' : each ? `${Math.round(f.cal / pc.count)} kcal · ${L.round2(f.protein / pc.count)} g` : `${f.cal} kcal · ${f.protein} g`}</span>
      </button></li>`;
  }

  // Matches IFCT 2017 rows across English name, Hindi/regional names and food group, best hits first.
  function matchIfct(words) {
    const first = words[0];
    const hits = [];
    for (let i = 0; i < IFCT_LIST.length; i++) {
      const f = IFCT_LIST[i];
      const hay = `${f.name} ${f.local} ${f.groupName}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      const nm = f.name.toLowerCase();
      const loc = f.local.toLowerCase();
      const rank = nm.startsWith(first) ? 0 : loc.startsWith(first) ? 1 : nm.includes(first) ? 2 : 3;
      hits.push({ f, i, rank });
    }
    hits.sort((a, b) => a.rank - b.rank || a.f.name.localeCompare(b.f.name));
    return hits;
  }

  // Search covers My products, the built-in list and IFCT 2017; with no search, the chosen group and category.
  function foodListHtml(q) {
    const words = (q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length && ui.foodGroup === 'ifct') {
      const rows = IFCT_LIST.map((f, i) => ({ f, i })).filter(({ f }) => ui.foodCat === 'All' || f.groupName === ui.foodCat);
      let lastCat = null;
      return rows.map(({ f, i }) => {
        const head = ui.foodCat === 'All' && f.groupName !== lastCat ? `<li class="pick-head">${esc(f.groupName)}</li>` : '';
        lastCat = f.groupName;
        return head + foodRow(f, 'ifct', i);
      }).join('') || '<li class="muted pad">Nothing in this category.</li>';
    }
    const all = [...me().products.map((f, i) => ({ f: { ...f, cat: 'My products' }, src: 'mine', i })), ...FOOD_LIST.map((f, i) => ({ f, src: 'list', i }))];
    const list = words.length
      ? all.filter(({ f }) => words.every((w) => `${foodName(f)} ${f.cat}`.toLowerCase().includes(w)))
      : all.filter(({ f, src }) => (ui.foodGroup === 'mine' ? src === 'mine' : f.group === ui.foodGroup && (ui.foodCat === 'All' || f.cat === ui.foodCat)));
    const heads = words.length || (ui.foodGroup !== 'mine' && ui.foodCat === 'All');
    let lastCat = null;
    let html = list.map(({ f, src, i }) => {
      const head = heads && f.cat !== lastCat ? `<li class="pick-head">${esc(f.cat)}</li>` : '';
      lastCat = f.cat;
      return head + foodRow(f, src, i);
    }).join('');
    if (!words.length) {
      return html || '<li class="muted pad">Products you add or scan are saved here, ready for next time.</li>';
    }
    const ifct = matchIfct(words);
    const ifctHtml = ifct.length
      ? `<li class="pick-head">IFCT 2017 · Indian foods (per 100 g${ifct.length > IFCT_SEARCH_CAP ? `, top ${IFCT_SEARCH_CAP} of ${ifct.length}` : ''})</li>`
        + ifct.slice(0, IFCT_SEARCH_CAP).map(({ f, i }) => foodRow(f, 'ifct', i)).join('')
      : '';
    const web = webResultsHtml(q.trim());
    if (!list.length && !ifct.length) {
      return (web || '<li class="muted pad">Not in the app\'s list.</li>')
        + '<li class="muted pad">Not in the offline list — tap <b>＋ Add a product</b> if needed.</li>';
    }
    return html + ifctHtml + web;
  }

  function webResultsHtml(q) {
    const w = ui.web;
    if (q.length < 2) return '';
    if (!w || w.q !== q) {
      return q.length >= WEB_MIN && navigator.onLine !== false ? '<li class="muted pad">🌐 Searching online databases…</li>'
        : `<li><button class="pick web-search" data-action="food-web"><span>🌐 Search online for “${esc(q)}”</span></button></li>`;
    }
    if (w.status === 'loading') return '<li class="muted pad">🌐 Searching online databases…</li>';
    if (w.status === 'error') return '<li class="muted pad">Couldn\'t search online right now (no internet, or the food database is busy). <button class="link" data-action="food-web">Try again</button></li>';
    const whole = w.whole || [];
    const items = w.items || [];
    const branded = w.branded || [];
    if (!items.length && !whole.length && !branded.length) return '<li class="muted pad">Nothing found online either. Tap <b>＋ Add a product</b> and copy it from the label.</li>';
    return (whole.length ? `<li class="pick-head">Online · Whole foods (USDA, per 100 g)</li>${whole.map((f, i) => foodRow(f, 'web', i)).join('')}` : '')
      + (items.length ? `<li class="pick-head">Online · Packaged (Open Food Facts)</li>${items.map((f, i) => foodRow(f, 'web', whole.length + i)).join('')}` : '')
      + (branded.length ? `<li class="pick-head">Online · Branded (USDA)</li>${branded.map((f, i) => foodRow(f, 'web', whole.length + items.length + i)).join('')}` : '');
  }
  // Online search starts by itself once the search has this many letters and you pause typing.
  const WEB_MIN = 3;
  let webTimer = null;

  // Per-100 g foods step by 10 g; everything else by half servings.
  const qtyStep = (f) => (/^100 (g|ml)$/.test(f.serving) ? 0.1 : 0.5);
  const foodTotal = (f, qty) => `<b>${Math.round(f.cal * qty)} kcal</b> · <b>${L.round2(f.protein * qty)} g</b> protein`;
  // Foods whose serving is a count ("3 biscuits (34 g)") can be logged by the piece.
  const byPiece = () => ui.foodUnit === 'piece' && !!ui.foodPieces;
  const foodServings = () => (byPiece() ? ui.foodQty / ui.foodPieces.count : ui.foodQty);
  const pieceText = (n, pc) => `${n} ${n === 1 ? pc.one : pc.many}${pc.size ? ` (${L.round2(n * pc.size)} ${pc.unit})` : ''}`;
  const capFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function foodSheet() {
    const close = '<button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button>';
    const head = (title) => `<div class="sheet-head"><button class="icon-btn" data-action="food-back" aria-label="Back to list">‹</button><h2 class="grow">${title}</h2>${close}</div>`;
    if (ui.foodView === 'pick') {
      const f = ui.foodPick;
      const type = ui.mealType || defaultMealType();
      const pc = ui.foodPieces;
      const piece = byPiece();
      const step = piece ? 1 : qtyStep(f);
      const units = piece ? pc.many : 'servings';
      return `${head(esc(foodName(f)))}
        ${pc && pc.count > 1
          ? `<p class="per-piece">1 ${esc(pc.one)}${pc.size ? ` (${pc.size} ${pc.unit})` : ''} = <b>${L.round2(f.cal / pc.count)} kcal</b> · <b>${L.round2(f.protein / pc.count)} g</b> protein</p>
            <p class="muted small">Pack serving: ${esc(f.serving)} = ${f.cal} kcal</p>`
          : `<p class="muted">1 serving = ${esc(f.serving)} · ${f.cal} kcal · ${f.protein} g protein</p>`}
        ${f.src === 'web' ? `<p class="muted small">From ${esc(f.source || 'Open Food Facts')}. It's saved to ⭐ Mine when you add it.</p>` : ''}
        ${f.src === 'ifct' ? `<p class="muted small">Official ICMR-NIN IFCT 2017 (${esc(f.groupName)})${f.local ? ` · Also known as: ${esc(localHint(f.local))}` : ''}.</p>` : ''}
        ${pc && pc.count > 1 ? `<div class="seg" role="group" aria-label="Count by">${[['piece', capFirst(pc.many)], ['serving', 'Servings']].map(([u, label]) => `<button class="seg-btn ${u === ui.foodUnit ? 'active' : ''}" data-action="food-unit" data-u="${u}" aria-pressed="${u === ui.foodUnit}">${esc(label)}</button>`).join('')}</div>` : ''}
        <div class="field">
          <span class="field-label">How many ${esc(units)}</span>
          <div class="stepper qty">
            <button type="button" data-action="food-qty" data-d="${-step}" aria-label="Fewer ${esc(units)}">−</button>
            <output id="food-qty">${ui.foodQty}</output>
            <button type="button" data-action="food-qty" data-d="${step}" aria-label="More ${esc(units)}">+</button>
          </div>
        </div>
        <p class="food-total" id="food-total">${foodTotal(f, foodServings())}</p>
        <label>Meal<select id="food-meal">${MEAL_TYPES.map((t) => `<option ${t === type ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        <button class="btn primary block" data-action="food-add">Add to ${ui.date === today() ? 'today' : L.fmtDate(ui.date)}</button>
        ${f.src === 'mine' ? '<button class="link small block-link" data-action="product-edit">✏️ Edit this product</button>' : ''}`;
    }
    if (ui.foodView === 'scan') {
      return `${head('Scan a barcode')}
        <div class="scan-box"><video id="scan-video" playsinline muted></video><div class="scan-frame"></div></div>
        <p class="muted small center" id="scan-status">Starting the camera…</p>
        <form data-form="barcode" class="row" autocomplete="off">
          <input name="code" inputmode="numeric" pattern="[0-9]{8,14}" maxlength="14" required placeholder="Or type the barcode number" aria-label="Barcode number">
          <button class="btn">Look up</button>
        </form>`;
    }
    if (ui.foodView === 'product') {
      const d = ui.productDraft || {};
      return `${head(d.id ? 'Edit product' : 'Add a product')}
        ${ui.productNote ? `<p class="lead-note">${ui.productNote}</p>` : ''}
        <form data-form="product" class="stack" autocomplete="off">
          <label>Product<input name="name" required maxlength="60" value="${esc(d.name || '')}" placeholder="e.g. Biozyme Performance Whey"></label>
          <label>Brand<input name="brand" maxlength="40" value="${esc(d.brand || '')}" placeholder="e.g. MuscleBlaze"></label>
          <label>Serving<input name="serving" required maxlength="30" value="${esc(d.serving || '')}" placeholder="e.g. 1 scoop (33 g)"></label>
          <div class="grid2">
            <label>Calories (kcal)<input name="cal" type="number" inputmode="numeric" min="0" max="5000" step="1" required value="${d.cal ?? ''}"></label>
            <label>Protein (g)<input name="protein" type="number" inputmode="decimal" min="0" max="500" step="0.1" required value="${d.protein ?? ''}"></label>
          </div>
          <p class="muted small">Copy them from the nutrition label, per serving. Write a countable serving like “3 biscuits (34 g)” to log it by the piece later.${d.code ? ` Barcode ${esc(d.code)}.` : ''}</p>
          <button class="btn primary">Save product</button>
          ${d.id ? `<button type="button" class="link danger small" data-action="product-del" data-id="${esc(d.id)}">Delete this product</button>` : ''}
        </form>`;
    }
    const cats = FOOD_GROUPS[ui.foodGroup][1];
    return `<div class="sheet-head"><h2>Foods & brands</h2>${close}</div>
      ${ui.foodNote ? `<p class="lead-note">${ui.foodNote}</p>` : ''}
      <input class="search" type="search" id="food-search" value="${esc(ui.foodQuery)}" placeholder="Search ${FOOD_LIST.length + IFCT_LIST.length} foods: roti, palak, Dairy Milk…" autocomplete="off" enterkeyhint="search">
      <div class="row food-tools">
        <button class="btn small grow" data-action="food-scan">📷 Scan barcode</button>
        <button class="btn small grow" data-action="product-new">＋ Add a product</button>
      </div>
      <div class="seg food-tabs" role="group" aria-label="Food list">${Object.entries(FOOD_GROUPS).map(([g, [label]]) => `<button class="seg-btn ${g === ui.foodGroup ? 'active' : ''}" data-action="food-group" data-g="${g}" aria-pressed="${g === ui.foodGroup}">${label}</button>`).join('')}</div>
      ${cats ? `<div class="chips scroll" id="food-cats">${['All', ...Object.keys(cats)].map((c) => `<button class="chip ${c === ui.foodCat ? 'active' : ''}" data-action="food-cat" data-c="${esc(c)}">${esc(c)}</button>`).join('')}</div>` : ''}
      <ul class="pick-list" id="food-list">${foodListHtml(ui.foodQuery)}</ul>
      <p class="muted small">Includes offline Indian foods (IFCT 2017, ICMR-NIN) plus online USDA & Open Food Facts search. Check your pack for exact label values.</p>`;
  }

  // ---------- Online foods (Open Food Facts, then USDA FoodData Central) ----------
  const OFF_FIELDS = 'code,product_name,product_name_en,generic_name,brands,serving_size,serving_quantity,quantity,nutriments';
  // Optional personal key (https://fdc.nal.usda.gov/api-key-signup.html) replaces DEMO_KEY for higher limits.
  const USDA_KEY = encodeURIComponent(window.USDA_API_KEY || 'DEMO_KEY');
  const USDA_SEARCH = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${USDA_KEY}&dataType=Branded`;
  // Whole foods (raw and cooked ingredients, per 100 g), which Open Food Facts mostly lacks.
  const USDA_WHOLE = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${USDA_KEY}&dataType=Foundation,SR%20Legacy&pageSize=12`;
  const complete = (f) => !!f && f.cal != null && f.protein != null;
  const dedupeFoods = (arr) => {
    const seen = new Set();
    return arr.filter((f) => {
      const k = (f.code && f.code.length >= 8 ? f.code : `${f.brand || ''}|${f.name}`).toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  // fetch → { ok, json }, given up after 15 s or when `signal` aborts.
  async function getJson(url, signal) {
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    signal?.addEventListener('abort', stop);
    const timer = setTimeout(stop, 15000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      return { ok: res.ok, json: await res.json() };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }

  // Packaged foods from Open Food Facts (India first, falling back to World even if India errors)
  // in `items`, whole foods from USDA in `whole`, and USDA Branded fallback in `branded` when OFF
  // returns fewer than 5 complete hits.
  const webCache = new Map();
  let webCtrl = null;
  async function searchFoodsOnline(q) {
    const key = q.trim().toLowerCase();
    if (webCache.has(key)) return { status: 'done', ...webCache.get(key) };
    webCtrl?.abort();
    const ctrl = (webCtrl = new AbortController());
    const wholeP = getJson(`${USDA_WHOLE}&query=${encodeURIComponent(q)}`, ctrl.signal)
      .then(({ ok, json }) => (ok ? dedupeFoods((json.foods || []).map(L.usdaFood).filter(complete)).slice(0, 10) : null), () => null);
    let items = null;
    for (const host of ['in', 'world']) {
      try {
        const { ok, json } = await getJson(`https://${host}.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=24&fields=${OFF_FIELDS}`, ctrl.signal);
        if (!ok) continue;
        const parsed = dedupeFoods((json.products || []).map(L.offFood).filter(Boolean));
        if (parsed.length) { items = parsed; break; }
        items = [];
      } catch (e) {
        if (ctrl.signal.aborted) break;
      }
    }
    if (items) items.sort((a, b) => complete(b) - complete(a)); // complete labels first
    let branded = null;
    if (!ctrl.signal.aborted && (!items || items.filter(complete).length < 5)) {
      branded = await getJson(`${USDA_SEARCH}&pageSize=12&query=${encodeURIComponent(q)}`, ctrl.signal)
        .then(({ ok, json }) => (ok ? dedupeFoods((json.foods || []).map(L.usdaFood).filter(complete)).slice(0, 10) : null), () => null);
    } else {
      branded = [];
    }
    const whole = await wholeP;
    if (ctrl.signal.aborted) return { status: 'aborted', items: [], whole: [], branded: [] };
    if (!items && !whole && !branded) return { status: 'error', items: [], whole: [], branded: [] };
    const found = { items: items || [], whole: whole || [], branded: branded || [] };
    if (items && whole && branded) webCache.set(key, found); // a half-failed search is tried again next time
    return { status: 'done', ...found };
  }
  // Online results as listed: whole foods, packaged (OFF), then branded (USDA). Rows point into this list by index.
  const webList = () => [...(ui.web?.whole || []), ...(ui.web?.items || []), ...(ui.web?.branded || [])];

  // Open Food Facts by barcode, trying each way the code can be written (UPC-A / EAN-13 / UPC-E).
  // → { food, failed }: food is null when no listing has it; failed when the database couldn't be reached.
  async function offByBarcode(code) {
    const tries = await Promise.allSettled(L.barcodeVariants(code).map((c) =>
      getJson(`https://world.openfoodfacts.org/api/v2/product/${c}.json?fields=${OFF_FIELDS}`))); // "not found" is a 404 with { status: 0 }
    const hit = tries.find((t) => t.status === 'fulfilled' && t.value.json?.status === 1);
    if (hit) return { food: L.offFood({ ...hit.value.json.product, code }), failed: false };
    return { food: null, failed: tries.every((t) => t.status === 'rejected') };
  }

  // USDA's branded foods (mostly US and imported products, e.g. protein powders and bars).
  async function usdaByBarcode(code) {
    const { ok, json } = await getJson(`${USDA_SEARCH}&pageSize=3&query=${L.gtin14(code)}`);
    if (!ok) throw new Error('USDA lookup failed');
    const item = (json.foods || []).find((x) => L.gtin14(x.gtinUpc) === L.gtin14(code));
    return item ? L.usdaFood({ ...item, gtinUpc: code }) : null;
  }

  function refreshFoodList() {
    const list = document.getElementById('food-list');
    if (list && ui.foodView === 'list') list.innerHTML = foodListHtml(ui.foodQuery);
  }

  function showFood(f) {
    ui.foodPick = f;
    ui.foodPieces = L.pieceInfo(f.serving);
    ui.foodUnit = ui.foodPieces ? 'piece' : 'serving';
    ui.foodQty = 1; // 1 biscuit (or 1 serving) to start; + adds one at a time
    ui.foodView = 'pick';
    openSheet(foodSheet());
  }

  function editProduct(draft, note = '') {
    ui.productDraft = draft;
    ui.productNote = note;
    ui.foodView = 'product';
    openSheet(foodSheet());
  }

  // Adds or updates one of My products (matched by id, barcode, or same name and brand).
  function saveProduct(p, f) {
    const item = { name: f.name, brand: f.brand || '', serving: f.serving, cal: f.cal, protein: f.protein, code: f.code || '' };
    const key = foodName(item).toLowerCase();
    const old = p.products.find((x) => (f.id && x.id === f.id) || (item.code && x.code === item.code) || foodName(x).toLowerCase() === key);
    if (old) Object.assign(old, item);
    else p.products.unshift({ id: uid(), ...item });
    save();
    return old || p.products[0];
  }

  async function startScan() {
    const status = (msg) => { const el = $('#scan-status'); if (el) el.textContent = msg; };
    if (!GymScan.supported()) return status('This browser can\'t use the camera. Type the barcode number instead.');
    try {
      await GymScan.start($('#scan-video'), lookupBarcode, L.barcodeValid);
      status('Point the camera at the barcode on the pack.');
    } catch (e) {
      status(e?.name === 'NotAllowedError'
        ? 'Camera access is blocked. Allow the camera for this app in your phone\'s settings, or type the number.'
        : 'Couldn\'t start the scanner. Type the barcode number instead.');
    }
  }

  // Your saved products first (works offline), then Open Food Facts, then USDA. A product found
  // without calories is searched by name, so you can pick the closest match. Else: fill from the label.
  async function lookupBarcode(code) {
    const mine = me().products.find((x) => x.code && L.gtin14(x.code) === L.gtin14(code));
    if (mine) return showFood({ ...mine, src: 'mine' });
    const sheetOpen = () => isSheetOpen() && ui.foodView === 'scan';
    const status = (msg) => { const el = $('#scan-status'); if (el) el.textContent = msg; };
    status(`Looking up ${code}…`);
    let { food, failed } = await offByBarcode(code);
    if (!complete(food)) {
      if (sheetOpen()) status(food ? `Found ${foodName(food)}. Looking for its calories…` : 'Not in Open Food Facts. Checking the USDA database…');
      try {
        const usda = await usdaByBarcode(code);
        if (complete(usda) || !food) food = usda;
        failed = false;
      } catch (e) { /* offline, or USDA's demo limit is used up */ }
    }
    if (!sheetOpen()) return;
    buzz(20);
    if (complete(food)) return showFood({ ...food, src: 'web' });
    if (food) {
      // Same product (or its closest match) from a name search; picking one saves it under this barcode.
      const short = food.name.replace(/\b\d+([.,]\d+)?\s*(g|gm|grm|gms|kg|ml|l|ltr|pc|pcs)\b/gi, ' ').split(/\s+/).filter(Boolean).slice(0, 5).join(' ');
      const q = foodName({ ...food, name: short });
      status(`Found ${foodName(food)}. Searching for its calories…`);
      const result = await searchFoodsOnline(q);
      if (!sheetOpen()) return;
      const items = result.items.filter(complete).map((x) => ({ ...x, code }));
      if (items.length) {
        ui.foodView = 'list';
        ui.foodQuery = q;
        ui.web = { q, status: 'done', items };
        ui.foodNote = `Barcode ${esc(code)} is <b>${esc(foodName(food))}</b>, but its label isn't on file. Pick the matching product below (it's saved for next time), or <button class="link" data-action="barcode-label" data-code="${esc(code)}">add it from the label</button>.`;
        ui.barcodeFood = food;
        return openSheet(foodSheet());
      }
    }
    editProduct({ ...food, code }, failed
      ? 'Couldn\'t reach the food database. Add the product from its label once and it\'s saved for next time.'
      : food ? `Found <b>${esc(foodName(food))}</b>, but without calories or protein on file. Copy them from the label once and it's saved for next time.`
        : `Barcode ${esc(code)} isn't in Open Food Facts or the USDA database yet. Search its name in Foods & brands, or add it from the label once and it's saved for next time.`);
  }

  function suppListHtml(p, q) {
    const query = (q || '').trim().toLowerCase();
    const list = SUPP_LIST.map((s, i) => ({ s, i })).filter(({ s }) => !query || `${s.name} ${s.cat}`.toLowerCase().includes(query));
    if (!list.length) return '<li class="muted pad">No match. Close this and type it in yourself.</li>';
    let lastCat = null;
    return list.map(({ s, i }) => {
      const head = s.cat !== lastCat ? `<li class="pick-head">${esc(s.cat)}</li>` : '';
      lastCat = s.cat;
      const have = p.supps.some((x) => x.name.toLowerCase() === s.name.toLowerCase());
      return `${head}<li><button class="pick" data-action="supp-pick" data-i="${i}">
        <span>${esc(s.name)}${have ? ' <span class="accent-text">✓</span>' : ''}<span class="muted small block">${esc(s.note)}</span></span>
        <span class="muted small nowrap">${esc(s.dose)}</span>
      </button></li>`;
    }).join('');
  }

  function suppSheet(p) {
    return `<div class="sheet-head"><h2>Supplements</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <input class="search" type="search" id="supp-search" placeholder="Search: creatine, whey, D3…" autocomplete="off" enterkeyhint="search">
      <ul class="pick-list" id="supp-list">${suppListHtml(p, '')}</ul>
      <p class="muted small">Typical label doses. Follow the product label or your doctor.</p>`;
  }

  function plansSheet(p) {
    const entries = p.workouts.filter((w) => w.date === ui.date);
    const row = (plan, mine) => {
      const names = plan.ex.map((id) => exById(p, id).name);
      return `<li><div class="grow"><b>${DAY_META[plan.type]?.icon || ''} ${esc(plan.name)}</b>
          <div class="muted small">${esc(names.slice(0, 3).join(', '))}${names.length > 3 ? ` +${names.length - 3}` : ''}</div></div>
        <button class="btn small primary" data-action="plan-start" data-id="${esc(plan.id)}">Start</button>
        ${mine ? `<button class="icon-btn small" data-action="plan-del" data-id="${esc(plan.id)}" aria-label="Delete ${esc(plan.name)}">✕</button>` : ''}</li>`;
    };
    return `<div class="sheet-head"><h2>Workout plans</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <p class="muted small">Start a plan to add all its exercises ${ui.date === today() ? 'to today' : `to ${L.fmtDate(ui.date)}`}. Each one still shows your last time and today's goal.</p>
      ${p.plans.length ? `<div class="sub muted small">Your plans</div><ul class="list plan-list">${p.plans.map((x) => row(x, true)).join('')}</ul>` : ''}
      ${entries.length ? `<form data-form="plan-save" class="row plan-save" autocomplete="off">
          <input name="name" autocomplete="off" placeholder="Save ${plural(entries.length, 'exercise')} as… e.g. Push day" required maxlength="30">
          <button class="btn">Save</button>
        </form>` : '<p class="muted small">Tip: add exercises, then come back here to save them as your own plan.</p>'}
      <div class="sub muted small">Templates</div>
      <ul class="list plan-list">${L.PLAN_TEMPLATES.map((x) => row(x, false)).join('')}</ul>`;
  }

  function exSettingsSheet(p, exId) {
    const ex = exById(p, exId);
    const cfg = L.exerciseCfg(ex, p.exCfg[exId]);
    const avail = dbGym(p, ex)?.weights;
    return `<div class="sheet-head"><h2>${esc(ex.name)}</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <p class="muted small">Each session the goal is +1 rep per set. Once a set reaches the top of the range, the weight goes up by the step and reps drop back to the bottom.</p>
      <form data-form="ex-cfg" data-ex="${esc(exId)}" class="stack">
        <div class="grid3">
          <label>Min reps<input name="repMin" type="number" inputmode="numeric" min="1" max="100" value="${cfg.repMin}" required></label>
          <label>Max reps<input name="repMax" type="number" inputmode="numeric" min="1" max="100" value="${cfg.repMax}" required></label>
          <label>Step (kg)<input name="inc" type="number" inputmode="decimal" min="0" max="50" step="0.25" value="${cfg.inc}" required></label>
        </div>
        ${avail ? `<label>Dumbbells at your gym (kg)<input name="dbs" inputmode="decimal" autocomplete="off" placeholder="e.g. 12.5, 15, 17.5" value="${esc((p.dumbbells || []).map(L.fmtW).join(', '))}"></label>
        <p class="muted small">Dumbbell exercises step up to the next dumbbell your gym has. Known so far: ${avail.length ? avail.map(L.fmtW).join(', ') : 'none'} kg (weights you've logged count too). The step above is only used as a guess when no heavier one is known.</p>` : ''}
        <button class="btn primary">Save</button>
      </form>`;
  }

  function warmupSheet(p, entry) {
    const ex = exById(p, entry.exId);
    const cfg = L.exerciseCfg(ex, p.exCfg[ex.id]);
    const wEl = $(`#w-${entry.id}`);
    const last = L.lastSession(p.workouts, ex.id, entry.date);
    const target = L.overloadTargets(last, cfg, dbGym(p, ex))[0];
    const workW = L.round2(+(wEl?.value || target?.w || ex.w || 0));
    const barW = p.barbell?.bar ?? 20;
    const ramp = L.warmupRamp(workW, barW, cfg.inc || 2.5);
    if (!ramp.length) {
      return `<div class="sheet-head"><h2>Warm-up ramp</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
        <p class="muted">Enter a working weight above 0 kg first, then tap Warm-up ramp.</p>`;
    }
    return `<div class="sheet-head"><h2>Warm-up ramp</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <p class="muted small">Suggested progressive warm-ups for <b>${esc(ex.name)}</b> at <b>${L.fmtW(workW)} kg</b> (${L.fmtW(barW)} kg bar):</p>
      <ul class="list">${ramp.map((s, i) => `<li><span class="set-no warmup">W${i + 1}</span><b class="grow">${L.fmtW(s.w)} kg × ${s.r}</b><span class="muted small">${Math.round((s.w / workW) * 100)}%</span></li>`).join('')}</ul>
      <button class="btn primary block" data-action="warmup-add" data-id="${esc(entry.id)}" data-w="${workW}">Add ${plural(ramp.length, 'warm-up set')}</button>`;
  }

  function platesSheet(p, targetW, entryId) {
    const bar = p.barbell?.bar ?? 20;
    const plates = p.barbell?.plates || L.DEFAULT_PLATES;
    const res = L.calcPlates(targetW, bar, plates);
    const visual = res.perSide.length
      ? `<div class="bar-vis" aria-label="Plates per side">
          <div class="bar-shaft"></div>
          <div class="bar-collar"></div>
          <div class="bar-plates">${res.perSide.map((pl) => {
      const h = Math.max(24, Math.min(72, 22 + pl * 2));
      return `<span class="plate-pill p-${String(pl).replace('.', '_')}" style="height:${h}px">${L.fmtW(pl)}</span>`;
    }).join('')}</div>
        </div>`
      : '<p class="muted small center">Empty bar — no plates needed.</p>';
    return `<div class="sheet-head"><h2>Plate calculator</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <form data-form="plates-cfg" data-id="${esc(entryId || '')}" class="stack">
        <div class="grid2">
          <label>Target weight (kg)<input name="target" type="number" inputmode="decimal" step="0.5" min="0" max="500" value="${L.fmtW(targetW || 0)}" required></label>
          <label>Bar weight (kg)<select name="bar">${[20, 15, 10, 0].map((b) => `<option value="${b}" ${b === bar ? 'selected' : ''}>${b === 0 ? 'No bar (0 kg)' : `${b} kg`}</option>`).join('')}</select></label>
        </div>
        <label>Plates available (kg, one side)<input name="plates" autocomplete="off" value="${esc(plates.map(L.fmtW).join(', '))}"></label>
        <button class="btn small">Calculate & save bar</button>
      </form>
      <div class="plates-out">
        ${visual}
        <p class="center"><b>Each side:</b> ${res.perSide.length ? res.perSide.map((x) => `${L.fmtW(x)} kg`).join(' + ') : 'empty'}</p>
        <p class="muted small center">Total: <b>${L.fmtW(res.achieved)} kg</b>${res.remainder ? ` · ${L.fmtW(res.remainder)} kg short with these plates` : ''}</p>
      </div>`;
  }

  function editSetSheet(p, entry, i) {
    const s = entry.sets[i];
    if (!s) return '';
    const ex = exById(p, entry.exId);
    const f = fieldsOf(ex);
    const lift = f === 'wr';
    const rirVal = s.rir ?? '';
    return `<div class="sheet-head"><h2>Edit set</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <p class="muted small">${esc(ex.name)}</p>
      <form data-form="edit-set" data-id="${esc(entry.id)}" data-i="${i}" class="stack">
        <label class="switch"><input type="checkbox" name="warmup" ${s.warmup ? 'checked' : ''}><span>Warm-up set (excluded from PRs & volume)</span></label>
        <div class="grid2">
          ${f.includes('w') ? `<label>Weight (kg)<input name="w" type="number" inputmode="decimal" step="any" min="0" max="1000" value="${s.w ?? 0}"></label>` : ''}
          ${f.includes('d') ? `<label>Distance (m)<input name="d" type="number" inputmode="numeric" min="1" max="100000" value="${s.d ?? ''}" required></label>` : ''}
          ${f.includes('r') ? `<label>${ex.unit === 'cal' ? 'Calories' : 'Reps'}<input name="r" type="number" inputmode="numeric" min="1" max="1000" value="${s.r ?? ''}" required></label>` : ''}
          ${f.includes('t') ? `<label>Time (m:ss)<input name="t" type="text" inputmode="numeric" value="${s.t ? L.fmtDur(s.t) : ''}" required></label>` : ''}
        </div>
        ${lift ? `<label>RIR (main sets, optional)<select name="rir">
          <option value="" ${rirVal === '' ? 'selected' : ''}>None</option>
          ${[0, 1, 2, 3, 4].map((v) => `<option value="${v}" ${rirVal === v ? 'selected' : ''}>RIR ${rirLabel(v)}${v === 0 ? ' (failure)' : ''}</option>`).join('')}
        </select></label>` : ''}
        <button class="btn primary">Save changes</button>
        <button type="button" class="link danger small" data-action="del-set-sheet" data-id="${esc(entry.id)}" data-i="${i}">Delete this set</button>
      </form>`;
  }

  function exNoteSheet(p, exId) {
    const ex = exById(p, exId);
    const cur = p.exNotes?.[exId] || '';
    return `<div class="sheet-head"><h2>Form & machine note</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <p class="muted small">Pinned cue for <b>${esc(ex.name)}</b> — shown every session.</p>
      <form data-form="ex-note" data-ex="${esc(exId)}" class="stack">
        <label>Note<textarea name="note" rows="3" maxlength="200" placeholder="e.g. Seat height 4, pin hole 6, pause 1 s at bottom">${esc(cur)}</textarea></label>
        <button class="btn primary">Save note</button>
      </form>`;
  }

  function supersetSheet(p, entry) {
    const others = p.workouts.filter((w) => w.date === entry.date && w.id !== entry.id).sort((a, b) => a.ts - b.ts);
    const cur = entry.superset || '';
    return `<div class="sheet-head"><h2>Superset</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <p class="muted small">Pair <b>${esc(exById(p, entry.exId).name)}</b> with another exercise today. Logging the first exercise jumps to the next and starts rest only after the pair finishes.</p>
      <ul class="list">${others.map((o) => {
      const linked = cur && o.superset === cur;
      return `<li><div class="grow"><b>${esc(exById(p, o.exId).name)}</b>${o.superset ? ` <span class="badge ss">${esc(o.superset)}</span>` : ''}</div>
          <button class="btn small ${linked ? '' : 'primary'}" data-action="superset-link" data-a="${esc(entry.id)}" data-b="${esc(o.id)}">${linked ? 'Paired ✓' : 'Pair'}</button></li>`;
    }).join('')}</ul>
      ${cur ? `<button class="btn block danger" data-action="superset-clear" data-id="${esc(entry.id)}">Remove from superset ${esc(cur)}</button>` : ''}`;
  }

  function summaryText(p, s, date) {
    const lines = [
      `💪 ${p.name}'s Workout · ${L.fmtDate(date)}`,
      `${plural(s.exercises, 'exercise')} · ${plural(s.workingSets, 'working set')}${s.warmupSets ? ` (+${s.warmupSets} warm-up)` : ''}`,
    ];
    if (s.volume > 0) lines.push(`Volume: ${fmtInt(s.volume)} kg`);
    if (s.durationSecs >= 60) lines.push(`Time span: ${L.fmtDur(s.durationSecs)}`);
    if (s.prs.length) lines.push(`PRs: ${s.prs.map((x) => `${x.name} (${x.detail})`).join(', ')}`);
    return lines.join('\n');
  }

  function summarySheet(p, entries) {
    const s = L.sessionSummary(entries, (id) => exById(p, id), p.workouts);
    const tile = (label, value, sub = '') => `<div class="tile"><span class="muted small">${label}</span><b>${value}</b>${sub ? `<span class="muted small">${sub}</span>` : ''}</div>`;
    return `<div class="sheet-head"><h2>Workout summary</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <div class="tiles tiles-4">
        ${tile('Exercises', s.exercises)}
        ${tile('Working sets', s.workingSets, s.warmupSets ? `+${s.warmupSets} warm-up` : '')}
        ${tile('Volume', s.volume > 0 ? `${fmtInt(s.volume)} kg` : '–')}
        ${tile('PRs hit', s.prs.length || '0', s.durationSecs >= 60 ? L.fmtDur(s.durationSecs) : '')}
      </div>
      ${s.prs.length ? `<div class="sub muted small">Personal records 🏆</div><ul class="list compact">${s.prs.map((x) => `<li><b class="grow">${esc(x.name)}</b><span class="pill ok">${esc(x.detail)}</span></li>`).join('')}</ul>` : ''}
      <div class="row summary-actions">
        <button class="btn primary grow" data-action="summary-png">Save share card (PNG)</button>
        <button class="btn" data-action="summary-copy">Copy text</button>
      </div>`;
  }

  async function renderSummaryPng(p, date) {
    const entries = p.workouts.filter((w) => w.date === date).sort((a, b) => a.ts - b.ts);
    const s = L.sessionSummary(entries, (id) => exById(p, id), p.workouts);
    const c = document.createElement('canvas');
    c.width = 1080; c.height = 1080;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000000'; ctx.fillRect(0, 0, 1080, 1080);
    ctx.fillStyle = '#141416'; ctx.beginPath(); ctx.roundRect(56, 56, 968, 968, 48); ctx.fill();
    ctx.fillStyle = '#c8f53c'; ctx.font = '800 32px Manrope, sans-serif'; ctx.fillText('GYM TRACKER', 112, 146);
    ctx.fillStyle = '#ffffff'; ctx.font = '800 68px Manrope, sans-serif'; ctx.fillText(`${p.name}'s Workout`, 112, 240);
    ctx.fillStyle = '#9aa0a6'; ctx.font = '600 34px Manrope, sans-serif'; ctx.fillText(L.fmtDate(date), 112, 296);
    const stats = [
      ['EXERCISES', String(s.exercises)],
      ['WORKING SETS', String(s.workingSets)],
      ['VOLUME', s.volume > 0 ? `${fmtInt(s.volume)} kg` : '–'],
      ['PRs HIT', String(s.prs.length)],
    ];
    stats.forEach(([lbl, val], i) => {
      const x = 112 + (i % 2) * 440;
      const y = 370 + Math.floor(i / 2) * 200;
      ctx.fillStyle = '#1e1e22'; ctx.beginPath(); ctx.roundRect(x, y, 412, 168, 28); ctx.fill();
      ctx.fillStyle = '#9aa0a6'; ctx.font = '700 24px Manrope, sans-serif'; ctx.fillText(lbl, x + 32, y + 54);
      ctx.fillStyle = i === 3 && s.prs.length ? '#c8f53c' : '#ffffff';
      ctx.font = '800 58px Manrope, sans-serif'; ctx.fillText(val, x + 32, y + 128);
    });
    if (s.prs.length) {
      ctx.fillStyle = '#c8f53c'; ctx.font = '700 28px Manrope, sans-serif';
      ctx.fillText(`🏆 ${s.prs.slice(0, 2).map((x) => `${x.name} (${x.detail})`).join(' · ')}`, 112, 845);
    }
    ctx.fillStyle = '#6c727a'; ctx.font = '600 26px Manrope, sans-serif';
    ctx.fillText(s.warmupSets ? `Includes ${plural(s.warmupSets, 'warm-up set')} (excluded from volume)` : 'Consistent reps build real strength.', 112, 938);
    c.toBlob(async (blob) => {
      if (!blob) return toast('Could not generate share card.');
      const fileName = `workout-${date}.png`;
      if (navigator.canShare && navigator.canShare({ files: [new File([blob], fileName, { type: 'image/png' })] })) {
        try {
          await navigator.share({ files: [new File([blob], fileName, { type: 'image/png' })], title: 'Workout Summary' });
          return;
        } catch (e) { if (e?.name === 'AbortError') return; }
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = fileName; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Share card saved');
    }, 'image/png');
  }

  // The sheet slides up when it opens (CSS) and slides down before it hides. Re-filling an open
  // sheet (e.g. moving through the food screens) swaps its content without animating again.
  let sheetTimer = null;
  const isSheetOpen = () => !$('#sheet').hidden && !$('#sheet').classList.contains('closing');
  function openSheet(html) {
    GymScan.stop();
    stopPhotoCam();
    const s = $('#sheet');
    clearTimeout(sheetTimer);
    s.classList.remove('closing', 'dragging');
    s.firstElementChild.classList.remove('settle');
    s.firstElementChild.style.transform = '';
    s.firstElementChild.innerHTML = html;
    s.hidden = false;
    document.body.classList.add('no-scroll');
    updateSegThumbs(s);
  }
  function closeSheet() {
    GymScan.stop();
    stopPhotoCam();
    const s = $('#sheet');
    if (!isSheetOpen()) return;
    document.body.classList.remove('no-scroll');
    const fast = matchMedia('(prefers-reduced-motion: reduce)').matches;
    s.classList.add('closing');
    sheetTimer = setTimeout(() => {
      s.hidden = true;
      s.classList.remove('closing', 'dragging');
      s.firstElementChild.style.transform = '';
    }, fast ? 0 : 260);
  }

  // Drag the top of a sheet (grabber or title row) down to close it, like a phone's own sheets.
  function initSheetDrag() {
    const s = $('#sheet');
    const sheet = s.firstElementChild;
    let drag = null;
    sheet.addEventListener('pointerdown', (e) => {
      if (e.button || !isSheetOpen() || e.target.closest('button, input, select, textarea, a, label')) return;
      const nearTop = e.clientY - sheet.getBoundingClientRect().top < 34;
      if (!nearTop && !e.target.closest('.sheet-head')) return;
      drag = { id: e.pointerId, y0: e.clientY, t0: e.timeStamp, dy: 0 };
      s.classList.add('dragging');
      sheet.classList.remove('settle');
      sheet.setPointerCapture(e.pointerId);
    });
    sheet.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag.dy = Math.max(0, e.clientY - drag.y0);
      sheet.style.transform = `translateY(${drag.dy}px)`;
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const { dy, t0 } = drag;
      drag = null;
      const flick = dy > 30 && dy / Math.max(1, e.timeStamp - t0) > 0.6;
      if (dy > 120 || flick) {
        // Carry on from where the finger let go.
        sheet.classList.add('settle');
        sheet.style.transform = 'translateY(100%)';
        s.classList.add('closing');
        s.classList.remove('dragging');
        sheet.style.animation = 'none';
        document.body.classList.remove('no-scroll');
        GymScan.stop();
        clearTimeout(sheetTimer);
        sheetTimer = setTimeout(() => {
          s.hidden = true;
          s.classList.remove('closing');
          sheet.classList.remove('settle');
          sheet.style.transform = sheet.style.animation = '';
        }, 300);
      } else {
        s.classList.remove('dragging');
        sheet.classList.add('settle');
        sheet.style.transform = '';
      }
    };
    sheet.addEventListener('pointerup', end);
    sheet.addEventListener('pointercancel', end);
  }

  // ---------- Render ----------
  const VIEWS = { today: todayView, diet: dietView, workout: workoutView, progress: progressView, supps: suppsView, more: moreView };
  const TAB_ORDER = Object.keys(VIEWS); // same order as the dock

  // Once the big page title scrolls under the top bar, the bar shows it in small (One UI style).
  let titleWatch = null;
  function watchTitle() {
    titleWatch?.disconnect();
    const h = $('#view .page-title');
    const body = document.body;
    body.classList.toggle('has-title', !!h);
    $('#bar-title').textContent = !h ? '' : ui.tab === 'today' ? 'Today' : h.firstChild.textContent.trim();
    if (!h || !('IntersectionObserver' in window)) return body.classList.toggle('scrolled', scrollY > 8);
    const top = $('.topbar').offsetHeight;
    titleWatch = new IntersectionObserver(([e]) => body.classList.toggle('scrolled', !e.isIntersecting), { rootMargin: `-${top}px 0px 0px 0px` });
    titleWatch.observe(h);
  }

  // Switching tabs: slide toward the new tab where the browser can (View Transitions), else fade the cards in.
  function switchTab(tab) {
    const dir = TAB_ORDER.indexOf(tab) < TAB_ORDER.indexOf(ui.tab) ? 'back' : 'fwd';
    const go = () => {
      ui.tab = tab;
      ui.date = today();
      ui.openEx = null;
      render();
      window.scrollTo(0, 0);
    };
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (document.startViewTransition && !calm) {
      document.documentElement.dataset.dir = dir;
      document.startViewTransition(go);
      return;
    }
    go();
    if (calm) return;
    const view = $('#view');
    view.classList.add('view-enter');
    setTimeout(() => view.classList.remove('view-enter'), 650);
  }

  // Positions a sliding iOS thumb behind the active button inside every .seg control.
  // Remembers each group's previous position so switching slides smoothly even across re-renders.
  const segLast = new Map();
  function updateSegThumbs(scope = document) {
    scope.querySelectorAll('.seg').forEach((seg) => {
      const btns = [...seg.querySelectorAll('.seg-btn')];
      const active = seg.querySelector('.seg-btn.active');
      if (btns.length < 2 || !active) return;
      let thumb = seg.querySelector(':scope > .seg-thumb');
      if (!thumb) {
        thumb = document.createElement('span');
        thumb.className = 'seg-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        seg.prepend(thumb);
      }
      seg.classList.add('has-thumb');
      const key = seg.getAttribute('aria-label') || btns.map((b) => b.textContent.trim()).join('|');
      const prev = segLast.get(key);
      const next = { x: active.offsetLeft, w: active.offsetWidth };
      if (!next.w) return;
      if (prev && (prev.x !== next.x || prev.w !== next.w)) {
        thumb.style.transition = 'none';
        thumb.style.transform = `translateX(${prev.x}px)`;
        thumb.style.width = `${prev.w}px`;
        thumb.offsetWidth; // flush so the spring transition plays from prev → next
        thumb.style.transition = '';
      }
      thumb.style.transform = `translateX(${next.x}px)`;
      thumb.style.width = `${next.w}px`;
      segLast.set(key, next);
    });
  }

  function render() {
    const p = me();
    const chip = $('#profile-chip');
    const locked = !!p && isLocked(p);
    const signIn = !locked && needsSignIn();
    $('#tabs').hidden = !p || locked || signIn;
    chip.hidden = !p || locked || signIn;
    if (signIn) {
      $('#view').innerHTML = signInView(p);
    } else if (!p) {
      $('#view').innerHTML = onboardingView();
    } else if (locked) {
      $('#view').innerHTML = lockView(p);
      if (matchMedia('(pointer: fine)').matches) $('#view input[name="pw"]').focus();
    } else {
      chip.innerHTML = chipHtml(p);
      document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === ui.tab));
      $('#tabs').style.setProperty('--i', TAB_ORDER.indexOf(ui.tab));
      $('#view').innerHTML = VIEWS[ui.tab](p);
      // Re-check friends when their info is on screen; sooner on Workout when syncing someone.
      const maxAge = ui.tab === 'workout' && p.follow ? 15000 : 60000;
      if ((ui.tab === 'today' || ui.tab === 'workout') && p.friends.length && Date.now() - ui.friendsAt > maxAge) pollFriends();
      if (ui.tab === 'progress' && ui.progressTab === 'photos') hydratePhotoImages(p);
    }
    watchTitle();
    updateSegThumbs();
    updateLive(false);
    updateRest();
    updateWakeLock();
  }

  // Keep the screen on while the Workout tab is showing, counting steps, or running a rest timer.
  async function updateWakeLock() {
    const p = me();
    const want = 'wakeLock' in navigator && !document.hidden && !!p && !isLocked(p) && (ui.tab === 'workout' || !!db.restRun);
    if (want && !wakeLock) {
      wakeLock = 'pending';
      try {
        const lock = await navigator.wakeLock.request('screen');
        wakeLock = lock;
        lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
      } catch (e) {
        wakeLock = null;
      }
    } else if (!want && wakeLock && wakeLock !== 'pending') {
      const lock = wakeLock;
      wakeLock = null;
      lock.release().catch(() => { });
    }
  }

  function toast(html, ms = 3500) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.innerHTML = html;
    const box = $('#toasts');
    box.appendChild(el);
    while (box.children.length > 3) box.firstElementChild.remove();
    setTimeout(() => el.classList.add('out'), ms);
    setTimeout(() => el.remove(), ms + 400);
  }

  function download(name, text, type) {
    // The app can't download into the browser's folder: hand the file to the Android share sheet.
    if (GymNative.isNative) {
      GymNative.shareFile(name, text).catch(() => toast('Couldn\'t share the file.'));
      return;
    }
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Smart share or download for calendar alarms and files. On iOS/Android mobile browsers,
  // navigator.share with a .ics file opens the native Calendar app directly.
  async function shareOrDownloadFile(name, text, type) {
    if (GymNative.isNative) {
      GymNative.shareFile(name, text).catch(() => toast('Couldn\'t share the file.'));
      return;
    }
    const blob = new Blob([text], { type });
    if (navigator.share && typeof File !== 'undefined') {
      try {
        const file = new File([blob], name, { type });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({
            title: name,
            files: [file],
          });
          return;
        }
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    download(name, text, type);
  }

  // ---------- Mutations ----------
  function addMeal(m) {
    me().meals.push({ id: uid(), date: ui.date, ts: Date.now(), ...m });
    ui.mealType = m.type;
    save();
    render();
    toast(`Added ${esc(m.name)}: ${m.cal} kcal · ${m.protein} g protein`);
  }

  function addToWorkout(p, date, exIds) {
    exIds.forEach((exId, i) => {
      if (p.workouts.some((w) => w.date === date && w.exId === exId)) return;
      p.workouts.push({ id: uid(), date, exId, sets: [], ts: Date.now() + i });
    });
    save();
    queuePublish(p);
  }

  // ---------- Friends: sharing and fetching ----------
  // Your status (name, streak, today's workout when leading) goes out shortly after anything
  // that could change it; quick taps are batched.
  let publishTimer = null;
  let publishing = false;
  let publishAgain = false;
  function queuePublish(p) {
    if (!p?.friendCode) return;
    clearTimeout(publishTimer);
    publishTimer = setTimeout(() => {
      publishTimer = null;
      publishNow();
    }, 1500);
  }

  async function publishNow(force) {
    if (publishing) {
      publishAgain = true;
      return;
    }
    const p = me();
    if (!p?.friendCode) return;
    const t = today();
    const entries = p.workouts.filter((w) => w.date === t).sort((a, b) => a.ts - b.ts);
    const workout = p.lead ? L.workoutPayload(p.name, t, dayType(p, t), entries, p.customEx) : null;
    const payload = L.statusPayload({ name: p.name, streak: myStreak(p), lead: p.lead, workout });
    const key = JSON.stringify({ ...payload, ts: 0 });
    // Unchanged and sent recently: nothing to do (the relay keeps messages for 12 hours).
    if (!force && key === p.pub.sent && !p.pub.sendError && Date.now() - p.pub.lastSent < 2 * 3600 * 1000) return;
    publishing = true;
    let ok = true;
    try {
      await GymSync.publish(p.friendCode, payload);
    } catch (e) {
      ok = false;
    }
    publishing = false;
    const q = me(); // the saved data may have been reloaded meanwhile
    if (q?.id === p.id) {
      Object.assign(q.pub, ok ? { lastSent: Date.now(), sendError: false, sent: key } : { sendError: true });
      save();
      refreshFriendsUI();
    }
    if (publishAgain) {
      publishAgain = false;
      publishNow();
    }
  }

  // Latest status of every friend. A status the relay no longer has (older than 12 hours)
  // keeps the last one we saw; the streak shown is still right because it carries its date.
  let pollPromise = null;
  function pollFriends() {
    const p = me();
    if (!p?.friends.length) return Promise.resolve();
    if (pollPromise) return pollPromise;
    ui.friendsBusy = true;
    refreshFriendsUI();
    pollPromise = Promise.all(p.friends.map(async (f) => {
      try {
        const s = await GymSync.fetchLatest(f.code);
        if (s) Object.assign(f, { status: s, name: s.by });
        f.error = false;
      } catch (e) {
        f.error = true;
      }
      f.fetchedAt = Date.now();
    })).then(() => {
      ui.friendsAt = Date.now();
      ui.friendsBusy = false;
      pollPromise = null;
      save();
      refreshFriendsUI();
    });
    return pollPromise;
  }

  // Copy the followed friend's workout into today's (their order, your own targets).
  async function syncFollowed() {
    const p = me();
    let f = followed(p);
    if (!f) return;
    await pollFriends();
    f = followed(me());
    if (!f) return;
    if (f.error && !f.status) return toast('Couldn\'t reach the sync server. Check your internet.');
    const w = f.status?.lead ? f.status.w : null;
    if (!w || (!w.ex.length && !w.type)) return toast(`Nothing to sync yet from ${esc(f.name)}.`);
    const { added, removed, typeChanged } = applyRemote(me(), w);
    ui.date = w.date;
    ui.openEx = ui.openEx && w.ex.some((x) => x.id === ui.openEx) ? ui.openEx : w.ex[0]?.id ?? null;
    render();
    buzz(20);
    const parts = [
      typeChanged && w.type ? `${DAY_META[w.type].icon} ${DAY_META[w.type].label}` : '',
      added ? `${plural(added, 'exercise')} added` : '',
      removed ? `${removed} removed` : '',
    ].filter(Boolean);
    toast(parts.length ? `⟳ Synced ${esc(f.name)}'s workout: ${parts.join(', ')}` : '✓ Already up to date');
  }

  // Adds the leader's exercises in the leader's order. Ones the leader dropped are removed
  // again, unless sets were already logged on them.
  function applyRemote(p, data) {
    const ids = data.ex.map((x) => x.id);
    for (const x of data.ex) {
      if (x.name && !p.customEx.some((c) => c.id === x.id)) p.customEx.push({ id: x.id, name: x.name, group: x.group, fields: x.fields, inc: 2.5, repMin: 8, repMax: 12 });
    }
    const typeChanged = !!data.type && p.days[data.date] !== data.type;
    if (data.type) p.days[data.date] = data.type;
    const before = p.workouts.length;
    p.workouts = p.workouts.filter((w) => !(w.date === data.date && w.synced && !w.sets.length && !ids.includes(w.exId)));
    const removed = before - p.workouts.length;
    let added = 0;
    ids.forEach((exId, i) => {
      if (p.workouts.some((w) => w.date === data.date && w.exId === exId)) return;
      p.workouts.push({ id: uid(), date: data.date, exId, sets: [], ts: Date.now() + i, synced: true });
      added++;
    });
    save();
    queuePublish(p);
    return { added, removed, typeChanged };
  }

  // Every 30 s: share any change (and re-share every 2 h so it doesn't expire on the relay),
  // and refresh friends' streaks while Today or Workout is showing.
  function syncTick() {
    const p = me();
    if (!p || document.hidden) return;
    if (p.friendCode) publishNow();
    // Sooner while a synced friend's workout is on screen, so their card updates by itself.
    const maxAge = ui.tab === 'workout' && p.follow ? 15000 : 120000;
    if (p.friends.length && !isLocked(p) && (ui.tab === 'today' || ui.tab === 'workout') && Date.now() - ui.friendsAt > maxAge) pollFriends();
  }

  function ensureFriendCode(p) {
    if (p.friendCode) return;
    p.friendCode = L.newSyncCode();
    save();
    publishNow(true); // so friends who add you see your name straight away
  }

  function addExercise(exId) {
    addToWorkout(me(), ui.date, [exId]);
    ui.openEx = exId;
    closeSheet();
    render();
    document.getElementById(`ex-${exId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ---------- Rest timer ----------
  // Starts after each logged set. The end time is saved, so reopening the app mid-rest keeps it.
  let restTick = null;
  function startRest(secs) {
    db.restRun = { end: Date.now() + secs * 1000, total: secs };
    save();
    // Sound needs to be unlocked from a tap, and logging a set is one.
    try {
      beep.ctx = beep.ctx || new (window.AudioContext || window.webkitAudioContext)();
      beep.ctx.resume();
    } catch (e) { /* no sound on this device */ }
    restNotice();
    clearInterval(restTick);
    restTick = setInterval(updateRest, 250);
    updateRest();
    updateWakeLock();
  }

  // Notification for when rest ends, so it arrives even with the screen off.
  function restNotice() {
    if (!REMINDERS) return;
    const r = db.restRun;
    if (GymNative.isNative) {
      if (ui.nativeNotif !== 'granted') return;
      GymNative.notifyAt(900001, 'Rest over 💪', 'Time for your next set.', r ? new Date(r.end) : null).catch(() => { });
      return;
    }
    // Web / PWA: if Notification Triggers API is supported in Chromium, schedule exact alarm
    if ('showTrigger' in Notification.prototype && typeof TimestampTrigger !== 'undefined' && notifState() === 'granted') {
      navigator.serviceWorker?.ready?.then((reg) => {
        if (r && r.end > Date.now()) {
          reg.showNotification('Rest over 💪', {
            body: 'Time for your next set.',
            tag: 'rest-timer',
            icon: 'icons/icon-192.png',
            badge: 'icons/icon-192.png',
            vibrate: [200, 100, 200],
            showTrigger: new TimestampTrigger(r.end),
          }).catch(() => { });
        } else {
          reg.getNotifications({ tag: 'rest-timer' }).then((list) => list.forEach((n) => n.close())).catch(() => { });
        }
      }).catch(() => { });
    }
  }

  function stopRest() {
    clearInterval(restTick);
    restTick = null;
    db.restRun = null;
    save();
    restNotice();
    updateRest();
    updateWakeLock();
  }

  function updateRest() {
    const el = $('#rest');
    const r = db.restRun;
    const p = me();
    const show = !!r && !!p && !isLocked(p);
    el.hidden = !show;
    document.body.classList.toggle('resting', show);
    if (!show) return;
    const left = Math.ceil((r.end - Date.now()) / 1000);
    if (left <= 0) return restDone();
    $('.rest-time', el).textContent = L.fmtDur(left);
    $('.rest-bar span', el).style.width = `${Math.min(100, (1 - left / r.total) * 100)}%`;
  }

  function restDone() {
    stopRest();
    buzz([200, 100, 200]);
    beep();
    toast('⏱ Rest over. Time for your next set 💪');
    if (REMINDERS && !GymNative.isNative && document.hidden) notify('Rest over 💪', 'Time for your next set.', 'rest');
  }

  function beep() {
    const ctx = beep.ctx;
    if (!ctx) return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.6);
    } catch (e) { /* no sound */ }
  }

  function logTimedSet(p, entry, ex, fields, fd) {
    const set = {};
    if (fields.includes('w')) set.w = L.round2(Math.max(0, +fd.get('w') || 0));
    if (fields.includes('d')) set.d = Math.round(+fd.get('d'));
    if (fields.includes('r')) set.r = Math.round(+fd.get('r'));
    set.t = L.parseDur(fd.get('t'));
    if ('d' in set && !(set.d > 0)) return toast('Enter the distance in metres.');
    if ('r' in set && !(set.r > 0)) return toast(`Enter the ${ex.unit === 'cal' ? 'calories' : 'reps'}.`);
    if (!set.t) return toast('Enter a time like 4:05 (or just type 405).');
    const warmup = fd.get('warmup') === '1';
    if (warmup) set.warmup = true;

    const prev = warmup ? null : L.bestTimed(p.workouts, entry.exId, fields, L.addDays(entry.date, 1));
    entry.sets.push(set);
    save();
    const jumped = !warmup && maybeAdvanceSuperset(p, entry);
    render();
    buzz(warmup ? 15 : 25);
    queuePublish(p); // the streak may change
    if (warmup) return toast('Warm-up set logged');
    if (jumped) toast(`↪ Next up: ${esc(jumped)}`);
    else if (p.restTimer.on) startRest(p.restTimer.secs);
    if (prev && L.compareSet(set, prev.set, fields) === 'beat') {
      toast(`⚡ New best on ${esc(ex.name)}: ${esc(setText(set, ex))}`);
    }
  }

  // If `entry` is in a superset pair and not the last exercise, jump to the next partner and defer rest.
  function maybeAdvanceSuperset(p, entry) {
    if (!entry.superset) return null;
    const day = p.workouts.filter((w) => w.date === entry.date).sort((a, b) => a.ts - b.ts);
    const { groups } = supersetTags(day);
    const ids = groups[entry.superset];
    if (!ids || ids.length < 2) return null;
    const pos = ids.indexOf(entry.id);
    if (pos < 0 || pos === ids.length - 1) return null; // last in pair: start rest as normal
    const nextEntry = day.find((w) => w.id === ids[pos + 1]);
    if (!nextEntry) return null;
    ui.openEx = nextEntry.exId;
    return exById(p, nextEntry.exId).name;
  }

  function deleteProfile(p) {
    // Don't leave the step counter or a watch recording for a profile that's gone.
    if (hrm.status !== 'off' && hrm.pid === p.id) disconnectWatch();
    GymPhotos.clearProfile(p.id);
    db.profiles = db.profiles.filter((x) => x !== p);
    db.activeId = db.profiles[0]?.id || null;
    ui.unlocked.delete(p.id);
    ui.tab = 'today';
    save();
    render();
  }

  // ---------- Account & cloud backup ----------
  // Signed in, every change is uploaded a few seconds later and other phones' changes are merged in
  // (see GymLogic.merge3). db.cloud = { uid, email, via, rev, hashes, base, at }: where this phone
  // last left the account, so the next sync only moves what changed. via: 'google' or 'email'.
  let syncTimer = null;
  let syncRun = null;

  function queueSync(delay = 8000) {
    if (!db.cloud?.uid) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(cloudSync, delay);
  }

  function cloudSync() {
    if (!db.cloud?.uid || !GymCloud.configured || !me()) return Promise.resolve();
    clearTimeout(syncTimer);
    if (syncRun) {
      queueSync(1500); // changes made during this sync go up right after it
      return syncRun;
    }
    ui.cloudStatus = 'syncing';
    updateCloudLine();
    syncRun = (async () => {
      try {
        let done = false;
        for (let i = 0; i < 3 && !done; i++) done = await syncOnce(); // false: another phone synced first, merge again
        ui.cloudStatus = done ? 'ok' : 'error';
        ui.cloudError = done ? '' : 'Another phone kept syncing at the same time.';
      } catch (e) {
        ui.cloudStatus = 'error';
        ui.cloudError = GymCloud.errorText(e);
      } finally {
        syncRun = null;
        updateCloudLine();
      }
    })();
    return syncRun;
  }

  async function syncOnce() {
    const st = db.cloud;
    const user = await GymCloud.currentUser();
    if (!user || user.uid !== st.uid) { // signed out elsewhere, e.g. after a password change
      db.cloud = null;
      save(false);
      render();
      return true;
    }
    const meta = await GymCloud.getMeta(st.uid);
    const cloudHashes = meta.hashes || {};
    const start = L.splitChunks(me());
    const names = [...new Set([...Object.keys(start), ...Object.keys(cloudHashes)])];
    const changed = names.filter((n) => cloudHashes[n] && cloudHashes[n] !== st.hashes[n]);
    const fetched = changed.length ? await GymCloud.getChunks(st.uid, changed) : {};
    const merged = {};
    const upload = {};
    const hashes = {};
    for (const n of names) {
      merged[n] = (n in fetched ? L.merge3(start[n], fetched[n], st.base[n]) : start[n]) ?? {};
      hashes[n] = L.hashOf(merged[n]);
      if (hashes[n] !== cloudHashes[n]) upload[n] = merged[n];
    }
    const rev = meta.rev || 0;
    const pushed = Object.keys(upload).length > 0;
    if (pushed && !(await GymCloud.commit(st.uid, rev, upload, Object.fromEntries(Object.keys(upload).map((n) => [n, hashes[n]]))))) return false;

    // Apply, keeping anything changed on this phone while the sync was running.
    const p = me();
    const now = L.splitChunks(p);
    const result = {};
    for (const n of new Set([...names, ...Object.keys(now)])) {
      const m = L.merge3(now[n], merged[n], start[n] === undefined ? undefined : L.syncBase(start[n]));
      if (m !== undefined) result[n] = m;
    }
    const next = normalizeProfile({ ...L.joinChunks(result), ...Object.fromEntries(L.LOCAL_ONLY.map((k) => [k, p[k]])) });
    const changedHere = L.hashOf(L.splitChunks(next)) !== L.hashOf(now);
    db.profiles = db.profiles.map((x) => (x === p ? next : x));
    if (db.activeId === p.id) db.activeId = next.id; // a new phone takes the account's profile id
    if (ui.unlocked.has(p.id)) ui.unlocked.add(next.id);
    Object.assign(st, {
      rev: rev + (pushed ? 1 : 0),
      hashes,
      base: Object.fromEntries(names.map((n) => [n, L.syncBase(merged[n])])),
      at: Date.now(),
    });
    save(false);
    if (L.hashOf(result) !== L.hashOf(merged)) queueSync(1500); // edits made while syncing
    if (changedHere && !isTyping() && !isSheetOpen()) render();
    syncPhotos();
    return true;
  }

  // ---------- Progress photos: camera, storage & cloud sync ----------
  let photoCountdownTimer = null;
  let photoSyncRun = null;

  function stopPhotoCam() {
    clearInterval(photoCountdownTimer);
    photoCountdownTimer = null;
    ui.photoCountdown = 0;
    GymPhotos.stopCamera();
  }

  // Loads a photo blob from IndexedDB first; if missing and signed in, downloads from Firestore.
  async function loadPhotoBlob(p, ph) {
    if (!ph?.path) return null;
    let blob = await GymPhotos.getLocal(p.id, ph.path);
    if (blob) return blob;
    if (db.cloud?.uid && GymCloud.configured && navigator.onLine) {
      try {
        const doc = await GymCloud.downloadPhoto(db.cloud.uid, ph.path);
        if (doc?.data) {
          blob = GymPhotos.base64ToBlob(doc.data, doc.type || 'image/jpeg');
          await GymPhotos.putLocal(p.id, ph.path, blob);
          return blob;
        }
      } catch (e) { /* offline or not uploaded yet */ }
    }
    return null;
  }

  function hydratePhotoImages(p) {
    const imgs = [...document.querySelectorAll('img[data-photo-path]')];
    if (!imgs.length) return;
    const seen = new Set();
    for (const img of imgs) {
      const path = img.dataset.photoPath;
      if (seen.has(path)) continue;
      seen.add(path);
      const ph = (p.photos || []).find((x) => x.path === path);
      if (!ph) continue;
      const cached = GymPhotos.getCachedUrl(p.id, path);
      if (cached) {
        applyPhotoUrl(path, cached);
        continue;
      }
      loadPhotoBlob(p, ph).then((blob) => {
        if (!blob) {
          document.querySelectorAll(`[data-photo-ph="${CSS.escape(path)}"]`).forEach((el) => { el.textContent = 'Offline'; });
          return;
        }
        const url = GymPhotos.cacheUrl(GymPhotos.blobKey(p.id, path), blob);
        applyPhotoUrl(path, url);
      });
    }
  }

  function applyPhotoUrl(path, url) {
    const escPath = CSS.escape(path);
    document.querySelectorAll(`img[data-photo-path="${escPath}"]`).forEach((el) => {
      el.src = url;
      el.hidden = false;
    });
    document.querySelectorAll(`[data-photo-ph="${escPath}"]`).forEach((el) => {
      el.hidden = true;
    });
  }

  function syncPhotos() {
    if (!db.cloud?.uid || !GymCloud.configured || !navigator.onLine) return Promise.resolve();
    const p = me();
    if (!p) return Promise.resolve();
    if (photoSyncRun) return photoSyncRun;
    const pending = (p.photos || []).filter((ph) => !ph.synced);
    if (!pending.length) return Promise.resolve();

    ui.photoSyncStatus = 'syncing';
    ui.photoSyncError = '';
    photoSyncRun = (async () => {
      const uidNow = db.cloud.uid;
      try {
        for (const ph of pending) {
          if (db.cloud?.uid !== uidNow) break;
          let blob = await GymPhotos.getLocal(p.id, ph.path);
          if (!blob) continue; // another phone may not have uploaded it yet
          // Guard against Firestore's 1 MiB document limit (base64 expands binary size by ~33%).
          if (blob.size > 650 * 1024) blob = await GymPhotos.compressFile(blob, 760, 0.62);
          const b64 = await GymPhotos.blobToBase64(blob);
          await GymCloud.uploadPhoto(uidNow, ph.path, b64);
          const cur = me();
          const rec = cur?.photos?.find((x) => x.id === ph.id && x.path === ph.path);
          if (rec) rec.synced = true;
        }
        ui.photoSyncStatus = 'ok';
        save(); // push synced: true metadata
      } catch (e) {
        ui.photoSyncStatus = 'error';
        ui.photoSyncError = GymCloud.errorText(e);
      } finally {
        photoSyncRun = null;
        if (ui.tab === 'progress' && ui.progressTab === 'photos' && !isSheetOpen()) render();
      }
    })();
    return photoSyncRun;
  }

  // Picks the most recent previous photo for that angle (used as the ghost overlay for alignment).
  function prevPhotoForAngle(p, angle, excludeDate) {
    return (p.photos || [])
      .filter((ph) => ph.angle === angle && ph.date !== excludeDate)
      .sort((a, b) => b.date.localeCompare(a.date) || (b.ts || 0) - (a.ts || 0))[0] || null;
  }

  function photoCamSheet(p) {
    const cam = ui.photoCam || { angle: 'front', guided: true };
    const info = GymPhotos.angleInfo(cam.angle);
    const t = today();
    const day = L.photosOnDate(p.photos, t);
    const prev = prevPhotoForAngle(p, cam.angle, t);
    const mirror = ui.photoFacing === 'user';
    const ghostUrl = prev ? GymPhotos.getCachedUrl(p.id, prev.path) : '';
    const timerOpts = [0, 3, 10];
    return `<div class="sheet-head"><h2>${info.label} photo</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <div class="seg photo-cam-angles" role="group" aria-label="Angle">${GymPhotos.ANGLES.map((a) => `<button class="seg-btn ${a.id === cam.angle ? 'active' : ''}" data-action="photo-cam-angle" data-angle="${a.id}">${day[a.id] ? '✓ ' : ''}${a.short}</button>`).join('')}</div>
      <div class="photo-cam-box">
        <video id="photo-video" playsinline muted autoplay class="${mirror ? 'mirror' : ''}"></video>
        ${prev && ui.photoGhost ? `<img id="photo-ghost" class="photo-ghost" alt="" ${ghostUrl ? `src="${ghostUrl}"` : 'hidden'}>` : ''}
        <svg class="photo-guide" viewBox="0 0 200 300" aria-hidden="true">${info.guide}</svg>
        <div class="photo-countdown" id="photo-countdown" hidden></div>
        <div class="photo-flash" id="photo-flash" hidden></div>
      </div>
      <p class="muted small photo-cam-tip" id="photo-cam-status">${esc(info.tip)}</p>
      <div class="photo-cam-opts">
        <div class="photo-timer-row" role="group" aria-label="Timer">
          <span class="muted small">⏱</span>
          ${timerOpts.map((sec) => `<button class="chip ${ui.photoTimer === sec ? 'active' : ''}" data-action="photo-timer" data-sec="${sec}">${sec ? `${sec}s` : 'Off'}</button>`).join('')}
        </div>
        ${prev ? `<button class="chip ${ui.photoGhost ? 'active' : ''}" data-action="photo-ghost">${ui.photoGhost ? '👻 Ghost on' : 'Ghost off'}</button>` : ''}
      </div>
      <div class="photo-cam-controls">
        <label class="btn small">Gallery<input type="file" accept="image/*" data-photo-file hidden></label>
        <button class="photo-shutter" data-action="photo-snap" aria-label="Take photo"><span></span></button>
        <button class="btn small" data-action="photo-flip">🔄 Flip</button>
      </div>`;
  }

  async function openPhotoCam(angle, guided) {
    const p = me();
    const t = today();
    const day = L.photosOnDate(p.photos, t);
    const startAngle = angle && L.PHOTO_ANGLES.includes(angle)
      ? angle
      : (GymPhotos.ANGLES.find((a) => !day[a.id])?.id || 'front');
    ui.photoCam = { angle: startAngle, guided: !!guided };
    openSheet(photoCamSheet(p));
    await startPhotoCam();
  }

  async function startPhotoCam() {
    const status = (msg) => { const el = $('#photo-cam-status'); if (el) el.textContent = msg; };
    const p = me();
    const cam = ui.photoCam;
    if (!p || !cam) return;
    // Load ghost overlay photo if available.
    const prev = prevPhotoForAngle(p, cam.angle, today());
    if (prev && ui.photoGhost) {
      loadPhotoBlob(p, prev).then((blob) => {
        const el = $('#photo-ghost');
        if (!el || !blob) return;
        el.src = GymPhotos.cacheUrl(GymPhotos.blobKey(p.id, prev.path), blob);
        el.hidden = false;
      });
    }
    if (!GymPhotos.cameraSupported()) {
      status('Camera isn\'t available in this browser. Tap Gallery to choose a photo instead.');
      return;
    }
    const video = $('#photo-video');
    if (!video) return;
    try {
      const ok = await GymPhotos.startCamera(video, ui.photoFacing);
      if (ok) status(GymPhotos.angleInfo(cam.angle).tip);
    } catch (e) {
      status(e?.name === 'NotAllowedError'
        ? 'Camera access is blocked. Allow camera permission in settings, or tap Gallery to choose a photo.'
        : 'Couldn\'t open the camera. Tap Gallery to choose a photo instead.');
    }
  }

  function triggerSnapCountdown() {
    const video = $('#photo-video');
    if (!video || !video.videoWidth) {
      toast('Camera not ready. Use Gallery to upload a photo.');
      return;
    }
    if (photoCountdownTimer) { // tapping shutter during countdown cancels it
      clearInterval(photoCountdownTimer);
      photoCountdownTimer = null;
      const cd = $('#photo-countdown');
      if (cd) cd.hidden = true;
      return;
    }
    const doSnap = async () => {
      const flash = $('#photo-flash');
      if (flash) {
        flash.hidden = false;
        setTimeout(() => { flash.hidden = true; }, 160);
      }
      buzz(18);
      try {
        const blob = await GymPhotos.captureFrame(video, ui.photoFacing === 'user');
        await saveCapturedPhoto(ui.photoCam.angle, blob, !!ui.photoCam.guided);
      } catch (e) {
        toast('Couldn\'t capture photo. Try again.');
      }
    };
    const secs = ui.photoTimer || 0;
    if (!secs) return doSnap();
    let left = secs;
    const cd = $('#photo-countdown');
    if (cd) { cd.textContent = String(left); cd.hidden = false; }
    photoCountdownTimer = setInterval(() => {
      left--;
      if (left <= 0) {
        clearInterval(photoCountdownTimer);
        photoCountdownTimer = null;
        if (cd) cd.hidden = true;
        doSnap();
      } else {
        if (cd) cd.textContent = String(left);
        buzz(8);
      }
    }, 1000);
  }

  async function saveCapturedPhoto(angle, blob, guided) {
    const p = me();
    if (!p) return;
    const t = today();
    const id = L.photoId(t, angle);
    const ts = Date.now();
    const path = `${id}_${ts}.jpg`;
    const old = (p.photos || []).find((x) => x.id === id);

    try {
      await GymPhotos.putLocal(p.id, path, blob);
    } catch (e) {
      toast('Couldn\'t save photo. Is storage full?');
      return;
    }
    GymPhotos.cacheUrl(GymPhotos.blobKey(p.id, path), blob);
    if (old && old.path && old.path !== path) {
      GymPhotos.delLocal(p.id, old.path);
      if (old.synced && db.cloud?.uid && GymCloud.configured) {
        GymCloud.deletePhoto(db.cloud.uid, old.path).catch(() => { });
      }
    }

    const rec = { id, date: t, angle, ts, size: blob.size, path, synced: false };
    p.photos = [...(p.photos || []).filter((x) => x.id !== id), rec];
    ui.photoAngle = angle;
    save();
    syncPhotos();

    const label = GymPhotos.angleInfo(angle).label;
    if (guided) {
      const day = L.photosOnDate(p.photos, t);
      const next = GymPhotos.ANGLES.find((a) => !day[a.id]);
      if (next) {
        toast(`${label} saved ✓ Next: ${next.label}`);
        ui.photoCam = { angle: next.id, guided: true };
        openSheet(photoCamSheet(p));
        await startPhotoCam();
        render();
        return;
      }
      toast('All 3 progress photos saved! 💪');
    } else {
      toast(`${label} photo saved ✓`);
    }
    closeSheet();
    render();
  }

  function viewPhotoSheet(ph) {
    const p = me();
    if (!p || !ph) return;
    const info = GymPhotos.angleInfo(ph.angle);
    const w = weightOnDate(p, ph.date);
    const url = GymPhotos.getCachedUrl(p.id, ph.path);
    openSheet(`<div class="sheet-head"><h2>${info.label} · ${L.fmtDate(ph.date)}</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <div class="photo-full-wrap">
        <img class="photo-full" data-photo-path="${esc(ph.path)}" alt="${esc(info.label)} photo from ${esc(L.fmtDate(ph.date))}" ${url ? `src="${url}"` : 'hidden'}>
        <div class="photo-ph" data-photo-ph="${esc(ph.path)}" ${url ? 'hidden' : ''}>Loading…</div>
      </div>
      <p class="muted small">${w ? `Weight: <b>${w}</b> · ` : ''}${ph.synced ? '☁️ Synced to account' : db.cloud?.uid ? '☁️ Waiting to upload' : 'Saved on this phone'}</p>
      <div class="row">
        ${ph.date === today() ? `<button class="btn grow" data-action="photo-open-cam" data-angle="${ph.angle}" data-guided="0">📷 Retake</button>` : ''}
        <button class="btn danger" data-action="photo-del" data-id="${esc(ph.id)}">Delete</button>
      </div>`);
    hydratePhotoImages(p);
  }

  async function deletePhoto(id) {
    const p = me();
    const ph = (p?.photos || []).find((x) => x.id === id);
    if (!ph) return;
    if (!confirm(`Delete your ${GymPhotos.angleInfo(ph.angle).label} photo from ${L.fmtDate(ph.date)}?`)) return;
    p.photos = p.photos.filter((x) => x.id !== id);
    await GymPhotos.delLocal(p.id, ph.path);
    if (ph.synced && db.cloud?.uid && GymCloud.configured) {
      GymCloud.deletePhoto(db.cloud.uid, ph.path).catch(() => { });
    }
    save();
    closeSheet();
    render();
    toast('Photo deleted');
  }

  function cloudLine() {
    if (ui.cloudStatus === 'syncing') return '☁️ Syncing…';
    if (ui.cloudStatus === 'error') return `<span class="warn-text">⚠️ ${esc(ui.cloudError)}</span> It will try again.`;
    const at = db.cloud?.at;
    if (!at) return 'Not synced yet.';
    const mins = Math.round((Date.now() - at) / 60000);
    const when = mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : L.ymd(new Date(at)) === today() ? `at ${L.fmtClock(at)}` : `on ${L.fmtDate(L.ymd(new Date(at)))}`;
    return `✅ Backed up ${when}`;
  }
  function updateCloudLine() {
    const el = document.getElementById('cloud-line');
    if (el) el.innerHTML = cloudLine();
  }

  // Google sign-in works on the website and installed web app, not inside the Android app
  // (Google refuses embedded web views; that needs a native sign-in plugin).
  function googleBtn() {
    if (!GymCloud.configured || GymNative.isNative) return '';
    GymCloud.preload();
    return `<button type="button" class="btn block google-btn" data-action="cloud-google">
        <svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>
        Continue with Google
      </button>`;
  }

  function accountForm(signInOnly) {
    const google = googleBtn();
    return `${google ? `${google}<div class="or-line muted small">or use your email</div>` : ''}
      <form data-form="account" class="stack" autocomplete="on">
        <label>Email<input name="email" type="email" autocomplete="email" required maxlength="100"></label>
        <label>Password<input name="pw" type="password" autocomplete="${signInOnly ? 'current-password' : 'new-password'}" minlength="6" required></label>
        <div class="row">
          ${signInOnly ? '' : '<button type="button" class="btn primary grow" data-action="cloud-signup">Create account</button>'}
          <button type="button" class="btn ${signInOnly ? 'primary ' : ''}grow" data-action="cloud-signin">Sign in</button>
        </div>
        <button type="button" class="link small" data-action="cloud-reset">Forgot password?</button>
      </form>`;
  }

  function accountCard() {
    if (!GymCloud.configured) return '';
    if (!db.cloud?.uid) {
      return `<section class="card" id="account-card">
        <h2>Account & backup</h2>
        <p class="muted">Save your logs to an account with Google or your email. Everything is backed up automatically, and if you change phones you just sign in and all your data comes back.</p>
        ${accountForm(false)}
      </section>`;
    }
    return `<section class="card" id="account-card">
      <div class="card-head"><h2>Account & backup</h2><span class="pill ok">☁️ On</span></div>
      <p><b>${esc(db.cloud.email)}</b>${db.cloud.via === 'google' ? ' <span class="muted small">· Google</span>' : ''}</p>
      <p class="muted small" id="cloud-line">${cloudLine()}</p>
      <div class="row">
        <button class="btn grow" data-action="cloud-sync">Sync now</button>
        <button class="btn grow" data-action="cloud-signout-sheet">Sign out</button>
      </div>
      <button class="link danger small block-link" data-action="cloud-delete-sheet">Delete account</button>
    </section>`;
  }

  // Signs in (or creates the account), then merges this phone's logs with the account's.
  async function cloudAuth(create) {
    const f = $('form[data-form="account"]');
    if (!f.reportValidity()) return;
    const email = f.elements.email.value.trim();
    const pw = f.elements.pw.value;
    f.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      const user = create ? await GymCloud.signUp(email, pw) : await GymCloud.signIn(email, pw);
      await finishSignIn(user, 'email', email.split('@')[0], create ? '✅ Account created. Your logs are backed up.' : '✅ Signed in. Your logs are synced.');
    } catch (e) {
      toast(esc(GymCloud.errorText(e)), 5000);
      f.querySelectorAll('button').forEach((b) => { b.disabled = false; });
    }
  }

  async function googleAuth(btn) {
    btn.disabled = true;
    try {
      const user = await GymCloud.signInWithGoogle();
      const name = (user.displayName || user.email || 'Lifter').split(/[\s@]/)[0];
      await finishSignIn(user, 'google', name, '✅ Signed in with Google. Your logs are synced.');
    } catch (e) {
      if (!GymCloud.cancelled(e)) toast(esc(GymCloud.errorText(e)), 5000);
      btn.disabled = false;
    }
  }

  // After any sign-in: a new phone starts from an empty profile that the account fills in;
  // a phone with logs merges them into the account.
  async function finishSignIn(user, via, name, okText) {
    if (!me()) {
      const p = defaultProfile(name.slice(0, 24) || 'Lifter');
      db.profiles.push(p);
      db.activeId = p.id;
    }
    db.cloud = { uid: user.uid, email: user.email, via, rev: 0, hashes: {}, base: {}, at: 0 };
    save(false);
    closeSheet();
    render();
    await cloudSync();
    toast(ui.cloudStatus === 'ok' ? okText : `Signed in, but couldn't sync yet: ${esc(ui.cloudError)}`);
    maybeAskGoal(); // after the sync, so an account that already answered isn't asked again
  }

  async function importFile(input) {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const backup = (data.profiles || []).filter((x) => x && x.id && x.name).map(normalizeProfile)[0];
      if (!backup) throw new Error('no profile');
      // The export time is stored in UTC; show the backup's date in local time.
      const exported = new Date(data.exported);
      const when = isNaN(exported) ? '' : ` from ${L.fmtDate(L.ymd(exported))}`;
      if (!confirm(`Restore the backup of ${backup.name}${when}?\nThis replaces the data in the app on this phone.`)) return;
      // Restoring replaces you; a password-protected backup asks for its password.
      const current = me();
      db.profiles = [backup, ...db.profiles.filter((x) => x.id !== backup.id && x.id !== current?.id)];
      db.activeId = backup.id;
      ui.tab = 'today';
      save();
      render();
      toast(`Backup restored${when}`);
      queuePublish(backup);
    } catch (e) {
      toast('That file isn\'t a backup from this app.');
    }
  }

  // ---------- Notifications ----------
  async function notify(title, body, tag) {
    toast(`<b>${esc(title)}</b><br>${esc(body)}`, 6000);
    if (notifState() !== 'granted') return;
    if (GymNative.isNative) {
      GymNative.notifyAt(900100, title, body, new Date(Date.now() + 1000)).catch(() => { });
      return;
    }
    const opts = { body, tag, renotify: true, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', vibrate: [120, 60, 120] };
    try {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      if (reg) await reg.showNotification(title, opts);
      else new Notification(title, opts);
    } catch (e) { /* the toast already showed it */ }
  }

  async function enableNotifs() {
    if (notifState() === 'unsupported') return toast('This browser can\'t show notifications.');
    let res;
    if (GymNative.isNative) {
      ui.nativeNotif = nativePerm(await GymNative.notifPermission(true));
      res = ui.nativeNotif;
      queueNativeReminders(true);
    } else {
      res = await Notification.requestPermission();
    }
    render();
    if (res === 'granted') {
      notify('Reminders are on 💪', 'You\'ll get nudges for water, supplements and gym fees.', 'welcome');
      if (!GymNative.isNative) {
        schedulePwaTriggers();
        setTimeout(() => {
          toast('Tip: In Settings, tap "Sync Alarms to Phone Calendar" to get alarms when the app is closed!', 5000);
        }, 1200);
      }
    }
  }

  // ---------- App (Android) ----------
  const nativePerm = (s) => (s === 'granted' ? 'granted' : s === 'denied' ? 'denied' : s === 'unsupported' ? 'unsupported' : 'default');

  // Android schedules the reminders itself, so they fire with the app closed. Recomputed after
  // every save; only sent to Android when the list actually changes.
  let reminderTimer = null;
  let remindersSent = '';
  function queueNativeReminders(force) {
    if (!GymNative.isNative || ui.nativeNotif !== 'granted') return;
    clearTimeout(reminderTimer);
    reminderTimer = setTimeout(async () => {
      const p = me();
      const list = p && REMINDERS ? L.nativeReminders(p, Date.now()) : []; // off: clears any already scheduled
      const key = JSON.stringify(list);
      if (!force && key === remindersSent) return;
      try {
        await GymNative.setReminders(list.map((r) => (r.at ? { ...r, at: new Date(r.at) } : r)));
        remindersSent = key;
      } catch (e) { /* tried again on the next change */ }
    }, 1000);
  }

  // PWA (Chromium): schedule future water and supplement notifications with the OS AlarmManager
  // via the Notification Triggers API if supported in the browser.
  let pwaTriggerTimer = null;
  function schedulePwaTriggers(p) {
    if (!REMINDERS || GymNative.isNative || notifState() !== 'granted') return;
    if (!('serviceWorker' in navigator) || !('showTrigger' in Notification.prototype) || typeof TimestampTrigger === 'undefined') return;
    clearTimeout(pwaTriggerTimer);
    pwaTriggerTimer = setTimeout(async () => {
      try {
        const user = p || me();
        if (!user) return;
        const reg = await navigator.serviceWorker.ready;
        if (!reg?.showNotification) return;

        const now = Date.now();
        const nowMin = new Date().getHours() * 60 + new Date().getMinutes();

        // Next water reminder trigger
        const water = L.waterReminder(user.waterRem, lastWaterTs(user), user.notified.water, now);
        if (water.next && water.next > now) {
          reg.showNotification('Drink water 💧', {
            body: 'Time for a glass of water to hit today\'s goal.',
            tag: 'trigger-water',
            icon: 'icons/icon-192.png',
            badge: 'icons/icon-192.png',
            showTrigger: new TimestampTrigger(water.next),
          }).catch(() => { });
        }

        // Upcoming supplement triggers
        for (const { supp, slot } of L.suppSlots(user.supps)) {
          if (!slot) continue;
          const target = L.atTime(slot, now);
          if (target > now) {
            reg.showNotification(`Take your ${supp.name} 💊`, {
              body: `${supp.dose ? supp.dose + ' · ' : ''}scheduled for ${L.fmt12(slot)}`,
              tag: `trigger-supp-${supp.id}-${slot}`,
              icon: 'icons/icon-192.png',
              badge: 'icons/icon-192.png',
              showTrigger: new TimestampTrigger(target),
            }).catch(() => { });
          }
        }
      } catch (_) { /* TimestampTrigger unsupported or disabled */ }
    }, 1200);
  }

  async function initNative() {
    if (!GymNative.isNative) return;
    ui.nativeNotif = nativePerm(await GymNative.notifPermission(false));
    queueNativeReminders(true);
    if (!isTyping() && !isSheetOpen()) render();
  }

  // Runs every 30 s; each reminder fires once.
  function checkReminders() {
    if (!REMINDERS || GymNative.isNative) return; // the app schedules them with Android instead
    const now = Date.now();
    const t = L.ymd();
    const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
    let changed = false;

    for (const p of [me()].filter(Boolean)) {
      const n = p.notified;
      if (n.day !== t) {
        n.day = t;
        n.keys = {};
        changed = true;
      }

      if (L.waterReminder(p.waterRem, lastWaterTs(p), n.water, now).due) {
        n.water = now;
        changed = true;
        const left = p.goals.water - waterOn(p, t);
        notify(`Drink water 💧`, left > 0 ? `${L.fmtL(left)} L to go today.` : 'Goal done, keep sipping.', `water-${p.id}`);
      }

      for (const { supp, slot } of L.suppSlots(p.supps)) {
        const key = `supp:${supp.id}:${slot}`;
        if (!slot || L.hmToMin(slot) > nowMin || n.keys[key] || L.findTaken(p.suppLog, supp.id, slot, t)) continue;
        n.keys[key] = true;
        changed = true;
        notify(`Take your ${supp.name} 💊`, `${supp.dose ? supp.dose + ' · ' : ''}scheduled for ${L.fmt12(slot)}`, `supp-${p.id}-${supp.id}-${slot}`);
      }

      const ms = L.membershipStatus(p.membership, t);
      if ((ms.state === 'due' || ms.state === 'expired') && !n.keys.fee) {
        n.keys.fee = true;
        changed = true;
        const fee = p.membership.fee ? ` Fee: ${p.membership.fee}.` : '';
        const msg =
          ms.state === 'expired' ? `Membership expired ${plural(-ms.daysLeft, 'day')} ago.`
            : ms.daysLeft === 0 ? 'Membership expires today.'
              : `Membership ends in ${plural(ms.daysLeft, 'day')} (${L.fmtDate(p.membership.end)}).`;
        notify(`Gym fees due 💳`, msg + fee, `fee-${p.id}`);
      }
    }

    if (changed) {
      save();
      if (!isTyping() && !isSheetOpen()) render();
    }
  }

  // ---------- Steps & watch ----------
  // Floating pill above the tabs while a watch is connected.
  function updateLive(cards = true) {
    const p = me();
    const bits = [];
    if (hrm.status === 'on') bits.push(`❤️ ${hrm.bpm || '--'} bpm`);
    else if (hrm.status !== 'off') bits.push('❤️ connecting…');
    const live = $('#live');
    live.hidden = !bits.length || !p || isLocked(p);
    live.innerHTML = bits.map((b) => `<span>${b}</span>`).join('');
    if (!cards || !p || isLocked(p)) return;
    const card = $('#steps-card');
    if (card) card.outerHTML = stepsCard(p, today());
    const rings = $('#rings');
    if (rings) rings.outerHTML = ringsCard(p, today());
    const line = $('#hr-line');
    if (line) line.outerHTML = hrLine(p, ui.date);
  }

  async function connectWatch() {
    if (!navigator.bluetooth) return toast('Bluetooth needs Chrome on Android or a computer.');
    try {
      const device = await navigator.bluetooth.requestDevice({ filters: [{ services: ['heart_rate'] }] });
      Object.assign(hrm, { device, name: device.name || 'Heart-rate monitor', pid: me().id });
      device.addEventListener('gattserverdisconnected', onWatchLost);
      await attachWatch();
      toast(`⌚ Connected to ${esc(hrm.name)}`);
    } catch (e) {
      hrm.status = 'off';
      if (e.name !== 'NotFoundError') toast(`Couldn't connect: ${esc(e.message)}`); // NotFoundError = picker closed
    }
    render();
    updateLive();
  }

  async function attachWatch() {
    hrm.status = 'connecting';
    updateLive();
    const server = await hrm.device.gatt.connect();
    const service = await server.getPrimaryService('heart_rate');
    const measurement = await service.getCharacteristic('heart_rate_measurement');
    measurement.addEventListener('characteristicvaluechanged', onHeartRate);
    await measurement.startNotifications();
    hrm.status = 'on';
    updateLive();
  }

  function onHeartRate(e) {
    const bpm = L.parseHeartRate(e.target.value);
    const p = db.profiles.find((x) => x.id === hrm.pid);
    if (!(bpm >= 30 && bpm <= 240) || !p) return;
    hrm.bpm = bpm;
    const rec = p.hr[today()] || (p.hr[today()] = { sum: 0, n: 0, min: bpm, max: bpm });
    rec.sum += bpm;
    rec.n++;
    rec.min = Math.min(rec.min, bpm);
    rec.max = Math.max(rec.max, bpm);
    if (Date.now() - hrm.lastSave > 15000) {
      hrm.lastSave = Date.now();
      save();
    }
    updateLive();
  }

  // Watches drop out when they go out of range; try a few times to get them back.
  async function onWatchLost() {
    if (hrm.status === 'off') return;
    hrm.status = 'lost';
    save();
    updateLive();
    for (let i = 1; i <= 3 && hrm.status === 'lost'; i++) {
      await new Promise((r) => setTimeout(r, 2000 * i));
      try {
        await attachWatch();
        return;
      } catch (e) { /* retry */ }
    }
    if (hrm.status === 'lost') {
      hrm.status = 'off';
      toast('⌚ Watch disconnected');
      render();
      updateLive();
    }
  }

  function disconnectWatch() {
    hrm.status = 'off';
    hrm.bpm = 0;
    try { hrm.device?.gatt?.disconnect(); } catch (e) { /* already gone */ }
    hrm.device = null;
    save();
    render();
    updateLive();
  }

  function stepsSheet(p) {
    const rec = p.steps[today()] || {};
    return `<div class="sheet-head"><h2>Today's steps</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
      <p class="muted small">Automatic step counting isn't supported yet. Open your phone's Health / Fit app or your watch's app (Samsung Health, Google Fit, Apple Health, Noise Fit, boAt Crest, Zepp…) and type today's step count.</p>
      <form data-form="steps-manual" class="stack" autocomplete="off">
        <label>Today's steps<input name="steps" type="number" inputmode="numeric" min="0" max="200000" value="${rec.manual ?? ''}" placeholder="e.g. 8450" required></label>
        <button class="btn primary">Save</button>
      </form>
      `;
  }

  // ---------- Event handling ----------
  const ACTIONS = {
    tab(el) {
      if (el.dataset.tab !== ui.tab) buzz(8);
      if (el.dataset.open) ui.setOpen = el.dataset.open; // jump to a Settings section
      switchTab(el.dataset.tab);
    },
    'set-open'(el) {
      const k = el.dataset.k;
      ui.setOpen = ui.setOpen === k ? null : k;
      render();
      if (ui.setOpen) document.getElementById(`set-${k}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    day(el) {
      const d = L.addDays(ui.date, +el.dataset.n);
      if (d > today()) return;
      ui.date = d;
      ui.openEx = null;
      render();
    },
    'day-today'() {
      ui.date = today();
      render();
    },
    'water-add'(el) {
      const p = me();
      p.water.push({ id: uid(), date: today(), ts: Date.now(), ml: +el.dataset.ml });
      save();
      render();
      buzz();
      const left = p.goals.water - waterOn(p, today());
      if (left <= 0 && left > -el.dataset.ml) toast('💧 Water goal hit!');
    },
    'water-undo'() {
      const p = me();
      const i = p.water.map((w) => w.date).lastIndexOf(today());
      if (i < 0) return;
      p.water.splice(i, 1);
      save();
      render();
    },
    'supp-toggle'(el) {
      const p = me();
      const t = today();
      const { id, slot } = el.dataset;
      const taken = L.findTaken(p.suppLog, id, slot, t);
      const supp = p.supps.find((s) => s.id === id);
      let added = null;
      if (taken) {
        p.suppLog = p.suppLog.filter((l) => l !== taken);
        p.meals = p.meals.filter((m) => m.suppLog !== taken.id); // and its diet entry
      } else {
        const log = { id: uid(), suppId: id, slot, date: t, ts: Date.now() };
        p.suppLog.push(log);
        if (supp && suppFood(supp)) {
          added = { id: uid(), date: t, ts: log.ts, name: `${supp.brand || supp.name}${supp.dose ? ` · ${supp.dose}` : ''}`, cal: supp.cal, protein: supp.protein, type: defaultMealType(), suppLog: log.id };
          p.meals.push(added);
        }
      }
      save();
      render();
      buzz();
      if (added) toast(`Added to Diet: ${added.cal} kcal · ${added.protein} g protein`);
    },
    'del-supp'(el) {
      const p = me();
      const s = p.supps.find((x) => x.id === el.dataset.id);
      if (!s || !confirm(`Remove ${s.name} from your stack?`)) return;
      p.supps = p.supps.filter((x) => x !== s);
      save();
      render();
    },
    'quick-food'(el) {
      const f = ui.foods[+el.dataset.i];
      if (f) addMeal({ name: f.name, cal: f.cal, protein: f.protein, type: $('#meal-type')?.value || defaultMealType() });
    },
    'del-meal'(el) {
      const p = me();
      p.meals = p.meals.filter((m) => m.id !== el.dataset.id);
      save();
      render();
    },
    'steps-manual'() {
      openSheet(stepsSheet(me()));
    },
    'ios-health'() {
      window.location.href = 'x-apple-health://';
    },
    'hr-connect'() {
      connectWatch();
    },
    'hr-disconnect'() {
      disconnectWatch();
    },
    'day-type'(el) {
      const p = me();
      if (el.dataset.go) ui.date = today();
      const type = el.dataset.type;
      p.days[ui.date] = type;
      save();
      queuePublish(p);
      if (el.dataset.go && type !== 'rest') ui.tab = 'workout';
      render();
      buzz();
    },
    'open-plans'() {
      openSheet(plansSheet(me()));
    },
    'plan-start'(el) {
      const p = me();
      const plan = [...p.plans, ...L.PLAN_TEMPLATES].find((x) => x.id === el.dataset.id);
      if (!plan) return;
      if (!p.days[ui.date] || p.days[ui.date] === 'rest') p.days[ui.date] = plan.type;
      addToWorkout(p, ui.date, plan.ex);
      ui.openEx = plan.ex[0];
      closeSheet();
      ui.tab = 'workout';
      render();
      toast(`📋 ${esc(plan.name)}: ${plural(plan.ex.length, 'exercise')} added`);
    },
    'plan-del'(el) {
      const p = me();
      const plan = p.plans.find((x) => x.id === el.dataset.id);
      if (!plan || !confirm(`Delete the plan "${plan.name}"?`)) return;
      p.plans = p.plans.filter((x) => x !== plan);
      save();
      openSheet(plansSheet(p));
    },
    'weigh-in'() {
      ui.progressTab = 'body';
      switchTab('progress');
    },
    'progress-tab'(el) {
      ui.progressTab = el.dataset.k;
      render();
    },
    'progress-daily'(el) {
      ui.progressDaily = el.dataset.k;
      render();
    },
    'photo-goto'() {
      ui.progressTab = 'photos';
      switchTab('progress');
    },
    'photo-angle'(el) {
      ui.photoAngle = el.dataset.angle;
      render();
    },
    'photo-open-cam'(el) {
      openPhotoCam(el.dataset.angle || '', el.dataset.guided === '1');
    },
    async 'photo-cam-angle'(el) {
      if (!ui.photoCam) return;
      ui.photoCam.angle = el.dataset.angle;
      openSheet(photoCamSheet(me()));
      await startPhotoCam();
    },
    'photo-timer'(el) {
      ui.photoTimer = +el.dataset.sec || 0;
      document.querySelectorAll('.photo-timer-row .chip').forEach((c) => c.classList.toggle('active', +c.dataset.sec === ui.photoTimer));
    },
    async 'photo-ghost'() {
      ui.photoGhost = !ui.photoGhost;
      if (!ui.photoCam) return;
      openSheet(photoCamSheet(me()));
      await startPhotoCam();
    },
    async 'photo-flip'() {
      ui.photoFacing = ui.photoFacing === 'user' ? 'environment' : 'user';
      if (!ui.photoCam) return;
      openSheet(photoCamSheet(me()));
      await startPhotoCam();
    },
    'photo-snap'() {
      triggerSnapCountdown();
    },
    'photo-view'(el) {
      const ph = (me()?.photos || []).find((x) => x.id === el.dataset.id);
      if (ph) viewPhotoSheet(ph);
    },
    'photo-del'(el) {
      deletePhoto(el.dataset.id);
    },
    'photo-sync'() {
      syncPhotos();
      render();
    },
    'rest-adj'(el) {
      const r = db.restRun;
      if (!r) return;
      const d = +el.dataset.d;
      r.end = Math.max(Date.now() + 1000, r.end + d * 1000);
      r.total = Math.max(1, r.total + d);
      save();
      restNotice();
      updateRest();
      buzz(8);
    },
    'rest-skip'() {
      stopRest();
      restNotice(); // cancels the pending "rest over" notification in the app
    },
    'hyrox-sim'() {
      addToWorkout(me(), ui.date, L.HYROX_SIM);
      ui.openEx = L.HYROX_SIM[0];
      render();
      toast('HYROX simulation added: 8 × 1 km runs + 8 stations');
    },
    'open-foods'() {
      ui.foodView = 'list';
      ui.foodQuery = ui.foodNote = '';
      openSheet(foodSheet());
    },
    'food-group'(el) {
      ui.foodGroup = el.dataset.g;
      ui.foodCat = 'All';
      ui.foodQuery = ui.foodNote = '';
      openSheet(foodSheet());
    },
    'barcode-label'(el) {
      ui.foodNote = '';
      editProduct({ ...ui.barcodeFood, code: el.dataset.code }, 'Copy the calories and protein from the label, per serving. It\'s saved for next time.');
    },
    'food-cat'(el) {
      ui.foodCat = el.dataset.c;
      document.querySelectorAll('#food-cats .chip').forEach((c) => c.classList.toggle('active', c.dataset.c === ui.foodCat));
      refreshFoodList();
    },
    'food-pick'(el) {
      const src = el.dataset.src;
      const i = +el.dataset.i;
      const f = src === 'mine' ? me().products[i] : src === 'web' ? webList()[i] : src === 'ifct' ? IFCT_LIST[i] : FOOD_LIST[i];
      if (f.cal == null || f.protein == null) return editProduct({ ...f }, 'Open Food Facts doesn\'t have its calories or protein. Copy them from the label once and it\'s saved for next time.');
      showFood({ ...f, src });
    },
    'food-back'() {
      ui.foodView = 'list';
      openSheet(foodSheet());
    },
    async 'food-web'() {
      clearTimeout(webTimer);
      const q = ui.foodQuery.trim();
      if (q.length < 2 || (ui.web?.q === q && ui.web.status !== 'error')) return;
      ui.web = { q, status: 'loading', items: [] };
      refreshFoodList();
      const result = await searchFoodsOnline(q);
      if (ui.web?.q !== q || result.status === 'aborted') return; // a newer search started
      ui.web = { q, ...result };
      refreshFoodList();
    },
    'food-scan'() {
      ui.foodView = 'scan';
      openSheet(foodSheet());
      startScan();
    },
    'cloud-signin-sheet'() {
      openSheet(`<div class="sheet-head"><h2 class="grow">Sign in</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
        <p class="muted">Your logs, goals and settings come back from your account.</p>
        ${accountForm(true)}`);
    },
    'login-skip'() {
      ui.loginSkipped = true;
      render();
      maybeAskGoal();
    },
    'goal-pick'(el) {
      ui.goalQ = { ...ui.goalQ, goal: el.dataset.g, step: 2 };
      openSheet(goalSheet());
    },
    'goal-back'() {
      ui.goalQ.step = Math.max(1, ui.goalQ.step - 1);
      openSheet(goalSheet());
    },
    'goal-skip'() {
      const p = me();
      p.goalAsked = true;
      save();
      closeSheet();
      toast('Set your goal any time in Settings → Profile & daily goals.', 4000);
    },
    'goal-redo'() {
      ui.goalQ = { step: 1, goal: me().goalPlan?.goal };
      openSheet(goalSheet());
    },
    'cloud-google'(el) {
      googleAuth(el);
    },
    'cloud-signup'() {
      cloudAuth(true);
    },
    'cloud-signin'() {
      cloudAuth(false);
    },
    async 'cloud-reset'() {
      const email = $('form[data-form="account"] [name="email"]')?.value.trim();
      if (!email) return toast('Type your email first, then tap Forgot password.');
      try {
        await GymCloud.resetPassword(email);
        toast(`Password reset link sent to ${esc(email)}. Check spam too.`, 5000);
      } catch (e) {
        toast(esc(GymCloud.errorText(e)), 5000);
      }
    },
    async 'cloud-sync'() {
      await cloudSync();
      if (ui.cloudStatus === 'ok') toast('✅ Synced');
    },
    'cloud-signout-sheet'() {
      openSheet(`<div class="sheet-head"><h2 class="grow">Sign out</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
        <p class="muted">Your logs stay safe in your account (${esc(db.cloud.email)}). Sign in again any time to get them back.</p>
        <div class="stack">
          <button class="btn block" data-action="cloud-signout" data-wipe="0">Sign out, keep my logs on this phone</button>
          <button class="btn block" data-action="cloud-signout" data-wipe="1">Sign out and remove my logs from this phone</button>
        </div>`);
    },
    async 'cloud-signout'(el) {
      const wipe = el.dataset.wipe === '1';
      await cloudSync(); // send the latest changes first
      if (wipe && ui.cloudStatus === 'error' && !confirm(`Your latest changes couldn't be backed up (${ui.cloudError}). Remove them from this phone anyway?`)) return;
      try { await GymCloud.signOut(); } catch (e) { /* offline: this phone forgets the account anyway */ }
      db.cloud = null;
      ui.cloudStatus = 'idle';
      closeSheet();
      if (wipe && me()) deleteProfile(me());
      else {
        save(false);
        render();
      }
      toast('Signed out');
    },
    'cloud-delete-sheet'() {
      openSheet(`<div class="sheet-head"><h2 class="grow">Delete account</h2><button class="icon-btn" data-action="close-sheet" aria-label="Close">✕</button></div>
        <p>This permanently deletes your account <b>${esc(db.cloud.email)}</b> and everything backed up in it. The logs on this phone are kept.</p>
        <form data-form="cloud-delete" class="stack">
          ${db.cloud.via === 'google'
          ? '<p class="muted small">Google will ask you to confirm it\'s you.</p>'
          : '<label>Your password<input name="pw" type="password" autocomplete="current-password" required></label>'}
          <button class="btn danger block">Delete my account</button>
        </form>`);
    },
    'product-new'() {
      editProduct({ name: ui.foodQuery.trim() });
    },
    'product-edit'() {
      editProduct({ ...ui.foodPick });
    },
    'product-del'(el) {
      const p = me();
      const item = p.products.find((x) => x.id === el.dataset.id);
      if (!item || !confirm(`Delete "${foodName(item)}" from My products?`)) return;
      p.products = p.products.filter((x) => x !== item);
      save();
      ui.foodView = 'list';
      ui.foodGroup = 'mine';
      openSheet(foodSheet());
    },
    'food-qty'(el) {
      const step = byPiece() ? 1 : qtyStep(ui.foodPick);
      ui.foodQty = L.round2(Math.max(step, Math.min(byPiece() ? 200 : 20, ui.foodQty + +el.dataset.d)));
      $('#food-qty').textContent = ui.foodQty;
      $('#food-total').innerHTML = foodTotal(ui.foodPick, foodServings());
      buzz(8);
    },
    'food-unit'(el) {
      const u = el.dataset.u;
      if (u === ui.foodUnit || !ui.foodPieces) return;
      const { count } = ui.foodPieces;
      const step = qtyStep(ui.foodPick);
      // Keep the same amount: 4 biscuits ⇄ 1.5 servings (rounded to the nearest step).
      ui.foodQty = u === 'piece' ? Math.max(1, Math.round(ui.foodQty * count)) : Math.max(step, L.round2(Math.round(ui.foodQty / count / step) * step));
      ui.foodUnit = u;
      const meal = $('#food-meal')?.value;
      openSheet(foodSheet());
      if (meal) $('#food-meal').value = meal;
    },
    'food-add'() {
      const f = ui.foodPick;
      const q = foodServings();
      const type = $('#food-meal').value;
      if (f.src === 'web') saveProduct(me(), f);
      closeSheet();
      const meal = {
        name: `${foodName(f)} · ${byPiece() ? pieceText(ui.foodQty, ui.foodPieces) : q === 1 ? f.serving : `${q} × ${f.serving}`}`,
        cal: Math.round(f.cal * q),
        protein: L.round2(f.protein * q),
        type,
      };
      if (f.carbs != null) meal.carbs = L.round2(f.carbs * q);
      if (f.fat != null) meal.fat = L.round2(f.fat * q);
      addMeal(meal);
    },
    'open-supps'() {
      openSheet(suppSheet(me()));
    },
    // Fills the add form so the time can be checked before saving.
    'supp-pick'(el) {
      const s = SUPP_LIST[+el.dataset.i];
      closeSheet();
      const f = $('form[data-form="supp"]');
      f.elements.name.value = s.name;
      f.elements.dose.value = s.dose;
      f.elements.t1.value = s.times[0] || '';
      f.elements.t2.value = s.times[1] || '';
      if (s.cat === 'Protein') f.querySelector('.supp-food').open = true; // whey, gainers: ask for the brand
      f.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast(`${esc(s.name)}: ${esc(s.note)}. Check the time, then tap Add supplement.`, 5000);
    },
    'pick-exercise'() {
      ui.pickGroup = dayType(me(), ui.date) === 'hybrid' ? 'HYROX' : 'All';
      openSheet(pickerSheet(me()));
      if (matchMedia('(pointer: fine)').matches) $('#ex-search').focus();
    },
    'pick-group'(el) {
      ui.pickGroup = el.dataset.g;
      document.querySelectorAll('#ex-groups .chip').forEach((c) => c.classList.toggle('active', c.dataset.g === ui.pickGroup));
      $('#ex-list').innerHTML = pickListHtml(me(), $('#ex-search').value);
    },
    'add-ex'(el) {
      addExercise(el.dataset.id);
    },
    'load-usual'(el) {
      const p = me();
      const d = el.dataset.date;
      const u = usualFor(p, d);
      if (!u || !u.ex.length) return;
      if (!p.days[d] && u.type) p.days[d] = u.type;
      addToWorkout(p, d, u.ex);
      ui.date = d;
      ui.openEx = u.ex[0];
      ui.tab = 'workout';
      render();
      toast(`📅 ${plural(u.ex.length, 'exercise')} loaded`);
    },
    'repeat-day'(el) {
      const p = me();
      const ids = [];
      for (const w of p.workouts.filter((x) => x.date === el.dataset.date && x.sets.length).sort((a, b) => a.ts - b.ts)) {
        if (!ids.includes(w.exId)) ids.push(w.exId);
      }
      addToWorkout(p, ui.date, ids);
      ui.openEx = ids[0] || null;
      render();
    },
    'toggle-ex'(el) {
      ui.openEx = ui.openEx === el.dataset.ex ? null : el.dataset.ex;
      render();
    },
    step(el) {
      const input = el.parentElement.querySelector('input');
      if (input.hasAttribute('data-time')) input.value = L.fmtDur(Math.max(1, (L.parseDur(input.value) || 0) + +el.dataset.d));
      else input.value = Math.max(input.name === 'w' ? 0 : 1, L.round2((+input.value || 0) + +el.dataset.d));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      buzz(8);
    },
    'tut-toggle'(el) {
      const id = el.dataset.id;
      const r = ui.setRun;
      stopSetTimer();
      if (r?.id === id && !r.end) r.end = Date.now();
      else {
        ui.setRun = { id, start: Date.now() };
        if (db.restRun) stopRest(); // the next set has started
        ui.setTick = setInterval(tickSet, 250);
      }
      buzz(25);
      tickSet();
    },
    'db-nogap'(el) {
      const p = me();
      p.dbGaps = { ...p.dbGaps, [+el.dataset.from]: +el.dataset.to };
      save();
      render();
      toast(`Got it: after ${L.fmtW(+el.dataset.from)} kg comes ${L.fmtW(+el.dataset.to)} kg`);
    },
    'set-mode'(el) {
      const id = el.dataset.id;
      const warm = el.dataset.mode === 'warmup';
      ui.setWarmup[id] = warm;
      const inp = $(`#warmup-${id}`);
      if (inp) inp.value = warm ? '1' : '0';
      const row = el.closest('.set-mode-row');
      if (row) {
        row.querySelectorAll('.mode-chip').forEach((b) => {
          const on = b.dataset.mode === el.dataset.mode;
          b.classList.toggle('active', on);
          b.setAttribute('aria-pressed', on);
        });
      }
      const rirRow = $(`#rir-row-${id}`);
      if (rirRow) rirRow.hidden = warm;
      const btn = $(`#log-btn-${id}`);
      if (btn) {
        btn.classList.toggle('primary', !warm);
        btn.classList.toggle('warmup-log', warm);
        btn.textContent = warm ? `Log warm-up W${btn.dataset.warm}` : `Log set ${btn.dataset.work}`;
      }
    },
    'set-rir'(el) {
      const id = el.dataset.id;
      const v = +el.dataset.v;
      const next = ui.setRir[id] === v ? null : v;
      ui.setRir[id] = next;
      const inp = $(`#rir-${id}`);
      if (inp) inp.value = next == null ? '' : String(next);
      el.closest('.rir-chips')?.querySelectorAll('.rir-chip').forEach((b) => {
        const on = next != null && +b.dataset.v === next;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on);
      });
    },
    'del-set'(el) {
      const entry = me().workouts.find((w) => w.id === el.dataset.id);
      if (!entry) return;
      entry.sets.splice(+el.dataset.i, 1);
      save();
      render();
      queuePublish(me()); // the streak may change
    },
    'del-set-sheet'(el) {
      const entry = me().workouts.find((w) => w.id === el.dataset.id);
      if (!entry) return;
      entry.sets.splice(+el.dataset.i, 1);
      save();
      closeSheet();
      render();
      queuePublish(me());
    },
    'edit-set'(el) {
      const p = me();
      const entry = p.workouts.find((w) => w.id === el.dataset.id);
      if (!entry) return;
      openSheet(editSetSheet(p, entry, +el.dataset.i));
    },
    'warmup-open'(el) {
      const p = me();
      const entry = p.workouts.find((w) => w.id === el.dataset.id);
      if (!entry) return;
      openSheet(warmupSheet(p, entry));
    },
    'warmup-add'(el) {
      const p = me();
      const entry = p.workouts.find((w) => w.id === el.dataset.id);
      if (!entry) return;
      const cfg = L.exerciseCfg(exById(p, entry.exId), p.exCfg[entry.exId]);
      const ramp = L.warmupRamp(+el.dataset.w, p.barbell?.bar ?? 20, cfg.inc || 2.5);
      const warmSets = ramp.map((s) => ({ w: s.w, r: s.r, warmup: true }));
      entry.sets = [...warmSets, ...entry.sets];
      save();
      closeSheet();
      render();
      toast(`Added ${plural(warmSets.length, 'warm-up set')}`);
    },
    'plates-open'(el) {
      const p = me();
      const entry = p.workouts.find((w) => w.id === el.dataset.id);
      const raw = $(`#w-${el.dataset.id}`)?.value;
      const w = raw ? +raw : (entry ? (L.workingSets(entry.sets).slice(-1)[0]?.w || 60) : 60);
      openSheet(platesSheet(p, w, el.dataset.id));
    },
    'ex-note'(el) {
      openSheet(exNoteSheet(me(), el.dataset.ex));
    },
    'superset-open'(el) {
      const p = me();
      const entry = p.workouts.find((w) => w.id === el.dataset.id);
      if (!entry) return;
      openSheet(supersetSheet(p, entry));
    },
    'superset-link'(el) {
      const p = me();
      const a = p.workouts.find((w) => w.id === el.dataset.a);
      const b = p.workouts.find((w) => w.id === el.dataset.b);
      if (!a || !b) return;
      const day = p.workouts.filter((w) => w.date === a.date);
      const used = new Set(day.map((w) => w.superset).filter(Boolean));
      let tag = a.superset || b.superset;
      if (!tag) {
        tag = 'ABCDEFGH'.split('').find((c) => !used.has(c)) || 'S';
      }
      a.superset = tag;
      b.superset = tag;
      save();
      openSheet(supersetSheet(p, a));
      render();
      toast(`Paired as Superset ${tag}`);
    },
    'superset-clear'(el) {
      const p = me();
      const a = p.workouts.find((w) => w.id === el.dataset.id);
      if (!a?.superset) return;
      const tag = a.superset;
      delete a.superset;
      const same = p.workouts.filter((w) => w.date === a.date && w.superset === tag);
      if (same.length === 1) delete same[0].superset;
      save();
      closeSheet();
      render();
    },
    'workout-summary'() {
      const p = me();
      const entries = p.workouts.filter((w) => w.date === ui.date).sort((a, b) => a.ts - b.ts);
      openSheet(summarySheet(p, entries));
    },
    async 'summary-copy'() {
      const p = me();
      const entries = p.workouts.filter((w) => w.date === ui.date).sort((a, b) => a.ts - b.ts);
      const text = summaryText(p, L.sessionSummary(entries, (id) => exById(p, id), p.workouts), ui.date);
      try {
        if (navigator.share) { await navigator.share({ text }); return; }
        await navigator.clipboard.writeText(text);
        toast('Workout summary copied');
      } catch (e) {
        if (e?.name !== 'AbortError') toast('Could not copy summary.');
      }
    },
    'summary-png'() {
      renderSummaryPng(me(), ui.date);
    },
    'copy-yesterday'() {
      const p = me();
      const yest = L.addDays(ui.date, -1);
      const items = p.meals.filter((m) => m.date === yest);
      if (!items.length) return;
      items.forEach((m, i) => {
        const copy = { id: uid(), date: ui.date, ts: Date.now() + i, name: m.name, cal: m.cal, protein: m.protein, type: m.type };
        if (m.carbs != null) copy.carbs = m.carbs;
        if (m.fat != null) copy.fat = m.fat;
        p.meals.push(copy);
      });
      save();
      render();
      toast(`Copied ${plural(items.length, 'item')} from yesterday`);
    },
    'combo-save'(el) {
      const p = me();
      const m = p.meals.find((x) => x.id === el.dataset.id);
      if (!m) return;
      if (p.mealCombos.some((c) => c.name.toLowerCase() === m.name.toLowerCase())) return toast('Already in Saved combos');
      const combo = { id: uid(), name: m.name, cal: m.cal, protein: m.protein, type: m.type };
      if (m.carbs != null) combo.carbs = m.carbs;
      if (m.fat != null) combo.fat = m.fat;
      p.mealCombos.push(combo);
      save();
      render();
      toast(`⭐ Saved "${esc(m.name)}" to combos`);
    },
    'combo-add'(el) {
      const c = me().mealCombos.find((x) => x.id === el.dataset.id);
      if (!c) return;
      const meal = { name: c.name, cal: c.cal, protein: c.protein, type: ui.mealType || c.type || defaultMealType() };
      if (c.carbs != null) meal.carbs = c.carbs;
      if (c.fat != null) meal.fat = c.fat;
      addMeal(meal);
    },
    'combo-del'(el) {
      const p = me();
      p.mealCombos = p.mealCombos.filter((x) => x.id !== el.dataset.id);
      save();
      render();
    },
    'del-entry'(el) {
      const p = me();
      const entry = p.workouts.find((w) => w.id === el.dataset.id);
      if (!entry || (entry.sets.length && !confirm(`Remove ${exById(p, entry.exId).name} and its ${plural(entry.sets.length, 'set')}?`))) return;
      p.workouts = p.workouts.filter((w) => w !== entry);
      save();
      render();
      queuePublish(p);
    },
    'ex-history'(el) {
      openSheet(historySheet(me(), el.dataset.ex));
    },
    'ex-settings'(el) {
      openSheet(exSettingsSheet(me(), el.dataset.ex));
    },
    'close-sheet'() {
      closeSheet();
    },
    'open-friends'() {
      const p = me();
      if (!p || isLocked(p)) return;
      ensureFriendCode(p);
      openSheet(friendsSheet(p));
      pollFriends();
    },
    async 'code-share'() {
      const { friendCode } = me();
      const link = location.protocol === 'https:' ? `\n${location.origin}${location.pathname}` : '';
      const text = `Add me on Gym Tracker to see each other's streaks: open the app → Friends → enter my code ${friendCode}${link}`;
      if (GymNative.isNative) {
        GymNative.shareText(text).catch(() => { });
      } else if (navigator.share) {
        try { await navigator.share({ text }); } catch (e) { /* share sheet closed */ }
      } else {
        ACTIONS['code-copy']();
      }
    },
    async 'code-copy'() {
      try {
        await navigator.clipboard.writeText(me().friendCode);
        toast('Code copied');
      } catch (e) {
        toast('Copy blocked. Long-press the code to copy it.');
      }
    },
    'friend-follow'(el) {
      const p = me();
      p.follow = el.dataset.code;
      save();
      refreshFriendsUI();
      toast(`⟳ Syncing ${esc(followed(p)?.name || 'your friend')}'s workout. Tap Sync on the Workout tab.`);
    },
    'friend-unfollow'() {
      me().follow = null;
      save();
      refreshFriendsUI();
    },
    'friend-remove'(el) {
      const p = me();
      const f = p.friends.find((x) => x.code === el.dataset.code);
      if (!f || !confirm(`Remove ${f.name} from your friends?`)) return;
      p.friends = p.friends.filter((x) => x !== f);
      if (p.follow === f.code) p.follow = null;
      save();
      refreshFriendsUI();
    },
    'forgot-pass'() {
      const typed = prompt('A forgotten password can\'t be recovered: everything is stored only on this phone.\n\nType DELETE to erase all your data in the app so you can start again.');
      if (typed === 'DELETE') deleteProfile(me());
    },
    'del-profile'() {
      if (confirm('Erase all your data in the app on this phone? This can\'t be undone. Export a backup first if you might want it.')) deleteProfile(me());
    },
    'export-other'(el) {
      const x = db.profiles.find((y) => y.id === el.dataset.id);
      if (!x || x.pass) return;
      const data = { app: 'gym-tracker', version: 2, exported: new Date().toISOString(), profiles: [x] };
      download(`gym-tracker-${x.name.replace(/\W+/g, '-').toLowerCase()}-${today()}.json`, JSON.stringify(data), 'application/json');
    },
    'remove-other'(el) {
      const x = db.profiles.find((y) => y.id === el.dataset.id);
      if (!x || !confirm(`Remove ${x.name}'s saved data from this phone? This can't be undone.`)) return;
      db.profiles = db.profiles.filter((y) => y !== x);
      save();
      render();
    },
    renew() {
      const p = me();
      const m = p.membership;
      const t = today();
      const until = L.addMonths(m.end && m.end >= t ? m.end : t, m.months || 1);
      if (!confirm(`Mark gym fees as paid?\nMembership will run until ${L.fmtDate(until)}.`)) return;
      m.payments.unshift({ date: t, amount: m.fee, until });
      m.end = until;
      delete p.notified.keys.fee;
      save();
      render();
      toast(`Fees paid 💳 Good until ${L.fmtDate(until)}`);
    },
    install() {
      if (!installEvt) return;
      installEvt.prompt();
      installEvt.userChoice.finally(() => {
        installEvt = null;
        render();
      });
    },
    'hide-install'() {
      db.hideInstall = true;
      save();
      render();
    },
    'dismiss-update'() {
      _updateDismissed = true;
      render();
    },
    'update-reload'() {
      location.reload();
    },
    theme(el) {
      try { localStorage.setItem(THEME_KEY, el.dataset.t); } catch (e) { /* storage blocked: applies until the app closes */ }
      ui.theme = el.dataset.t;
      applyTheme();
      render();
    },
    'enable-notifs'() {
      enableNotifs();
    },
    'test-notif'() {
      notify('Test reminder 💪', 'Notifications are working.', 'test');
    },
    async ics() {
      const p = me();
      const { ics, count } = L.buildICS(p, today());
      if (!count) return toast('Nothing to schedule yet. Add supplements, water reminders or a membership date first.');
      await shareOrDownloadFile(`gym-tracker-reminders-${p.name.replace(/\W+/g, '-').toLowerCase()}.ics`, ics, 'text/calendar');
      toast(`${plural(count, 'reminder')} exported. Add them to your phone's calendar for guaranteed alarms!`);
    },
    'sync-pull'() {
      syncFollowed();
    },
    // The backup keeps your friend code and friends, so restoring it on a new phone keeps you connected.
    export() {
      const p = me();
      const data = { app: 'gym-tracker', version: 2, exported: new Date().toISOString(), profiles: [p] };
      download(`gym-tracker-${p.name.replace(/\W+/g, '-').toLowerCase()}-${today()}.json`, JSON.stringify(data), 'application/json');
    },
  };

  const FORMS = {
    onboard(f, fd) {
      const name = (fd.get('a') || '').trim();
      if (!name) return;
      db.profiles = [defaultProfile(name)];
      db.activeId = db.profiles[0].id;
      save();
      render();
      maybeAskGoal();
    },
    unlock(f, fd) {
      const p = me();
      if (L.checkPassword(fd.get('pw'), p.pass)) {
        ui.unlocked.add(p.id);
        render();
        toast(`Welcome back, ${esc(p.name)} 💪`);
        maybeAskGoal();
        return;
      }
      f.elements.pw.value = '';
      f.classList.remove('shake');
      void f.offsetWidth; // restart the animation
      f.classList.add('shake');
      buzz([40, 40, 40]);
      toast('Wrong password');
    },
    password(f, fd) {
      const p = me();
      const next = fd.get('next');
      if (p.pass && !L.checkPassword(fd.get('current'), p.pass)) return toast('Current password is wrong');
      if (next !== fd.get('confirm')) return toast('The two new passwords don\'t match');
      if (!next) {
        if (!p.pass || !confirm(`Remove the password from ${p.name}'s profile?`)) return;
        p.pass = null;
        save();
        render();
        return toast('Password removed');
      }
      if (next.length < 4) return toast('Use at least 4 characters');
      p.pass = L.makePassword(next);
      ui.unlocked.add(p.id);
      save();
      render();
      toast('Password saved 🔒');
    },
    product(f, fd) {
      const item = {
        id: ui.productDraft?.id,
        code: ui.productDraft?.code,
        name: fd.get('name').trim(),
        brand: fd.get('brand').trim(),
        serving: fd.get('serving').trim(),
        cal: Math.round(+fd.get('cal')),
        protein: L.round2(+fd.get('protein')),
      };
      if (!item.name || !item.serving || !(item.cal >= 0) || !(item.protein >= 0)) return;
      showFood({ ...saveProduct(me(), item), src: 'mine' });
      toast('⭐ Saved. It\'s under ⭐ Mine next time.');
    },
    async 'cloud-delete'(f, fd) {
      const btn = f.querySelector('button');
      btn.disabled = true;
      try {
        await GymCloud.deleteAccount(fd.get('pw'));
        db.cloud = null;
        ui.cloudStatus = 'idle';
        save(false);
        closeSheet();
        render();
        toast('Account deleted. The logs on this phone are kept.', 5000);
      } catch (e) {
        toast(esc(GymCloud.errorText(e)), 5000);
        btn.disabled = false;
      }
    },
    barcode(f, fd) {
      const code = fd.get('code').replace(/\D/g, '');
      if (code.length < 8) return toast('A barcode has 8 to 14 digits');
      GymScan.stop();
      lookupBarcode(code);
    },
    meal(f, fd) {
      const name = fd.get('name').trim();
      const cal = Math.round(+fd.get('cal'));
      const protein = L.round2(+fd.get('protein'));
      if (!name || !(cal >= 0) || !(protein >= 0)) return;
      const meal = { name, cal, protein, type: fd.get('type') };
      const c = fd.get('carbs');
      const fat = fd.get('fat');
      if (c !== null && c !== '' && +c >= 0) meal.carbs = L.round2(+c);
      if (fat !== null && fat !== '' && +fat >= 0) meal.fat = L.round2(+fat);
      addMeal(meal);
    },
    'macros-cfg'(f, fd) {
      const p = me();
      p.macros = {
        on: fd.get('on') === 'on',
        carbs: Math.max(0, Math.round(+fd.get('carbs') || 0)),
        fat: Math.max(0, Math.round(+fd.get('fat') || 0)),
      };
      save();
      render();
      toast(p.macros.on ? 'Carbs & fats tracking enabled' : 'Switched back to calories & protein');
    },
    'plates-cfg'(f, fd) {
      const p = me();
      const target = Math.max(0, +fd.get('target') || 0);
      const bar = Math.max(0, +fd.get('bar') || 0);
      const plates = String(fd.get('plates') || '').split(/[\s,;]+/).map(Number).filter((x) => isFinite(x) && x > 0);
      p.barbell = { bar, plates: plates.length ? plates : L.DEFAULT_PLATES };
      save();
      openSheet(platesSheet(p, target, f.dataset.id));
    },
    'ex-note'(f, fd) {
      const p = me();
      const note = fd.get('note').trim();
      if (note) p.exNotes = { ...p.exNotes, [f.dataset.ex]: note };
      else delete p.exNotes[f.dataset.ex];
      save();
      closeSheet();
      render();
      toast(note ? 'Form note saved' : 'Form note cleared');
    },
    'edit-set'(f, fd) {
      const p = me();
      const entry = p.workouts.find((w) => w.id === f.dataset.id);
      const i = +f.dataset.i;
      const old = entry?.sets[i];
      if (!old) return;
      const ex = exById(p, entry.exId);
      const fields = fieldsOf(ex);
      const warmup = fd.get('warmup') === 'on';
      const next = { ...old };
      if (fields.includes('w')) next.w = L.round2(Math.max(0, +fd.get('w') || 0));
      if (fields.includes('d')) next.d = Math.max(1, Math.round(+fd.get('d') || 0));
      if (fields.includes('r')) next.r = Math.max(1, Math.round(+fd.get('r') || 0));
      if (fields.includes('t')) {
        const parsed = L.parseDur(fd.get('t'));
        if (!parsed) return toast('Enter a time like 4:05.');
        next.t = parsed;
      }
      if (warmup) {
        next.warmup = true;
        delete next.rir;
        delete next.tut;
      } else {
        delete next.warmup;
        const r = fd.get('rir');
        if (fields === 'wr' && r !== null && r !== '') next.rir = Math.max(0, Math.min(10, Math.round(+r)));
        else delete next.rir;
      }
      entry.sets[i] = next;
      save();
      closeSheet();
      render();
      queuePublish(p);
      toast('Set updated');
    },
    set(f, fd) {
      const p = me();
      const entry = p.workouts.find((w) => w.id === f.dataset.id);
      if (!entry) return;
      const ex = exById(p, entry.exId);
      const fields = fieldsOf(ex);
      if (fields !== 'wr') return logTimedSet(p, entry, ex, fields, fd);
      const w = L.round2(+fd.get('w') || 0);
      const r = Math.round(+fd.get('r'));
      if (!(r > 0) || w < 0) return;
      const warmup = fd.get('warmup') === '1';
      const rawRir = fd.get('rir');
      const rir = !warmup && rawRir != null && rawRir !== '' ? Math.max(0, Math.min(10, Math.round(+rawRir))) : null;

      const prevBest1rm = warmup ? null : L.personalBests(p.workouts, entry.exId).best1rm;
      const prevAtWeight = warmup ? null : L.repsAtWeight(p.workouts, entry.exId, w, L.addDays(entry.date, 1)).best;
      const set = { w, r };
      if (warmup) set.warmup = true;
      else if (rir != null) set.rir = rir;
      const run = ui.setRun?.id === entry.id ? ui.setRun : null;
      if (run) {
        if (p.tut.on && !warmup) set.tut = L.tutSecs((run.end || Date.now()) - run.start, p.tut.trimStart, p.tut.trimEnd);
        ui.setRun = null;
        stopSetTimer();
      }
      entry.sets.push(set);
      if (!warmup) ui.setRir[entry.id] = null;
      save();
      const jumped = !warmup && maybeAdvanceSuperset(p, entry);
      render();
      buzz(warmup ? 15 : 25);
      queuePublish(p); // the streak may change
      if (warmup) return toast('Warm-up set logged');
      if (jumped) toast(`↪ Next up: ${esc(jumped)}`);
      else if (p.restTimer.on) startRest(p.restTimer.secs);

      const v = L.e1rm(w, r);
      if (prevBest1rm && v > prevBest1rm.v) toast(`🏆 New PR on ${esc(exById(p, entry.exId).name)}! Est. 1-rep max ${L.fmtW(v)} kg`);
      else if (prevAtWeight && r > prevAtWeight.r) toast(`🔥 Rep record at ${w > 0 ? L.fmtW(w) + ' kg' : 'bodyweight'}: ${r} reps (was ${prevAtWeight.r})`);
    },
    supp(f, fd) {
      const name = fd.get('name').trim();
      if (!name) return;
      const times = [...new Set([fd.get('t1'), fd.get('t2')].filter(Boolean))];
      const num = (k, round) => (fd.get(k) === '' ? null : round(+fd.get(k)));
      const cal = num('cal', Math.round);
      const protein = num('protein', L.round2);
      me().supps.push({ id: uid(), name, dose: fd.get('dose').trim(), times, created: today(), brand: fd.get('brand').trim(), cal: cal ?? (protein != null ? 0 : null), protein: protein ?? (cal != null ? 0 : null) });
      save();
      render();
      toast(`${esc(name)} added${times.length && REMINDERS ? `. Reminder at ${times.map(L.fmt12).join(' & ')}` : ''}`);
    },
    goals(f, fd) {
      const p = me();
      p.name = fd.get('name').trim() || p.name;
      for (const k of ['cal', 'protein', 'water', 'glass', 'steps']) {
        const v = Math.round(+fd.get(k));
        if (v > 0) p.goals[k] = v;
      }
      save();
      render();
      toast('Saved');
      queuePublish(p); // friends see your new name
    },
    membership(f, fd) {
      const m = me().membership;
      m.end = fd.get('end');
      m.fee = fd.get('fee').trim();
      m.months = Math.max(1, Math.round(+fd.get('months')) || 1);
      m.warnDays = Math.max(0, Math.round(+fd.get('warnDays')) || 0);
      delete me().notified.keys.fee;
      save();
      render();
      toast('Membership saved');
    },
    'water-rem'(f, fd) {
      const from = fd.get('from');
      const to = fd.get('to');
      if (L.hmToMin(to) <= L.hmToMin(from)) return toast('"Until" has to be later than "From".');
      Object.assign(me().waterRem, { on: fd.get('on') === 'on', every: Math.max(15, Math.round(+fd.get('every')) || 60), from, to });
      save();
      render();
      toast('Water reminders saved');
    },
    'ex-cfg'(f, fd) {
      const repMin = Math.round(+fd.get('repMin'));
      const repMax = Math.round(+fd.get('repMax'));
      const inc = L.round2(+fd.get('inc'));
      if (!(repMin > 0) || repMax < repMin || inc < 0) return toast('Max reps must be at least min reps.');
      me().exCfg[f.dataset.ex] = { repMin, repMax, inc };
      if (fd.has('dbs')) me().dumbbells = [...new Set(String(fd.get('dbs')).split(/[\s,;]+/).map((x) => L.round2(+x)).filter((x) => x > 0))].sort((a, b) => a - b);
      save();
      closeSheet();
      render();
    },
    'db-next'(f, fd) {
      const from = +f.dataset.from;
      const to = f.dataset.to ? +f.dataset.to : Infinity;
      const w = L.round2(+fd.get('w'));
      if (!(w > from && w < to)) return toast(`Enter a weight above ${L.fmtW(from)} kg${isFinite(to) ? ` and below ${L.fmtW(to)} kg` : ''}.`);
      const p = me();
      p.dumbbells = [...new Set([...(p.dumbbells || []), w])].sort((a, b) => a - b);
      p.dbGaps = { ...p.dbGaps, [from]: w }; // the user named the closest one
      save();
      render();
      toast(`Got it: after ${L.fmtW(from)} kg comes ${L.fmtW(w)} kg`);
    },
    'custom-ex'(f, fd) {
      const name = fd.get('name').trim();
      if (!name) return;
      const fields = L.FIELDS.includes(fd.get('fields')) ? fd.get('fields') : 'wr';
      const ex = { id: 'c-' + uid(), name, group: fd.get('group'), fields, inc: 2.5, repMin: 8, repMax: 12 };
      me().customEx.push(ex);
      addExercise(ex.id);
    },
    'steps-manual'(f, fd) {
      const p = me();
      const n = Math.round(+fd.get('steps'));
      const rec = p.steps[today()] || (p.steps[today()] = {});
      if (n > 0) rec.manual = n;
      else delete rec.manual;
      save();
      closeSheet();
      render();
      toast(n > 0 ? `⌚ ${fmtInt(n)} steps saved for today` : 'Watch steps cleared');
    },
    body(f, fd) {
      const p = me();
      const t = today();
      const entry = p.body.find((b) => b.date === t) || { id: uid(), date: t };
      for (const key of ['weight', ...BODY_FIELDS.map(([k]) => k)]) {
        const v = L.round2(+fd.get(key));
        if (v > 0) entry[key] = v;
        else delete entry[key];
      }
      if (!Object.keys(entry).some((k) => !['id', 'date'].includes(k))) return toast('Enter your weight or a measurement first.');
      if (!p.body.includes(entry)) p.body.push(entry);
      save();
      render();
      toast('Saved for today');
    },
    'plan-save'(f, fd) {
      const p = me();
      const name = fd.get('name').trim();
      const ex = p.workouts.filter((w) => w.date === ui.date).sort((a, b) => a.ts - b.ts).map((w) => w.exId);
      if (!name || !ex.length) return;
      const same = p.plans.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (same && !confirm(`Replace your plan "${same.name}" with today's exercises?`)) return;
      const plan = { id: same?.id || 'p-' + uid(), name, type: dayType(p, ui.date) === 'hybrid' ? 'hybrid' : 'strength', ex };
      p.plans = same ? p.plans.map((x) => (x === same ? plan : x)) : [...p.plans, plan];
      save();
      openSheet(plansSheet(p));
      toast(`📋 Saved "${esc(name)}" (${plural(ex.length, 'exercise')})`);
    },
    'goal-about'(f, fd) {
      const q = ui.goalQ;
      const num = (k) => L.round2(+fd.get(k));
      Object.assign(q, { sex: fd.get('sex') === 'f' ? 'f' : 'm', age: Math.round(+fd.get('age')), height: num('height'), weight: num('weight'), activity: fd.get('activity') });
      q.target = fd.get('target') ? num('target') : null;
      if (q.target && q.goal === 'cut' && q.target >= q.weight) return toast('For a cut, the target should be below your current weight.');
      if (q.target && q.goal === 'bulk' && q.target <= q.weight) return toast('For a bulk, the target should be above your current weight.');
      q.step = 3;
      openSheet(goalSheet());
    },
    'goal-finish'(f, fd) {
      const p = me();
      const q = ui.goalQ;
      const t = today();
      for (const k of ['cal', 'protein', 'water']) {
        const v = Math.round(+fd.get(k));
        if (v > 0) p.goals[k] = v;
      }
      p.goalPlan = { goal: q.goal, sex: q.sex, age: q.age, height: q.height, weight: q.weight, activity: q.activity, target: q.target || null, start: t };
      p.goalAsked = true;
      // Today's weight goes into the body log, so the progress line starts here.
      const entry = p.body.find((b) => b.date === t);
      if (entry) entry.weight = q.weight;
      else p.body.push({ id: uid(), date: t, weight: q.weight });
      save();
      closeSheet();
      render();
      toast(`${GOALS[q.goal][0]} ${GOAL_ING[q.goal]}: ${p.goals.cal} kcal and ${p.goals.protein} g protein a day. Progress tracks your pace.`, 5000);
    },
    'tut-cfg'(f, fd) {
      const p = me();
      const trim = (k) => Math.min(15, Math.max(0, Math.round(+fd.get(k)) || 0));
      p.tut = { on: fd.get('on') === 'on', trimStart: trim('trimStart'), trimEnd: trim('trimEnd') };
      save();
      render();
      toast(p.tut.on ? `⏱ Time under tension on (trims ${p.tut.trimStart} s + ${p.tut.trimEnd} s)` : 'Time under tension off');
    },
    'rest-cfg'(f, fd) {
      const p = me();
      p.restTimer = { on: fd.get('on') === 'on', secs: Math.min(900, Math.max(15, Math.round(+fd.get('secs')) || 90)) };
      save();
      render();
      toast(p.restTimer.on ? `⏱ Rest timer: ${L.fmtDur(p.restTimer.secs)} after each set` : 'Rest timer off');
    },
    async 'friend-add'(f, fd) {
      const p = me();
      const code = L.normalizeSyncCode(fd.get('code'));
      if (!code) return toast('That code doesn\'t look right. It\'s 12 letters and numbers, like 7K3P-9QXM-4D2A.');
      if (code === p.friendCode) return toast('That\'s your own code. Ask your friend for theirs.');
      if (p.friends.some((x) => x.code === code)) return toast('Already in your friends.');
      p.friends.push({ code, name: 'New friend', status: null, fetchedAt: 0 });
      save();
      refreshFriendsUI();
      ui.friendsAt = 0;
      await pollFriends();
      const added = me().friends.find((x) => x.code === code);
      toast(added?.status ? `👋 Added ${esc(added.name)}` : 'Added. Their name and streak show up once they open the app.');
    },
  };

  document.addEventListener('click', (e) => {
    if (e.target.id === 'sheet') return closeSheet();
    const el = e.target.closest('[data-action]');
    if (el && ACTIONS[el.dataset.action]) ACTIONS[el.dataset.action](el, e);
  });

  document.addEventListener('submit', (e) => {
    const f = e.target.closest('form[data-form]');
    if (!f) return;
    e.preventDefault();
    FORMS[f.dataset.form]?.(f, new FormData(f));
  });

  document.addEventListener('input', (e) => {
    const t = e.target;
    const form = t.form?.dataset.form;
    if (t.id === 'ex-search') {
      $('#ex-list').innerHTML = pickListHtml(me(), t.value);
    } else if (t.id === 'food-search') {
      ui.foodQuery = t.value;
      if (ui.foodNote) { ui.foodNote = ''; $('#sheet .lead-note')?.remove(); }
      refreshFoodList();
      // Live online search: waits for a pause in typing, so each word doesn't start a request.
      clearTimeout(webTimer);
      if (t.value.trim().length >= WEB_MIN) webTimer = setTimeout(() => ACTIONS['food-web'](), 600);
    } else if (t.id === 'supp-search') {
      $('#supp-list').innerHTML = suppListHtml(me(), t.value);
    } else if (form === 'set' && t.name === 'w') {
      const p = me();
      const entry = p.workouts.find((w) => w.id === t.form.dataset.id);
      // The live "at this weight last time" hint is for weight × reps exercises only.
      if (entry && fieldsOf(exById(p, entry.exId)) === 'wr') document.getElementById(`hint-${entry.id}`).innerHTML = weightHint(p, entry, t.value);
    } else if (form === 'meal' && t.name === 'name') {
      // Picking a previously logged food fills in its calories and protein.
      const f = t.form;
      const food = ui.foods.find((x) => x.name.toLowerCase() === t.value.trim().toLowerCase());
      if (food) {
        f.elements.cal.value = food.cal;
        f.elements.protein.value = food.protein;
        f.dataset.auto = '1';
      } else if (f.dataset.auto) {
        f.elements.cal.value = f.elements.protein.value = '';
        delete f.dataset.auto;
      }
    }
  });

  document.addEventListener('change', (e) => {
    if (e.target.matches('[data-import]')) {
      importFile(e.target);
    } else if (e.target.matches('[data-photo-file]')) {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !ui.photoCam) return;
      GymPhotos.compressFile(file)
        .then((blob) => saveCapturedPhoto(ui.photoCam.angle, blob, !!ui.photoCam.guided))
        .catch(() => toast('Couldn\'t read that image.'));
    } else if (e.target.matches('form[data-form="supp"] [name="product"]')) {
      // Picking a protein powder / gainer fills in its brand, serving and nutrition.
      const [src, i] = e.target.value.split(':');
      const f = src === 'mine' ? me().products[+i] : FOOD_LIST[+i];
      if (!f) return;
      const el = e.target.form.elements;
      el.brand.value = foodName(f);
      el.dose.value = f.serving.slice(0, 20);
      el.cal.value = f.cal;
      el.protein.value = f.protein;
    } else if (e.target.matches('[data-time]')) {
      // Tidy number-pad entry: "405" → "4:05".
      const sec = L.parseDur(e.target.value);
      if (sec) e.target.value = L.fmtDur(sec);
    } else if (e.target.matches('[data-pref="progress-ex"]')) {
      ui.progressEx = e.target.value;
      render();
    } else if (e.target.matches('[data-pref="lead"]')) {
      const p = me();
      p.lead = e.target.checked;
      ensureFriendCode(p);
      save();
      publishNow(true);
      refreshFriendsUI();
      toast(p.lead ? '👑 You lead. Friends can now sync the exercises you add.' : 'You stopped leading workouts.');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isSheetOpen()) closeSheet();
    // The keyboard's search key looks the food up online right away.
    if (e.key === 'Enter' && e.target.id === 'food-search') {
      e.target.blur();
      ACTIONS['food-web']();
    }
  });

  // Hide the bottom tabs while the on-screen keyboard is up.
  const isTextField = (el) => el.matches('input:not([type="checkbox"]):not([type="file"]), select');
  document.addEventListener('focusin', (e) => {
    if (isTextField(e.target)) document.body.classList.add('typing');
  });
  document.addEventListener('focusout', () => {
    setTimeout(() => { if (!isTyping()) document.body.classList.remove('typing'); }, 50);
  });

  // Another tab changed the data: reload it.
  window.addEventListener('storage', (e) => {
    if (e.key !== STORE_KEY) return;
    db = loadDb();
    if (!isTyping()) render();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      ui.hiddenAt = Date.now();
      stopPhotoCam();
      if (hrm.status !== 'off') save(); // heart rate is saved in batches
      if (syncTimer) cloudSync(); // upload a pending change before the phone suspends the app
      return;
    }
    if (db.cloud?.uid && Date.now() - (db.cloud.at || 0) > 60000) cloudSync(); // pick up other phones' changes
    if (ui.hiddenAt && Date.now() - ui.hiddenAt > AUTO_LOCK_MS) ui.unlocked.clear();
    if (db.restRun && db.restRun.end <= Date.now()) updateRest();
    checkReminders();
    if (typeof schedulePwaTriggers === 'function') schedulePwaTriggers();
    syncTick();
    queueNativeReminders();
    if (!isTyping() && !isSheetOpen()) render();
    else updateWakeLock();
  });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvt = e;
    if (ui.tab === 'today' && !isTyping()) render();
  });
  window.addEventListener('appinstalled', () => {
    installEvt = null;
    render();
  });

  window.addEventListener('online', () => {
    syncTick();
    cloudSync();
    syncPhotos();
  });
  window.addEventListener('resize', () => updateSegThumbs());

  if (db.restRun && db.restRun.end < Date.now() - 3000) db.restRun = null;
  initSheetDrag();
  render();
  if (db.restRun) {
    restTick = setInterval(updateRest, 250);
    updateRest();
  }
  checkReminders();
  syncTick();
  // Signed in: ask the goal questions after the first sync, which may bring the answer from another phone.
  setTimeout(() => (db.cloud?.uid ? cloudSync() : Promise.resolve()).then(maybeAskGoal, maybeAskGoal), 1000);
  initNative();
  setInterval(() => {
    checkReminders();
    syncTick();
  }, 30000);
  // The app ships its files inside the APK, so only the website needs the offline cache.
  if (!GymNative.isNative && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => { });
    // A new version's service worker took over: load it now if you're not in the middle of
    // something, otherwise show the Refresh banner. (Skipped on first install: nothing to replace.)
    let hadWorker = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadWorker) { hadWorker = true; return; }
      if (!isTyping() && !isSheetOpen()) return location.reload();
      _updateReady = true;
      if (!isTyping()) render();
    });
    // An installed app is often resumed rather than reopened, so look for updates when it comes back.
    let lastCheck = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || Date.now() - lastCheck < 60000) return;
      lastCheck = Date.now();
      navigator.serviceWorker.getRegistration().then((reg) => reg?.update()).catch(() => { });
      checkForUpdate();
    });
  }
})();
