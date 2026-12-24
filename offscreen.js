// OCR runs here: service workers can't start the Web Worker Tesseract needs.
const url = p => chrome.runtime.getURL(p);

let workerP;
function getWorker() {
  workerP ??= Tesseract.createWorker('eng', 1, {
    workerPath: url('ocr-worker.js'),
    corePath: url('vendor/core/tesseract-core-simd-lstm.wasm.js'),
    langPath: url('vendor/lang'),
    workerBlobURL: false,
    gzip: true,
    cacheMethod: 'none',
  }, { debug_file: '/dev/null' });
  return workerP;
}

// Crop part of `box` (fractions), scale to `width`, grayscale + contrast stretch.
// `threshold` (0-255) binarizes and inverts light-on-dark text (card numbers) into dark-on-light.
function region(img, box, [x0, y0, x1, y1], width, threshold = 0) {
  const sw = box.w * (x1 - x0), sh = box.h * (y1 - y0);
  const c = new OffscreenCanvas(Math.round(width), Math.max(1, Math.round(sh * width / sw)));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, box.x + box.w * x0, box.y + box.h * y0, sw, sh, 0, 0, c.width, c.height);
  const data = ctx.getImageData(0, 0, c.width, c.height);
  const p = data.data, n = p.length / 4;
  const gray = new Uint8ClampedArray(n), hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    gray[i] = (p[i * 4] * 299 + p[i * 4 + 1] * 587 + p[i * 4 + 2] * 114) / 1000;
    hist[gray[i]]++;
  }
  let lo = 0, hi = 255, acc = 0;
  while (lo < 254 && (acc += hist[lo]) < n * 0.01) lo++;
  acc = 0;
  while (hi > lo + 1 && (acc += hist[hi]) < n * 0.01) hi--;
  for (let i = 0; i < n; i++) {
    let v = ((gray[i] - lo) * 255) / (hi - lo);
    if (threshold) v = v > threshold ? 0 : 255;
    p[i * 4] = p[i * 4 + 1] = p[i * 4 + 2] = v;
  }
  ctx.putImageData(data, 0, 0);
  return c.convertToBlob({ type: 'image/png' });
}

// Either the original image file (imageUrl) or a screenshot (dataUrl) cropped to rect.
async function ocr({ imageUrl, dataUrl, rect, vw }) {
  // createImageBitmap, not <img>.decode(): decode never settles in a hidden offscreen document.
  const res = await fetch(imageUrl || dataUrl);
  if (!res.ok) throw new Error(`image ${res.status}`);
  const img = await createImageBitmap(await res.blob());
  let box = { x: 0, y: 0, w: img.width, h: img.height };
  if (!imageUrl) {
    const k = img.width / vw; // CSS px -> screenshot px
    const x = Math.max(0, rect.x * k), y = Math.max(0, rect.y * k);
    box = { x, y, w: Math.min(img.width - x, rect.w * k), h: Math.min(img.height - y, rect.h * k) };
  }

  const w = await getWorker();
  const read = async (blob, params) => {
    await w.setParameters({ tessedit_char_whitelist: '', tessedit_pageseg_mode: '3', ...params });
    return (await w.recognize(blob)).data.text;
  };

  // Sparse-text mode: product photos and boxes have scattered text, not paragraphs.
  const full = await read(await region(img, box, [0, 0, 1, 1], Math.min(1600, Math.max(1000, box.w))), { tessedit_pageseg_mode: '11' });
  // Card-shaped crop (63×88 mm): read the name strip and the number corner separately.
  const ratio = box.h / box.w;
  let top = '';
  const numbers = [];
  if (ratio > 1.2 && ratio < 1.6) {
    const strip = await region(img, box, [0, 0.015, 1, 0.12], 1400);
    top = `${await read(strip, { tessedit_pageseg_mode: '11' })}\n${await read(strip, { tessedit_pageseg_mode: '6' })}`;
    const digits = { tessedit_char_whitelist: '0123456789/', tessedit_pageseg_mode: '11' };
    // Settings that read the most numbers in testing; each catches cards the others miss.
    for (const [width, threshold] of [[900, 0], [1200, 0], [1200, 140]]) {
      numbers.push(await read(await region(img, box, [0, 0.9, 0.45, 0.985], width, threshold), digits));
    }
  }
  return { top, full, numbers };
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target !== 'offscreen') return false;
  ocr(msg).then(reply, e => reply({ error: String(e?.message || e) }));
  return true;
});
