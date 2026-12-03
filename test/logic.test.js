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
