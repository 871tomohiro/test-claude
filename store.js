// サーブの保存先(IndexedDB)。一覧が重くならないよう、映像と姿勢は情報と分けて置く。

const STORES = ['info', 'clips', 'poses'];
let opening = null;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('okure-mirror', 1);
    request.onupgradeneeded = () => STORES.forEach((name) => request.result.createObjectStore(name));
    request.onsuccess = () => {
      // iOSでは裏に回ったときに接続が切れることがあるので、次回つなぎ直す
      request.result.onclose = () => { opening = null; };
      resolve(request.result);
    };
    request.onerror = () => { opening = null; reject(request.error); };
  });
  return opening;
}

async function run(stores, mode, work) {
  const tx = (await open()).transaction(stores, mode);
  const request = work(tx);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

export async function addServe(info, clip) {
  await run(['info', 'clips'], 'readwrite', (tx) => {
    tx.objectStore('info').put(info, info.id);
    tx.objectStore('clips').put(clip, info.id);
  });
  navigator.storage?.persist?.().catch(() => {}); // 容量不足のときに消されにくくする
}

export async function listServes() {
  const list = await run(['info'], 'readonly', (tx) => tx.objectStore('info').getAll());
  return list.sort((a, b) => b.createdAt - a.createdAt);
}

export const loadClip = (id) => run(['clips'], 'readonly', (tx) => tx.objectStore('clips').get(id));
export const loadPose = (id) => run(['poses'], 'readonly', (tx) => tx.objectStore('poses').get(id));
export const savePose = (id, pose) => run(['poses'], 'readwrite', (tx) => { tx.objectStore('poses').put(pose, id); });
export const removeServe = (id) => run(STORES, 'readwrite', (tx) => { STORES.forEach((s) => tx.objectStore(s).delete(id)); });
