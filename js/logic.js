/* Pure logic: dates, nutrition totals, progressive overload, reminders, calendar export.
   No DOM access, so it also runs under Node for quick checks. */
(function (root) {
  'use strict';

  const DATA = root.GymData || require('./data.js');
  const { GROUPS, EXERCISES, FIELDS } = DATA;
  const DAY_TYPES = ['rest', 'strength', 'hybrid'];

  // ---------- Dates ----------
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');

  const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  function parseYmd(s) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  function addDays(s, n) {
    const d = parseYmd(s);
    d.setDate(d.getDate() + n);
    return ymd(d);
  }
  // Keeps the day of month where possible (31 Jan + 1 month = 28/29 Feb).
  function addMonths(s, n) {
    const d = parseYmd(s);
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + n);
    d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    return ymd(d);
  }
  const daysBetween = (a, b) => Math.round((parseYmd(b) - parseYmd(a)) / 86400000);
  function hmToMin(hm) {
    const [h, m] = hm.split(':').map(Number);
    return h * 60 + m;
  }
  function atTime(hm, now) {
    const d = new Date(now);
    const [h, m] = hm.split(':').map(Number);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  }

  function fmtDate(s) {
    const d = parseYmd(s);
    return `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  }
  function relDay(s, from) {
    const n = daysBetween(s, from);
    if (n === 0) return 'today';
    if (n === 1) return 'yesterday';
    if (n === -1) return 'tomorrow';
    if (n < 0) return `in ${-n} days`;
    if (n < 14) return `${n} days ago`;
    return `${Math.round(n / 7)} weeks ago`;
  }
  const fmtClock = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const fmt12 = (hm) => fmtClock(atTime(hm, Date.now()));
  const round2 = (n) => Math.round(n * 100) / 100;
  const fmtW = (w) => String(round2(w));
  // 245 → "4:05", 3725 → "1:02:05"
  function fmtDur(sec) {
    const s = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
  }
  // Accepts "4:05", "1:02:05" or digits typed on a number pad ("405" → 4:05). Returns seconds or null.
  function parseDur(input) {
    const str = String(input ?? '').trim();
    let parts;
    if (/^\d{1,2}$/.test(str)) parts = [str]; // plain seconds
    else if (/^\d{3,6}$/.test(str)) {
      const d = str.padStart(6, '0'); // number pad: hhmmss, right-aligned
      parts = [d.slice(0, 2), d.slice(2, 4), d.slice(4)];
    } else if (/^\d+(:\d{1,2}){1,2}$/.test(str)) parts = str.split(':');
    else return null;
    const nums = parts.map(Number);
    if (nums.length > 1 && nums.slice(1).some((n) => n > 59)) return null;
    const sec = nums.reduce((total, n) => total * 60 + n, 0);
    return sec > 0 ? sec : null;
  }
  const fmtL = (ml) => String(round2(ml / 1000));

  // ---------- Nutrition ----------
  function dayTotals(meals, date) {
    return meals
      .filter((m) => m.date === date)
      .reduce((t, m) => ({
        cal: t.cal + (+m.cal || 0),
        protein: round2(t.protein + (+m.protein || 0)),
        carbs: round2(t.carbs + (+m.carbs || 0)),
        fat: round2(t.fat + (+m.fat || 0)),
      }), { cal: 0, protein: 0, carbs: 0, fat: 0 });
  }

  // Most-logged foods first, carrying the most recently entered calories/protein (and macros when present).
  function savedFoods(meals, limit = 12) {
    const map = new Map();
    for (const m of meals) {
      const key = m.name.trim().toLowerCase();
      const count = (map.get(key)?.count || 0) + 1;
      const item = { name: m.name.trim(), cal: m.cal, protein: m.protein, count };
      if (m.carbs != null) item.carbs = m.carbs;
      if (m.fat != null) item.fat = m.fat;
      map.set(key, item);
    }
    return [...map.values()].sort((a, b) => b.count - a.count).slice(0, limit);
  }

  // An Open Food Facts product as a food to log: per serving when the label gives a serving size,
  // otherwise per 100 g (or 100 ml). cal / protein are null when the database doesn't have them,
  // so the person can copy them from the pack. Returns null for products without a name.
  function offFood(prod) {
    const name = (prod?.product_name || prod?.product_name_en || prod?.generic_name || '').trim().slice(0, 60);
    if (!name) return null;
    const n = prod.nutriments || {};
    const grams = prod.serving_size && +prod.serving_quantity > 0 ? +prod.serving_quantity : 0;
    const val = (key) => {
      if (grams && n[`${key}_serving`] != null) return +n[`${key}_serving`];
      if (n[`${key}_100g`] != null) return (+n[`${key}_100g`] * (grams || 100)) / 100;
      return null;
    };
    let cal = val('energy-kcal');
    if (cal == null) {
      const kj = val('energy-kj') ?? val('energy'); // OFF's plain "energy" is in kJ
      if (kj != null) cal = kj / 4.184;
    }
    const protein = val('proteins');
    const carbs = val('carbohydrates');
    const fat = val('fat');
    const ok = (v) => v != null && isFinite(v) && v >= 0;
    const out = {
      name,
      brand: (prod.brands || '').split(',')[0].trim().slice(0, 40),
      serving: grams ? String(prod.serving_size).trim().slice(0, 30) : /\bml\b/i.test(prod.quantity || '') ? '100 ml' : '100 g',
      cal: ok(cal) ? Math.round(cal) : null,
      protein: ok(protein) ? round2(protein) : null,
      code: String(prod.code || ''),
      source: 'Open Food Facts',
    };
    if (ok(carbs)) out.carbs = round2(carbs);
    if (ok(fat)) out.fat = round2(fat);
    return out;
  }

  // Things a serving can be counted in: [one, many].
  const PIECE_WORDS = [
    ['biscuit', 'biscuits'], ['cookie', 'cookies'], ['piece', 'pieces'], ['bar', 'bars'], ['slice', 'slices'],
    ['square', 'squares'], ['finger', 'fingers'], ['wafer', 'wafers'], ['candy', 'candies'], ['toffee', 'toffees'],
    ['chocolate', 'chocolates'], ['kiss', 'kisses'], ['lollipop', 'lollipops'], ['egg', 'eggs'], ['white', 'whites'],
    ['nugget', 'nuggets'], ['half', 'halves'], ['date', 'dates'], ['cube', 'cubes'], ['ball', 'balls'], ['roll', 'rolls'],
    ['stick', 'sticks'], ['cone', 'cones'], ['burger', 'burgers'], ['can', 'cans'], ['bottle', 'bottles'], ['pack', 'packs'],
    ['scoop', 'scoops'], ['tablet', 'tablets'], ['tbsp', 'tbsp'], ['tsp', 'tsp'],
  ];
  const PIECE_ALIASES = { pc: 'piece', pcs: 'piece' };

  // How a serving can be counted: "3 biscuits (34 g)" → { count: 3, one: 'biscuit', many: 'biscuits', size: 11.33, unit: 'g' }
  // (size = weight of one, when the serving gives it). null when the serving isn't a count ("100 g", "1 katori").
  function pieceInfo(serving) {
    const m = String(serving || '').toLowerCase().match(/^\s*(\d{1,3})\s+(?:(?:large|small|medium|mini|whole)\s+)?([a-z]+)\b/);
    if (!m) return null;
    const word = PIECE_ALIASES[m[2]] || m[2];
    const pair = PIECE_WORDS.find(([one, many]) => word === one || word === many);
    const count = +m[1];
    if (!pair || !count) return null;
    const w = String(serving).match(/(\d+(?:\.\d+)?)\s*(g|ml)\b/i);
    return { count, one: pair[0], many: pair[1], size: w ? round2(+w[1] / count) : null, unit: w ? w[2].toLowerCase() : null };
  }

  // "CHEERIOS CEREAL" → "Cheerios Cereal"; mixed-case text is left alone.
  const tidyCaps = (s) => (s && s === s.toUpperCase() ? s.toLowerCase().replace(/(^|[\s(/-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()) : s || '');

  // A USDA FoodData Central "Branded" food as a food to log. Its nutrients are per 100 g (or ml).
  function usdaFood(item) {
    const name = tidyCaps((item?.description || '').trim()).slice(0, 60);
    if (!name) return null;
    const per100 = (...ids) => {
      const n = (item.foodNutrients || []).find((x) => ids.includes(x.nutrientId) && x.value != null);
      return n ? +n.value : null;
    };
    const unit = String(item.servingSizeUnit || '').toLowerCase();
    const liquid = /^(ml|mlt)$/.test(unit);
    const size = (liquid || /^(g|grm)$/.test(unit)) && +item.servingSize > 0 ? +item.servingSize : 0;
    const scale = (v) => (v == null ? null : (v * (size || 100)) / 100);
    const cal = scale(per100(1008, 2047, 2048));
    const protein = scale(per100(1003));
    const carbs = scale(per100(1005));
    const fat = scale(per100(1004));
    const ok = (v) => v != null && isFinite(v) && v >= 0;
    const house = String(item.householdServingFullText || '').trim();
    const amount = `${round2(size)} ${liquid ? 'ml' : 'g'}`;
    const out = {
      name,
      brand: tidyCaps(item.brandName || item.brandOwner || '').trim().slice(0, 40),
      serving: (size ? (house && !/\d\s*(g|ml)\b/i.test(house) ? `${house} (${amount})` : house || amount) : liquid ? '100 ml' : '100 g').slice(0, 30),
      cal: ok(cal) ? Math.round(cal) : null,
      protein: ok(protein) ? round2(protein) : null,
      code: String(item.gtinUpc || ''),
      source: 'USDA',
    };
    if (ok(carbs)) out.carbs = round2(carbs);
    if (ok(fat)) out.fat = round2(fat);
    return out;
  }

  // An official ICMR-NIN IFCT 2017 row ([name, group, kcalPer100g, proteinPer100g, regionalNames]).
  function ifctFood(row) {
    if (!Array.isArray(row) || row.length < 4) return null;
    const [name, group, cal, protein, local] = row;
    const clean = String(name || '').trim();
    const kcal = +cal;
    const prot = +protein;
    if (!clean || !isFinite(kcal) || kcal < 0 || !isFinite(prot) || prot < 0) return null;
    return {
      name: clean,
      groupName: String(group || '').trim(),
      local: String(local || '').trim(),
      serving: '100 g',
      cal: Math.round(kcal),
      protein: round2(prot),
      source: 'IFCT 2017',
    };
  }

  // ---------- Barcodes (EAN-8, EAN-13, UPC-A, UPC-E, GTIN-14) ----------
  // The GS1 check digit for the digits before it.
  function gtinCheck(body) {
    let sum = 0;
    for (let i = 0; i < body.length; i++) sum += +body[body.length - 1 - i] * (i % 2 ? 1 : 3);
    return (10 - (sum % 10)) % 10;
  }

  // UPC-E (8 digits, starts with 0 or 1) written out as the 12-digit UPC-A it stands for.
  function upcEtoA(code) {
    if (!/^[01]\d{7}$/.test(code)) return null;
    const [n, a, b, c, d, e, f, check] = code;
    const mid = f <= '2' ? `${a}${b}${f}0000${c}${d}${e}` : f === '3' ? `${a}${b}${c}00000${d}${e}` : f === '4' ? `${a}${b}${c}${d}00000${e}` : `${a}${b}${c}${d}${e}0000${f}`;
    return n + mid + check;
  }

  // True when the check digit is right, so a camera misread isn't looked up.
  function barcodeValid(code) {
    code = String(code || '');
    if (!/^(\d{8}|\d{12,14})$/.test(code)) return false;
    if (gtinCheck(code.slice(0, -1)) === +code.slice(-1)) return true;
    const a = code.length === 8 && upcEtoA(code);
    return !!a && gtinCheck(a.slice(0, -1)) === +a.slice(-1);
  }

  // The same product written as a 14-digit GTIN (UPC-A, EAN-13 and EAN-8 are zero-padded).
  const gtin14 = (code) => String(code || '').replace(/\D/g, '').padStart(14, '0');

  // Every way the database might have this barcode on file, as typed first.
  function barcodeVariants(code) {
    code = String(code || '').replace(/\D/g, '');
    const out = [code];
    const a = code.length === 8 && barcodeValid(upcEtoA(code)) ? upcEtoA(code) : null;
    if (a) out.push(a, `0${a}`);
    if (code.length === 12) out.push(`0${code}`);
    let c = code;
    while (c.length > 12 && c[0] === '0') out.push((c = c.slice(1)));
    return [...new Set(out)].filter((x) => x.length >= 8);
  }

  // ---------- Training ----------
  function exerciseCfg(ex, override) {
    const o = override || {};
    return {
      fields: FIELDS.includes(ex.fields) ? ex.fields : 'wr',
      repMin: o.repMin ?? ex.repMin ?? 8,
      repMax: o.repMax ?? ex.repMax ?? 12,
      inc: o.inc ?? ex.inc ?? 2.5,
    };
  }
  // "For time" work (distance, reps or carries): less time is better.
  const isForTime = (fields) => fields !== 't' && fields.includes('t');
  // Seconds per metre / per rep, so different amounts of work can still be compared.
  const pace = (s) => s.t / ((s.d || 0) + (s.r || 0) || 1);

  // Warm-up sets are tracked separately so they never affect progressive overload, PRs or volume.
  const isWarmup = (s) => !!s?.warmup;
  const workingSets = (sets) => (sets || []).filter((s) => !s?.warmup);

  // Most recent session of an exercise strictly before `date` (ignoring warm-up-only entries).
  function lastSession(workouts, exId, date) {
    let best = null;
    for (const w of workouts) {
      if (w.exId !== exId || w.date >= date || !workingSets(w.sets).length) continue;
      if (!best || w.date > best.date || (w.date === best.date && w.ts > best.ts)) best = w;
    }
    return best;
  }

  // Set-by-set goals from last session.
  //   Lifts (double progression): +1 rep; once a set reaches the top of the rep range,
  //   add weight and drop back to the bottom.
  //   For time: same work about 2% faster (1–30 s). Holds: about 5% longer (at least 5 s).
  //   `gym` (dumbbell exercises): { weights: known dumbbells sorted, gaps: { from: to } jumps the
  //   user confirmed have nothing in between }. The step goes to the closest heavier dumbbell.
  //   A jump bigger than `inc` gets the reps the same effort gives there (Epley), never above
  //   repMin; if that's under repMin - 3, the set stays put and builds reps first (`build`).
  //   `ask`: 'next' (nothing heavier known, w is a guess) or 'between' (big jump not confirmed).
  //   Time under tension: a lift that stays at the same weight carries last time's `tut` to beat.
  function overloadTargets(last, cfg, gym) {
    if (!last) return [];
    const fields = cfg.fields || 'wr';
    return workingSets(last.sets).map((s) => {
      const t = setTarget(s, cfg, fields, gym);
      if (fields === 'wr' && s.tut > 0 && t.w === s.w) t.tut = s.tut;
      return t;
    });
  }

  function setTarget(s, cfg, fields, gym) {
    if (fields === 't') return { t: s.t + Math.max(5, Math.round(s.t * 0.05)), up: false };
    if (isForTime(fields)) return { ...s, t: Math.max(1, s.t - Math.min(30, Math.max(1, Math.round(s.t * 0.02)))), up: false };
    if (s.w > 0 && cfg.inc > 0 && s.r >= cfg.repMax) {
      const n = nextWeight(s.w, cfg.inc, gym);
      const ask = n.ask ? { ask: n.ask } : {};
      if (round2(n.w - s.w) <= cfg.inc) return { w: n.w, r: cfg.repMin, up: true, ...ask };
      const floor = Math.max(1, cfg.repMin - 3);
      const r = Math.min(cfg.repMin, repsFor(e1rm(s.w, s.r), n.w));
      if (r >= floor) return { w: n.w, r, up: true, ...ask };
      // Reps here whose estimated 1RM equals n.w × floor.
      const buildTo = Math.ceil(30 * ((n.w * (1 + floor / 30)) / s.w - 1) - 1e-9);
      return { w: s.w, r: s.r + 1, up: false, build: { w: n.w, r: floor, at: buildTo }, ...ask };
    }
    return { w: s.w, r: s.r + 1, up: false };
  }

  // Seconds under tension from a Start/Stop set timer: the setup at the start and the
  // re-rack at the end are trimmed off. Whole seconds, never negative.
  const tutSecs = (ms, trimStart = 3, trimEnd = 3) => Math.max(0, Math.round(ms / 1000 - trimStart - trimEnd));

  // A set's time under tension against the target's. null when either has none.
  function compareTut(set, target) {
    if (!(set?.tut >= 0) || !(target?.tut > 0)) return null;
    return set.tut > target.tut ? 'beat' : set.tut === target.tut ? 'hit' : 'miss';
  }

  // The weight to step up to from `w`: the closest heavier gym dumbbell when `gym` is given,
  // otherwise w + inc. ask 'next': nothing heavier known, so w is a guess. ask 'between': the
  // jump is bigger than inc and the user hasn't said there's nothing in between.
  function nextWeight(w, inc, gym) {
    if (!gym) return { w: round2(w + inc) };
    const n = gym.weights.find((x) => x > w);
    if (n == null) return { w: round2(w + inc), ask: 'next' };
    if (round2(n - w) > inc && gym.gaps?.[w] !== n) return { w: n, ask: 'between' };
    return { w: n };
  }

  // Epley reps at weight w for an estimated 1RM (rounded down, 0 if out of reach).
  const repsFor = (orm, w) => Math.max(0, Math.floor(30 * (orm / w - 1) + 1e-9));

  const isDumbbell = (ex) => !!ex && (/dumbbell|\bdb\b/i.test(ex.name || '') || /^db-|-db$/.test(ex.id || ''));

  // Every dumbbell weight the gym is known to have: weights logged in any dumbbell exercise
  // (isDb(exId) says which) plus the ones the user added. Sorted, no repeats.
  function dumbbellWeights(workouts, isDb, extra = []) {
    const set = new Set(extra.filter((w) => w > 0).map(round2));
    for (const s of workouts) if (isDb(s.exId)) for (const x of workingSets(s.sets)) if (x.w > 0) set.add(round2(x.w));
    return [...set].sort((a, b) => a - b);
  }

  // The day's standout set: fastest pace, longest hold, or highest estimated 1RM (working sets only when present).
  function bestSet(sets, fields = 'wr') {
    const list = workingSets(sets);
    const pool = list.length ? list : sets;
    return pool.reduce((a, b) => {
      if (fields === 't') return b.t > a.t ? b : a;
      if (isForTime(fields)) return pace(b) < pace(a) ? b : a;
      return e1rm(b.w, b.r) > e1rm(a.w, a.r) || (b.w === a.w && b.r > a.r) ? b : a;
    });
  }

  // All-time best timed set before `date` (fastest pace, or longest hold; skips warm-ups).
  function bestTimed(workouts, exId, fields, date) {
    let best = null;
    for (const s of workouts) {
      if (s.exId !== exId || s.date >= date) continue;
      for (const set of workingSets(s.sets)) {
        if (!(set.t > 0)) continue;
        const better = !best || (fields === 't' ? set.t > best.set.t : pace(set) < pace(best.set));
        if (better) best = { set, date: s.date };
      }
    }
    return best;
  }

  // Reps done at exactly this weight before `date`: every working set from the most recent
  // session that used it, plus the all-time best.
  function repsAtWeight(workouts, exId, w, date) {
    let last = null;
    let best = null;
    for (const s of workouts) {
      if (s.exId !== exId || s.date >= date) continue;
      const reps = workingSets(s.sets).filter((set) => set.w === w).map((set) => set.r);
      if (!reps.length) continue;
      if (!last || s.date > last.date || (s.date === last.date && s.ts > last.ts)) last = { date: s.date, ts: s.ts, reps };
      const top = Math.max(...reps);
      if (!best || top > best.r) best = { date: s.date, r: top };
    }
    return { last, best };
  }

  // Epley estimated one-rep max.
  const e1rm = (w, r) => (w > 0 ? round2(w * (1 + r / 30)) : 0);

  function personalBests(workouts, exId) {
    let heaviest = null;
    let best1rm = null;
    let mostReps = null;
    for (const s of workouts) {
      if (s.exId !== exId) continue;
      for (const set of workingSets(s.sets)) {
        if (!heaviest || set.w > heaviest.w || (set.w === heaviest.w && set.r > heaviest.r)) heaviest = { ...set, date: s.date };
        const v = e1rm(set.w, set.r);
        if (v && (!best1rm || v > best1rm.v)) best1rm = { ...set, v, date: s.date };
        if (!mostReps || set.r > mostReps.r) mostReps = { ...set, date: s.date };
      }
    }
    return { heaviest, best1rm, mostReps };
  }

  // Lifts: same weight compares reps, different weight compares estimated 1RM.
  // For time: compares pace. Holds: compares time.
  function compareSet(set, target, fields = 'wr') {
    if (!target) return null;
    if (fields === 't') return set.t > target.t ? 'beat' : set.t === target.t ? 'hit' : 'miss';
    if (isForTime(fields)) {
      const a = pace(set);
      const b = pace(target);
      return a < b ? 'beat' : a === b ? 'hit' : 'miss';
    }
    const same = set.w === target.w;
    const a = same ? set.r : e1rm(set.w, set.r) || set.r;
    const b = same ? target.r : e1rm(target.w, target.r) || target.r;
    return a > b ? 'beat' : a === b ? 'hit' : 'miss';
  }

  // Suggested progressive warm-up ramp strictly below `targetW`, rounded to `step`.
  function warmupRamp(targetW, barW = 20, step = 2.5) {
    const t = +targetW || 0;
    if (t <= 0) return [];
    const inc = step > 0 ? step : 2.5;
    const snap = (v) => round2(Math.floor(v / inc + 1e-9) * inc);
    const out = [];
    const push = (w, r) => {
      if (w < 0 || w >= t) return;
      if (out.some((x) => x.w === w)) return;
      out.push({ w: round2(w), r });
    };
    if (t <= barW * 1.1) {
      push(Math.max(0, snap(t * 0.5)), 10);
      return out;
    }
    if (barW > 0 && t >= barW * 1.5) push(barW, 10);
    push(Math.max(barW, snap(t * 0.5)), 8);
    push(Math.max(barW, snap(t * 0.7)), 5);
    if (t >= barW * 2.5) push(Math.max(barW, snap(t * 0.85)), 2);
    return out;
  }

  // Greedy plate calculation per side for a barbell lift.
  const DEFAULT_PLATES = [25, 20, 15, 10, 5, 2.5, 1.25];
  function calcPlates(targetW, barW = 20, plates = DEFAULT_PLATES) {
    const bar = Math.max(0, +barW || 0);
    const target = Math.max(0, +targetW || 0);
    if (target <= bar) return { barW: bar, perSide: [], achieved: bar, remainder: round2(Math.max(0, bar - target)) };
    let rem = (target - bar) / 2;
    const sorted = [...new Set(plates.map(Number).filter((x) => isFinite(x) && x > 0))].sort((a, b) => b - a);
    const perSide = [];
    for (const plate of sorted) {
      while (rem + 1e-6 >= plate) {
        perSide.push(plate);
        rem -= plate;
      }
    }
    const sideSum = perSide.reduce((s, x) => s + x, 0);
    const achieved = round2(bar + sideSum * 2);
    return { barW: bar, perSide, achieved, remainder: round2(Math.max(0, target - achieved)) };
  }

  // Working sets logged per muscle group over the last `days` days (ending on `today`).
  function muscleSets(workouts, getGroup, today, days = 7) {
    const from = addDays(today, -(days - 1));
    const map = new Map();
    for (const w of workouts) {
      if (w.date < from || w.date > today) continue;
      const count = workingSets(w.sets).length;
      if (!count) continue;
      const g = getGroup(w.exId) || 'Other';
      map.set(g, (map.get(g) || 0) + count);
    }
    return [...map.entries()].map(([group, sets]) => ({ group, sets })).sort((a, b) => b.sets - a.sets || a.group.localeCompare(b.group));
  }

  // Detects stalled progress combined with RIR 0 grinding to suggest a deload or consolidation.
  function deloadHint(workouts, exId, date) {
    const recent = workouts
      .filter((w) => w.exId === exId && w.date < date && workingSets(w.sets).length)
      .sort((a, b) => b.date.localeCompare(a.date) || b.ts - a.ts)
      .slice(0, 3);
    if (!recent.length) return null;
    const latestWork = workingSets(recent[0].sets);
    const lastRir0 = latestWork.some((s) => s.rir === 0);
    if (recent.length >= 3) {
      const tops = recent.map((w) => Math.max(...workingSets(w.sets).map((s) => e1rm(s.w, s.r) || s.r)));
      const rir0Sessions = recent.filter((w) => workingSets(w.sets).some((s) => s.rir === 0)).length;
      if (tops[0] <= tops[1] && tops[1] <= tops[2] && rir0Sessions >= 2) {
        return { kind: 'deload', sessions: 3, rir0Sessions };
      }
    }
    if (lastRir0) return { kind: 'grinder' };
    return null;
  }

  // Summary stats + PRs for one workout day (for the Finish & share card).
  function sessionSummary(entries, getEx, allWorkouts) {
    let workCount = 0;
    let warmCount = 0;
    let volume = 0;
    let minTs = Infinity;
    let maxTs = 0;
    const prs = [];
    for (const e of entries) {
      if (!e.sets?.length) continue;
      if (e.ts) { minTs = Math.min(minTs, e.ts); maxTs = Math.max(maxTs, e.ts); }
      const ex = getEx(e.exId);
      const fields = FIELDS.includes(ex?.fields) ? ex.fields : 'wr';
      const work = workingSets(e.sets);
      workCount += work.length;
      warmCount += e.sets.length - work.length;
      for (const s of work) if (s.w > 0 && s.r > 0) volume += s.w * s.r;
      if (!work.length) continue;
      const before = allWorkouts.filter((w) => w.exId === e.exId && w.date < e.date && workingSets(w.sets).length);
      if (!before.length) continue;
      if (fields === 'wr') {
        const prev = personalBests(before, e.exId).best1rm;
        const best = work.reduce((m, s) => Math.max(m, e1rm(s.w, s.r)), 0);
        if (prev && best > prev.v) prs.push({ name: ex.name, detail: `est. 1RM ${fmtW(best)} kg` });
      } else {
        const prev = bestTimed(before, e.exId, fields, e.date);
        const hit = prev && work.find((s) => compareSet(s, prev.set, fields) === 'beat');
        if (hit) prs.push({ name: ex.name, detail: fields === 't' ? fmtDur(hit.t) : `${fmtDur(hit.t)}` });
      }
    }
    const span = maxTs > minTs ? Math.round((maxTs - minTs) / 1000) : 0;
    return {
      exercises: entries.filter((e) => e.sets?.length).length,
      workingSets: workCount,
      warmupSets: warmCount,
      volume: Math.round(volume),
      durationSecs: span,
      prs,
    };
  }

  // ---------- Progress series (for charts) ----------
  // One point per session: a lift's best estimated 1RM (reps for bodyweight), a timed exercise's
  // best time, or a hold's longest time.
  function liftSeries(workouts, exId, fields = 'wr') {
    const byDate = new Map();
    for (const w of workouts) {
      const work = workingSets(w.sets);
      if (w.exId !== exId || !work.length) continue;
      const best = bestSet(work, fields);
      let y;
      if (fields === 'wr') y = best.w > 0 ? e1rm(best.w, best.r) : best.r;
      else y = best.t;
      const prev = byDate.get(w.date);
      const better = prev == null || (isForTime(fields) ? y < prev : y > prev);
      if (better) byDate.set(w.date, y);
    }
    return [...byDate].sort((a, b) => a[0].localeCompare(b[0])).map(([x, y]) => ({ x, y }));
  }

  // Monday of the week containing `date`.
  // Overall strength, week by week: for every weighted lift done in at least two sessions, its best
  // estimated 1RM so far that week against its first session, averaged over the lifts, in %.
  // → [{ x: week's Monday, y: % }] for the last `weeks` weeks (weeks before any data are left out).
  function strengthIndex(workouts, today, weeks = 12) {
    const byEx = new Map(); // exId → [{ date, v }] best e1RM per session date, sorted
    for (const w of workouts) {
      let v = 0;
      for (const s of workingSets(w.sets)) if (s.w > 0 && s.r > 0 && !s.t) v = Math.max(v, e1rm(s.w, s.r));
      if (!v) continue;
      const list = byEx.get(w.exId) || [];
      const same = list.find((x) => x.date === w.date);
      if (same) same.v = Math.max(same.v, v);
      else list.push({ date: w.date, v });
      byEx.set(w.exId, list);
    }
    const lifts = [...byEx.values()].filter((l) => l.length >= 2).map((l) => l.sort((a, b) => a.date.localeCompare(b.date)));
    const out = [];
    const first = weekStart(today);
    for (let i = weeks - 1; i >= 0; i--) {
      const mon = addDays(first, -7 * i);
      const end = addDays(mon, 6);
      const pcts = [];
      for (const l of lifts) {
        if (l[0].date > end) continue;
        const best = Math.max(...l.filter((x) => x.date <= end).map((x) => x.v));
        pcts.push((best / l[0].v - 1) * 100);
      }
      if (pcts.length) out.push({ x: mon, y: round2(pcts.reduce((a, b) => a + b, 0) / pcts.length) });
    }
    return out;
  }

  function weekStart(date) {
    const d = parseYmd(date);
    return addDays(date, -((d.getDay() + 6) % 7));
  }

  // Total weight lifted (kg × reps over weighted sets) for each of the last `weeks` weeks, oldest first.
  function weeklyVolume(workouts, today, weeks = 8) {
    const first = addDays(weekStart(today), -7 * (weeks - 1));
    const out = Array.from({ length: weeks }, (_, i) => ({ x: addDays(first, 7 * i), y: 0 }));
    for (const w of workouts) {
      if (w.date < first || w.date > today) continue;
      const i = Math.floor(daysBetween(first, w.date) / 7);
      for (const s of workingSets(w.sets)) if (s.w > 0 && s.r > 0) out[i].y += s.w * s.r;
    }
    out.forEach((p) => { p.y = Math.round(p.y); });
    return out;
  }

  // One value per day for the last `days` days, oldest first.
  function dailySeries(days, today, valueOf) {
    return Array.from({ length: days }, (_, i) => {
      const x = addDays(today, i - days + 1);
      return { x, y: round2(valueOf(x) || 0) };
    });
  }

  // Body log: one entry per date, newest values win. Returns [{ x, y }] for one measurement.
  function bodySeries(body, key) {
    return body.filter((b) => b[key] > 0).sort((a, b) => a.date.localeCompare(b.date)).map((b) => ({ x: b.date, y: b[key] }));
  }

  // Change in a measurement over the last `days` days (latest minus the last value on or before the start).
  function bodyChange(body, key, today, days) {
    const series = bodySeries(body, key);
    if (series.length < 2) return null;
    const latest = series[series.length - 1];
    const startDate = addDays(today, -days);
    const before = [...series].reverse().find((p) => p.x <= startDate) || series[0];
    if (before === latest) return null;
    return { change: round2(latest.y - before.y), from: before.x };
  }

  // ---------- Goal plan (cut / bulk / maintain) ----------
  // Training days per week → activity multiplier for maintenance calories.
  const ACTIVITY = { little: 1.2, light: 1.375, moderate: 1.55, very: 1.725 };

  // Calories burned at rest a day (Mifflin-St Jeor). height cm, weight kg.
  const bmr = ({ sex, age, height, weight }) => 10 * weight + 6.25 * height - 5 * age + (sex === 'f' ? -161 : 5);

  // Suggested daily targets for a plan: maintenance (BMR × activity), −20 % to cut, +10 % to bulk.
  function suggestGoals(plan) {
    const maint = bmr(plan) * (ACTIVITY[plan.activity] || ACTIVITY.moderate);
    const factor = { cut: 0.8, bulk: 1.1 }[plan.goal] || 1;
    const floor = plan.sex === 'f' ? 1200 : 1500;
    return {
      cal: Math.max(floor, Math.round((maint * factor) / 50) * 50),
      protein: Math.round((plan.weight * (plan.goal === 'cut' ? 2.2 : 1.8)) / 5) * 5,
      water: Math.round((plan.weight * 35) / 250) * 250,
      maint: Math.round(maint / 50) * 50,
    };
  }

  // Healthy weekly weight change, as % of body weight: [slowest, fastest] and the aim.
  const GOAL_PACE = {
    cut: { min: -1, max: -0.25, aim: -0.5 },
    bulk: { min: 0.1, max: 0.5, aim: 0.25 },
    maintain: { min: -0.25, max: 0.25, aim: 0 },
  };

  // kg per week from a least-squares line through the weigh-ins of the last `days` days.
  // null with fewer than 3 weigh-ins or under a week covered: a day's water swing isn't a trend.
  function weightTrend(body, today, days = 28) {
    const from = addDays(today, -days);
    const pts = bodySeries(body, 'weight').filter((p) => p.x >= from && p.x <= today).map((p) => ({ d: daysBetween(from, p.x), y: p.y }));
    if (pts.length < 3 || pts[pts.length - 1].d - pts[0].d < 7) return null;
    const n = pts.length;
    const mx = pts.reduce((a, p) => a + p.d, 0) / n;
    const my = pts.reduce((a, p) => a + p.y, 0) / n;
    const sxx = pts.reduce((a, p) => a + (p.d - mx) ** 2, 0);
    const sxy = pts.reduce((a, p) => a + (p.d - mx) * (p.y - my), 0);
    return round2((sxy / sxx) * 7);
  }

  // How a weekly change compares with the goal's healthy pace: 'on' | 'fast' | 'slow' | 'wrong'.
  function paceStatus(goal, kgPerWeek, weight) {
    const pace = GOAL_PACE[goal];
    const pct = (kgPerWeek / weight) * 100;
    if (goal === 'maintain') return pct > pace.max ? 'fast' : pct < pace.min ? 'wrong' : 'on';
    const sign = goal === 'cut' ? -1 : 1;
    const along = pct * sign; // positive = moving toward the goal
    const [lo, hi] = goal === 'cut' ? [-pace.max, -pace.min] : [pace.min, pace.max];
    if (along <= 0) return 'wrong';
    if (along < lo) return 'slow';
    if (along > hi) return 'fast';
    return 'on';
  }

  // Date the target weight is reached at this pace, or null if not heading toward it.
  function targetEta(weight, target, kgPerWeek, today) {
    const togo = target - weight;
    if (!kgPerWeek || Math.sign(togo) !== Math.sign(kgPerWeek) || !togo) return null;
    return addDays(today, Math.ceil((togo / kgPerWeek) * 7));
  }

  // ---------- Weekly split ----------
  // What you train on each weekday, learned from the last `weeks` weeks: for every weekday, the most
  // recent session on that weekday (exercises in the order you did them) or a rest day you marked.
  // Days you skipped are passed over, so one missed Monday doesn't wipe out "Monday = Push".
  function weeklySplit(workouts, days, today, weeks = 4) {
    const split = {};
    for (let i = 1; i <= weeks * 7; i++) {
      const date = addDays(today, -i);
      const wd = parseYmd(date).getDay();
      if (split[wd]) continue;
      const done = workouts.filter((w) => w.date === date && w.sets.length).sort((a, b) => a.ts - b.ts);
      if (done.length) split[wd] = { date, type: days[date] && days[date] !== 'rest' ? days[date] : null, ex: [...new Set(done.map((w) => w.exId))] };
      else if (days[date] === 'rest') split[wd] = { date, type: 'rest', ex: [] };
    }
    return split;
  }

  // ---------- Streaks ----------
  // A day counts when a workout set was logged or the day was marked as a rest day.
  // The streak runs back from today, or from yesterday so it isn't lost before today's session.
  function streakInfo(workouts, days, today) {
    const active = new Set(workouts.filter((w) => w.sets.length && w.date <= today).map((w) => w.date));
    for (const [d, type] of Object.entries(days || {})) if (type === 'rest' && d <= today) active.add(d);
    const last = [...active].sort().pop() || null;
    let day = active.has(today) ? today : addDays(today, -1);
    let count = 0;
    while (active.has(day)) {
      count++;
      day = addDays(day, -1);
    }
    return { count, last };
  }

  // A friend's streak as of today: it only survives if they were active today or yesterday.
  const streakNow = (status, today) => (status?.last && daysBetween(status.last, today) <= 1 ? status.streak || 0 : 0);

  // ---------- Steps & heart rate ----------
  // Bluetooth Heart Rate Measurement (0x2A37): a flags byte, then bpm as uint8 or uint16.
  const parseHeartRate = (view) => (view.getUint8(0) & 1 ? view.getUint16(1, true) : view.getUint8(1));

  // Steps are typed in now; older entries may also hold phone / Health Connect counts of the
  // same steps, so the day's total is whichever is highest, never the sum.
  const stepsTotal = (rec) => Math.max(rec?.phone || 0, rec?.manual || 0, rec?.health || 0, rec?.live || 0);

  // ---------- Reminders ----------
  // Next "drink water" nudge: `every` minutes after the latest of the last drink,
  // the last nudge, or the start of today's window.
  function waterReminder(rem, lastDrinkTs, lastNudgeTs, now) {
    if (!rem || !rem.on) return { due: false, next: null };
    const start = atTime(rem.from, now);
    const end = atTime(rem.to, now);
    if (now > end) return { due: false, next: null };
    const next = Math.max(lastDrinkTs || 0, lastNudgeTs || 0, start) + rem.every * 60000;
    if (next > end) return { due: false, next: null };
    return { due: now >= next, next };
  }

  // One row per supplement per scheduled time; supplements without a time get one "any time" row.
  function suppSlots(supps) {
    return supps
      .flatMap((supp) => (supp.times.length ? [...supp.times].sort().map((slot) => ({ supp, slot })) : [{ supp, slot: '' }]))
      .sort((a, b) => (a.slot || '99').localeCompare(b.slot || '99'));
  }
  const findTaken = (log, suppId, slot, date) => log.find((l) => l.suppId === suppId && l.slot === slot && l.date === date);

  function membershipStatus(m, today) {
    if (!m || !m.end) return { state: 'none', daysLeft: null };
    const daysLeft = daysBetween(today, m.end);
    const state = daysLeft < 0 ? 'expired' : daysLeft <= (m.warnDays ?? 3) ? 'due' : 'ok';
    return { state, daysLeft };
  }

  // ---------- Profile passwords ----------
  // Pure-JS SHA-256 so it also works where crypto.subtle is missing (plain-http LAN).
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  function sha256Hex(msg) {
    const bytes = new TextEncoder().encode(msg);
    const len = bytes.length;
    const words = new Uint32Array(((len + 72) >> 6) << 4);
    for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << (24 - (i & 3) * 8);
    words[len >> 2] |= 0x80 << (24 - (len & 3) * 8);
    words[words.length - 1] = len * 8;
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const W = new Uint32Array(64);
    for (let blk = 0; blk < words.length; blk += 16) {
      for (let t = 0; t < 16; t++) W[t] = words[blk + t];
      for (let t = 16; t < 64; t++) {
        const s0 = rotr(W[t - 15], 7) ^ rotr(W[t - 15], 18) ^ (W[t - 15] >>> 3);
        const s1 = rotr(W[t - 2], 17) ^ rotr(W[t - 2], 19) ^ (W[t - 2] >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let t = 0; t < 64; t++) {
        const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[t] + W[t]) | 0;
        const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) | 0; });
    }
    return H.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
  }

  // Salted and stretched so the stored hash isn't a quick lookup.
  function hashPassword(pw, salt) {
    let h = sha256Hex(`${salt}:${pw}`);
    for (let i = 0; i < 2000; i++) h = sha256Hex(h + pw);
    return h;
  }
  function randomBytes(n) {
    const bytes = new Uint8Array(n);
    if (root.crypto?.getRandomValues) root.crypto.getRandomValues(bytes);
    else bytes.forEach((_, i) => { bytes[i] = Math.floor(Math.random() * 256); });
    return bytes;
  }
  function makePassword(pw) {
    const salt = Array.from(randomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('');
    return { salt, hash: hashPassword(pw, salt) };
  }
  const checkPassword = (pw, pass) => !!pass && hashPassword(String(pw ?? ''), pass.salt) === pass.hash;

  // ---------- Phone-to-phone workout sync ----------
  // No 0/O, 1/I/L, so codes survive being read out or typed from a screenshot.
  const CODE_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const formatCode = (s) => `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
  const newSyncCode = () => formatCode(Array.from(randomBytes(12), (b) => CODE_CHARS[b % CODE_CHARS.length]).join(''));

  // Accepts loosely typed codes ("7k3p 9qxm4d2a") and returns the canonical form, or null.
  function normalizeSyncCode(input) {
    const s = String(input || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
    return s.length === 12 && [...s].every((c) => CODE_CHARS.includes(c)) ? formatCode(s) : null;
  }
  const syncTopic = (code) => `gymbros-${code.replace(/-/g, '').toLowerCase()}`;

  // What the leader's phone sends: the day type and exercise list. Names travel only for custom exercises.
  function workoutPayload(name, date, type, entries, customEx) {
    const ex = entries.map((e) => {
      const c = customEx.find((x) => x.id === e.exId);
      return c ? [c.id, c.name, c.group, c.fields || 'wr'] : [e.exId];
    });
    return { v: 1, by: name, date, type: type || null, ts: Date.now(), ex };
  }

  // Payloads come from the network, so anything malformed or unknown is dropped.
  function parseWorkoutPayload(raw) {
    let d = raw;
    if (typeof d === 'string') {
      try { d = JSON.parse(d); } catch (e) { return null; }
    }
    if (!d || d.v !== 1 || typeof d.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || !Array.isArray(d.ex)) return null;
    const known = new Set(EXERCISES.map((e) => e.id));
    const seen = new Set();
    const ex = [];
    for (const a of d.ex.slice(0, 40)) {
      if (!Array.isArray(a) || typeof a[0] !== 'string' || !/^[a-z0-9-]{1,40}$/i.test(a[0]) || seen.has(a[0])) continue;
      if (known.has(a[0])) ex.push({ id: a[0] });
      else if (a[0].startsWith('c-') && typeof a[1] === 'string' && a[1].trim()) {
        ex.push({ id: a[0], name: a[1].trim().slice(0, 40), group: GROUPS.includes(a[2]) ? a[2] : 'Core', fields: FIELDS.includes(a[3]) ? a[3] : 'wr' });
      } else continue;
      seen.add(a[0]);
    }
    const type = DAY_TYPES.includes(d.type) ? d.type : null;
    return { by: String(d.by || 'Your friend').slice(0, 24), date: d.date, type, ts: +d.ts || 0, ex };
  }

  // What each phone shares with friends: name and streak, plus the day's workout when leading.
  function statusPayload({ name, streak, lead, workout }) {
    const w = lead && workout ? { date: workout.date, type: workout.type, ex: workout.ex } : null;
    return { v: 2, by: name, ts: Date.now(), streak: streak.count, last: streak.last, lead: !!lead, w };
  }

  // Also accepts the older workout-only messages (v1) from phones linked before friends existed.
  function parseStatus(raw) {
    let d = raw;
    if (typeof d === 'string') {
      try { d = JSON.parse(d); } catch (e) { return null; }
    }
    if (d?.v === 1) {
      const w = parseWorkoutPayload(d);
      return w && { by: w.by, ts: w.ts, streak: 0, last: null, lead: true, w };
    }
    if (!d || d.v !== 2) return null;
    const by = String(d.by || 'Your friend').slice(0, 24);
    const w = d.w && typeof d.w === 'object' ? parseWorkoutPayload({ v: 1, by, date: d.w.date, type: d.w.type, ts: d.ts, ex: d.w.ex }) : null;
    return {
      by,
      ts: +d.ts || 0,
      streak: Number.isInteger(d.streak) && d.streak >= 0 && d.streak < 100000 ? d.streak : 0,
      last: typeof d.last === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.last) ? d.last : null,
      lead: !!d.lead,
      w,
    };
  }

  // Android notifications to schedule (app): water every day, each supplement dose for the next
  // 7 days (skipping doses already ticked off today), and the gym-fee dates. `at` is in ms.
  function nativeReminders(p, now) {
    const out = [];
    const t = ymd(new Date(now));
    const r = p.waterRem;
    if (r.on) {
      const end = hmToMin(r.to);
      for (let m = hmToMin(r.from) + r.every, i = 0; m <= end && i < 40; m += r.every, i++) {
        out.push({ id: 1000 + i, title: 'Drink water 💧', body: `Daily goal: ${fmtL(p.goals.water)} L`, hour: Math.floor(m / 60), minute: m % 60 });
      }
    }
    let id = 2000;
    for (const { supp, slot } of suppSlots(p.supps)) {
      if (!slot) continue;
      for (let d = 0; d < 7; d++) {
        const date = addDays(t, d);
        const at = atTime(slot, parseYmd(date).getTime());
        if (at <= now || (d === 0 && findTaken(p.suppLog, supp.id, slot, date))) continue;
        out.push({ id: id++, title: `Take your ${supp.name} 💊`, body: supp.dose ? `${supp.dose} · ${fmt12(slot)}` : fmt12(slot), at });
      }
    }
    const m = p.membership;
    if (m.end) {
      const nine = (date) => atTime('09:00', parseYmd(date).getTime());
      const warn = addDays(m.end, -(m.warnDays ?? 3));
      const fee = m.fee ? ` Fee: ${m.fee}.` : '';
      if (warn < m.end && nine(warn) > now) out.push({ id: 3000, title: 'Gym fees due soon 💳', body: `Membership ends ${fmtDate(m.end)}.${fee}`, at: nine(warn) });
      if (nine(m.end) > now) out.push({ id: 3001, title: 'Gym membership ends today 💳', body: `Time to pay your gym fees.${fee}`, at: nine(m.end) });
    }
    return out;
  }

  // ---------- Calendar export ----------
  const icsText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  function icsFold(line) {
    if (line.length <= 74) return line;
    const parts = [];
    for (let i = 0; i < line.length; i += 73) parts.push((i ? ' ' : '') + line.slice(i, i + 73));
    return parts.join('\r\n');
  }

  // Phone calendars fire these alarms even when the app is closed.
  function buildICS(p, today, now = new Date()) {
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Gym Tracker//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Gym Tracker reminders'];
    const dt = (date, min) => {
      const d = parseYmd(date);
      d.setMinutes(min);
      return `${ymd(d).replace(/-/g, '')}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
    };
    let count = 0;
    const event = (key, date, min, title, desc, daily) => {
      count++;
      out.push('BEGIN:VEVENT', `UID:gymbros-${p.id}-${key}@gymbros`, `DTSTAMP:${stamp}`, `DTSTART:${dt(date, min)}`, `DTEND:${dt(date, min + 10)}`, `SUMMARY:${icsText(title)}`);
      if (desc) out.push(`DESCRIPTION:${icsText(desc)}`);
      if (daily) out.push('RRULE:FREQ=DAILY');
      out.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(title)}`, 'TRIGGER:PT0M', 'END:VALARM', 'END:VEVENT');
    };

    const r = p.waterRem;
    if (r.on) {
      const end = hmToMin(r.to);
      for (let m = hmToMin(r.from) + r.every, i = 0; m <= end && i < 24; m += r.every, i++) {
        event(`water-${m}`, today, m, 'Drink water', `Daily goal: ${fmtL(p.goals.water)} L`, true);
      }
    }
    for (const { supp, slot } of suppSlots(p.supps)) {
      if (slot) event(`supp-${supp.id}-${slot}`, today, hmToMin(slot), `Take ${supp.name}`, supp.dose, true);
    }
    const ms = p.membership;
    if (ms.end && ms.end >= today) {
      const fee = ms.fee ? ` (fee ${ms.fee})` : '';
      const warn = addDays(ms.end, -(ms.warnDays ?? 3));
      if (warn > today && warn < ms.end) event(`fee-warn-${ms.end}`, warn, 9 * 60, `Gym fees due in ${ms.warnDays} days`, `Membership ends ${fmtDate(ms.end)}${fee}`);
      event(`fee-end-${ms.end}`, ms.end, 9 * 60, 'Gym membership expires today', `Pay your gym fees${fee}`);
    }
    out.push('END:VCALENDAR');
    return { ics: out.map(icsFold).join('\r\n') + '\r\n', count };
  }

  // ---------- Progress photos ----------
  const PHOTO_ANGLES = ['front', 'side', 'back'];
  const photoId = (date, angle) => `${date}_${angle}`;

  // Today's (or any date's) photos keyed by angle.
  function photosOnDate(photos, date) {
    const out = { front: null, side: null, back: null };
    for (const ph of photos || []) {
      if (ph && ph.date === date && PHOTO_ANGLES.includes(ph.angle)) out[ph.angle] = ph;
    }
    return out;
  }

  // First vs latest photo logged for a given angle, plus elapsed days.
  function photoComparePair(photos, angle) {
    const list = (photos || [])
      .filter((ph) => ph && ph.angle === angle && ph.date)
      .sort((a, b) => a.date.localeCompare(b.date) || (a.ts || 0) - (b.ts || 0));
    if (!list.length) return null;
    const first = list[0];
    const latest = list[list.length - 1];
    return { first, latest, same: first.id === latest.id, days: daysBetween(first.date, latest.date), count: list.length };
  }

  // Unique dates with at least one photo, newest first.
  function photoDates(photos) {
    return [...new Set((photos || []).filter((ph) => ph && ph.date).map((ph) => ph.date))].sort((a, b) => b.localeCompare(a));
  }

  // ---------- Cloud sync ----------
  // An account stores the profile in chunks: 'core' (settings, stack, plans, products…) and one per
  // month ('m2026-10') with that month's logs, so no cloud document grows without limit.
  const LOCAL_ONLY = ['pass', 'notified', 'pub']; // app lock and notification bookkeeping stay on each phone
  const MONTH_LISTS = ['meals', 'water', 'workouts', 'suppLog', 'body', 'photos'];
  const MONTH_MAPS = ['days', 'steps', 'hr'];
  const monthChunk = (date) => `m${String(date || '0000-00').slice(0, 7)}`;

  function splitChunks(p) {
    const core = {};
    for (const [k, v] of Object.entries(p)) {
      if (!LOCAL_ONLY.includes(k) && !MONTH_LISTS.includes(k) && !MONTH_MAPS.includes(k)) core[k] = v;
    }
    const chunks = { core };
    const at = (date) => (chunks[monthChunk(date)] = chunks[monthChunk(date)] || {});
    for (const k of MONTH_LISTS) for (const item of p[k] || []) (at(item.date)[k] = at(item.date)[k] || []).push(item);
    for (const k of MONTH_MAPS) for (const [date, v] of Object.entries(p[k] || {})) (at(date)[k] = at(date)[k] || {})[date] = v;
    return chunks;
  }

  // The synced part of a profile, back from chunks. Device-only fields are left to the caller.
  function joinChunks(chunks) {
    const p = { ...chunks.core };
    for (const k of MONTH_LISTS) p[k] = [];
    for (const k of MONTH_MAPS) p[k] = {};
    for (const name of Object.keys(chunks).sort()) {
      if (name === 'core') continue;
      for (const k of MONTH_LISTS) if (chunks[name][k]) p[k].push(...chunks[name][k]);
      for (const k of MONTH_MAPS) if (chunks[name][k]) Object.assign(p[k], chunks[name][k]);
    }
    return p;
  }

  const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const isRecordList = (v) => Array.isArray(v) && v.every((x) => isPlainObj(x) && typeof x.id === 'string');

  // Same content gives the same hash whatever the key order (FNV-1a, 32 bit).
  function stableJson(v) {
    if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
    if (isPlainObj(v)) return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
    return v === undefined ? 'null' : JSON.stringify(v);
  }
  function hashOf(v) {
    const s = stableJson(v);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  // What both sides last agreed on, kept small: hashes per record (by id) and per object key.
  function syncBase(v) {
    if (isRecordList(v)) return { h: hashOf(v), r: Object.fromEntries(v.map((x) => [x.id, hashOf(x)])) };
    if (isPlainObj(v)) return { h: hashOf(v), o: Object.fromEntries(Object.keys(v).filter((k) => v[k] !== undefined).map((k) => [k, syncBase(v[k])])) };
    return { h: hashOf(v) };
  }

  // Three-way merge of this phone's data with the cloud's, against `base` (undefined on a first sync).
  // Records are matched by id and object keys one by one, so edits made on two phones combine.
  // An edit beats a delete. If both sides changed the same thing, this phone wins, except on a
  // first sync, when the cloud wins (a new phone's default settings mustn't replace your real ones).
  // Returns undefined when the value was deleted.
  function merge3(local, cloud, base, localWins = false) {
    const same = (v, b) => !!b && hashOf(v) === b.h;
    if (cloud === undefined) return local === undefined || same(local, base) ? undefined : local;
    if (local === undefined) return same(cloud, base) ? undefined : cloud;
    if (hashOf(local) === hashOf(cloud) || same(cloud, base)) return local;
    if (same(local, base)) return cloud;
    // Both sides changed it: combine the parts.
    const wins = localWins || !!base;
    if (isRecordList(local) && isRecordList(cloud)) {
      const mine = new Map(local.map((x) => [x.id, x]));
      const theirs = new Map(cloud.map((x) => [x.id, x]));
      const out = [];
      for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
        const b = base?.r?.[id];
        const m = merge3(mine.get(id), theirs.get(id), b === undefined ? undefined : { h: b }, wins);
        if (m !== undefined) out.push(m);
      }
      return out;
    }
    if (isPlainObj(local) && isPlainObj(cloud)) {
      const out = {};
      for (const k of new Set([...Object.keys(local), ...Object.keys(cloud)])) {
        const m = merge3(local[k], cloud[k], base?.o?.[k], wins);
        if (m !== undefined) out[k] = m;
      }
      return out;
    }
    return wins ? local : cloud;
  }

  const api = {
    ...DATA, DAY_TYPES,
    ymd, parseYmd, addDays, addMonths, daysBetween, hmToMin, atTime, fmtDate, relDay, fmtClock, fmt12, fmtW, fmtL, fmtDur, parseDur, round2,
    dayTotals, savedFoods, offFood, usdaFood, ifctFood, pieceInfo, barcodeValid, upcEtoA, gtin14, barcodeVariants,
    exerciseCfg, isForTime, isWarmup, workingSets, lastSession, overloadTargets, nextWeight, tutSecs, compareTut, isDumbbell, dumbbellWeights, bestSet, bestTimed, repsAtWeight, e1rm, personalBests, compareSet,
    DEFAULT_PLATES, warmupRamp, calcPlates, muscleSets, deloadHint, sessionSummary,
    parseHeartRate, stepsTotal, nativeReminders,
    waterReminder, suppSlots, findTaken, membershipStatus, buildICS,
    sha256Hex, makePassword, checkPassword,
    newSyncCode, normalizeSyncCode, syncTopic, workoutPayload, parseWorkoutPayload, statusPayload, parseStatus,
    streakInfo, streakNow, weeklySplit,
    ACTIVITY, GOAL_PACE, bmr, suggestGoals, weightTrend, paceStatus, targetEta,
    liftSeries, strengthIndex, weekStart, weeklyVolume, dailySeries, bodySeries, bodyChange,
    PHOTO_ANGLES, photoId, photosOnDate, photoComparePair, photoDates,
    LOCAL_ONLY, splitChunks, joinChunks, hashOf, syncBase, merge3,
  };
  root.GymLogic = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
