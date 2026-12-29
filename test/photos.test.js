// Run with: npm test  (Node's built-in test runner, no dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../js/logic.js');

test('photoId builds a stable per-date, per-angle id', () => {
  assert.equal(L.photoId('2026-12-29', 'front'), '2026-12-29_front');
  assert.equal(L.photoId('2026-12-29', 'side'), '2026-12-29_side');
  assert.equal(L.photoId('2026-12-29', 'back'), '2026-12-29_back');
});

test('photosOnDate maps a date into front, side, back slots', () => {
  const photos = [
    { id: '2026-12-29_front', date: '2026-12-29', angle: 'front', ts: 10 },
    { id: '2026-12-29_back', date: '2026-12-29', angle: 'back', ts: 20 },
    { id: '2026-12-28_side', date: '2026-12-28', angle: 'side', ts: 5 },
  ];
  const day = L.photosOnDate(photos, '2026-12-29');
  assert.equal(day.front.id, '2026-12-29_front');
  assert.equal(day.side, null);
  assert.equal(day.back.id, '2026-12-29_back');
});

test('photoComparePair returns null when empty, same=true for 1, first vs latest for many', () => {
  assert.equal(L.photoComparePair([], 'front'), null);

  const one = [{ id: '2026-12-01_front', date: '2026-12-01', angle: 'front', ts: 1 }];
  const p1 = L.photoComparePair(one, 'front');
  assert.equal(p1.same, true);
  assert.equal(p1.days, 0);
  assert.equal(p1.count, 1);

  const many = [
    { id: '2026-12-15_front', date: '2026-12-15', angle: 'front', ts: 3 },
    { id: '2026-12-01_front', date: '2026-12-01', angle: 'front', ts: 1 },
    { id: '2026-12-29_front', date: '2026-12-29', angle: 'front', ts: 4 },
    { id: '2026-12-01_side', date: '2026-12-01', angle: 'side', ts: 2 },
  ];
  const p2 = L.photoComparePair(many, 'front');
  assert.equal(p2.first.date, '2026-12-01');
  assert.equal(p2.latest.date, '2026-12-29');
  assert.equal(p2.same, false);
  assert.equal(p2.days, 28);
  assert.equal(p2.count, 3);
});

test('photoDates returns unique dates newest first', () => {
  const photos = [
    { id: '2026-12-01_front', date: '2026-12-01', angle: 'front' },
    { id: '2026-12-29_front', date: '2026-12-29', angle: 'front' },
    { id: '2026-12-29_side', date: '2026-12-29', angle: 'side' },
    { id: '2026-12-10_back', date: '2026-12-10', angle: 'back' },
  ];
  assert.deepEqual(L.photoDates(photos), ['2026-12-29', '2026-12-10', '2026-12-01']);
});

test('photos sync in monthly chunks and merge3 combines photos across phones', () => {
  const baseProfile = {
    id: 'u1',
    name: 'Jai',
    photos: [{ id: '2026-12-01_front', date: '2026-12-01', angle: 'front', ts: 1, path: '2026-12-01_front_1.jpg', synced: true }],
  };
  const phoneA = {
    ...baseProfile,
    photos: [
      ...baseProfile.photos,
      { id: '2026-12-29_front', date: '2026-12-29', angle: 'front', ts: 10, path: '2026-12-29_front_10.jpg', synced: false },
    ],
  };
  const phoneB = {
    ...baseProfile,
    photos: [
      ...baseProfile.photos,
      { id: '2026-12-29_side', date: '2026-12-29', angle: 'side', ts: 11, path: '2026-12-29_side_11.jpg', synced: true },
    ],
  };

  const cBase = L.splitChunks(baseProfile);
  const cA = L.splitChunks(phoneA);
  const cB = L.splitChunks(phoneB);

  assert.equal(cA['m2026-12'].photos.length, 2);
  const mergedDec = L.merge3(cA['m2026-12'], cB['m2026-12'], L.syncBase(cBase['m2026-12']));
  const joined = L.joinChunks({ core: cA.core, 'm2026-12': mergedDec });
  assert.equal(joined.photos.length, 3);
  assert.deepEqual(
    joined.photos.map((x) => x.id).sort(),
    ['2026-12-01_front', '2026-12-29_front', '2026-12-29_side']
  );
});
