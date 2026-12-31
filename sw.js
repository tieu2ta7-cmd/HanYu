// Service Worker v109: Lưu cache offline cho app (Network-First) + dọn thông báo cũ
const APP_CACHE = 'hanyu-app-v109';
const APP_SHELL = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(APP_CACHE);
      // lưu từng file: thiếu một icon không làm hỏng cả bộ offline
      await Promise.allSettled(APP_SHELL.map(f => cache.add(new Request(f, { cache: 'reload' }))));
    } catch (e) {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== APP_CACHE && k !== 'hanyu-glyphs' && k !== 'hanyu-config').map(k => caches.delete(k)));
    await self.clients.claim();
    try {
      const old = await self.registration.getNotifications({ tag: 'hanyu-lock-vocab' });
      old.forEach(n => n.close());
    } catch (e) {}
    try { indexedDB.deleteDatabase('hanyu-lock-vocab'); } catch (e) {}
  })());
});

// Đổi tên trong manifest theo tên người dùng đặt trong Cài đặt
async function withAppName(res) {
  try {
    const saved = await (await caches.open('hanyu-config')).match('./app-name');
    const name = saved ? (await saved.text()).trim() : '';
    if (!name || !res.ok) return res;
    const manifest = await res.clone().json();
    manifest.name = name;
    manifest.short_name = name;
    return new Response(JSON.stringify(manifest), { headers: { 'Content-Type': 'application/manifest+json; charset=utf-8' } });
  } catch (e) {
    return res;
  }
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const respond = async () => {
    try {
      const net = await fetch(req);
      if (net && net.ok) {
        const cache = await caches.open(APP_CACHE);
        cache.put(req, net.clone()).catch(() => {});
      }
      return net;
    } catch (e) {
      const cached = await caches.match(req);
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const idx = await caches.match('./index.html');
        if (idx) return idx;
      }
      throw e;
    }
  };
  event.respondWith(url.pathname.endsWith('/manifest.json') ? respond().then(withAppName) : respond());
});

// --- Học từ bằng thông báo (không phát âm thanh). Chạy trong SW nên bấm nút được cả khi trang bị đóng băng ---
const NOTI_TAG = 'hanyu-noti';

function notiDb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('hanyu-noti', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

function notiShuffle(n) {
  const a = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Các thông báo từ vựng đang hiện (mỗi lần đổi từ là một thông báo mới, tag riêng)
async function notiList() {
  return (await self.registration.getNotifications()).filter(n => n.tag.startsWith(NOTI_TAG));
}

async function notiBroadcast(msg) {
  (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).forEach(c => c.postMessage(msg));
}

// Đăng thông báo MỚI rồi mới đóng cái cũ: có máy không vẽ lại khi ghi đè lên thông báo đang hiện
async function notiShow(data, repeat = 0) {
  const w = data.words[data.deck[data.pos]];
  const progress = `${data.pos + 1}/${data.words.length}`;
  let tag, list = [];
  data.seen = false;
  // Máy nuốt mất thông báo thì gửi lại thêm một lần
  for (let round = 0; round < 2 && !data.seen; round++) {
    tag = `${NOTI_TAG}-${Date.now()}`;
    await self.registration.showNotification([w.zh, w.py].filter(Boolean).join('  '), {
      body: `${progress} · ${w.vi}${repeat ? ` · lần ${data.count}/${repeat}` : ''}`,
      tag,
      icon: w.icon,
      image: w.image,
      silent: true,
      requireInteraction: true,
      actions: [{ action: 'prev', title: '⏮ Trước' }, { action: 'next', title: 'Từ tiếp ⏭' }]
    });
    // Chờ tối đa 1 giây cho máy nhận cái mới rồi mới đóng cái cũ, để không bị mất thông báo
    for (let i = 0; i < 5 && !data.seen; i++) {
      await new Promise(r => setTimeout(r, 200));
      list = await notiList();
      data.seen = list.some(n => n.tag === tag);
    }
  }
  data.sentAt = Date.now();
  // Máy vẫn chưa nhận thì chỉ giữ lại một cái cũ gần nhất, tránh chồng đống
  const old = list.filter(n => n.tag !== tag).sort((a, b) => a.tag.localeCompare(b.tag));
  if (!data.seen) old.pop();
  old.forEach(n => n.close());
}

async function notiStep(action) {
  const data = await notiDb('readonly', st => st.get('data'));
  if (!data) return;
  const n = data.words.length;
  if (action === 'prev') {
    if (data.pos > 0) data.pos--;
    else if (!data.shuffle) data.pos = n - 1;
  } else if (data.pos < n - 1) {
    data.pos++;
  } else {
    if (data.shuffle) {
      const last = data.deck[data.pos];
      data.deck = notiShuffle(n);
      if (n > 1 && data.deck[0] === last) data.deck.push(data.deck.shift());
    }
    data.pos = 0;
  }
  data.at = Date.now();
  data.count = 1;
  // Hiện được rồi mới lưu: gửi lỗi thì thẻ nhạc và thông báo vẫn cùng một từ
  await notiShow(data);
  await notiDb('readwrite', st => st.put(data, 'data'));
  await notiBroadcast({ type: 'noti-word', ...notiState(data) });
}

function notiState(data) {
  const { pos, deck, shuffle, sentAt, seen } = data;
  return { index: deck[pos], pos, deck, shuffle, total: data.words.length, sentAt, seen };
}

// Bộ bài mới bắt đầu từ từ số "start"
function notiDeck(n, shuffle, start) {
  if (!shuffle) return { pos: start, deck: [...Array(n).keys()] };
  return { pos: 0, deck: [start, ...notiShuffle(n).filter(i => i !== start)] };
}

async function notiStart(words, shuffle, start, lesson) {
  const data = { words, shuffle, lesson, at: Date.now(), count: 1, ...notiDeck(words.length, shuffle, start || 0) };
  await notiShow(data);
  await notiDb('readwrite', st => st.put(data, 'data'));
  return notiState(data);
}

async function notiStop() {
  await notiDb('readwrite', st => st.delete('data'));
  (await notiList()).forEach(n => n.close());
  return { ok: true };
}

// Đổi thứ tự (nếu khác) nhưng giữ nguyên từ đang học, trả về danh sách cho thẻ phát nhạc
async function notiOrder(shuffle) {
  if (!(await notiList()).length) return { gone: true };
  const data = await notiDb('readonly', st => st.get('data'));
  if (!data) return { gone: true };
  if (data.shuffle !== shuffle) {
    Object.assign(data, notiDeck(data.words.length, shuffle, data.deck[data.pos]), { shuffle });
    await notiShow(data);
    await notiDb('readwrite', st => st.put(data, 'data'));
  }
  const words = data.words.map(({ zh, py, vi }) => ({ zh, py, vi }));
  return { ...notiState(data), words, lesson: data.lesson };
}

// Trang gọi định kỳ: đổi từ nếu đã đủ thời gian kể từ lần đổi trước (kể cả đổi bằng tay)
async function notiTick(every, repeat, action) {
  if (!(await notiList()).length) return { gone: true };
  let data = await notiDb('readonly', st => st.get('data'));
  if (!data) return { gone: true };
  if (action || (every > 0 && Date.now() - data.at >= every - 500)) {
    if (!action && (data.count || 1) < repeat) {
      data.count = (data.count || 1) + 1;
      data.at = Date.now();
      await notiShow(data, repeat);
      await notiDb('readwrite', st => st.put(data, 'data'));
    } else {
      await notiStep(action || 'next');
    }
    data = await notiDb('readonly', st => st.get('data'));
  }
  return { word: data.words[data.deck[data.pos]], ...notiState(data) };
}

self.addEventListener('message', event => {
  const msg = event.data || {};
  const jobs = {
    'noti-tick': () => notiTick(msg.every, msg.repeat, msg.action),
    'noti-start': () => notiStart(msg.words, msg.shuffle, msg.start, msg.lesson).then(state => ({ ok: true, ...state })),
    'noti-order': () => notiOrder(msg.shuffle),
    'noti-stop': notiStop
  };
  if (!jobs[msg.type]) return;
  const port = event.ports[0];
  const done = notiQueue.then(jobs[msg.type]);
  notiQueue = done.catch(() => {});
  event.waitUntil(done.then(r => port.postMessage(r), e => port.postMessage(
    { ok: false, gone: msg.type !== 'noti-tick', error: String(e && e.message || e) })));
});

// Bấm liên tiếp thì xử lý lần lượt
let notiQueue = Promise.resolve();

self.addEventListener('notificationclick', event => {
  if (event.action === 'next' || event.action === 'prev') {
    notiQueue = notiQueue.then(() => notiStep(event.action))
      .catch(e => notiBroadcast({ type: 'noti-error', error: String(e && e.message || e) }));
    event.waitUntil(notiQueue);
    return;
  }
  if (!event.notification.tag.startsWith(NOTI_TAG)) event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    if (list.length) return list[0].focus();
    return self.clients.openWindow('./');
  }));
});
