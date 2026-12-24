// Fuzzy matcher: free text (page title, selection) -> ranked Pokémon products.
// Pure module so it can be tested in Node.

const STOP = new Set([
  'pokemon', 'tcg', 'the', 'a', 'an', 'of', 'and', 'card', 'cards', 'trading',
  'game', 'new', 'sealed', 'english', 'factory', 'for', 'with', 'in', 'buy',
  'sale', 'shop', 'free', 'shipping', 'official', 'nm', 'mint', 'near', 'on',
]);

const ABBREV = {
  etb: 'elite trainer box',
  upc: 'ultra premium collection',
  bnb: 'build battle box',
  pc: 'pokemon center',
  alt: 'alternate',
  sir: 'special illustration rare',
  ir: 'illustration rare',
  fa: 'full art',
};

// Qualifiers in (parens) / [brackets] count for less: "Booster Bundle (Retail)".
const SOFT = 0.3;

export function normalize(text) {
  return text
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9/#]+/g, ' ');
}

export function tokenize(text) {
  const out = [];
  for (const raw of normalize(text).replace(/[/#]/g, ' ').split(/\s+/)) {
    if (!raw || STOP.has(raw)) continue;
    if (ABBREV[raw]) out.push(...ABBREV[raw].split(' ').filter(t => !STOP.has(t)));
    else out.push(raw);
  }
  return out;
}

const stripZeros = s => s.replace(/^([a-z]*)0+(\d)/, '$1$2');

// Product "Number" field: "223/197", "TG05/TG30", "SWSH050"
function parseCardNumber(field) {
  return parseNumber(field) || { num: stripZeros(normalize(field).trim()), total: null };
}

// "223/197", "TG05/TG30", "#25" -> { num, total }
export function parseNumber(text) {
  const n = normalize(text);
  const m = n.match(/\b([a-z]{0,4}\d{1,4}[a-z]?)\s*\/\s*([a-z]{0,4}\d{1,4})\b/);
  if (m) return { num: stripZeros(m[1]), total: stripZeros(m[2]) };
  const h = n.match(/#\s*([a-z]{0,4}\d{1,4})\b/);
  return h ? { num: stripZeros(h[1]), total: null } : null;
}

// rows: [id, name, groupId, number, rarity, hp]; groups: { [groupId]: { name, abbr } }
export function buildMatcher(rows, groups) {
  const df = new Map();
  const items = rows.map(([id, name, groupId, number, rarity, hp]) => {
    // "Charizard ex - 223/197": the number is matched separately, not as name words.
    const bare = name.replace(/\s+-\s+[a-z]*\d+[a-z]?\/[a-z]*\d+$/i, '');
    const hard = new Set(tokenize(bare.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')));
    const nameTokens = [...new Set(tokenize(bare))].map(t => [t, hard.has(t) ? 1 : SOFT]);
    for (const [t] of nameTokens) df.set(t, (df.get(t) || 0) + 1);
    // "SWSH12: Silver Tempest" -> silver, tempest (set codes rarely appear in listings)
    const groupName = (groups[groupId]?.name || '').replace(/^[^:]*:/, '');
    const groupTokens = [...new Set(tokenize(groupName))];
    const parsed = number ? parseCardNumber(number) : null;
    return { id, name, groupId, number, rarity, hp, nameTokens, groupTokens, parsed };
  });
  const N = items.length;
  const idf = t => Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 0.5;

  // opts.hp: HP values read off a card image; a match is strong evidence ("ex" vs plain).
  function search(text, limit = 6, opts = {}) {
    const q = new Set(tokenize(text));
    if (!q.size) return [];
    // Listing typos: "Iron Threads" -> treads. OCR text is corrected separately.
    if (!opts.ocr) {
      for (const t of [...q]) {
        if (t.length < 6 || !/^[a-z]+$/.test(t) || vocab.has(t)) continue;
        const fix = nearest(t, [...(byLength.get(t.length - 1) || []), ...(byLength.get(t.length) || []), ...(byLength.get(t.length + 1) || [])], 1);
        if (fix) q.add(fix);
      }
    }
    const qNum = parseNumber(text);
    // OCR text is long and partial: favor products that explain more of what was read
    // ("Great Tusk ex & Iron Treads ex Premium Collection" over the "Great Tusk ex" card).
    const qTotal = [...q].reduce((sum, t) => sum + idf(t), 0);
    const scored = [];
    for (const it of items) {
      if (!it.nameTokens.length) continue;
      let gm = 0, gn = 0;
      for (const t of it.groupTokens) {
        const w = idf(t);
        gn += w;
        if (q.has(t)) gm += w;
      }
      const groupCov = gn ? gm / gn : 0;
      // "Ascended Focused Fighters": naming the set implies the set words in the product name.
      const setNamed = groupCov >= 0.5;
      let m = 0, n = 0, own = 0; // own: matched words beyond the set name
      for (const [t, soft] of it.nameTokens) {
        const w = idf(t) * soft;
        n += w;
        const inGroup = it.groupTokens.includes(t);
        if (q.has(t) || (setNamed && inGroup)) m += w;
        if (q.has(t) && !inGroup) own += w;
      }
      const coverage = m / n;
      const exactNumber = qNum?.total && it.parsed &&
        qNum.num === it.parsed.num && qNum.total === it.parsed.total;
      const hpMatch = !!(it.hp && opts.hp?.has(it.hp));
      if (coverage < (exactNumber ? 0.4 : hpMatch ? 0.5 : 0.6)) continue;
      let numberMatch = false;
      let score = coverage ** 2 * (1 + Math.log1p(m)) * (1 + 0.6 * groupCov) * (hpMatch ? 1.6 : 1);
      // Favor products that explain more of the query ("great tusk" isn't in "Premium Collection [Set of 3]").
      if (!exactNumber) { // a catalog-valid number already explains the read
        let qm = 0;
        for (const t of new Set([...it.nameTokens.map(([t]) => t), ...it.groupTokens])) if (q.has(t)) qm += idf(t);
        score *= (0.2 + qm / qTotal) ** 2;
      }
      if (qNum && it.parsed) {
        numberMatch = qNum.num === it.parsed.num && (!qNum.total || qNum.total === it.parsed.total);
        score *= numberMatch ? 2 : 0.6;
      }
      scored.push({ ...it, score, coverage, groupCov, matched: m, own, numberMatch, exactNumber: !!exactNumber });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map(({ nameTokens, groupTokens, parsed, ...r }) => r);
  }

  // Strict enough to pop up unprompted on arbitrary pages.
  function isConfident(r) {
    if (!r) return false;
    if (r.exactNumber && r.coverage >= 0.7) return true;
    if (r.groupCov < 0.5) return false;
    // Listing titles drop words ("Ascended Focused Fighters"); several rare words matching is enough.
    return (r.coverage >= 0.85 && r.matched >= 9) || (r.coverage >= 0.6 && r.own >= 12);
  }

  // ---------- OCR ----------

  // Vocabulary for fixing OCR misreads: "Pikacht" -> pikachu, "UmbreonViax" -> umbreon vmax.
  const vocab = new Set();
  for (const it of items) {
    for (const [t] of it.nameTokens) if (/^[a-z]{3,}$/.test(t)) vocab.add(t);
    for (const t of it.groupTokens) if (/^[a-z]{3,}$/.test(t)) vocab.add(t);
  }
  const byLength = new Map();
  for (const t of vocab) {
    if (!byLength.has(t.length)) byLength.set(t.length, []);
    byLength.get(t.length).push(t);
  }
  // Card-type suffixes OCR often fuses onto the name or mangles: "Mewex", "Viax".
  const SUFFIXES = ['ex', 'gx', 'v', 'vmax', 'vstar', 'break', 'prime'];

  function nearest(run, list, max) {
    let best = null, bestDist = max + 1;
    for (const t of list) {
      if (Math.abs(t.length - run.length) > max) continue;
      const d = editDistance(run, t, bestDist - 1);
      if (d < bestDist) { bestDist = d; best = t; }
    }
    return best;
  }

  const suffix = rem => !rem ? [] : [nearest(rem, SUFFIXES, rem.length <= 3 ? 0 : 1)].filter(Boolean);

  function correctWord(run) {
    if (run.length < 3) return SUFFIXES.includes(run) ? [run] : [];
    if (vocab.has(run)) return [run];
    // Fused or junk-padded words: "pikachuled", "tumbreonviax"
    for (let len = Math.min(run.length - 1, 14); len >= 3; len--) {
      for (let at = 0; at + len <= run.length && at <= (len >= 6 ? run.length : 0); at++) {
        const t = run.slice(at, at + len);
        if (!vocab.has(t)) continue;
        const rest = suffix(run.slice(at + len));
        if (len >= 5 || rest.length) return [t, ...rest];
      }
    }
    const fuzzy = run.length >= 5 ? nearest(run, [
      ...(byLength.get(run.length - 1) || []), ...(byLength.get(run.length) || []), ...(byLength.get(run.length + 1) || []),
    ], run.length <= 7 ? 1 : 2) : null;
    return fuzzy ? [fuzzy] : suffix(run);
  }

  const correct = text => normalize(text.replace(/evolves\s+from\s+\S+/gi, ' '))
    .split(/[^a-z]+/).flatMap(correctWord).join(' ');

  const byNumber = new Map();
  for (const it of items) {
    if (!it.parsed?.total) continue;
    const key = `${it.parsed.num}/${it.parsed.total}`;
    if (!byNumber.has(key)) byNumber.set(key, []);
    byNumber.get(key).push(it);
  }

  // ocr: { top: name-strip text, full: whole-image text, numbers: number-corner texts }
  // context: page text about the image (listing title, alt text); OCR alone misreads stylized box art.
  function resolveOcr({ top = '', full = '', numbers = [] }, limit = 6, context = '') {
    const nums = [];
    // Digits often come back spaced out ("2 38/1918"), so try the squashed form first.
    const texts = [...numbers, full].flatMap(t => [t.replace(/\s+/g, ''), t]);
    const addNum = (a, b) => {
      const key = `${stripZeros(a)}/${stripZeros(b)}`;
      if (byNumber.has(key) && !nums.includes(key)) nums.push(key);
    };
    for (const t of texts) {
      for (const m of t.matchAll(/(\d{1,3})\s*\/\s*(\d{2,3})/g)) addNum(m[1], m[2]);
    }
    // OCR often reads the slash as 7 or 1: "2387191" -> 238/191. Only catalog-valid guesses survive.
    for (const run of texts.join(' ').match(/\d{5,}/g) || []) {
      for (let i = 1; i < run.length - 2; i++) {
        if (run[i] !== '7' && run[i] !== '1') continue;
        const left = run.slice(Math.max(0, i - 3), i), right = run.slice(i + 1);
        for (const len of [3, 2]) if (right.length >= len) addNum(left, right.slice(0, len));
      }
    }
    // HP sits beside the name: "330", or fused with junk like "23100" -> 310.
    const hp = new Set();
    const validHp = v => v >= 30 && v <= 400 && v % 10 === 0;
    for (const run of top.match(/\d{2,}/g) || []) {
      const windows = len => [...Array(Math.max(0, run.length - len + 1)).keys()].map(i => +run.slice(i, i + len)).filter(validHp);
      const three = windows(3);
      for (const v of three.length ? three : windows(2)) hp.add(v); // "180" shouldn't also yield 80
    }
    const nameQ = correct(top);
    const fullQ = correct(full);
    const num = nums[0] ? ` ${nums[0]}` : '';
    let results = search(nameQ + num, limit, { hp, ocr: true });
    if (!results.length) results = search(fullQ + num, limit, { hp, ocr: true });

    // Number read cleanly but the name didn't: rank that number's cards by fuzzy name overlap.
    if (num && !results.some(r => r.exactNumber)) {
      const letters = `${nameQ} ${fullQ}`;
      const extra = nums.flatMap(k => byNumber.get(k))
        .map(it => ({ it, sim: trigramSim(normalize(it.name), letters) }))
        .sort((x, y) => y.sim - x.sim)
        .filter(({ sim }) => !nameQ || sim >= 0.3)
        .map(({ it: { nameTokens, groupTokens, parsed, ...r } }) => ({ ...r, exactNumber: true, numberMatch: true }));
      results = [...extra, ...results];
    }
    if (context && !results.some(r => r.exactNumber)) {
      const withContext = search(`${context} ${nameQ} ${fullQ}${num}`, limit, { hp, ocr: true });
      if (withContext.length) results = withContext;
    }
    const read = [nameQ, nums.join(' '), hp.size && `HP ${[...hp].join('/')}`].filter(Boolean).join(' · ');
    return { results: results.slice(0, limit), read: read || fullQ.slice(0, 60) };
  }

  return { search, isConfident, resolveOcr, correct, size: N };
}

function editDistance(a, b, max) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

function trigramSim(name, text) {
  const grams = s => { const g = new Set(); const t = s.replace(/[^a-z]/g, ''); for (let i = 0; i + 3 <= t.length; i++) g.add(t.slice(i, i + 3)); return g; };
  const a = grams(name), b = grams(text);
  if (!a.size) return 0;
  let hit = 0;
  for (const g of a) if (b.has(g)) hit++;
  return hit / a.size;
}
