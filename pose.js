// 映像から姿勢(33点)を取り出す。処理はすべて端末の中で行う。
import { ClipReader } from './clip.js';

const BASE = new URL('./vendor/mediapipe/', import.meta.url).href;
const EDGE = 960;
let loading = null;

function load() {
  loading ??= (async () => {
    const [{ PoseLandmarker }, response] = await Promise.all([
      import('./vendor/mediapipe/vision_bundle.mjs'),
      fetch(`${BASE}pose_landmarker_full.task`),
    ]);
    if (!response.ok) throw new Error(`model: ${response.status}`);
    return { PoseLandmarker, model: new Uint8Array(await response.arrayBuffer()) };
  })().catch((e) => { loading = null; throw e; });
  return loading;
}

/** 座標は clip の元の大きさのピクセルで返す。 */
export async function analyze(clip, onProgress, signal) {
  const { PoseLandmarker, model } = await load();
  signal.throwIfAborted();
  // 前の動画の追跡結果を引き継ぐと数値が変わるので、毎回作り直す
  const landmarker = await PoseLandmarker.createFromOptions(
    { wasmLoaderPath: `${BASE}vision_wasm_internal.js`, wasmBinaryPath: `${BASE}vision_wasm_internal.wasm` },
    { baseOptions: { modelAssetBuffer: model.slice(), delegate: 'CPU' }, runningMode: 'VIDEO', numPoses: 1 },
  );
  const reader = new ClipReader(clip, EDGE, 1);
  const points = [];
  try {
    for (let i = 0; i < reader.length; i++) {
      const image = await reader.frame(i);
      const found = image && landmarker.detectForVideo(image, Math.round(reader.times[i] - reader.times[0]) + i + 1).landmarks[0];
      points.push(found
        ? Float32Array.from(found.flatMap((p) => [p.x * clip.width, p.y * clip.height, p.visibility ?? 1]))
        : null);
      onProgress((i + 1) / reader.length);
      await new Promise((r) => setTimeout(r)); // 進み具合の表示と操作を受け付ける
      signal.throwIfAborted();
    }
  } finally {
    reader.close();
    landmarker.close();
  }
  return { times: reader.times, points };
}
