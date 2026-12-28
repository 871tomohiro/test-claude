// バッファから切り出した短い映像。圧縮したまま持ち、必要なコマだけ画像に戻す。
//
// clip = { kind: 'codec' | 'jpeg', width, height, config?, first, frames: [{ time, key, data }] }
//   first より前のコマは、デコードに必要なだけで表示はしない。

const TICK = 33_333; // デコーダに渡す仮の時刻の間隔(マイクロ秒)

/** from〜to を切り出し、時刻を zero が 0 になるようにずらす。 */
export function cutClip(clip, from, to, zero = 0) {
  const { frames } = clip;
  let first = clip.first;
  while (first < frames.length - 1 && frames[first].time < from) first++;
  let end = frames.length;
  while (end > first + 1 && frames[end - 1].time > to) end--;
  let start = first;
  while (start > 0 && !frames[start].key) start--;
  return {
    ...clip,
    first: first - start,
    frames: frames.slice(start, end).map((f) => ({ ...f, time: f.time - zero })),
  };
}

export class ClipReader {
  constructor(clip, maxEdge, cacheSize = 3) {
    this.clip = clip;
    this.scale = Math.min(1, maxEdge / Math.max(clip.width, clip.height));
    this.width = Math.round(clip.width * this.scale);
    this.height = Math.round(clip.height * this.scale);
    this.times = clip.frames.slice(clip.first).map((f) => f.time);
    this.cacheSize = cacheSize;
    this.groups = new Map(); // キーフレームの位置 → Promise<画像の配列>
  }

  get length() { return this.times.length; }

  /** time に一番近いコマの番号。 */
  indexAt(time) {
    let best = 0;
    this.times.forEach((t, i) => { if (Math.abs(t - time) < Math.abs(this.times[best] - time)) best = i; });
    return best;
  }

  async frame(index) {
    const { frames, first } = this.clip;
    const i = first + index;
    if (!frames[i]) return null;
    let start = i;
    while (start > 0 && !frames[start].key) start--;
    let group = this.groups.get(start);
    if (group) this.groups.delete(start); // 最近使った順に並べ直す
    else group = this.clip.kind === 'codec' ? this.decode(start) : this.load(start);
    this.groups.set(start, group);
    while (this.groups.size > this.cacheSize) {
      const [oldest, images] = this.groups.entries().next().value;
      this.groups.delete(oldest);
      release(images);
    }
    return (await group)[i - start] ?? null;
  }

  async load(i) {
    return [await createImageBitmap(new Blob([this.clip.frames[i].data], { type: 'image/jpeg' }))];
  }

  async decode(start) {
    const { frames, config } = this.clip;
    const images = [];
    const canvas = new OffscreenCanvas(this.width, this.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    let failure = null;
    const decoder = new VideoDecoder({
      output: (frame) => {
        ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
        images[Math.round(frame.timestamp / TICK)] = canvas.transferToImageBitmap();
        frame.close();
      },
      error: (e) => { failure = e; },
    });
    decoder.configure(config);
    for (let i = start; i < frames.length && (i === start || !frames[i].key); i++) {
      decoder.decode(new EncodedVideoChunk({
        type: i === start ? 'key' : 'delta', timestamp: (i - start) * TICK, data: frames[i].data,
      }));
    }
    try {
      await decoder.flush();
    } catch (e) {
      throw failure ?? e;
    } finally {
      if (decoder.state !== 'closed') decoder.close();
    }
    return images;
  }

  close() {
    for (const images of this.groups.values()) release(images);
    this.groups.clear();
  }
}

// 描画の途中で消さないよう、少し待ってからメモリを返す
function release(images) {
  images.then((list) => setTimeout(() => list.forEach((b) => b?.close()), 500), () => {});
}
