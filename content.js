(() => {
  if (window.__pokeprice) return;
  window.__pokeprice = true;

  const money = (v, cur) => `${cur}$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  // CAD first; USD (TCGplayer's own currency) underneath. Without a rate, USD alone.
  const primary = (v, fx) => (v == null ? '—' : fx ? money(v * fx.rate, 'CA') : money(v, 'US'));
  const secondary = (v, fx) => (v == null || !fx ? '' : money(v, 'US'));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const dismissed = new Set();
  let host = null;

  // Selling costs (set in the toolbar popup) for the "You keep" column; re-render when they change.
  let sell = { ...PPMargin.DEFAULTS }, shown = null;
  PPMargin.settings().then(s => { sell = s; if (shown) render(...shown); });
  chrome.storage.onChanged.addListener(ch => {
    if (!ch.sell) return;
    sell = { ...PPMargin.DEFAULTS, ...ch.sell.newValue };
    if (shown && host) render(...shown);
  });
  // Buying to flip: what the listing asks (read off the page, editable in the card) becomes the cost.
  let buy = null, buyUrl = null; // { v, usd }
  const buyCad = fx => (buy?.v > 0 ? (buy.usd ? buy.v * (fx?.rate || PPMargin.FALLBACK_RATE) : buy.v) : 0);
  const keepOpts = fx => (buy?.v > 0 ? { ...sell, n: 1, K: buyCad(fx), friend: false } : sell);
  const keepInner = (p, fx) => {
    const o = keepOpts(fx), k = PPMargin.keep(p, o, fx?.rate);
    return { cls: k.neg ? 'keep neg' : 'keep', title: k.title, html: `${k.text}<div class="sub">${k.margin}${o.n > 1 ? ' · per card' : ''}</div>` };
  };
  const keepCell = (p, fx) => {
    if (p == null) return '<td></td>';
    const k = keepInner(p, fx);
    return `<td class="${k.cls}" data-p="${p}" title="${esc(k.title)}">${k.html}</td>`;
  };

  // Price shown on a listing or product page, e.g. Facebook's "CA$110" under the title.
  function listingPrice() {
    const PRICE = /^(CA|C|US)?\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\d+(?:\.\d{2})?)$/i;
    const h1 = [...document.querySelectorAll('h1')].find(h => h.getClientRects().length);
    if (h1) {
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      walk.currentNode = h1;
      for (let i = 0, el; i < 80 && (el = walk.nextNode()); i++) {
        if (el.children.length > 2 || !el.getClientRects().length) continue;
        const m = el.textContent.trim().match(PRICE);
        if (m) return { v: parseFloat(m[2].replace(/,/g, '')), usd: /^us$/i.test(m[1] || '') };
      }
    }
    const meta = document.querySelector('meta[property="product:price:amount"], meta[property="og:price:amount"], [itemprop="price"]');
    const v = parseFloat(meta?.getAttribute('content') ?? meta?.textContent);
    if (!(v > 0)) return null;
    const cur = document.querySelector('meta[property="product:price:currency"], meta[property="og:price:currency"], [itemprop="priceCurrency"]');
    return { v, usd: /usd/i.test(cur?.getAttribute('content') ?? cur?.textContent ?? '') };
  }

  // ---------- Reading the page ----------

  // After in-page navigation og:title still describes the first page, and the tab title lags behind the URL.
  let spaNav = false, staleTitle = null;

  function pageTexts() {
    const meta = n => document.querySelector(`meta[property="${n}"], meta[name="${n}"]`)?.content;
    // Visible h1s only: single-page apps keep the previous page's headings hidden in the DOM.
    const h1s = [...document.querySelectorAll('h1')].filter(h => h.getClientRects().length).map(h => h.innerText).slice(0, 2);
    return [...new Set([spaNav ? null : meta('og:title'), ...h1s, document.title === staleTitle ? null : document.title].map(t => t?.trim()).filter(Boolean))];
  }

  // Words describing an image: its alt text plus the listing's title.
  const imageContext = el => [el?.alt, el?.getAttribute?.('aria-label'), ...pageTexts()]
    .filter(Boolean).join(' ').slice(0, 300);

  // Cheap gate before asking the background; the matcher's confidence check is the real filter.
  // Marketplace titles often skip "Pokémon" but carry a category ("Collectible Card Games").
  const looksPokemon = texts => {
    const s = `${texts.join(' ')} ${location.href}`;
    if (/yu-?gi-?oh|magic:? the gathering|\bmtg\b|lorcana|one piece|digimon|flesh and blood/i.test(s)) return false;
    return /pok[eé]mon|\btcg\b|card game|booster|elite trainer|\betb\b|premium collection|\btin\b|\bpsa\b|\bcgc\b|\bholo|\bex\b|vmax|vstar|\bgx\b|collection|bundle|blister/i.test(s);
  };

  async function lookup(texts, auto, quick) {
    return chrome.runtime.sendMessage({ type: 'lookup', texts, auto, quick });
  }

  // Pages fill in titles late (and SPAs change them after the URL), so retry a few times.
  let detectRun = 0;
  async function autoDetect() {
    const run = ++detectRun, url = location.href;
    if (dismissed.has(url)) return;
    const { auto = true } = await chrome.storage.sync.get('auto');
    if (!auto) return;
    let tried = '', mine = false; // mine: this run put the card up
    const stale = () => run !== detectRun || location.href !== url || dismissed.has(url) || (host && !mine);
    const drop = () => { if (mine && host) { host.remove(); host = null; } mine = false; };
    for (const wait of [0, 1200, 2500, 4000]) {
      if (wait) await new Promise(r => setTimeout(r, wait));
      if (stale()) return;
      const texts = pageTexts();
      const key = texts.join('|');
      if (key === tried || !looksPokemon(texts)) continue;
      tried = key;
      // Clearly a Pokémon page and the index is slow to answer (cold start): say so.
      const slow = /pok[eé]mon|\btcg\b/i.test(key) && setTimeout(() => {
        if (!stale() && !host) { render({ status: 'loading', label: 'Checking prices…' }); mine = true; }
      }, 400);
      const found = await lookup(texts, true, true);
      clearTimeout(slow);
      if (stale()) return;
      if (found?.status !== 'ok') { drop(); continue; }
      render(found, 0); // name and picture now, prices when they arrive
      mine = true;
      const res = await lookup(texts, true);
      if (stale()) return;
      return res?.status === 'ok' ? render(res, 0) : drop();
    }
  }

  async function manual(texts) {
    render({ status: 'loading' });
    let res = await lookup(texts, false);
    while (res?.status === 'building' && host) {
      render(res);
      await new Promise(r => setTimeout(r, 1500));
      res = await lookup(texts, false);
    }
    if (host) render(res?.status === 'none' ? { status: 'none', query: texts[0] } : res, 0);
  }

  // ---------- Popup ----------

  const CSS = `
    :host { all: initial; }
    .card {
      --bg: #fff; --fg: #1a1a1a; --muted: #6b6b6b; --line: #e6e6e6; --accent: #d93025; --hover: #f4f4f4; --good: #1e8e3e;
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
      width: 320px; max-width: calc(100vw - 32px); max-height: 70vh; overflow: auto;
      background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 12px;
      box-shadow: 0 8px 28px rgba(0,0,0,.18); font: 13px/1.4 system-ui, -apple-system, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      .card { --bg: #1f1f1f; --fg: #eee; --muted: #9a9a9a; --line: #333; --accent: #ff6b5e; --hover: #2a2a2a; --good: #5bb974; }
    }
    header { display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; border-bottom: 1px solid var(--line); }
    header b { font-size: 12px; letter-spacing: .02em; color: var(--accent); }
    button.x { all: unset; cursor: pointer; color: var(--muted); font-size: 16px; padding: 0 4px; }
    button.x:hover { color: var(--fg); }
    .main { display: flex; gap: 12px; padding: 12px; }
    .main img { width: 72px; height: 100px; object-fit: contain; border-radius: 4px; flex: none; background: var(--hover); }
    .name { font-weight: 600; font-size: 14px; }
    .meta, .foot, .empty { color: var(--muted); font-size: 12px; }
    table { border-collapse: collapse; margin-top: 8px; width: 100%; }
    td { padding: 2px 0; font: 12px/1.4 system-ui, -apple-system, sans-serif; color: var(--fg); }
    td.p { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; }
    td.low { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; padding-left: 8px; }
    td.keep { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; padding-left: 12px; color: var(--good); cursor: help; }
    td.keep.neg { color: var(--accent); }
    .buy { display: flex; align-items: center; gap: 6px; margin: 6px 0 4px; color: var(--muted); font-size: 12px; }
    .buy input { width: 72px; padding: 3px 6px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); font: 12px system-ui, -apple-system, sans-serif; text-align: right; }
    tr.th td { color: var(--muted); font-size: 11px; text-align: right; padding-bottom: 0; }
    td .sub { font-weight: 400; color: var(--muted); font-size: 11px; }
    a { color: var(--accent); text-decoration: none; font-size: 12px; }
    a:hover { text-decoration: underline; }
    .alts { border-top: 1px solid var(--line); }
    .alts div.h { padding: 8px 12px 4px; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
    .alt { display: flex; justify-content: space-between; gap: 8px; padding: 6px 12px; cursor: pointer; }
    .alt:hover { background: var(--hover); }
    .alt span:first-child { min-width: 0; }
    .alt .dim { color: var(--muted); }
    .alt span:last-child { flex: none; text-align: right; font-variant-numeric: tabular-nums; }
    .alt .k { color: var(--good); font-size: 11px; }
    .foot { padding: 8px 12px; border-top: 1px solid var(--line); }
    .empty { padding: 16px 12px; }
    .bar { height: 4px; background: var(--line); border-radius: 2px; margin-top: 8px; overflow: hidden; }
    .bar i { display: block; height: 100%; background: var(--accent); }
  `;

  function shell() {
    if (host) return host.shadowRoot.querySelector('.card');
    host = document.createElement('pokeprice-popup');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style><div class="card"></div>`;
    document.documentElement.appendChild(host);
    return root.querySelector('.card');
  }

  function close() {
    dismissed.add(location.href);
    host?.remove();
    host = null;
  }

  // "White Flare Booster Bundle Case" beside "White Flare Booster Bundle": dim the shared words so "Case" stands out.
  function altName(name, main) {
    const a = name.split(' '), b = main.split(' ');
    let i = 0;
    while (i < a.length - 1 && i < b.length && a[i] === b[i]) i++;
    return i >= 2 ? `<span class="dim">${esc(a.slice(0, i).join(' '))}</span> <b>${esc(a.slice(i).join(' '))}</b>` : esc(name);
  }

  const marketOf = r => r.prices.find(p => p.market != null)?.market;

  function render(res, selected = 0) {
    const card = shell();
    const head = `<header><b>PokéPrice</b><button class="x" title="Close">×</button></header>`;
    let body;
    if (res.status === 'loading') body = `<div class="empty">${esc(res.label || 'Searching…')}</div>`;
    else if (res.status === 'building') body = `<div class="empty">Building price index · ${res.progress}%<div class="bar"><i style="width:${res.progress}%"></i></div></div>`;
    else if (res.status === 'error') body = `<div class="empty">Error · ${esc(res.error)}</div>`;
    else if (res.status !== 'ok') body = `<div class="empty">No match${res.query ? ` · “${esc(res.query.slice(0, 60))}”` : ''}</div>`;
    else {
      const r = res.results[selected];
      const meta = [r.set, r.number && `#${r.number}`, r.rarity].filter(Boolean).map(esc).join(' · ');
      if (buyUrl !== location.href) { buyUrl = location.href; buy = listingPrice(); }
      const rows = res.pending ? `<tr><td class="meta">Loading price…</td></tr>` : r.prices.length
        ? `<tr class="th"><td></td><td>Market</td><td class="kh">${buy?.v > 0 ? 'Profit' : 'You keep'}</td></tr>` + r.prices.map(p => `<tr><td>${esc(p.type)}</td><td class="p" title="Market price${p.low != null ? ` · lowest listing ${primary(p.low, res.fx)}${secondary(p.low, res.fx) && ` (${secondary(p.low, res.fx)})`}` : ''}">${primary(p.market, res.fx)}<div class="sub">${secondary(p.market, res.fx)}</div></td>${keepCell(p.market, res.fx)}</tr>`).join('')
        : `<tr><td class="meta">No price data</td></tr>`;
      const alts = res.results.map((a, i) => i === selected ? '' :
        `<div class="alt" data-i="${i}" title="${esc(a.name)} · ${esc(a.set)}"><span>${altName(a.name, r.name)}${a.number ? ` · #${esc(a.number)}` : ''}</span><span>${res.pending ? '…' : primary(marketOf(a), res.fx)}${!res.pending && marketOf(a) != null && !(buy?.v > 0) ? `<div class="k">keep ${PPMargin.keep(marketOf(a), sell, res.fx?.rate).text}</div>` : ''}</span></div>`).join('');
      body = `
        <div class="main">
          <img src="${esc(r.img)}" alt="">
          <div style="min-width:0;flex:1">
            <div class="name">${esc(r.name)}</div>
            <div class="meta">${meta}</div>
            <table>${rows}</table>
            ${res.pending || !r.prices.length ? '' : `<label class="buy" title="What you'd pay for it. Profit = resale on TCGplayer after fees, postage and mailer, minus this">Buy at ${buy?.usd ? 'US' : 'CA'}$ <input type="number" min="0" step="1" placeholder="0" value="${buy?.v > 0 ? buy.v : ''}"></label>`}
            <a href="${esc(r.url)}" target="_blank" rel="noopener">TCGplayer ↗</a>
          </div>
        </div>
        ${alts ? `<div class="alts"><div class="h">Other matches</div>${alts}</div>` : ''}
        <div class="foot" title="TCGplayer market price, mirrored daily by tcgcsv.com${res.fx ? ` · CAD at the ECB rate of ${esc(res.fx.date)}` : ''}">Updated ${esc((res.updated || '').slice(0, 10))}${res.fx ? ` · 1 USD = ${res.fx.rate.toFixed(4)} CAD` : ''}</div>`;
    }
    shown = res.status === 'ok' ? [res, selected] : null;
    card.innerHTML = head + body;
    card.querySelector('.x').onclick = close;
    card.querySelectorAll('.alt').forEach(el => { el.onclick = () => render(res, +el.dataset.i); });
    // Update profit in place so the input keeps focus while typing.
    card.querySelector('.buy input')?.addEventListener('input', e => {
      const v = parseFloat(e.target.value);
      buy = { v: v > 0 ? v : 0, usd: !!buy?.usd };
      card.querySelector('.kh').textContent = buy.v > 0 ? 'Profit' : 'You keep';
      card.querySelectorAll('td[data-p]').forEach(td => {
        const k = keepInner(+td.dataset.p, res.fx);
        td.className = k.cls; td.title = k.title; td.innerHTML = k.html;
      });
    });
  }

  // ---------- Image capture ----------

  // Visible part of an element, in viewport CSS px.
  function visibleRect(el) {
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x, h = Math.min(innerHeight, r.bottom) - y;
    return w > 0 && h > 0 ? { x, y, w, h } : null;
  }

  // Largest version of an <img>: biggest srcset candidate, plus known CDN size patterns.
  function bestSrc(img) {
    let src = img.currentSrc || img.src, best = 0;
    for (const part of (img.srcset || '').split(',')) {
      const [u, d] = part.trim().split(/\s+/);
      const w = parseFloat(d) || 0;
      if (u && w > best) { best = w; src = new URL(u, location.href).href; }
    }
    return src
      .replace(/(ebayimg\.com\/.*\/s-l)\d+(\.\w+)/, (_, a, b) => `${a}1600${b}`)
      .replace(/(tcgplayer-cdn\.tcgplayer\.com\/product\/\d+)_\d+w\.(jpg|png)/, '$1_in_1000x1000.$2');
  }

  let lastContextTarget = null;
  document.addEventListener('contextmenu', e => { lastContextTarget = e.target; }, true);

  const nextFrame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  // Drag a box over anything on screen; the background screenshots and OCRs it.
  function startScan() {
    host?.remove();
    host = null;
    document.querySelector('pokeprice-scan')?.remove();
    const ov = document.createElement('pokeprice-scan');
    const root = ov.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host { all: initial; }
      .ov { position: fixed; inset: 0; z-index: 2147483647; cursor: crosshair; background: rgba(0,0,0,.25); }
      .box { position: fixed; border: 2px solid #ff6b5e; background: rgba(255,255,255,.08); box-shadow: 0 0 0 9999px rgba(0,0,0,.25); display: none; }
      .hint { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); padding: 6px 12px; border-radius: 8px;
        background: #1f1f1f; color: #eee; font: 13px system-ui, -apple-system, sans-serif; pointer-events: none; }
    </style><div class="ov"><div class="box"></div><div class="hint">Drag around a card · Esc to cancel</div></div>`;
    document.documentElement.appendChild(ov);
    const layer = root.querySelector('.ov'), box = root.querySelector('.box');
    let start = null, rect = null;
    const done = () => { ov.remove(); removeEventListener('keydown', onKey, true); };
    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); done(); } };
    addEventListener('keydown', onKey, true);
    layer.addEventListener('mousedown', e => {
      e.preventDefault();
      start = { x: e.clientX, y: e.clientY };
      layer.style.background = 'transparent';
    });
    layer.addEventListener('mousemove', e => {
      if (!start) return;
      rect = { x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY), w: Math.abs(e.clientX - start.x), h: Math.abs(e.clientY - start.y) };
      Object.assign(box.style, { display: 'block', left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.w}px`, height: `${rect.h}px` });
    });
    layer.addEventListener('mouseup', async () => {
      done();
      if (!rect || rect.w < 20 || rect.h < 20) return;
      await nextFrame(); // overlay must be gone before the screenshot
      const under = document.elementFromPoint(rect.x + rect.w / 2, rect.y + rect.h / 2);
      chrome.runtime.sendMessage({ type: 'scan-rect', rect, vw: innerWidth, context: imageContext(under?.closest?.('img') || under) });
    });
  }

  // ---------- Triggers ----------

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type === 'show') manual([msg.query]);
    if (msg.type === 'show-selection') {
      const sel = String(window.getSelection()).trim();
      manual(sel ? [sel] : pageTexts());
    }
    if (msg.type === 'start-scan') startScan();
    if (msg.type === 'render') {
      if (msg.res) render(msg.res, 0);
      else { host?.remove(); host = null; }
      if (!msg.res) { nextFrame().then(() => reply(true)); return true; }
    }
    if (msg.type === 'image-rect') {
      let el = lastContextTarget?.closest?.('img, picture, canvas, video') || lastContextTarget;
      if (el?.tagName === 'PICTURE') el = el.querySelector('img') || el;
      // Close our popup so it isn't in the screenshot.
      host?.remove();
      host = null;
      nextFrame().then(() => reply({ rect: el && visibleRect(el), vw: innerWidth, src: el?.tagName === 'IMG' ? bestSrc(el) : null, context: imageContext(el) }));
      return true;
    }
  });

  autoDetect();
  // Single-page shops change URL without reloading.
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    spaNav = true;
    staleTitle = document.title;
    host?.remove();
    host = null;
    setTimeout(autoDetect, 500);
  }, 300);
})();
