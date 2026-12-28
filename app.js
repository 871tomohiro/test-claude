import { createPipeline, MAX_DELAY_MS } from './pipeline.js';
import { canRecord, startRecording } from './recorder.js';
import { initServe } from './serve.js';

const $ = (id) => document.getElementById(id);
const video = $('live');
const output = $('output');
const outputCtx = output.getContext('2d');
const capture = document.createElement('canvas');
const captureCtx = capture.getContext('2d', { alpha: false });

const SETTINGS_KEY = 'okure-mirror';
const settings = { delay: 5, facing: 'user', mirror: true };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY)));
} catch { /* 初期値のまま使う */ }
settings.delay = Math.min(MAX_DELAY_MS / 1000, Math.max(1, Number(settings.delay) || 5));

let stream = null;
let active = null;       // createPipeline の戻り値
let building = false;
let session = 0;         // カメラやバッファを作り直すたびに増やす
let lastCapture = -Infinity;
let paused = false;
let started = false;
let suspended = false;   // サーブの編集・一覧を開いている間はバッファを止める
let shownTime = 0;       // いま画面に出ている映像の時刻
let wakeLock = null;
const failedCodecs = new Set();

function save() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* 保存できなくても動く */ }
}

function renderSettings() {
  $('delay').value = settings.delay;
  $('delayText').value = `${settings.delay}秒遅れ`;
  $('mirror').setAttribute('aria-pressed', settings.mirror);
  output.classList.toggle('mirrored', settings.mirror);
  video.classList.toggle('mirrored', settings.mirror);
}

// ---- バッファ ----

function resetBuffer() {
  session++;
  active?.pipeline.close();
  active = null;
  shownTime = 0;
  lastCapture = -Infinity;
  outputCtx.clearRect(0, 0, output.width, output.height);
}

async function buildBuffer() {
  building = true;
  const mine = session;
  const [vw, vh] = [video.videoWidth, video.videoHeight];
  const next = await createPipeline(vw, vh, failedCodecs, () => { if (mine === session) resetBuffer(); });
  building = false;
  if (mine !== session) { next.pipeline.close(); return; }
  capture.width = next.width;
  capture.height = next.height;
  active = { ...next, vw, vh };
  document.documentElement.dataset.codec = next.kind;
}

function captureFrame(now) {
  if (!stream || suspended || building || !video.videoWidth || video.readyState < 2) return;
  // 端末の向きが変わると映像の縦横も変わるので、バッファを作り直す
  if (active && (active.vw !== video.videoWidth || active.vh !== video.videoHeight)) resetBuffer();
  if (!active) { buildBuffer(); return; }
  if (now - lastCapture < active.minInterval) return;
  lastCapture = now;
  captureCtx.drawImage(video, 0, 0, capture.width, capture.height);
  try {
    active.pipeline.push(capture, now);
  } catch (e) {
    pipelineFailed(e);
  }
}

function pipelineFailed(e) {
  console.warn(e);
  if (active) failedCodecs.add(active.kind);
  resetBuffer();
}

function paint(image, width, height) {
  if (output.width !== width || output.height !== height) {
    output.width = width;
    output.height = height;
  }
  outputCtx.drawImage(image, 0, 0, width, height);
}

// ---- ループ ----

const hasFrameCallback = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
if (hasFrameCallback) {
  const onFrame = () => {
    captureFrame(performance.now());
    video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
}

function tick() {
  requestAnimationFrame(tick);
  const now = performance.now();
  if (recording) renderRecordTime(now);
  if (!hasFrameCallback && now - lastCapture > 30) captureFrame(now);
  if (!stream || paused || suspended) { $('wait').hidden = true; return; }

  const target = now - settings.delay * 1000;
  const start = active?.pipeline.start;
  const remaining = (start === undefined ? settings.delay * 1000 : start - target) / 1000;
  $('wait').hidden = remaining <= 0;
  if (remaining > 0) {
    $('waitCount').textContent = Math.ceil(remaining);
    return;
  }
  shownTime = target;
  try {
    active.pipeline.draw(target, paint);
  } catch (e) {
    pipelineFailed(e);
  }
}
requestAnimationFrame(tick);

// ---- カメラ ----

function stopCamera() {
  recording?.stop(); // カメラを止める前に終えて、そこまでの録画を残す
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
  resetBuffer();
}

let cameraRequest = 0;
async function startCamera() {
  const request = ++cameraRequest;
  stopCamera();
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new DOMException('camera API unavailable', window.isSecureContext ? 'NotSupportedError' : 'InsecureError');
  }
  const next = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: settings.facing },
      width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 },
    },
  });
  // 許可待ちの間に切替や画面オフが起きていたら、この映像は使わない
  if (request !== cameraRequest || document.hidden) {
    next.getTracks().forEach((t) => t.stop());
    return;
  }
  stream = next;
  next.getVideoTracks()[0].addEventListener('ended', () => {
    if (stream === next) showError(new DOMException('', 'EndedError'));
  });
  video.srcObject = next;
  await video.play().catch((e) => { if (e.name !== 'AbortError') throw e; });
}

// ---- サーブの保存と比較 ----

initServe({
  // 表示中の場面の前後を切り出す。まだ何も映っていなければ直近を使う
  async capture() {
    const buffer = await active?.pipeline.snapshot();
    if (!buffer) return null;
    const last = buffer.frames.at(-1).time;
    const visible = shownTime >= buffer.frames[0].time;
    return {
      clip: { ...buffer, width: capture.width, height: capture.height },
      time: visible ? shownTime : last,
    };
  },
  suspend() { suspended = true; },
  resume() {
    if (!suspended) return;
    suspended = false;
    setPaused(false);
    resetBuffer();
  },
});

// ---- 録画 ----

let recording = null;
let resultFile = null;

function renderRecordTime(now) {
  const s = Math.floor((now - recording.startedAt) / 1000);
  const text = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  if ($('recordTime').textContent !== text) $('recordTime').textContent = text;
}

function renderRecording() {
  $('record').textContent = recording ? '録画停止' : '録画開始';
  $('record').classList.toggle('recording', !!recording);
  $('recordBadge').hidden = !recording;
  $('flip').disabled = !!recording; // カメラを替えると録画が途切れるため
}

function showResult(file) {
  resultFile = file;
  $('resultError').hidden = !!file;
  $('resultVideo').hidden = !file;
  $('download').hidden = !file;
  $('share').hidden = !file || !navigator.canShare?.({ files: [file] });
  $('closeResult').textContent = file ? '保存せずに閉じる' : '閉じる';
  if (file) {
    const url = URL.createObjectURL(file);
    $('resultVideo').src = url;
    $('download').href = url;
    $('download').download = file.name;
  }
  $('result').hidden = false;
}

const markSaved = () => { $('closeResult').textContent = '閉じる'; };

$('record').hidden = !canRecord;
$('record').addEventListener('click', () => {
  if (recording) { recording.stop(); return; }
  if (!stream) return;
  try {
    recording = startRecording(stream, (file) => {
      recording = null;
      renderRecording();
      showResult(file);
    });
    renderRecording();
  } catch (e) {
    console.warn(e);
    showResult(null);
  }
});
$('share').addEventListener('click', async () => {
  try {
    await navigator.share({ files: [resultFile] });
    markSaved();
  } catch (e) { if (e.name !== 'AbortError') console.warn(e); }
});
$('download').addEventListener('click', markSaved);
$('closeResult').addEventListener('click', () => {
  $('result').hidden = true;
  $('resultVideo').removeAttribute('src');
  $('resultVideo').load();
  if (resultFile) URL.revokeObjectURL($('download').href);
  resultFile = null;
});

const ERRORS = {
  NotAllowedError: 'カメラの使用が許可されていません。ブラウザの設定でこのサイトのカメラを許可してから、もう一度お試しください。',
  NotFoundError: 'カメラが見つかりませんでした。',
  NotReadableError: 'カメラを使えませんでした。ほかのアプリがカメラを使っていれば終了して、もう一度お試しください。',
  InsecureError: 'カメラを使うには https:// で始まるアドレスで開いてください。',
  NotSupportedError: 'このブラウザはカメラに対応していません。SafariかChromeで開いてください。',
  EndedError: 'カメラが停止しました。もう一度開始してください。',
};

function showError(e) {
  console.warn(e);
  started = false;
  stopCamera();
  setPaused(false);
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  $('error').textContent = ERRORS[e.name] ?? 'カメラを開始できませんでした。もう一度お試しください。';
  $('error').hidden = false;
  $('intro').hidden = false;
  $('controls').hidden = true;
}

async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 省電力モードなどでは使えない */ }
}

function setPaused(value) {
  paused = value;
  $('pause').textContent = paused ? '再開' : '一時停止';
  $('pausedBadge').hidden = !paused;
  if (!paused) active?.pipeline.seek();
}

function setDelay(seconds) {
  const value = Math.min(MAX_DELAY_MS / 1000, Math.max(1, seconds));
  if (value === settings.delay) return;
  settings.delay = value;
  active?.pipeline.seek();
  if (paused) setPaused(false);
  renderSettings();
  save();
}

$('start').addEventListener('click', async () => {
  $('start').disabled = true;
  $('error').hidden = true;
  try {
    await startCamera();
    started = true;
    $('intro').hidden = true;
    $('controls').hidden = false;
    keepAwake();
  } catch (e) {
    showError(e);
  } finally {
    $('start').disabled = false;
  }
});
$('delay').addEventListener('input', (e) => setDelay(Number(e.target.value)));
$('minus').addEventListener('click', () => setDelay(settings.delay - 1));
$('plus').addEventListener('click', () => setDelay(settings.delay + 1));
$('pause').addEventListener('click', () => { if (paused || active) setPaused(!paused); });
$('mirror').addEventListener('click', () => {
  settings.mirror = !settings.mirror;
  renderSettings();
  save();
});
$('flip').addEventListener('click', async () => {
  settings.facing = settings.facing === 'user' ? 'environment' : 'user';
  settings.mirror = settings.facing === 'user'; // 自撮りは鏡、背面はそのままが自然
  renderSettings();
  save();
  setPaused(false);
  $('flip').disabled = true;
  try { await startCamera(); } catch (e) { showError(e); } finally { $('flip').disabled = !!recording; }
});

// 画面を離れている間はカメラを止め、戻ったら自動で再開する
document.addEventListener('visibilitychange', async () => {
  if (!started) return;
  if (document.hidden) {
    cameraRequest++;
    setPaused(false);
    stopCamera();
    return;
  }
  try { await startCamera(); keepAwake(); } catch (e) { showError(e); }
});

renderSettings();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
