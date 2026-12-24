// What a TCGplayer sale leaves you, after fees, postage and the mailer. Shared by the page card and the popup.
// One order of n cards at price p (USD); costs in CAD; R = CAD per USD.
(() => {
  const DEFAULTS = {
    S: 2.64,     // shipping charged to the buyer (USD)
    P: 4.51,     // postage (CAD)
    M: 0.12,     // mailer (CAD)
    K: 0,        // cost of one card (CAD)
    n: 1,        // cards in the order
    intl: true,  // international buyer: 3.5% transaction fee instead of 2.5%
    friend: false, k: 0, // a friend's card: they get the sale minus fees, you keep k (fraction) of p
    m: 0.3,      // target margin
    c: 0.1075, cap: 75, F: 0.30,
  };
  const FALLBACK_RATE = 1.4271;

  // Cents, half to even, on the shortest decimal form of x: how TCGplayer's payouts work out.
  function roundCents(x) {
    if (!Number.isFinite(x) || Math.abs(x) < 1e-9) return 0;
    const sign = x < 0 ? -1 : 1;
    const s = String(Math.abs(x));
    if (s.includes('e')) return sign * Math.round(Math.abs(x) * 100) / 100; // exponent form: tiny or huge
    const [whole, frac = ''] = s.split('.');
    let cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
    const rest = frac.slice(2);
    if (rest[0] > '5' || (rest[0] === '5' && (/[1-9]/.test(rest.slice(1)) || cents % 2))) cents++;
    return sign * cents / 100;
  }

  const txnRate = o => (o.intl ? 0.035 : 0.025);

  function sale(p, o, R = FALLBACK_RATE) {
    const { n, S, c, cap, F, P, M, K } = o;
    const gross = n * p + S;
    const cents = v => Math.round(v * 100) / 100; // sums of cent amounts, without float dust
    const commission = cents(roundCents(n * Math.min(c * p, cap)) + roundCents(c * S));
    const txn = roundCents(txnRate(o) * gross + F);
    const fees = cents(commission + txn);
    const net = cents(gross - fees);
    const share = p - fees * p / gross - p * o.k; // what the friend gets per card
    const cost = o.friend ? R * n * share : n * K;
    const profit = R * net - P - M - cost;
    return { gross, commission, txn, net, profit, perCard: profit / n, margin: profit / (R * gross), share: o.friend ? share : null };
  }

  // Reverse: no rounding, and assumes c·p is under the cap (p < $697).
  function breakEven(o, R = FALLBACK_RATE) {
    const keep = 1 - o.c - txnRate(o);
    return ((o.P + o.M + o.n * o.K) / R + o.F - o.S * keep) / (o.n * keep);
  }

  function targetPrice(o, R = FALLBACK_RATE, m = o.m) {
    const keep = 1 - o.c - txnRate(o);
    if (!(m < keep)) return null; // unreachable margin
    return ((o.F + (o.P + o.M + o.n * o.K) / R) / (keep - m) - o.S) / o.n;
  }

  const amt = (v, cur) => `${v < 0 ? '−' : ''}${cur}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // What selling at market price p leaves you: the amount shown beside the price, plus a breakdown tooltip.
  function keep(p, o, rate) {
    const R = rate || FALLBACK_RATE;
    const r = sale(p, o, R);
    const be = o.friend ? null : breakEven(o, R), tp = o.friend ? null : targetPrice(o, R);
    const title = [
      `${o.n > 1 ? `${o.n} cards at ` : ''}${amt(p, 'US')} + ${amt(o.S, 'US')} shipping · ${o.intl ? 'international' : 'domestic'}`,
      `Commission ${amt(r.commission, 'US')} · Transaction fee ${amt(r.txn, 'US')} · Net ${amt(r.net, 'US')}`,
      `Postage ${amt(o.P, 'CA')} · Mailer ${amt(o.M, 'CA')}${o.friend ? ` · Friend ${amt(R * o.n * r.share, 'CA')}` : o.K ? ` · Cost ${amt(o.n * o.K, 'CA')}` : ''}`,
      `Profit ${amt(r.profit, 'CA')}${o.n > 1 ? ` · ${amt(r.perCard, 'CA')} per card` : ''}${!o.friend && o.K ? ` · ${Math.round(r.profit / (o.n * o.K) * 100)}% return on cost` : ''} · 1 USD = ${R.toFixed(4)} CAD${rate ? '' : ' (offline rate)'}`,
      be != null && `Break-even ${amt(be, 'US')}${tp != null ? ` · ${Math.round(o.m * 100)}% margin at ${amt(tp, 'US')}` : ''}`,
    ].filter(Boolean).join('\n');
    return { text: amt(o.n > 1 ? r.perCard : r.profit, 'CA'), margin: `${Math.round(r.margin * 100)}%`, title, neg: r.profit < 0 };
  }

  globalThis.PPMargin = { DEFAULTS, FALLBACK_RATE, roundCents, sale, breakEven, targetPrice, keep,
    settings: async () => ({ ...DEFAULTS, ...(await chrome.storage.sync.get('sell')).sell }) };
})();
