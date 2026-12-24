// Tesseract and Leptonica report routine notes ("Estimating resolution…", "Error in pixScanForForeground…")
// on stderr, which Chrome lists as extension errors. Demote those to debug before the engine loads.
const consoleError = console.error.bind(console);
console.error = (...args) => (/^(Error in \w+:|Warning:|Estimating resolution|Detected \d+ diacritics)/.test(String(args[0]))
  ? console.debug(...args) : consoleError(...args));
importScripts('vendor/worker.min.js');
