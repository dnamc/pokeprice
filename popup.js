const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const money = (v, cur) => `${cur}$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// CAD first; USD (TCGplayer's own currency) underneath. Without a rate, USD alone.
const primary = (v, fx) => (v == null ? '—' : fx ? money(v * fx.rate, 'CA') : money(v, 'US'));
const secondary = (v, fx) => (v == null || !fx ? '' : money(v, 'US'));
const send = msg => chrome.runtime.sendMessage(msg);

async function showStatus() {
  const s = await send({ type: 'status' });
  $('#auto').checked = s.auto;
  $('#status').textContent = s.progress != null
    ? `Indexing · ${s.progress}%`
    : s.count ? `${s.count.toLocaleString()} products · ${(s.updated || '').slice(0, 10)}` : 'No index';
  return s;
}

// ---------- Selling costs ----------

let sell = { ...PPMargin.DEFAULTS }, rate = null;
const keepLine = (p, fx) => {
  if (p == null) return '';
  const k = PPMargin.keep(p, sell, fx?.rate);
  return `<div class="${k.neg ? 'neg' : 'good'}" title="${esc(k.title)}">keep ${k.text} · ${k.margin}</div>`;
};

function showTry() {
  const p = parseFloat($('#tryP').value);
  const be = sell.friend ? null : PPMargin.breakEven(sell, rate || undefined);
  if (!(p > 0)) {
    $('#tryOut').textContent = '';
    $('#tryNote').textContent = be != null ? `break-even US$${be.toFixed(2)}` : '';
    return;
  }
  const k = PPMargin.keep(p, sell, rate);
  $('#tryOut').textContent = `keep ${k.text} · ${k.margin}`;
  $('#tryOut').className = k.neg ? 'neg' : 'good';
  $('#tryOut').title = k.title;
  $('#tryNote').textContent = k.title.split('\n').at(-1);
}

async function loadSell() {
  sell = await PPMargin.settings();
  ({ fx: { rate } = {} } = await chrome.storage.local.get('fx'));
  for (const el of document.querySelectorAll('#sell [data-k]')) {
    const v = sell[el.dataset.k];
    if (el.type === 'checkbox') el.checked = v;
    else el.value = 'pct' in el.dataset ? Math.round(v * 100) : v;
  }
  showTry();
}

$('#sell').addEventListener('input', e => {
  const el = e.target;
  if (el.dataset.k) {
    const v = el.type === 'checkbox' ? el.checked : parseFloat(el.value);
    if (el.type !== 'checkbox' && !Number.isFinite(v)) return;
    sell[el.dataset.k] = 'pct' in el.dataset ? v / 100 : el.dataset.k === 'n' ? Math.max(1, Math.round(v)) : v;
    const { c, cap, F, ...mine } = sell; // fee schedule stays in code
    chrome.storage.sync.set({ sell: mine });
    if ($('#q').value.trim()) search();
  }
  showTry();
});
loadSell();

let seq = 0;
async function search() {
  const q = $('#q').value.trim();
  const mine = ++seq;
  if (!q) { $('#results').innerHTML = ''; return; }
  const res = await send({ type: 'lookup', texts: [q], auto: false });
  if (mine !== seq) return;
  if (res.status === 'building') {
    $('#results').innerHTML = `<div class="empty muted">Building price index · ${res.progress}%</div>`;
    setTimeout(() => mine === seq && search(), 1500);
    return;
  }
  if (res.status !== 'ok') {
    $('#results').innerHTML = `<div class="empty muted">${res.status === 'error' ? esc(res.error) : 'No match'}</div>`;
    return;
  }
  $('#results').innerHTML = res.results.map(r => `
    <a class="r" href="${esc(r.url)}" target="_blank" rel="noopener">
      <img src="${esc(r.img)}" alt="">
      <div style="min-width:0">
        <div class="n">${esc(r.name)}</div>
        <div class="muted">${[r.set, r.number && `#${r.number}`].filter(Boolean).map(esc).join(' · ')}</div>
      </div>
      <div class="p">${r.prices.length
        ? r.prices.map(p => `<div title="${esc(p.type)} · low ${primary(p.low, res.fx)}${secondary(p.low, res.fx) && ` · ${secondary(p.low, res.fx)}`}"><b>${primary(p.market, res.fx)}</b>${secondary(p.market, res.fx) && `<div class="muted">${secondary(p.market, res.fx)}</div>`}${keepLine(p.market, res.fx)}${r.prices.length > 1 ? ` <span class="muted">${esc(p.type.replace('Reverse Holofoil', 'Rev'))}</span>` : ''}</div>`).join('')
        : '<span class="muted">—</span>'}</div>
    </a>`).join('');
}

let timer;
$('#q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 200); });
$('#auto').addEventListener('change', e => chrome.storage.sync.set({ auto: e.target.checked }));
$('#scan').addEventListener('click', async () => {
  const res = await send({ type: 'start-scan' });
  if (res?.ok) window.close();
  else $('#results').innerHTML = `<div class="empty muted">${esc(res?.error || 'Can’t scan this page')}</div>`;
});
$('#refresh').addEventListener('click', async () => { await send({ type: 'refresh' }); poll(); });

async function poll() {
  const s = await showStatus();
  if (s.progress != null || !s.count) setTimeout(poll, 1000);
}
poll();
