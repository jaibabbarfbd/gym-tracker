// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../js/logic.js');

const cfg = { fields: 'wr', repMin: 8, repMax: 12, inc: 2.5 };
const last = (...sets) => ({ sets: sets.map(([w, r]) => ({ w, r })) });

test('overloadTargets without dumbbell list adds the step as before', () => {
  assert.deepEqual(L.overloadTargets(last([10, 12], [10, 10]), cfg), [
    { w: 12.5, r: 8, up: true },
    { w: 10, r: 11, up: false },
  ]);
});

const gym = (weights, gaps = {}) => ({ weights, gaps });

test('dumbbell step-up goes to the closest heavier dumbbell the gym has', () => {
  // A closer odd weight wins over the default step.
  assert.deepEqual(L.overloadTargets(last([10, 12]), cfg, gym([10, 11, 12.5])), [{ w: 11, r: 8, up: true }]);
  assert.deepEqual(L.overloadTargets(last([10, 12]), cfg, gym([10, 12.5, 15])), [{ w: 12.5, r: 8, up: true }]);
});

test('a jump bigger than the step asks whether a dumbbell sits in between', () => {
  assert.deepEqual(L.nextWeight(20, 2.5, gym([20, 25])), { w: 25, ask: 'between' });
  assert.deepEqual(L.nextWeight(20, 2.5, gym([20, 25], { 20: 25 })), { w: 25 }); // user said no
  assert.deepEqual(L.nextWeight(20, 2.5, gym([20, 25], { 20: 30 })), { w: 25, ask: 'between' }); // stale answer
  assert.deepEqual(L.nextWeight(20, 2.5, gym([20, 22.5, 25])), { w: 22.5 });
});

test('big confirmed jump: fewer reps at the heavier dumbbell, or build reps first', () => {
  const g = gym([20, 25], { 20: 25 });
  // 20×12 (e1RM 28) only gives ~3 reps at 25 kg, under 8 - 3 = 5: stay and build to 14 reps.
  assert.deepEqual(L.overloadTargets(last([20, 12]), cfg, g), [{ w: 20, r: 13, up: false, build: { w: 25, r: 5, at: 14 } }]);
  // 20×14 (e1RM 29.33) gives 5 reps at 25 kg: move up, aiming for 5.
  assert.deepEqual(L.overloadTargets(last([20, 14]), cfg, g), [{ w: 25, r: 5, up: true }]);
  // Plenty of reps: never above repMin.
  assert.deepEqual(L.overloadTargets(last([20, 25]), cfg, g), [{ w: 25, r: 8, up: true }]);
  // Unconfirmed jump gets the same targets, plus the question.
  assert.deepEqual(L.overloadTargets(last([20, 14]), cfg, gym([20, 25])), [{ w: 25, r: 5, up: true, ask: 'between' }]);
});

test('dumbbell step-up with nothing heavier known guesses +inc and asks', () => {
  assert.deepEqual(L.overloadTargets(last([20, 12], [17.5, 9]), cfg, gym([17.5, 20])), [
    { w: 22.5, r: 8, up: true, ask: 'next' },
    { w: 17.5, r: 10, up: false },
  ]);
  assert.deepEqual(L.nextWeight(20, 2.5, gym([])), { w: 22.5, ask: 'next' });
  assert.deepEqual(L.nextWeight(20, 2.5), { w: 22.5 });
});

test('isDumbbell spots dumbbell exercises by name or id', () => {
  assert.equal(L.isDumbbell({ id: 'db-curl', name: 'Dumbbell Curl' }), true);
  assert.equal(L.isDumbbell({ id: 'c-1', name: 'DB lateral raise' }), true);
  assert.equal(L.isDumbbell({ id: 'incline-db', name: 'Incline Press' }), true);
  assert.equal(L.isDumbbell({ id: 'bench', name: 'Barbell Bench Press' }), false);
  assert.equal(L.isDumbbell({ id: 'c-2', name: 'Dbl kettlebell swing' }), false);
});

test('dumbbellWeights merges logged dumbbell weights with the user list', () => {
  const workouts = [
    { exId: 'db-curl', sets: [{ w: 10, r: 10 }, { w: 12.5, r: 8 }] },
    { exId: 'db-row', sets: [{ w: 25, r: 10 }, { w: 0, r: 5 }] },
    { exId: 'bench', sets: [{ w: 60, r: 8 }] }, // barbell: ignored
  ];
  const isDb = (id) => id.startsWith('db-');
  assert.deepEqual(L.dumbbellWeights(workouts, isDb, [15, 10]), [10, 12.5, 15, 25]);
  assert.deepEqual(L.dumbbellWeights([], isDb), []);
});

test('tutSecs trims setup and re-rack off the Start/Stop time', () => {
  assert.equal(L.tutSecs(40000, 3, 3), 34);
  assert.equal(L.tutSecs(40400, 4, 3), 33);
  assert.equal(L.tutSecs(5000, 3, 3), 0); // never negative
  assert.equal(L.tutSecs(40000, 0, 0), 40);
});

test('time under tension carries over as a goal only at the same weight', () => {
  const sets = { sets: [{ w: 20, r: 10, tut: 35 }, { w: 20, r: 12, tut: 40 }, { w: 20, r: 9 }] };
  assert.deepEqual(L.overloadTargets(sets, cfg), [
    { w: 20, r: 11, up: false, tut: 35 },
    { w: 22.5, r: 8, up: true }, // weight goes up: last TUT isn't a fair target
    { w: 20, r: 10, up: false },
  ]);
});

test('compareTut scores a set against the target time under tension', () => {
  assert.equal(L.compareTut({ tut: 36 }, { tut: 35 }), 'beat');
  assert.equal(L.compareTut({ tut: 35 }, { tut: 35 }), 'hit');
  assert.equal(L.compareTut({ tut: 0 }, { tut: 35 }), 'miss');
  assert.equal(L.compareTut({}, { tut: 35 }), null); // set not timed
  assert.equal(L.compareTut({ tut: 30 }, { w: 20 }), null); // no TUT goal
});

const me80 = { sex: 'm', age: 25, height: 178, weight: 80, activity: 'moderate' };

test('warmup sets are excluded from overload targets, PRs, volume and history helpers', () => {
  const mixed = {
    id: 'w1', exId: 'bench', date: '2026-12-01', ts: 1,
    sets: [
      { w: 20, r: 15, warmup: true },
      { w: 40, r: 8, warmup: true },
      { w: 60, r: 10, rir: 2 },
      { w: 60, r: 12, rir: 0 },
    ],
  };
  const warmupOnly = {
    id: 'w2', exId: 'bench', date: '2026-12-05', ts: 2,
    sets: [{ w: 20, r: 10, warmup: true }],
  };
  assert.equal(L.workingSets(mixed.sets).length, 2);
  assert.equal(L.lastSession([mixed, warmupOnly], 'bench', '2026-12-10').id, 'w1');
  assert.deepEqual(L.overloadTargets(mixed, cfg), [
    { w: 60, r: 11, up: false },
    { w: 62.5, r: 8, up: true },
  ]);
  const pb = L.personalBests([mixed], 'bench');
  assert.equal(pb.mostReps.r, 12); // warm-up 15 reps ignored
  assert.equal(pb.heaviest.w, 60);
  const raw = L.repsAtWeight([mixed], 'bench', 20, '2026-12-10');
  assert.equal(raw.last, null);
  const vol = L.weeklyVolume([mixed], '2026-12-01', 1);
  assert.equal(vol[0].y, 60 * 10 + 60 * 12); // warm-up volume ignored
  assert.deepEqual(L.liftSeries([mixed, warmupOnly], 'bench', 'wr'), [{ x: '2026-12-01', y: L.e1rm(60, 12) }]);
});

test('warmupRamp builds progressive warm-up sets below the working weight', () => {
  assert.deepEqual(L.warmupRamp(80, 20, 2.5), [
    { w: 20, r: 10 },
    { w: 40, r: 8 },
    { w: 55, r: 5 },
    { w: 67.5, r: 2 },
  ]);
  assert.deepEqual(L.warmupRamp(20, 20, 2.5), [{ w: 10, r: 10 }]);
  assert.deepEqual(L.warmupRamp(0, 20, 2.5), []);
});

test('calcPlates splits weight evenly per side and reports remainder if unachievable', () => {
  assert.deepEqual(L.calcPlates(100, 20), { barW: 20, perSide: [25, 15], achieved: 100, remainder: 0 });
  assert.deepEqual(L.calcPlates(62.5, 20), { barW: 20, perSide: [20, 1.25], achieved: 62.5, remainder: 0 });
  assert.deepEqual(L.calcPlates(61, 20, [20, 10, 5]), { barW: 20, perSide: [20], achieved: 60, remainder: 1 });
  assert.deepEqual(L.calcPlates(20, 20), { barW: 20, perSide: [], achieved: 20, remainder: 0 });
});

test('muscleSets counts only working sets over the last 7 days', () => {
  const groups = { bench: 'Chest', row: 'Back' };
  const workouts = [
    { exId: 'bench', date: '2026-12-30', sets: [{ w: 20, r: 10, warmup: true }, { w: 60, r: 10 }, { w: 60, r: 9 }] },
    { exId: 'row', date: '2026-12-26', sets: [{ w: 50, r: 10 }, { w: 50, r: 10 }, { w: 50, r: 10 }] },
    { exId: 'bench', date: '2026-12-20', sets: [{ w: 60, r: 10 }] }, // outside 7 days
  ];
  assert.deepEqual(L.muscleSets(workouts, (id) => groups[id], '2026-12-30', 7), [
    { group: 'Back', sets: 3 },
    { group: 'Chest', sets: 2 },
  ]);
});

test('deloadHint flags 3 stalled sessions with RIR 0 grinding, and grinder on latest RIR 0', () => {
  const stalled = [
    { exId: 'bench', date: '2026-12-01', ts: 1, sets: [{ w: 80, r: 8, rir: 0 }] },
    { exId: 'bench', date: '2026-12-05', ts: 2, sets: [{ w: 80, r: 8, rir: 1 }] },
    { exId: 'bench', date: '2026-12-09', ts: 3, sets: [{ w: 80, r: 7, rir: 0 }] },
  ];
  assert.equal(L.deloadHint(stalled, 'bench', '2026-12-12').kind, 'deload');
  assert.equal(L.deloadHint([stalled[2]], 'bench', '2026-12-12').kind, 'grinder');
  assert.equal(L.deloadHint([stalled[1]], 'bench', '2026-12-12'), null);
});

test('sessionSummary counts working sets, warm-ups, volume and PRs', () => {
  const old = [{ id: 'a', exId: 'bench', date: '2026-12-01', ts: 1, sets: [{ w: 60, r: 8 }] }];
  const cur = [{ id: 'b', exId: 'bench', date: '2026-12-10', ts: 100000, sets: [{ w: 20, r: 10, warmup: true }, { w: 65, r: 8 }] }];
  const s = L.sessionSummary(cur, () => ({ name: 'Bench', fields: 'wr' }), [...old, ...cur]);
  assert.equal(s.exercises, 1);
  assert.equal(s.workingSets, 1);
  assert.equal(s.warmupSets, 1);
  assert.equal(s.volume, 520);
  assert.equal(s.prs.length, 1);
});

test('bmr uses Mifflin-St Jeor', () => {
  assert.equal(L.bmr(me80), 10 * 80 + 6.25 * 178 - 5 * 25 + 5); // 1792.5
  assert.equal(L.bmr({ ...me80, sex: 'f' }), 1792.5 - 166);
});

test('suggestGoals: maintenance ± goal, protein by bodyweight, water 35 ml/kg', () => {
  // maintenance 1792.5 × 1.55 = 2778 → 2800
  assert.deepEqual(L.suggestGoals({ ...me80, goal: 'maintain' }), { cal: 2800, protein: 145, water: 2750, maint: 2800 });
  assert.equal(L.suggestGoals({ ...me80, goal: 'cut' }).cal, 2200); // 2778 × 0.8 = 2223
  assert.equal(L.suggestGoals({ ...me80, goal: 'cut' }).protein, 175); // 2.2 g/kg
  assert.equal(L.suggestGoals({ ...me80, goal: 'bulk' }).cal, 3050); // 2778 × 1.1 = 3056
  // Never below the floor.
  assert.equal(L.suggestGoals({ sex: 'f', age: 60, height: 150, weight: 45, activity: 'little', goal: 'cut' }).cal, 1200);
});

test('weightTrend fits kg per week, and needs 3 weigh-ins over a week', () => {
  const body = [
    { date: '2026-11-01', weight: 81 },
    { date: '2026-11-08', weight: 80.5 },
    { date: '2026-11-15', weight: 80 },
    { date: '2026-11-22', weight: 79.5 },
  ];
  assert.equal(L.weightTrend(body, '2026-11-22'), -0.5);
  assert.equal(L.weightTrend(body.slice(0, 2), '2026-11-22', 60), null); // only 2 weigh-ins
  assert.equal(L.weightTrend([{ date: '2026-11-20', weight: 80 }, { date: '2026-11-21', weight: 79 }, { date: '2026-11-22', weight: 80 }], '2026-11-22'), null); // 2 days
  assert.equal(L.weightTrend(body, '2026-12-30'), null); // all older than 28 days
});

test('paceStatus compares the weekly change with the goal pace', () => {
  assert.equal(L.paceStatus('cut', -0.5, 80), 'on'); // −0.625 %
  assert.equal(L.paceStatus('cut', -1.2, 80), 'fast'); // −1.5 %
  assert.equal(L.paceStatus('cut', -0.1, 80), 'slow');
  assert.equal(L.paceStatus('cut', 0.2, 80), 'wrong');
  assert.equal(L.paceStatus('bulk', 0.2, 80), 'on'); // +0.25 %
  assert.equal(L.paceStatus('bulk', 0.6, 80), 'fast');
  assert.equal(L.paceStatus('bulk', 0.05, 80), 'slow');
  assert.equal(L.paceStatus('bulk', -0.3, 80), 'wrong');
  assert.equal(L.paceStatus('maintain', 0.1, 80), 'on');
  assert.equal(L.paceStatus('maintain', 0.5, 80), 'fast');
});

test('targetEta projects the date at the current pace', () => {
  assert.equal(L.targetEta(80, 75, -0.5, '2026-12-01'), '2027-02-09'); // 10 weeks
  assert.equal(L.targetEta(80, 75, 0.3, '2026-12-01'), null); // wrong way
  assert.equal(L.targetEta(80, 85, 0.25, '2026-12-01'), '2027-04-20'); // 20 weeks
  assert.equal(L.targetEta(80, 80, -0.5, '2026-12-01'), null);
});

test('strengthIndex averages each lift\'s gain over its first session, week by week', () => {
  const workouts = [
    { exId: 'bench', date: '2026-11-02', sets: [{ w: 60, r: 10 }] }, // e1RM 80
    { exId: 'bench', date: '2026-11-09', sets: [{ w: 66, r: 10 }] }, // 88: +10 %
    { exId: 'row', date: '2026-11-03', sets: [{ w: 30, r: 10 }] }, // 40
    { exId: 'row', date: '2026-11-17', sets: [{ w: 33, r: 10 }] }, // 44: +10 %
    { exId: 'curl', date: '2026-11-04', sets: [{ w: 10, r: 10 }] }, // one session only: left out
    { exId: 'plank', date: '2026-11-05', sets: [{ t: 60 }] }, // not a weighted lift
  ];
  assert.deepEqual(L.strengthIndex(workouts, '2026-11-18', 4), [
    { x: '2026-11-02', y: 0 }, // both lifts at their first session
    { x: '2026-11-09', y: 5 }, // bench +10 %, row 0 %
    { x: '2026-11-16', y: 10 }, // both +10 %
  ]);
  assert.deepEqual(L.strengthIndex([], '2026-11-18'), []);
});
