// サーブの切り出し、一覧、2本の比較の画面。
import { ClipReader, cutClip } from './clip.js';
import { addServe, listServes, loadClip, loadPose, savePose, removeServe } from './store.js';
import { analyze } from './pose.js';
import { bodyFrame, compareServes, coverage, torsoLength } from './compare.js';

const $ = (id) => document.getElementById(id);
const BEFORE = 2000, AFTER = 800; // 打球の前後に残す長さ
const NEED_BEFORE = 1000, NEED_AFTER = 200;
const WINDOW = 8000;              // 編集画面で探せる範囲(表示中の場面の前後)
const EDGE = 540;
const COLORS = ['#ffb020', '#4cc3ff'];
const BONES = [[11, 12], [11, 23], [12, 24], [23, 24], [11, 13], [13, 15], [15, 19], [12, 14], [14, 16], [16, 20],
  [23, 25], [25, 27], [24, 26], [26, 28]];

const OPTIONS = {
  spin: [['下回転'], ['横下回転'], ['横上回転'], ['上回転'], ['ナックル']],
  course: [['フォア前'], ['ミドル前'], ['バック前'], ['フォア奥'], ['ミドル奥'], ['バック奥']],
  hand: [['right', '右'], ['left', '左']],
};
const LABELS_KEY = 'okure-mirror-labels';
const labels = { spin: '下回転', course: 'フォア前', hand: 'right' };
try { Object.assign(labels, JSON.parse(localStorage.getItem(LABELS_KEY))); } catch { /* 初期値のまま使う */ }

function chips(container, options, get, set) {
  const render = () => container.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.value === get()));
  container.replaceChildren(...options.map(([value, text = value]) => {
    const b = document.createElement('button');
    b.textContent = text;
    b.dataset.value = value;
    b.addEventListener('click', () => { set(value); render(); });
    return b;
  }));
  render();
}

const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};
const nameOf = (s) => `${s.spin}・${s.course}`;
const seconds = (ms) => `${(ms / 1000).toFixed(2)}秒`;

export function initServe(host) {
  // ---- 切り出し ----
  let editor = null; // { clip, reader, index }

  async function showEditorFrame() {
    const { reader, index } = editor;
    const time = reader.times[index];
    const before = time - reader.times[0], after = reader.times.at(-1) - time;
    const problem = before < NEED_BEFORE ? '打つ前の映像が足りません。もう少し後の場面を選んでください。'
      : after < NEED_AFTER ? '打った後の映像が足りません。もう少し前の場面を選んでください。' : '';
    $('editorSeek').value = index;
    $('editorSave').disabled = !!problem;
    $('editorHint').textContent = problem || '打つ前2秒と打った後0.8秒を保存します。';
    try {
      const image = await reader.frame(index);
      if (editor?.reader !== reader || editor.index !== index || !image) return;
      const view = $('editorView');
      [view.width, view.height] = [reader.width, reader.height];
      view.getContext('2d').drawImage(image, 0, 0, view.width, view.height);
    } catch (e) {
      console.warn(e);
      if (editor?.reader === reader) $('editorHint').textContent = 'この場面を表示できませんでした。';
    }
  }

  function moveEditor(index) {
    if (!editor) return;
    editor.index = Math.min(editor.reader.length - 1, Math.max(0, index));
    showEditorFrame();
  }

  function closeEditor() {
    editor?.reader.close();
    editor = null;
    $('editor').hidden = true;
    host.resume();
  }

  $('saveServe').addEventListener('click', async () => {
    $('saveServe').disabled = true;
    try {
      const shot = await host.capture();
      if (!shot) return;
      host.suspend();
      const clip = cutClip(shot.clip, shot.time - WINDOW, shot.time + WINDOW);
      const reader = new ClipReader(clip, EDGE);
      editor = { clip, reader, index: reader.indexAt(shot.time) };
      $('editorSeek').max = reader.length - 1;
      for (const key of Object.keys(OPTIONS)) chips($(key), OPTIONS[key], () => labels[key], (v) => { labels[key] = v; });
      $('editor').hidden = false;
      $('editor').scrollTop = 0;
      showEditorFrame();
    } finally {
      $('saveServe').disabled = false;
    }
  });
  $('editorSeek').addEventListener('input', (e) => moveEditor(Number(e.target.value)));
  $('editorPrev').addEventListener('click', () => moveEditor(editor.index - 1));
  $('editorNext').addEventListener('click', () => moveEditor(editor.index + 1));
  $('editorCancel').addEventListener('click', closeEditor);
  $('editorSave').addEventListener('click', async () => {
    const { clip, reader, index } = editor;
    $('editorSave').disabled = true;
    try {
      const impact = reader.times[index];
      const image = await reader.frame(index);
      const thumb = el('canvas', { width: Math.round(reader.width / 3), height: Math.round(reader.height / 3) });
      thumb.getContext('2d').drawImage(image, 0, 0, thumb.width, thumb.height);
      await addServe(
        { id: crypto.randomUUID(), createdAt: Date.now(), ...labels, thumb: thumb.toDataURL('image/jpeg', 0.7) },
        cutClip(clip, impact - BEFORE, impact + AFTER, impact),
      );
      try { localStorage.setItem(LABELS_KEY, JSON.stringify(labels)); } catch { /* 次回の初期値に使うだけ */ }
      closeEditor();
    } catch (e) {
      console.warn(e);
      $('editorHint').textContent = e.name === 'QuotaExceededError'
        ? '端末の空き容量が足りず保存できませんでした。' : '保存できませんでした。もう一度お試しください。';
      $('editorSave').disabled = false;
    }
  });

  // ---- 一覧 ----
  let list = [];
  let picked = [];

  function renderList() {
    $('servesHint').textContent = !list.length
      ? 'まだありません。サーブを打ったら「サーブを保存」で残せます。'
      : '比べたいサーブを2本選んでください。';
    $('compare').disabled = picked.length !== 2;
    $('serveList').replaceChildren(...list.map((s) => {
      const order = picked.indexOf(s.id);
      const pick = el('button', { className: 'serve' },
        el('img', { src: s.thumb, alt: '' }),
        el('span', {}, nameOf(s), el('small', {
          textContent: `${new Date(s.createdAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}・${s.hand === 'right' ? '右' : '左'}利き`,
        })));
      if (order >= 0) pick.append(el('span', { className: `mark ${'ab'[order]}`, textContent: 'AB'[order] }));
      pick.setAttribute('aria-pressed', order >= 0);
      pick.addEventListener('click', () => {
        picked = order >= 0 ? picked.filter((id) => id !== s.id) : [...picked, s.id].slice(-2);
        renderList();
      });
      const remove = el('button', { className: 'remove', textContent: '削除' });
      remove.setAttribute('aria-label', `${nameOf(s)}を削除`);
      remove.addEventListener('click', async () => {
        if (!confirm(`「${nameOf(s)}」を削除しますか?元に戻せません。`)) return;
        try {
          await removeServe(s.id);
          picked = picked.filter((id) => id !== s.id);
          await refresh();
        } catch (e) { console.warn(e); $('servesHint').textContent = '削除できませんでした。'; }
      });
      return el('li', {}, pick, remove);
    }));
  }

  async function refresh() {
    list = await listServes();
    renderList();
  }

  async function openList() {
    host.suspend();
    $('serves').hidden = false;
    try { await refresh(); } catch (e) {
      console.warn(e);
      $('servesHint').textContent = '保存したサーブを読み込めませんでした。';
    }
  }
  $('openServes').addEventListener('click', openList);
  $('introServes').addEventListener('click', openList);
  $('servesClose').addEventListener('click', () => { $('serves').hidden = true; host.resume(); });

  // ---- 比較 ----
  let job = null;    // 解析の中断用
  let player = null; // { sides: [{ reader, pose, torso }], shift, time, playing }
  let mode = 'side';

  function drawSkeleton(ctx, points, color, scale, map = (x, y) => [x, y]) {
    if (!points) return;
    const at = (i) => map(points[i * 3], points[i * 3 + 1]).map((v) => v * scale);
    const seen = (i) => points[i * 3 + 2] >= 0.5;
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    for (const [a, b] of BONES) {
      if (!seen(a) || !seen(b)) continue;
      ctx.beginPath(); ctx.moveTo(...at(a)); ctx.lineTo(...at(b)); ctx.stroke();
    }
    if (seen(0)) { ctx.beginPath(); ctx.arc(...at(0), 5, 0, 7); ctx.fill(); }
  }

  async function drawComparison() {
    const p = player;
    if (!p) return;
    if (p.drawing) { p.dirty = true; return; }
    p.drawing = true;
    try {
      do {
        p.dirty = false;
        const [a, b] = p.sides;
        const at = [a.reader.indexAt(p.time), b.reader.indexAt(p.time + p.shift)];
        const [imageA, imageB] = await Promise.all([a.reader.frame(at[0]), mode === 'side' ? b.reader.frame(at[1]) : null]);
        if (player !== p) return;
        const view = $('comparisonView');
        const ctx = view.getContext('2d');
        const [pa, pb] = [a.pose.points[at[0]], b.pose.points[at[1]]];
        if (mode === 'side') {
          const height = Math.max(a.reader.height, b.reader.height);
          [view.width, view.height] = [a.reader.width + b.reader.width, height];
          if (imageA) ctx.drawImage(imageA, 0, 0, a.reader.width, a.reader.height);
          drawSkeleton(ctx, pa, COLORS[0], a.reader.scale);
          ctx.translate(a.reader.width, 0);
          if (imageB) ctx.drawImage(imageB, 0, 0, b.reader.width, b.reader.height);
          drawSkeleton(ctx, pb, COLORS[1], b.reader.scale);
        } else {
          [view.width, view.height] = [a.reader.width, a.reader.height];
          ctx.globalAlpha = 0.5;
          if (imageA) ctx.drawImage(imageA, 0, 0, view.width, view.height);
          ctx.globalAlpha = 1;
          drawSkeleton(ctx, pa, COLORS[0], a.reader.scale);
          if (pa && pb) {
            // Bの体格と腰の位置をAにそろえて重ねる
            const [fa, fb] = [bodyFrame(pa), bodyFrame(pb)];
            const ratio = a.torso / b.torso;
            drawSkeleton(ctx, pb, COLORS[1], a.reader.scale, (x, y) => [fa.x + (x - fb.x) * ratio, fa.y + (y - fb.y) * ratio]);
          }
        }
      } while (p.dirty);
    } catch (e) { console.warn(e); } finally { p.drawing = false; }
  }

  function seekComparison(time) {
    player.time = time;
    $('comparisonSeek').value = time;
    $('comparisonTime').value = `${time > 0 ? '+' : ''}${(time / 1000).toFixed(2)}秒`;
    drawComparison();
  }

  function setPlaying(on) {
    if (!player) return;
    player.playing = on;
    $('comparisonPlay').textContent = on ? '停止' : '再生';
    if (!on) return;
    const p = player;
    let last = performance.now();
    const step = (now) => {
      if (player !== p || !p.playing) return;
      const next = p.time + (now - last) * 0.25; // 4分の1の速さ
      last = now;
      seekComparison(next > AFTER ? -BEFORE : next);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function renderResult(result) {
    $('score').textContent = `${Math.round(result.score)}%`;
    $('phases').replaceChildren(...result.phases.map((p) => {
      const has = p.score !== null;
      const row = el('button', { className: 'phase' },
        el('span', { textContent: p.name }),
        el('meter', { min: 0, max: 100, value: has ? p.score : 0 }),
        el('b', { textContent: has ? `${Math.round(p.score)}%` : '—' }));
      if (!has) row.append(el('small', { textContent: '姿勢を読み取れませんでした' }));
      else if (p.score < 90) row.append(el('small', { textContent: `一番の違い: ${p.part}` }));
      row.addEventListener('click', () => { setPlaying(false); seekComparison((p.from + p.to) / 2); });
      return el('li', {}, row);
    }));
    $('tempo').textContent = result.tossA && result.tossB
      ? `トスの手が上がり始めてから打つまで: A ${seconds(result.tossA)} / B ${seconds(result.tossB)}`
      : 'トスから打つまでの時間は読み取れませんでした。';
  }

  function closeComparison() {
    job?.abort();
    job = null;
    player?.sides.forEach((s) => s.reader.close());
    player = null;
    $('comparison').hidden = true;
  }

  function failComparison(message) {
    $('progress').hidden = true;
    $('comparisonError').textContent = message;
    $('comparisonError').hidden = false;
  }

  $('compare').addEventListener('click', async () => {
    const pair = picked.map((id) => list.find((s) => s.id === id));
    const mine = job = new AbortController();
    $('legend').replaceChildren(
      el('b', { className: 'a', textContent: `A ${nameOf(pair[0])}` }), ' と ',
      el('b', { className: 'b', textContent: `B ${nameOf(pair[1])}` }));
    $('comparisonBody').hidden = $('comparisonError').hidden = true;
    $('progress').hidden = false;
    $('progressBar').value = 0;
    $('progressText').textContent = '準備しています。初回は約20MBを読み込みます。';
    $('comparison').hidden = false;
    $('comparison').scrollTop = 0;
    if (pair[0].hand !== pair[1].hand) {
      failComparison('ラケットを持つ手が違うサーブどうしは比べられません。');
      return;
    }
    try {
      const sides = [];
      for (const [i, s] of pair.entries()) {
        const clip = await loadClip(s.id);
        let pose = await loadPose(s.id);
        if (!pose) {
          pose = await analyze(clip, (done) => {
            $('progressText').textContent = `${'AB'[i]}の動きを読み取っています`;
            $('progressBar').value = (i + done) / 2;
          }, mine.signal);
          await savePose(s.id, pose);
        }
        mine.signal.throwIfAborted();
        sides.push({ clip, pose });
      }
      const poor = sides.findIndex(({ pose }) => coverage(pose) < 0.7);
      const result = poor < 0 && compareServes(...sides.map(({ pose }, i) => ({ pose, hand: pair[i].hand })));
      if (!result) {
        failComparison(`${poor < 0 ? '打球付近の' : `${'AB'[poor]}の`}体の動きを十分に読み取れませんでした。明るい場所で、全身が映るように撮り直してください。`);
        return;
      }
      player = {
        sides: sides.map(({ clip, pose }) => ({ reader: new ClipReader(clip, EDGE), pose, torso: torsoLength(pose) })),
        shift: result.shift, time: 0, playing: false,
      };
      renderResult(result);
      chips($('viewMode'), [['side', '並べる'], ['overlay', '骨格を重ねる']], () => mode, (v) => { mode = v; drawComparison(); });
      setPlaying(false);
      $('progress').hidden = true;
      $('comparisonBody').hidden = false;
      seekComparison(0);
    } catch (e) {
      if (mine.signal.aborted) return;
      console.warn(e);
      failComparison('比較できませんでした。通信できる場所で、もう一度お試しください。');
    }
  });
  $('comparisonSeek').addEventListener('input', (e) => { setPlaying(false); seekComparison(Number(e.target.value)); });
  $('comparisonPlay').addEventListener('click', () => setPlaying(!player.playing));
  $('comparisonClose').addEventListener('click', closeComparison);
}
