// カメラのフレームを貯めておき、指定した時刻のフレームを描画するバッファ。
// 時刻はすべて performance.now() 基準のミリ秒。

export const MAX_DELAY_MS = 60_000;
const KEYFRAME_MS = 1000;
const LOOKAHEAD_MS = 300; // デコード時間を見込んで先に渡しておく長さ
const FRAME_SLACK_MS = 50;

const CODECS = ['avc1.42E01F', 'avc1.4D401F', 'vp8', 'vp09.00.31.08'];

/** 圧縮して貯める方式。60秒でも20MB程度で済む。 */
class CodecPipeline {
  static maxEdge = 1280;
  static minInterval = 0;

  static async configsFor(width, height) {
    if (!('VideoEncoder' in window && 'VideoDecoder' in window)) return [];
    const found = [];
    for (const codec of CODECS) {
      const config = { codec, width, height, bitrate: 2_500_000, framerate: 30, latencyMode: 'realtime' };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported) found.push(config);
      } catch { /* このコーデックは使えない */ }
    }
    return found;
  }

  constructor(config, onError) {
    this.chunks = [];      // { time, key, chunk }
    this.decoded = [];     // デコード済みで表示待ちの VideoFrame
    this.next = -1;        // 次にデコーダへ渡す chunks の位置。-1 は要シーク
    this.lastKey = -Infinity;
    this.skipUntil = 0;
    this.closed = false;
    const fail = (e) => { if (!this.closed) onError(e); };
    this.encoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (meta?.decoderConfig) this.decoderConfig = meta.decoderConfig;
        this.chunks.push({ time: chunk.timestamp / 1000, key: chunk.type === 'key', chunk });
        this.trim();
      },
      error: fail,
    });
    this.encoder.configure(config);
    this.decoder = new VideoDecoder({
      output: (frame) => {
        if (this.closed || frame.timestamp / 1000 < this.skipUntil) frame.close();
        else this.decoded.push(frame);
      },
      error: fail,
    });
  }

  get start() { return this.chunks[0]?.time; }

  push(canvas, time) {
    if (this.encoder.encodeQueueSize > 4) return; // 処理が追いつかないときは間引く
    const keyFrame = time - this.lastKey >= KEYFRAME_MS;
    if (keyFrame) this.lastKey = time;
    const frame = new VideoFrame(canvas, { timestamp: Math.round(time * 1000) });
    this.encoder.encode(frame, { keyFrame });
    frame.close();
  }

  // 先頭が必ずキーフレームになるように古いデータを捨てる
  trim() {
    const limit = this.chunks.at(-1).time - MAX_DELAY_MS - KEYFRAME_MS;
    if (this.chunks[0].time > limit) return;
    let cut = 0;
    for (let i = 1; i < this.chunks.length && this.chunks[i].time <= limit; i++) {
      if (this.chunks[i].key) cut = i;
    }
    if (!cut) return;
    this.chunks.splice(0, cut);
    if (this.next >= 0) this.next = Math.max(-1, this.next - cut);
  }

  seek() {
    this.next = -1;
    this.clearDecoded();
  }

  clearDecoded() {
    for (const f of this.decoded) f.close();
    this.decoded = [];
  }

  draw(target, paint) {
    if (this.next < 0) {
      let i = this.chunks.length - 1;
      while (i >= 0 && !(this.chunks[i].key && this.chunks[i].time <= target)) i--;
      if (i < 0) return;
      this.decoder.reset();
      this.decoder.configure({ ...this.decoderConfig, optimizeForLatency: true });
      this.clearDecoded();
      this.skipUntil = target - FRAME_SLACK_MS;
      this.next = i;
    }
    while (this.next < this.chunks.length && this.chunks[this.next].time <= target + LOOKAHEAD_MS) {
      this.decoder.decode(this.chunks[this.next++].chunk);
    }
    let due = null;
    while (this.decoded.length && this.decoded[0].timestamp / 1000 <= target) {
      due?.close();
      due = this.decoded.shift();
    }
    if (due) {
      paint(due, due.displayWidth, due.displayHeight);
      due.close();
    }
  }

  /** 貯めた映像の写しを返す。 */
  async snapshot() {
    if (!this.chunks.length || !this.decoderConfig) return null;
    const { config, chunks } = { config: this.decoderConfig, chunks: [...this.chunks] };
    const { codec, description, codedWidth, codedHeight } = config;
    return {
      kind: 'codec',
      config: { codec, codedWidth, codedHeight, ...(description && { description: copyBytes(description) }) },
      first: 0,
      frames: chunks.map(({ time, key, chunk }) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        return { time, key, data };
      }),
    };
  }

  close() {
    this.closed = true;
    this.clearDecoded();
    this.chunks = [];
    for (const c of [this.encoder, this.decoder]) if (c.state !== 'closed') c.close();
  }
}

/** WebCodecs が使えない端末向け。JPEG の連番で貯める(低画質・低フレームレート)。 */
class JpegPipeline {
  static maxEdge = 640;
  static minInterval = 60;

  constructor() {
    this.frames = []; // { time, blob }
    this.encoding = false;
    this.decoding = false;
    this.shown = -1;
    this.generation = 0;
  }

  get start() { return this.frames[0]?.time; }

  push(canvas, time) {
    if (this.encoding) return;
    this.encoding = true;
    canvas.toBlob((blob) => {
      this.encoding = false;
      if (!blob || this.closed) return;
      this.frames.push({ time, blob });
      while (this.frames[0].time < time - MAX_DELAY_MS - KEYFRAME_MS) this.frames.shift();
    }, 'image/jpeg', 0.7);
  }

  seek() { this.shown = -1; this.generation++; }

  async draw(target, paint) {
    if (this.decoding) return;
    const frame = this.frames.findLast((f) => f.time <= target);
    if (!frame || frame.time === this.shown) return;
    this.decoding = true;
    const generation = this.generation;
    try {
      const image = await createImageBitmap(frame.blob);
      if (!this.closed && generation === this.generation) {
        paint(image, image.width, image.height);
        this.shown = frame.time;
      }
      image.close();
    } catch { /* 壊れたフレームは飛ばす */ } finally {
      this.decoding = false;
    }
  }

  async snapshot() {
    if (!this.frames.length) return null;
    const frames = await Promise.all(this.frames.map(async ({ time, blob }) => (
      { time, key: true, data: new Uint8Array(await blob.arrayBuffer()) })));
    return { kind: 'jpeg', first: 0, frames };
  }

  close() { this.closed = true; this.frames = []; }
}

function copyBytes(source) {
  return ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice()
    : new Uint8Array(source).slice();
}

export function fitSize(width, height, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return [width, height].map((v) => Math.max(2, Math.round((v * scale) / 2) * 2));
}

/** failed に入っているコーデックを避けて、使える方式を選ぶ。 */
export async function createPipeline(videoWidth, videoHeight, failed, onError) {
  let [width, height] = fitSize(videoWidth, videoHeight, CodecPipeline.maxEdge);
  for (const config of await CodecPipeline.configsFor(width, height)) {
    if (failed.has(config.codec)) continue;
    try {
      const pipeline = new CodecPipeline(config, (e) => {
        console.warn('codec failed:', config.codec, e);
        failed.add(config.codec);
        onError();
      });
      return { pipeline, width, height, minInterval: CodecPipeline.minInterval, kind: config.codec };
    } catch (e) {
      console.warn('codec unavailable:', config.codec, e);
      failed.add(config.codec);
    }
  }
  [width, height] = fitSize(videoWidth, videoHeight, JpegPipeline.maxEdge);
  return { pipeline: new JpegPipeline(), width, height, minInterval: JpegPipeline.minInterval, kind: 'jpeg' };
}
