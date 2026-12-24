# PokéPrice

Chrome extension that recognizes Pokémon TCG cards and sealed products on any page and shows the TCGplayer market price in a popup.

Built with [Claude Code](https://claude.com/claude-code).

## Install

1. `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → select this folder
3. First run downloads the catalog (~33k products, ~35 s). Progress shows in the toolbar popup.

## Use

- **Auto**: product pages mentioning Pokémon/TCG get a price card bottom-right when the match is confident.
- **Selection**: highlight text → right-click **Price check** or press `Alt+Shift+P` (no selection = current page).
- **Image (OCR)**: right-click an image → **Price check image**, or drag a box around anything with **Scan** / `Alt+Shift+S`. Runs offline (Tesseract.js), ~5 s. Bigger on screen = better reads: zoom in on the card first.
- **Search**: toolbar icon → type a name, set, or number (`Charizard ex 223/197`, `151 ETB`).

## How it works

| File | Role |
|---|---|
| `background.js` | Syncs catalog + prices from [tcgcsv.com](https://tcgcsv.com) (daily TCGplayer mirror), caches in `chrome.storage` |
| `match.js` | IDF-weighted token matcher; card numbers (`223/197`), abbreviations (`etb`, `upc`, `alt`), soft-weighted `(qualifiers)` |
| `content.js` | Reads `og:title` / `h1` / `<title>`, renders the shadow-DOM popup |
| `popup.*` | Search, auto-detect toggle, refresh |
| `rules.json` | Sets the custom User-Agent tcgcsv requires |

tcgcsv rules followed: custom User-Agent, ≤1 sync per 24 h (gated on `last-updated.txt`), ~120 ms between requests, only changed sets re-downloaded. Prices are fetched per set on demand.

For distribution to many users, move the sync to a daily server job (e.g. a GitHub Action publishing one JSON snapshot) so clients don't each hit tcgcsv.
