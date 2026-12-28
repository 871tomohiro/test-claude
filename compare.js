// 2本のサーブの姿勢データを比べて一致度を出す。画面には依存しない計算だけを置く。
//
// pose = { times: [ms], points: [null | Float32Array(33 * 3)] }
//   times は打球の瞬間を0とする。points は x, y(ピクセル)と見えやすさの並び。

const STEP = 1000 / 60;
const BEFORE = 2000;
const AFTER = 800;
const COUNT = Math.round((BEFORE + AFTER) / STEP) + 1;
const IMPACT = Math.round(BEFORE / STEP);
const MAX_GAP = 150;       // これより長く姿勢が途切れたら補間しない
const MIN_VISIBILITY = 0.5;
const BAND = 15;           // 動作の速さの違いとして吸収する幅(0.25秒)
const WARP_COST = 0.0005;
const SCALE = 0.25;        // 一致度に換算する基準。胴の長さの1/4ずれると約37%

// r = ラケットを持つ側、t = トスを上げる側
const JOINTS = [
  { key: 'rWrist', part: 'ラケット側の手', weight: 3 },
  { key: 'rIndex', part: 'ラケット側の手', weight: 2 },
  { key: 'rElbow', part: 'ラケット側の肘', weight: 2 },
  { key: 'rShoulder', part: '肩', weight: 1 },
  { key: 'tWrist', part: 'トスの手', weight: 2 },
  { key: 'tElbow', part: 'トスの肘', weight: 1 },
  { key: 'tShoulder', part: '肩', weight: 1 },
  { key: 'nose', part: '頭', weight: 1 },
  { key: 'rKnee', part: '膝', weight: 1 },
  { key: 'tKnee', part: '膝', weight: 1 },
  { key: 'rAnkle', part: '足', weight: 0.5 },
  { key: 'tAnkle', part: '足', weight: 0.5 },
];
const ANGLES = [
  { points: ['rShoulder', 'rElbow', 'rWrist'], part: 'ラケット側の肘', weight: 1 },
  { points: ['rHip', 'rShoulder', 'rElbow'], part: 'ラケット側の腕', weight: 1 },
  { points: ['tShoulder', 'tElbow', 'tWrist'], part: 'トスの肘', weight: 0.5 },
  { points: ['rHip', 'rKnee', 'rAnkle'], part: '膝', weight: 0.5 },
  { points: ['tHip', 'tKnee', 'tAnkle'], part: '膝', weight: 0.5 },
];
const FEATURES = [...JOINTS, ...ANGLES];
const TOTAL_WEIGHT = FEATURES.reduce((s, f) => s + f.weight, 0);

const LEFT = { Shoulder: 11, Elbow: 13, Wrist: 15, Index: 19, Hip: 23, Knee: 25, Ankle: 27 };
function landmarkIndex(key, hand) {
  if (key === 'nose') return 0;
  const right = (key[0] === 'r') === (hand === 'right');
  return LEFT[key.slice(1)] + (right ? 1 : 0);
}

const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];

/** 1コマの腰の中心と胴の長さ。 */
export function bodyFrame(p) {
  const mid = (a, b, k) => (p[a * 3 + k] + p[b * 3 + k]) / 2;
  const x = mid(23, 24, 0), y = mid(23, 24, 1);
  return { x, y, torso: Math.hypot(mid(11, 12, 0) - x, mid(11, 12, 1) - y) };
}

export function torsoLength(pose) {
  const list = pose.points.filter(Boolean).map((p) => bodyFrame(p).torso);
  return list.length ? median(list) : 0;
}

/** 姿勢が取れたコマの割合。 */
export function coverage(pose) {
  return pose.points.length ? pose.points.filter(Boolean).length / pose.points.length : 0;
}

function sampleAt(pose, time) {
  const { times, points } = pose;
  let before = -1, after = -1;
  for (let i = 0; i < times.length; i++) {
    if (!points[i]) continue;
    if (times[i] <= time) before = i;
    if (times[i] >= time) { after = i; break; }
  }
  if (before < 0 || after < 0) return null;
  const gap = times[after] - times[before];
  if (gap > MAX_GAP) return null;
  const f = gap ? (time - times[before]) / gap : 0;
  const a = points[before], b = points[after];
  return a.map((v, i) => v + (b[i] - v) * f);
}

const KEYS = [...JOINTS.map((j) => j.key), 'rHip', 'tHip'];

/** 体格と立ち位置をそろえ、一定間隔の特徴量の列にする。 */
function prepare(pose, hand, shift = 0) {
  const torso = torsoLength(pose);
  const raw = Array.from({ length: COUNT }, (_, i) => {
    const p = sampleAt(pose, i * STEP - BEFORE + shift);
    if (!p) return null;
    const { x, y } = bodyFrame(p);
    const out = {};
    for (const key of KEYS) {
      const k = landmarkIndex(key, hand) * 3;
      out[key] = [(p[k] - x) / torso, (p[k + 1] - y) / torso, p[k + 2]];
    }
    return out;
  });
  // 推定のちらつきを軽くならす
  return raw.map((frame, i) => {
    if (!frame) return null;
    const near = [-2, -1, 0, 1, 2].filter((d) => raw[i + d]).map((d) => [raw[i + d], Math.exp(-d * d / 3)]);
    const sum = near.reduce((s, [, w]) => s + w, 0);
    const out = {};
    for (const key of KEYS) {
      out[key] = [0, 1, 2].map((k) => near.reduce((s, [f, w]) => s + f[key][k] * w, 0) / sum);
    }
    return out;
  });
}

function angle(frame, [a, b, c]) {
  const [p, q, r] = [frame[a], frame[b], frame[c]];
  if (Math.min(p[2], q[2], r[2]) < MIN_VISIBILITY) return null;
  const u = [p[0] - q[0], p[1] - q[1]], v = [r[0] - q[0], r[1] - q[1]];
  const lengths = Math.hypot(...u) * Math.hypot(...v);
  if (lengths < 0.02) return null; // カメラに向かって重なっていて角度が定まらない
  return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / lengths))) * 180 / Math.PI;
}

/** 特徴ごとの差の2乗。見えていないものは null。 */
function errors(a, b) {
  return FEATURES.map((f) => {
    if (f.key) {
      const [p, q] = [a[f.key], b[f.key]];
      if (Math.min(p[2], q[2]) < MIN_VISIBILITY) return null;
      return (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2;
    }
    const [x, y] = [angle(a, f.points), angle(b, f.points)];
    return x === null || y === null ? null : ((x - y) / 100) ** 2;
  });
}

function cost(a, b) {
  if (!a || !b) return null;
  let sum = 0, weight = 0;
  errors(a, b).forEach((e, i) => {
    if (e === null) return;
    sum += e * FEATURES[i].weight;
    weight += FEATURES[i].weight;
  });
  return weight < TOTAL_WEIGHT * 0.4 ? null : sum / weight;
}

/** 打球の瞬間を固定し、そこから direction 方向へ動作の局面を対応づける。 */
function align(a, b, direction, map) {
  const n = direction < 0 ? IMPACT + 1 : COUNT - IMPACT;
  const at = (list, i) => list[IMPACT + direction * i];
  const D = Array.from({ length: n }, () => new Float64Array(n).fill(Infinity));
  const from = Array.from({ length: n }, () => new Int8Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = Math.max(0, i - BAND); j <= Math.min(n - 1, i + BAND); j++) {
      const c = cost(at(a, i), at(b, j)) ?? SCALE ** 2;
      if (!i && !j) { D[0][0] = c; continue; }
      const options = [
        i && j ? D[i - 1][j - 1] : Infinity,
        i ? D[i - 1][j] + WARP_COST : Infinity,
        j ? D[i][j - 1] + WARP_COST : Infinity,
      ];
      const best = options.indexOf(Math.min(...options));
      D[i][j] = c + options[best];
      from[i][j] = best;
    }
  }
  // 端は一致しなくてよい(撮り始めの時刻は動作と関係がないため)
  let i = n - 1;
  let j = D[i].indexOf(Math.min(...D[i]));
  const sums = new Float64Array(n), counts = new Float64Array(n);
  for (;;) {
    sums[i] += j; counts[i]++;
    if (!i && !j) break;
    const step = from[i][j];
    if (step !== 2) i--;
    if (step !== 1) j--;
  }
  for (let k = 0; k < n; k++) map[IMPACT + direction * k] = IMPACT + direction * Math.round(sums[k] / counts[k]);
  map[IMPACT] = IMPACT;
}

/** トスの手が上がり始めた時刻と上がりきった時刻。はっきりしなければ null。 */
function findToss(frames) {
  const height = frames.map((f) => (f && f.tWrist[2] >= MIN_VISIBILITY ? -f.tWrist[1] : null));
  const at = (ms) => Math.round((ms + BEFORE) / STEP);
  let top = -1;
  for (let i = at(-1500); i <= at(-100); i++) if (height[i] !== null && (top < 0 || height[i] > height[top])) top = i;
  if (top < 0) return null;
  let low = top;
  for (let i = top; i >= Math.max(0, top - 60); i--) if (height[i] !== null && height[i] < height[low]) low = i;
  const range = height[top] - height[low];
  if (range < 0.3) return null;
  let start = low, end = top;
  for (let i = low; i <= top; i++) if (height[i] !== null && height[i] <= height[low] + range * 0.1) start = i;
  for (let i = top; i > start; i--) if (height[i] !== null && height[i] >= height[low] + range * 0.9) end = i;
  return { start: start * STEP - BEFORE, end: end * STEP - BEFORE };
}

const toScore = (meanSquare) => 100 * Math.exp(-meanSquare / SCALE ** 2);

/** a と b は { pose, hand }。b の打球位置の合わせずれは自動で補正する。 */
export function compareServes(a, b) {
  if (a.hand !== b.hand) throw new Error('hand mismatch');
  const A = prepare(a.pose, a.hand);
  let B = null, shift = 0, best = Infinity;
  for (let s = -6; s <= 6; s++) {
    const candidate = prepare(b.pose, b.hand, s * STEP);
    let sum = 0, count = 0;
    for (let i = IMPACT - 30; i <= IMPACT + 12; i++) {
      const c = cost(A[i], candidate[i]);
      if (c !== null) { sum += c; count++; }
    }
    const value = count > 20 ? sum / count + Math.abs(s) * 1e-5 : Infinity;
    if (value < best) { best = value; B = candidate; shift = s * STEP; }
  }
  if (!B) return null;

  const map = new Array(COUNT);
  align(A, B, -1, map);
  align(A, B, 1, map);

  const tossA = findToss(A), tossB = findToss(B);
  const tossEnd = Math.min(tossA?.end ?? -600, -300);
  const tossStart = Math.min(tossA?.start ?? -1100, tossEnd - 100);
  const phases = [
    ['構え', -BEFORE, tossStart],
    ['トス', tossStart, tossEnd],
    ['バックスイング', tossEnd, -200],
    ['打球直前', -200, 0],
    ['打球後', 0, 500],
  ].map(([name, from, to]) => {
    let sum = 0, count = 0;
    const parts = new Map();
    for (let i = Math.ceil((from + BEFORE) / STEP); i <= (to + BEFORE) / STEP; i++) {
      const [x, y] = [A[i], B[map[i]]];
      const c = cost(x, y);
      if (c === null) continue;
      sum += c; count++;
      errors(x, y).forEach((e, k) => {
        if (e === null) return;
        const { part, weight } = FEATURES[k];
        parts.set(part, (parts.get(part) ?? 0) + e * weight);
      });
    }
    if (count < 3) return { name, from, to, score: null, part: null };
    const part = [...parts].sort((p, q) => q[1] - p[1])[0][0];
    return { name, from, to, score: toScore(sum / count), part };
  });

  // 相手が見分けられるのは打つまでなので、打球後は総合に含めない
  const before = phases.slice(0, 4).filter((p) => p.score !== null);
  if (before.length < 2 || phases[3].score === null) return null;
  return {
    score: before.reduce((s, p) => s + p.score, 0) / before.length,
    phases,
    shift,
    tossA: tossA && -tossA.start,
    tossB: tossB && -tossB.start,
  };
}
