// Service Worker v102: Luôn đổi tag thông báo để Android vẽ lại, đồng bộ chặt với phát nhạc
const APP_CACHE = 'hanyu-app-v103';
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
const NOTI_TAG_PREFIX = 'hanyu-noti';
const isNotiTag = t => t === NOTI_TAG_PREFIX || (typeof t === 'string' && t.startsWith(NOTI_TAG_PREFIX + '-'));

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

async function closeNotiByPrefix(keepTag = '') {
  try {
    const all = await self.registration.getNotifications();
    all.forEach(n => {
      if (n.tag !== keepTag && (isNotiTag(n.tag) || n.tag === 'hanyu-lock-vocab')) n.close();
    });
  } catch (e) {}
}

async function notiShow(data, repeat = 0) {
  const again = repeat > 0;
  const w = data.words[data.deck[data.pos]];
  const progress = `${data.pos + 1}/${data.words.length}`;
  // Mỗi lần cập nhật dùng một tag mới. Một số bản Android/Chrome giữ cache
  // nội dung khi tái sử dụng luân phiên 2 tag, khiến thông báo đứng ở từ cũ.
  // Sau khi hiện thẻ mới, closeNotiByPrefix() sẽ đóng các thẻ cũ.
  data.tagSeq = (Number(data.tagSeq) || 0) + 1;
  const nextTag = `${NOTI_TAG_PREFIX}-${Date.now()}-${data.tagSeq}`;
  data.tag = nextTag;
  const title = [w.zh, w.py].filter(Boolean).join('  ');
  const body = `${progress} · ${w.vi}${again ? ` · lần ${data.count}/${repeat}` : ''}`;
  const baseOpts = {
    body,
    tag: nextTag,
    icon: w.icon,
    silent: true,
    renotify: false,
    requireInteraction: true,
    actions: [{ action: 'prev', title: '⏮ Trước' }, { action: 'next', title: 'Từ tiếp ⏭' }]
  };
  try {
    await self.registration.showNotification(title, w.image ? { ...baseOpts, image: w.image } : baseOpts);
  } catch (e) {
    // Dự phòng nếu ảnh lớn bị trình duyệt từ chối trên máy yếu
    await self.registration.showNotification(title, baseOpts);
  }
  await notiDb('readwrite', st => st.put(data, 'data'));
  await closeNotiByPrefix(nextTag);
}

async function hasActiveNoti() {
  try {
    const all = await self.registration.getNotifications();
    return all.some(n => isNotiTag(n.tag));
  } catch (e) {
    return false;
  }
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
async function notiOrder(shuffle, force = false) {
  if (!force && !(await hasActiveNoti())) return { gone: true };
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
// Khi có action (bấm ⏭/⏮) hoặc đang liên kết phát nhạc (linked = true) thì KHÔNG ngắt đồng bộ dù Android trả rỗng getNotifications()
async function notiTick(every, repeat, action, linked = false) {
  if (!action && !linked && !(await hasActiveNoti())) return { gone: true };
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
  if (msg.type === 'noti-stop') {
    const port = event.ports[0];
    const done = notiQueue.then(() => closeNotiByPrefix(''));
    notiQueue = done.catch(() => {});
    event.waitUntil(done.then(() => port && port.postMessage({ ok: true }), () => port && port.postMessage({ ok: false })));
    return;
  }
  if (msg.type === 'noti-tick') {
    const port = event.ports[0];
    const done = notiQueue.then(() => notiTick(msg.every, msg.repeat, msg.action, !!msg.linked));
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
    ? () => notiOrder(msg.shuffle, !!msg.force)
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
  if (!isNotiTag(event.notification.tag)) event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    if (list.length) return list[0].focus();
    return self.clients.openWindow('./');
  }));
});