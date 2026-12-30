// Service Worker v101: Lưu cache offline cho app (Network-First) + sửa lỗi treo thông báo thứ 2
const APP_CACHE = 'hanyu-app-v101';
const APP_SHELL = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(APP_CACHE);
      await cache.addAll(APP_SHELL);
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

async function notiShow(data, repeat = 0) {
  const again = repeat > 0;
  const w = data.words[data.deck[data.pos]];
  const progress = `${data.pos + 1}/${data.words.length}`;
  await self.registration.showNotification([w.zh, w.py].filter(Boolean).join('  '), {
    body: `${progress} · ${w.vi}${again ? ` · lần ${data.count}/${repeat}` : ''}`,
    tag: NOTI_TAG,
    icon: w.icon,
    image: w.image,
    silent: true,
    renotify: false,
    requireInteraction: true,
    actions: [{ action: 'prev', title: '⏮ Trước' }, { action: 'next', title: 'Từ tiếp ⏭' }]
  });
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
  await notiDb('readwrite', st => st.put(data, 'data'));
  await notiShow(data);
  (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .forEach(c => c.postMessage({ type: 'noti-word', ...notiState(data) }));
}

function notiState(data) {
  return { index: data.deck[data.pos], pos: data.pos, deck: data.deck, shuffle: data.shuffle };
}

// Bộ bài mới bắt đầu từ từ số "start"
function notiDeck(n, shuffle, start) {
  if (!shuffle) return { pos: start, deck: [...Array(n).keys()] };
  return { pos: 0, deck: [start, ...notiShuffle(n).filter(i => i !== start)] };
}

async function notiStart(words, shuffle, start, lesson) {
  const data = { words, shuffle, lesson, at: Date.now(), count: 1, ...notiDeck(words.length, shuffle, start || 0) };
  await notiDb('readwrite', st => st.put(data, 'data'));
  await notiShow(data);
  return notiState(data);
}

// Đổi thứ tự (nếu khác) nhưng giữ nguyên từ đang học, trả về danh sách cho thẻ phát nhạc
async function notiOrder(shuffle) {
  if (!(await self.registration.getNotifications({ tag: NOTI_TAG })).length) return { gone: true };
  const data = await notiDb('readonly', st => st.get('data'));
  if (!data) return { gone: true };
  if (data.shuffle !== shuffle) {
    Object.assign(data, notiDeck(data.words.length, shuffle, data.deck[data.pos]), { shuffle });
    await notiDb('readwrite', st => st.put(data, 'data'));
    await notiShow(data);
  }
  const words = data.words.map(({ zh, py, vi }) => ({ zh, py, vi }));
  return { ...notiState(data), words, lesson: data.lesson };
}

// Trang gọi định kỳ: đổi từ nếu đã đủ thời gian kể từ lần đổi trước (kể cả đổi bằng tay)
async function notiTick(every, repeat, action) {
  if (!(await self.registration.getNotifications({ tag: NOTI_TAG })).length) return { gone: true };
  let data = await notiDb('readonly', st => st.get('data'));
  if (!data) return { gone: true };
  if (action || (every > 0 && Date.now() - data.at >= every - 500)) {
    if (!action && (data.count || 1) < repeat) {
      data.count = (data.count || 1) + 1;
      data.at = Date.now();
      await notiDb('readwrite', st => st.put(data, 'data'));
      await notiShow(data, repeat);
    } else {
      await notiStep(action || 'next');
    }
    data = await notiDb('readonly', st => st.get('data'));
  }
  return { word: data.words[data.deck[data.pos]], ...notiState(data) };
}

self.addEventListener('message', event => {
  const msg = event.data || {};
  if (msg.type === 'noti-tick') {
    const port = event.ports[0];
    const done = notiQueue.then(() => notiTick(msg.every, msg.repeat, msg.action));
    notiQueue = done.catch(() => {});
    event.waitUntil(done.then(
      r => port && port.postMessage(r),
      e => port && port.postMessage({ error: String(e && e.message || e) })
    ));
    return;
  }
  if (msg.type !== 'noti-start' && msg.type !== 'noti-order') return;
  const port = event.ports[0];
  const job = msg.type === 'noti-order'
    ? () => notiOrder(msg.shuffle)
    : () => notiStart(msg.words, msg.shuffle, msg.start, msg.lesson).then(state => ({ ok: true, ...state }));
  const done = notiQueue.then(job);
  notiQueue = done.catch(() => {});
  event.waitUntil(done.then(r => port.postMessage(r), e => port.postMessage({ ok: false, gone: true, error: String(e && e.message || e) })));
});

// Bấm liên tiếp thì xử lý lần lượt
let notiQueue = Promise.resolve();

self.addEventListener('notificationclick', event => {
  if (event.action === 'next' || event.action === 'prev') {
    notiQueue = notiQueue.then(() => notiStep(event.action)).catch(() => {});
    event.waitUntil(notiQueue);
    return;
  }
  if (event.notification.tag !== NOTI_TAG) event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    if (list.length) return list[0].focus();
    return self.clients.openWindow('./');
  }));
});