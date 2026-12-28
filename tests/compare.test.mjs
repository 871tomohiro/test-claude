// 実行: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareServes } from '../compare.js';

const ease = (t, a, b) => { const x = Math.min(1, Math.max(0, (t - a) / (b - a))); return x * x * (3 - 2 * x); };
let seed = 1;
const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };

// 右利きの簡単なサーブ動作。長さの単位は胴の長さ
function serve({ size = 200, x = 600, y = 500, late = 0, noisy = 0, swing = 0, follow = 0, tempo = 1, drop = [], visibility = {} } = {}) {
  const times = [], points = [];
  for (let ms = -2000; ms <= 800; ms += 33.3) {
    const t = ms > 0 ? ms : ms / tempo;
    const p = new Float32Array(99).fill(1);
    const set = (i, px, py) => {
      p[i * 3] = x + (px + noise() * noisy) * size;
      p[i * 3 + 1] = y + (py + noise() * noisy) * size;
      p[i * 3 + 2] = visibility[i] ?? 1;
    };
    const toss = ease(t, -1000, -650), back = ease(t, -800, -250), hit = ease(t, -200, 60), after = ease(t, 0, 300);
    for (let i = 0; i < 33; i++) set(i, 0, 0);
    set(0, 0, -1.5);
    set(11, 0.3, -1); set(12, -0.3, -1); set(23, 0.2, 0); set(24, -0.2, 0);
    set(13, 0.5, -0.6 - toss * 0.3); set(15, 0.4, -0.3 - toss * 1.1);
    const rx = -0.4 - back * (0.7 + swing) + hit * 1.2 + after * follow, ry = -0.4 - back * 0.5 + hit * 0.6;
    set(14, -0.5 + rx * 0.3, -0.6 + ry * 0.2); set(16, rx, ry); set(20, rx * 1.1, ry * 1.1);
    set(25, 0.25, 0.8); set(26, -0.25, 0.8); set(27, 0.3, 1.6); set(28, -0.3, 1.6);
    times.push(ms + late);
    points.push(drop.some(([a, b]) => ms >= a && ms <= b) ? null : p);
  }
  return { hand: 'right', pose: { times, points } };
}

test('同じ動きは100%', () => {
  const r = compareServes(serve(), serve());
  assert.ok(r.score > 99.9, r.score);
});
test('体の大きさと立ち位置の違いは影響しない', () => {
  assert.ok(compareServes(serve(), serve({ size: 130, x: 300, y: 380 })).score > 99);
});
test('推定のちらつき程度では大きく下がらない', () => {
  const { score } = compareServes(serve({ noisy: 0.08 }), serve({ noisy: 0.08 }));
  assert.ok(score > 90, score);
});
test('打球位置の合わせずれを補正する', () => {
  const r = compareServes(serve(), serve({ late: 66 }));
  assert.ok(r.score > 98, r.score);
  assert.ok(Math.abs(r.shift - 66) < 18, r.shift);
});
test('違いが大きいほど下がり、違う区間と部位がわかる', () => {
  const small = compareServes(serve(), serve({ swing: 0.3 }));
  const large = compareServes(serve(), serve({ swing: 0.9 }));
  assert.ok(small.score > large.score + 5, `${small.score} ${large.score}`);
  const byName = Object.fromEntries(large.phases.map((p) => [p.name, p]));
  assert.ok(byName['構え'].score > 95);
  assert.ok(byName['バックスイング'].score < 75, byName['バックスイング'].score);
  assert.equal(byName['バックスイング'].part, 'ラケット側の手');
});
test('打球後だけの違いは総合に影響しない', () => {
  const r = compareServes(serve(), serve({ follow: 1 }));
  assert.ok(r.phases[4].score < 75, r.phases[4].score);
  assert.ok(r.score > 95, r.score);
});
test('速さの違いはトスから打球までの時間に出る', () => {
  const r = compareServes(serve(), serve({ tempo: 1.15 }));
  assert.ok(r.score > 90, r.score);
  assert.ok(r.tossB - r.tossA > 80, `${r.tossA} ${r.tossB}`);
});
test('左利きどうしも比べられ、利き手が違えば拒む', () => {
  const l = { ...serve(), hand: 'left' };
  assert.ok(compareServes(l, l).score > 99.9);
  assert.throws(() => compareServes(serve(), l));
});
test('足が映っていなくても比べられる', () => {
  const hidden = { visibility: { 25: 0, 26: 0, 27: 0, 28: 0 } };
  assert.ok(compareServes(serve(hidden), serve()).score > 99);
});
test('打球付近の姿勢が取れていなければ結果を出さない', () => {
  assert.equal(compareServes(serve(), serve({ drop: [[-700, 700]] })), null);
});
