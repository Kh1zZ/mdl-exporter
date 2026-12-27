# MDL Exporter (Userscript)

A free, 100% client-side userscript to export your MyDramaList drama & movie list into a clean `.json` file (ready for **MDLWrap**, personal backups, or custom analytics).

- **No backend or server** — everything runs locally and caches directly in your browser.
- **Zero privileged grants** (`@grant none`) — safe, transparent, and works on Chrome, Edge, Brave, Firefox, Safari, and mobile browsers that support userscripts.
- **Raw URL for GreasyFork / Auto-sync:** `https://raw.githubusercontent.com/Kh1zZ/mdl-exporter/main/mdl-exporter.user.js`

## Exported Data

- **Level 1 (Dramalist):** `id`, `slug`, `url`, `title`, `status`, `country`, `year`, `type`, `score` (`0.0` normalized to `null`), `episodes_seen`, `episodes_total`.
- **Level 2 (`watchaction`, own list only):** `date_start`, `date_finish`, `times_rewatched`, plus optional `updated_at` / `date_added` when available.
- **Level 3 (Detail & `/cast` pages, cached via IndexedDB):** `duration_min`, `global_score`, `ranked`, `popularity`, `content_rating`, `poster`, `genres`, `tags`, `networks`, `aired_start`, `aired_end`, `directors`, `screenwriters`, `cast` (including `role_group`: `Main Role`, `Support Role`, `Guest Role`, etc.).

See [`schema.example.json`](./schema.example.json) for a full example output.

## Installation

1. Install **Tampermonkey** or **Violentmonkey** in your browser.
   - *Chrome 138+ / Edge:* right-click the Tampermonkey icon → **Manage Extension** → enable **Allow User Scripts**. *(Older Chrome versions: enable **Developer Mode** in `chrome://extensions`.)*
2. Install from **GreasyFork**, open the Raw URL above, or paste [`mdl-exporter.user.js`](./mdl-exporter.user.js) into a new userscript in Tampermonkey/Violentmonkey.
3. Open your dramalist page: `https://mydramalist.com/dramalist/<username>`.
4. Click the **`MDL Exporter`** button in the bottom-right corner.
5. Pick your options & speed preset → click **`Export JSON`**.
6. `mdl-export-<username>-<date>.json` will download automatically.

## Features

- **Shadow DOM UI:** isolated modal styles that won't conflict with MyDramaList or other userscripts (e.g. BetterMDL).
- **Parallel Fetching + Auto-Throttle (v1.2.0):** choose **Safe (3×)**, **Normal (6×)**, or **Fast (10×)** — Level 2 (`watchaction`), detail pages, and `/cast` run concurrently inside a shared request pool with live ETA and automatic slowdown/cooldown on HTTP `429`/`502`/`503`.
- **Date Sanitization (v1.2.1):** MyDramaList's `watchaction` API returns `1970-01-01` / `1970-01-01 00:00:00` (Unix epoch 0) as a placeholder for unset dates. `normalizeDate` now rejects epoch placeholder dates (and any parsed year `<= 1970`), exporting `null` instead so unset watch dates don't show up as finished in 1970 - or skew yearly recaps like MDLWrap.
- **IndexedDB Cache (Bulk Preload):** cache loads in a single transaction on startup (30-day TTL for older titles, 3-day TTL for current/upcoming year titles).
- **Pause / Resume / Cancel:** safe for lists with hundreds of titles.
- **Privacy Guard:** personal `watchaction` fetching is automatically **disabled** when viewing someone else's public list.

## Notes

If any individual title fails to fetch, the failure is recorded under `"errors"` in the exported JSON without stopping the rest of the export.

## License

[MIT](./LICENSE)
