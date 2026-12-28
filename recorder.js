// カメラ映像(遅れのない元の映像)を動画ファイルとして録画する。

export const MAX_RECORD_MS = 10 * 60_000; // メモリを使い切らないための上限

const TYPES = ['video/mp4;codecs=avc1.42E01F', 'video/mp4', 'video/webm'];

export const canRecord = 'MediaRecorder' in window;

/** 録画を始める。停止後に onDone(File) か onDone(null)(失敗)を1回だけ呼ぶ。 */
export function startRecording(stream, onDone) {
  const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 5_000_000 });
  const parts = [];
  const startedAt = new Date();
  recorder.addEventListener('dataavailable', (e) => { if (e.data.size) parts.push(e.data); });
  recorder.addEventListener('error', (e) => console.warn('recording failed:', e.error));
  // エラーやカメラ停止で終わった場合も stop は必ず届くので、そこまでの分を残せる
  recorder.addEventListener('stop', () => {
    clearTimeout(timer);
    const type = (recorder.mimeType || mimeType || 'video/mp4').split(';')[0];
    onDone(parts.length ? new File(parts, fileName(startedAt, type), { type }) : null);
  });
  recorder.start();
  const stop = () => { if (recorder.state !== 'inactive') recorder.stop(); };
  const timer = setTimeout(stop, MAX_RECORD_MS);
  return { stop, startedAt: performance.now() };
}

function fileName(date, type) {
  const p = (n) => String(n).padStart(2, '0');
  const day = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`;
  const time = `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
  return `mirror-${day}-${time}.${type === 'video/webm' ? 'webm' : 'mp4'}`;
}
