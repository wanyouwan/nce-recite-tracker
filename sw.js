const CACHE = 'recite-v21';
const BASE = self.registration.scope;
const PAGE = 'index.html';
const ASSETS = [PAGE, 'manifest.json', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
const key = name => new URL(name, BASE).href;
const own = k => k.startsWith('recite-');
const version = k => { const m = /^recite-v(\d+)$/.exec(k); return m ? Number(m[1]) : -1; };

// Store a clean response: never a redirected one, which browsers refuse for navigations.
async function clean(name, res, fromNetwork) {
  if (!res || res.status !== 200 || res.redirected) throw new Error('Invalid response: ' + name);
  if (fromNetwork && res.type !== 'basic' && res.type !== 'default') throw new Error('Unexpected response: ' + name);
  const type = res.headers.get('content-type') || '';
  const body = await res.arrayBuffer();
  const bytes = new Uint8Array(body);
  let valid = bytes.length > 0;
  if (valid && name === PAGE) {
    const text = new TextDecoder().decode(body);
    valid = /text\/html/i.test(type) && /<title>\s*记忆轨迹\s*<\/title>/.test(text) && /<\/html>\s*$/i.test(text);
  } else if (valid && name === 'manifest.json') {
    valid = /json/i.test(type);
    if (valid) {
      const m = JSON.parse(new TextDecoder().decode(body));
      valid = !!m && m.name === '记忆轨迹';
    }
  } else if (valid) {
    valid = /^image\/png/i.test(type) && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71;
  }
  if (!valid) throw new Error('Invalid content: ' + name);
  return new Response(body, { status: 200, headers: { 'Content-Type': type } });
}

async function download(name, ms = 10000) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer;
  try {
    const task = (async () => {
      const opts = { cache: 'no-store', credentials: 'same-origin' };
      if (ctrl) opts.signal = ctrl.signal;
      return clean(name, await fetch(key(name), opts), true);
    })();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Timeout: ' + name));
        if (ctrl) ctrl.abort();
      }, ms);
    });
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function getFrom(cacheName, name) {
  try {
    if (!(await caches.keys()).includes(cacheName)) return undefined;
    const c = await caches.open(cacheName);
    let r = await c.match(key(name));
    // v15 stored the directory URL separately as well.
    if (!r && name === PAGE) r = await c.match(BASE);
    if (!r) return undefined;
    return await clean(name, r, false);
  } catch (_) {
    return undefined;
  }
}

async function cached(name) {
  const hit = await getFrom(CACHE, name);
  if (hit) return hit;
  try {
    const older = (await caches.keys())
      .filter(k => own(k) && k !== CACHE && version(k) < version(CACHE))
      .sort((a, b) => version(b) - version(a));
    for (const k of older) {
      const r = await getFrom(k, name);
      if (r) return r;
    }
  } catch (_) {}
  return undefined;
}

async function hasNewer() {
  try {
    return (await caches.keys()).some(k => own(k) && version(k) > version(CACHE));
  } catch (_) {
    return false;
  }
}

async function store(name, res) {
  if (await hasNewer()) return;
  const c = await caches.open(CACHE);
  await c.put(key(name), res.clone());
}

async function notify() {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      if (c.url.startsWith(BASE)) c.postMessage({ type: 'recite-updated' });
    }
  } catch (_) {}
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    // Fetch and validate everything before writing or replacing any existing cache.
    const downloads = await Promise.all(ASSETS.map(name => download(name, 20000)));
    try {
      const c = await caches.open(CACHE);
      await Promise.all(ASSETS.map((name, i) => c.put(key(name), downloads[i])));
    } catch (err) {
      try { await caches.delete(CACHE); } catch (_) {}
      throw err;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    try {
      let complete = true;
      const c = await caches.open(CACHE);
      for (const name of ASSETS) {
        if (await getFrom(CACHE, name)) continue;
        const old = await cached(name);
        if (old) {
          try { await c.put(key(name), old); } catch (_) { complete = false; }
        }
      }
      if (complete && await getFrom(CACHE, PAGE)) {
        const oldKeys = (await caches.keys()).filter(k => own(k) && k !== CACHE && version(k) <= version(CACHE));
        await Promise.all(oldKeys.map(k => caches.delete(k)));
      }
    } catch (_) {}
    await self.clients.claim();
  })());
});

let syncing = null;
let lastRefresh = 0;

async function runSync() {
  if (await hasNewer()) return;
  const refresh = Date.now() - lastRefresh > 3000;
  let refreshed = false;
  await Promise.all(ASSETS.map(async name => {
    try {
      const current = await getFrom(CACHE, name);
      if (current && !(name === PAGE && refresh)) return;
      let res;
      try {
        res = await download(name);
      } catch (_) {
        // Offline: restore a missing file from an older copy of this app, if one remains.
        if (!current) {
          const old = await cached(name);
          if (old) await store(name, old);
        }
        return;
      }
      if (name === PAGE) refreshed = true;
      if (current && name === PAGE) {
        const before = await current.text();
        const after = await res.clone().text();
        if (before === after) return;
      }
      await store(name, res);
      if (name === PAGE && current) await notify();
    } catch (_) {}
  }));
  if (refreshed) lastRefresh = Date.now();
}

function sync() {
  if (!syncing) {
    syncing = runSync().catch(() => {}).finally(() => { syncing = null; });
  }
  return syncing;
}

self.addEventListener('message', e => {
  if (e.data && e.data.type === 'recite-sync') e.waitUntil(sync());
});

function assetFor(req) {
  const u = new URL(req.url);
  const base = new URL(BASE);
  if (u.origin !== base.origin) return null;
  if (u.pathname === base.pathname) return PAGE;
  for (const name of ASSETS) {
    if (u.pathname === base.pathname + name) return name;
  }
  return null;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const name = assetFor(req);
  if (!name) return;

  let finish;
  e.waitUntil(new Promise(resolve => { finish = resolve; }));
  const work = (async () => {
    const hit = await cached(name);
    if (hit) {
      sync().finally(finish);
      return hit;
    }
    try {
      const res = await download(name, 8000);
      try { await store(name, res); } catch (_) {}
      sync().finally(finish);
      return res;
    } catch (_) {
      const again = await cached(name);
      finish();
      if (again) return again;
      return new Response('暂时无法打开记忆轨迹，请联网后再试。', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }
  })();
  work.catch(() => finish());
  e.respondWith(work);
});
