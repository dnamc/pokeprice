import { buildMatcher } from './match.js';

// Data: TCGplayer catalog + prices mirrored daily by tcgcsv.com (category 3 = Pokémon).
// Usage rules: custom User-Agent (rules.json), ≤1 pull per 24h, ~100ms between requests.
const ORIGIN = 'https://tcgcsv.com';
const BASE = `${ORIGIN}/tcgplayer/3`;
const DAY = 24 * 60 * 60 * 1000;
const GAP_MS = 120;
const INDEX_VERSION = 2; // bump when row shape changes: [id, name, number, rarity, hp]

let matcher = null;   // { search, isConfident }
let groups = null;    // { [groupId]: { name, abbr, mod } }
let stamp = null;     // tcgcsv last-updated value of the loaded index
let syncing = null;   // in-flight sync promise

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(path, as = 'json') {
  const res = await fetch(`${ORIGIN}${path}`);
  if (!res.ok) throw new Error(`${res.status} ${path}`);
  return as === 'json' ? (await res.json()).results : (await res.text()).trim();
}

// ---------- Product index ----------

async function loadIndex() {
  const { index } = await chrome.storage.local.get('index');
  if (!index?.complete || index.v !== INDEX_VERSION) return false;
  const rows = [];
  for (const [gid, list] of Object.entries(index.rows)) {
    for (const [id, name, num, rarity, hp] of list) rows.push([id, name, +gid, num, rarity, hp]);
  }
  groups = index.groups;
  stamp = index.updated;
  matcher = buildMatcher(rows, groups);
  return true;
}

function sync(force = false) {
  syncing ??= doSync(force).finally(() => { syncing = null; });
  return syncing;
}

async function doSync(force) {
  const { index: prev } = await chrome.storage.local.get('index');
  const current = prev?.complete && prev.v === INDEX_VERSION;
  if (!force && current && Date.now() - prev.checkedAt < DAY) return;

  const updated = await get('/last-updated.txt', 'text');
  if (!force && current && prev.updated === updated) {
    await chrome.storage.local.set({ index: { ...prev, checkedAt: Date.now() } });
    return;
  }

  // Reuse groups whose modifiedOn is unchanged, from the last index or an interrupted run.
  const { partial } = await chrome.storage.local.get('partial');
  const sources = [partial?.updated === updated && partial, prev].filter(src => src?.v === INDEX_VERSION);
  const list = await get('/tcgplayer/3/groups');
  const index = { v: INDEX_VERSION, updated, complete: false, checkedAt: 0, groups: {}, rows: {} };
  let done = 0;
  for (const g of list) {
    const mod = g.modifiedOn;
    index.groups[g.groupId] = { name: g.name, abbr: g.abbreviation, mod };
    const reuse = sources.find(src => src.groups[g.groupId]?.mod === mod && src.rows[g.groupId]);
    if (reuse) {
      index.rows[g.groupId] = reuse.rows[g.groupId];
    } else {
      await sleep(GAP_MS);
      const products = await get(`/tcgplayer/3/${g.groupId}/products`);
      index.rows[g.groupId] = products.map(p => {
        const ext = Object.fromEntries((p.extendedData || []).map(e => [e.name, e.value]));
        return [p.productId, p.name, ext.Number || null, ext.Rarity || null, parseInt(ext.HP) || null];
      });
    }
    done++;
    await chrome.storage.session.set({ progress: Math.round((done / list.length) * 100) });
    // Checkpoint so a restarted service worker resumes instead of starting over.
    if (done % 25 === 0) await chrome.storage.local.set({ partial: index });
  }
  index.complete = true;
  index.checkedAt = Date.now();
  await chrome.storage.local.set({ index });
  await chrome.storage.local.remove('partial');
  await chrome.storage.session.remove('progress');
  matcher = null;
  await loadIndex();
}

async function ensureMatcher() {
  if (matcher || await loadIndex()) {
    sync().catch(console.warn); // daily refresh, no-op when fresh
    return true;
  }
  sync().catch(console.warn);
  return false;
}

// ---------- Prices ----------

// { [productId]: [{ type, market, low, mid, high }] }, cached per group per tcgcsv update.
async function groupPrices(groupId) {
  const key = `prices:${groupId}`;
  const { [key]: cached } = await chrome.storage.local.get(key);
  if (cached?.updated === stamp) return cached.map;
  const map = {};
  for (const p of await get(`/tcgplayer/3/${groupId}/prices`)) {
    (map[p.productId] ??= []).push({
      type: p.subTypeName, market: p.marketPrice, low: p.lowPrice, mid: p.midPrice, high: p.highPrice,
    });
  }
  await chrome.storage.local.set({ [key]: { updated: stamp, map } });
  return map;
}

// ---------- Lookup ----------

// quick: match only, no price fetch, so the page can show what was found right away.
async function lookup(texts, auto, quick) {
  if (!await ensureMatcher()) {
    const { progress = 0 } = await chrome.storage.session.get('progress');
    return { status: 'building', progress };
  }
  let best = [];
  for (const t of texts.filter(Boolean)) {
    const r = matcher.search(t.slice(0, 300));
    if (r.length && (!best.length || r[0].score > best[0].score)) best = r;
  }
  if (!best.length || (auto && !matcher.isConfident(best[0]))) return { status: 'none' };
  return withPrices(best.filter(r => r.score >= best[0].score * (auto ? 0.6 : 0.3)), quick);
}

// USD -> CAD (ECB rate via frankfurter.dev). Refreshed twice a day; the last good rate is kept offline.
async function cadRate() {
  const { fx } = await chrome.storage.local.get('fx');
  if (fx && Date.now() - fx.at < 12 * 3600e3) return fx;
  try {
    const j = await (await fetch('https://api.frankfurter.dev/v1/latest?base=USD&symbols=CAD')).json();
    if (j.rates?.CAD > 0) {
      const next = { rate: j.rates.CAD, date: j.date, at: Date.now() };
      await chrome.storage.local.set({ fx: next });
      return next;
    }
  } catch {}
  return fx || null;
}

async function withPrices(best, quick) {
  const priceMaps = {};
  for (const gid of quick ? [] : new Set(best.map(r => r.groupId))) {
    priceMaps[gid] = await groupPrices(gid).catch(() => ({}));
  }
  return {
    status: 'ok',
    pending: !!quick,
    updated: stamp,
    fx: quick ? null : await cadRate(),
    results: best.map(r => ({
      id: r.id,
      name: r.name,
      set: groups[r.groupId]?.name || '',
      number: r.number,
      rarity: r.rarity,
      prices: priceMaps[r.groupId]?.[r.id] || [],
      url: `https://www.tcgplayer.com/product/${r.id}`,
      img: `https://tcgplayer-cdn.tcgplayer.com/product/${r.id}_200w.jpg`,
    })),
  };
}

// ---------- Image OCR ----------

let offscreenP = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  offscreenP ??= chrome.offscreen.createDocument({
    url: 'offscreen.html', reasons: ['WORKERS'], justification: 'Run OCR on captured images',
  }).finally(() => { offscreenP = null; });
  await offscreenP;
}

const runOcr = async job => {
  await ensureOffscreen();
  const text = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ocr', ...job });
  if (text?.error) throw new Error(text.error);
  return text;
};

// rect: CSS px in the tab's viewport; vw: viewport width (maps CSS px to screenshot px).
// imageUrl: the original image file; read at full resolution, screenshot only as fallback.
async function scanRect(tab, rect, vw, imageUrl, context = '') {
  const shot = () => chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  const dataUrl = imageUrl ? null : await shot();
  await sendToTab(tab.id, { type: 'render', res: { status: 'loading', label: 'Reading image…' } });
  let res;
  try {
    if (!await ensureMatcher()) {
      const { progress = 0 } = await chrome.storage.session.get('progress');
      res = { status: 'building', progress };
    } else {
      let text;
      if (imageUrl) {
        text = await runOcr({ imageUrl }).catch(() => null); // hotlink-protected, blob:, etc.
      }
      if (!text) {
        await sendToTab(tab.id, { type: 'render', res: null }); // hide the card from the screenshot
        const fallback = dataUrl || await shot();
        await sendToTab(tab.id, { type: 'render', res: { status: 'loading', label: 'Reading image…' } });
        text = await runOcr({ dataUrl: fallback, rect, vw });
      }
      const { results, read } = matcher.resolveOcr(text, 6, context.slice(0, 300));
      res = results.length ? await withPrices(results) : { status: 'none', query: read ? `read “${read}”` : 'no text found' };
    }
  } catch (e) {
    res = { status: 'error', error: String(e.message || e) };
  }
  await sendToTab(tab.id, { type: 'render', res });
}

async function status() {
  const { index } = await chrome.storage.local.get('index');
  const { progress } = await chrome.storage.session.get('progress');
  const { auto = true } = await chrome.storage.sync.get('auto');
  const count = index?.complete && index.v === INDEX_VERSION ? Object.values(index.rows).reduce((n, l) => n + l.length, 0) : 0;
  return { count, updated: index?.updated || null, progress: progress ?? null, auto };
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const handlers = {
    lookup: () => lookup(msg.texts, msg.auto, msg.quick),
    'scan-rect': () => scanRect(sender.tab, msg.rect, msg.vw, msg.src, msg.context),
    'start-scan': async () => {
      const tab = await activeTab();
      try {
        await sendToTab(tab.id, { type: 'start-scan' });
        return { ok: true };
      } catch {
        if (tab?.url?.startsWith('file:') && !await chrome.extension.isAllowedFileSchemeAccess()) {
          return { error: 'Local file · enable “Allow access to file URLs” for PokéPrice in chrome://extensions' };
        }
        return { error: 'Chrome blocks extensions on this page' };
      }
    },
    status,
    refresh: () => { sync(true).catch(console.warn); return status(); },
  };
  const h = handlers[msg.type];
  if (!h) return false;
  h().then(reply, e => reply({ status: 'error', error: String(e.message || e) }));
  return true;
});

// ---------- Triggers ----------

async function sendToTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    // Tab was open before install: inject the content script, then retry.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return chrome.tabs.sendMessage(tabId, msg);
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: 'price-check', title: 'Price check “%s”', contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'price-image', title: 'Price check image', contexts: ['image'] });
  chrome.contextMenus.create({ id: 'scan-area', title: 'Scan area for price', contexts: ['page'] });
  chrome.alarms.create('sync', { periodInMinutes: 6 * 60 });
  sync().catch(console.warn);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (tab?.id == null) return;
  try {
    if (info.menuItemId === 'price-check') await sendToTab(tab.id, { type: 'show', query: info.selectionText });
    if (info.menuItemId === 'scan-area') await sendToTab(tab.id, { type: 'start-scan' });
    if (info.menuItemId === 'price-image') {
      const target = await sendToTab(tab.id, { type: 'image-rect' });
      if (target?.rect) await scanRect(tab, target.rect, target.vw, /^(https?|data):/.test(target.src || '') ? target.src : null, target.context);
    }
  } catch (e) {
    console.warn(e);
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (tab?.id == null) return;
  const type = { 'price-check': 'show-selection', 'scan-area': 'start-scan' }[command];
  if (type) sendToTab(tab.id, { type }).catch(console.warn);
});

chrome.alarms.onAlarm.addListener(a => { if (a.name === 'sync') sync().catch(console.warn); });
