# Hyperhaul: project handoff

Read this first if you are picking up Hyperhaul in a new session or a new Claude account.
It covers what the app is, how it is built, the decisions behind it, how to change and ship it, and what is still open.
Usage instructions for the owner live in [README.md](README.md).

**Privacy rule: this repository is public.** Never commit real business data: no settlement figures, pay, trip or fuel records,
student names or wages, addresses, receipts, `seed.json`, the database or backups. `.gitignore` already excludes `seed.json`, `data/`, `*.db` and `.env`.

---

## 1. What it is

Hyperhaul is a bookkeeping app for **Spaceballs the Truck LLC**, a self-employed over-the-road owner-operator leased to **Prime Inc**
(Springfield, MO), driving a 2026 Peterbilt 579. It replaced a spreadsheet. The owner trains Prime students, so student pay and training costs are tracked too.

- **Where it runs:** only the owner's **Unraid** server, as one Docker container. They use it in Safari on an iPhone and iPad (Add to Home Screen) and on a Mac (Safari, File → Add to Dock).
- **Look:** hot pink `#FF2D95` (accent), navy `#141F52`, royal purple `#5B21B6`, crimson `#C8102E` and near-black `#0B0B12`; light and dark themes.
  The logo is a round badge with the Peterbilt 579 and "SPACEBALLS / THE TRUCK · LLC" in Audiowide; `public/icon.svg` is the badge source.
  No real Peterbilt oval or any other trademark appears anywhere; there is a pink star on the grille instead.
- **Easter egg:** tapping the header badge plays a "ludicrous speed" animation: stars streak, then the bar turns to rushing plaid.

## 2. How it's built

| Piece | What it does |
|---|---|
| `server.js` | Node 22, **no npm dependencies**. It uses `node:sqlite` for storage (table `docs(path, coll, id, data, updated)`, one JSON document per row) and Server-Sent Events for live updates. It handles sign-in (scrypt hash, 90-day `hh_session` cookie, 8 bad tries per IP per 15 min, same-origin check on writes), receipt file storage and OCR. |
| `public/index.html` | **The whole app**: one file of HTML, CSS and JS, about 1,200 dense lines. |
| `public/adapter.js` | Provides `window.claude.use('db' \| 'user' \| 'downloads' \| 'assets')` over the server's REST and SSE endpoints. |
| `public/login.html` | Branded sign-in page. |
| `public/vendor/` | pdf.js 3.11.174 (reads Prime PDFs) and jsPDF 2.5.2 with autotable 3.8.4 (makes PDF reports). Everything is served locally, with no CDN. |
| `Dockerfile` | `node:22-alpine` plus `su-exec`, `tesseract-ocr` and `tesseract-ocr-data-eng`. `entrypoint.sh` takes ownership of `DATA_DIR`, then runs as `PUID:PGID`. |
| `.github/workflows/docker.yml` | Every push to `main` builds `ghcr.io/z354prance/hyperhaul` for amd64 and arm64, tagged `latest` and with the commit SHA. |
| `unraid/hyperhaul.xml` | Unraid template: port 8080, `/mnt/user/appdata/hyperhaul`, starting password, password reset, PUID 99, PGID 100, TZ America/Chicago. |

**Why the `claude.use(...)` adapter exists:** the app was first built as a claude.ai artifact, which provides that API.
The adapter lets the same page run self-hosted. `window.LOCAL_APP = 1` (set near the top of `public/index.html`) switches on the server-only features:
receipt OCR, full backup, password settings, and local vendor paths.

**Server routes:**
- Sign-in: `/api/health`, `/api/auth`, `POST /api/login`, `/api/logout`, `/api/password {current,next}` (an empty `next` removes the password), `/api/logout-others`
- Data: `/api/events` (SSE), `/api/collection`, `/api/doc`, `/api/backup`
- Receipts: `/api/assets` (POST raw body, GET list, DELETE `?id=`), `/_blob/:id` (receipt files)
- OCR: `POST /api/ocr` takes an image body and runs `tesseract stdin stdout -l eng --psm 6`

Without a session, HTML requests redirect to `/login.html` and API requests get 401.
`APP_PASSWORD` is only the *starting* password; after that it is changed in Settings. `APP_PASSWORD_RESET` is the recovery path.

**Data folder (`DATA_DIR`, `/data` in the container, `/mnt/user/appdata/hyperhaul` on Unraid):**
- `ledger.db`: the SQLite database.
- `receipts/`: receipt files, listed in the `blobs` table.
- `seed.json`: imported once, only when the database is empty. It is private and never goes in git.

## 3. Data model

Documents live at slash paths. Business data is **per year**; settings that span years are global.

**Per year:**
- `years/{Y}/fuel`: `date, loc, type (diesel|reefer|def), gal, cost, odo, trip, partial`
- `years/{Y}/trips`: `date, trip, pickup, delivery, customer, trailer, dispatch, actual, deadhead, lineHaul, fsc, revenue, fuelCost`
- `years/{Y}/expenses`: `date, desc, cat, cost, trip, student`
- `years/{Y}/fixed`: settlement weeks. Fields: `date, items[{name,group,amt}], fuelDiscount, credits[{name,amt}], weeks, source:'prime'|est, note`.
  An imported statement has id `prime-YYYYMMDD`.
- `years/{Y}/students`: `name, start, end, notes`
- `years/{Y}/studentpay`: `date, student, wages, taxes, workComp, other, trainingPay`. An imported one has id `prime-YYYYMMDD`.
- `years/{Y}/receipts`: `date, asset, type, name, size, expense, note, text, ocr{total,date,merchant,cat,desc}`
- `years/{Y}/meta/settings`: tax and per diem settings
- `years/{Y}/meta/import`: `ytdThrough`, `replacedThrough`, `missingWeeks`

**Global:**
- `meta/company`: `name, usdot, mc, address, phone, email`
- `meta/years`: the years that have data
- `meta/fixedTemplate`: the "typical week" of fixed costs
- `meta/primeCodes`: statement codes the owner has taught the reader
- `meta/maintenance`: `items[{id,name,everyMiles,everyMonths,lastOdo,lastDate}]`
- `meta/odometer`: `{odo}`. This is kept in its own document on purpose. When it shared `meta/maintenance`, saving the odometer overwrote a just-saved item list.
- `meta/dismissed`: `{keys}` for dismissed "Needs a look" notices

**Years:** saving an entry writes it into the year of its date, and `noteYear()` adds that year to `meta/years`.
The app opens on the current calendar year. Students are per year: a student still training on Jan 1 is re-added by the first Prime statement of the new year.

**Totals** (`totals()` in index.html):
- Revenue = freight + Prime credits ("other Prime pay", reimbursements) + training pay
- Fuel = fuel log − Prime fuel discounts
- Net = revenue − fuel − expenses − fixed − student pay cost

## 4. Prime settlement statement reader (the most delicate part)

The code is `parsePrime(lines, file)`, `primeLine()`, `PRIME_FIXED`, `PRIME_CREDIT`, `PRIME_SKIP`, `PRIME_IGNORE`, `PRIME_REPAIR` and `PRIME_SECS` in `public/index.html`.

**Reading the PDF:**
- **Text PDFs:** pdf.js gets the text, then `pdfLines()` groups the text pieces into lines by their y position.
- **Scanned PDFs:** some weeks Prime Online provides **pictures of the pages** with no text layer. They are 1-bit images made by IrfanView, 2000×2589 px.
  They use one fixed **7×15-pixel computer font, drawn at 2× on an exact grid (14 px wide, 30 px tall cells)**.
  `scanLines()` takes the raw page image from pdf.js (`page.objs.get(id).bitmap`), finds the grid scale and offset, and matches each cell exactly against `SCAN_GLYPHS`.
  `SCAN_GLYPHS` maps each glyph's 105-bit pattern, written as hex, to its character. An unknown pattern goes to the nearest known one within 8 bits, otherwise `?`.
  - **Look-alike characters:** O/0 and l/1 are the same shape in this font. The reader decides between them from the surrounding token: mostly letters or mostly digits.
  - **Skipped pages:** pages in other fonts (E-ZPass bill, rate confirmations) fail the read and are left out.
  - **Rejected OCR:** general OCR (tesseract.js) was tried and dropped, because it confused 2/Z, 8/& and 6/e in this font.
  - **Adding a glyph:** if Prime ever changes the font, extract cells the same way, label the new patterns, and add them to `SCAN_GLYPHS`.
- **Sections** are matched loosely: revenue, reimbursement, deductions and wage expense.
- **Lines** are a 2-character code, an optional 7-character order #, optional dispatch/sequence/MMDD columns, a description, then amounts.
  Amounts are read from the right and may carry a trailing `-`, `-+`, `+`, `#`, `*`, parentheses or `$`.
- **Date:** `SETTLEMENTS DATE`, then `WEEK ENDING`, then `PAYROLL ENDING`, then the date in the file name (with a warning).
  The Jan 9 2026 statement has no "SETTLEMENTS DATE" line.
- **Self-check:** every statement is checked against Prime's printed TOTAL REV, TOTAL DEDUCTIONS FROM TRUCK, TOTAL WAGE EXPENSE and TOTAL REIMBURSED.
  The review shows **✓ totals** when all match to the cent, and a warning otherwise. All 49 real 2026 statements (Jan 2 to Dec 4) pass.
- **Unknown codes** are counted as "Other fixed" or "Prime pay" for now, and the review lists them so the owner can classify them.
  Their choice is saved in `meta/primeCodes` under the key `sec:CODE`.

**How each kind of line is counted.** These rules were agreed with the owner; keep them.

| Code(s) | How it is counted |
|---|---|
| UF UE RF TW WI UW deductions | **Skipped.** Fuel, DEF, reefer fuel and washes are already in the owner's own logs. |
| UD RD ED | Fuel discounts. They lower fuel cost. |
| EF, PB | **Skipped.** Emergency-fund and performance-bond money is the owner's own savings. |
| WA | **Skipped.** Cash, lumper and fuel advances are the owner's own money paid back. |
| UT TI with NT NU | **Skipped both ways.** Tire purchases paid from the tire reserve cancel out. |
| SH UR AU D4 | Prime shop repairs, in group "Repairs (Prime shop)". At import, an item is **left out if the same amount is already a Repairs or Tires expense within 30 days**, because the owner logs some of these himself. UR and AW reimbursements offset them. |
| LC PT | Liability claim and trailer damage, in group "Claims & damage". |
| Reimbursement RF / WI TW UW | Money in ("Reefer fuel reimbursed", "Washes reimbursed"). |
| LM | Money in ("Lumper reimbursement"), even with an order number. |
| Reimbursement SF SR | Fuel tax refunds. They lower the "Permits & road taxes" fixed cost. |
| Reimbursement NP NE and other fixed codes | Refunds. They lower that fixed cost. |
| Reimbursement DF DU WC WD 2S marked "Reimb" | Money in ("Student pay reimbursed"). |
| Reimbursement "FUEL DISC CORR" | Added to fuel discounts. |
| Wage section WD / DF DU / WC / 2S | Student wages / taxes / work comp / other. The name comes from `EMPLOYEE:`. The start date is the first payroll-recap day with pay above $0. |
| PF | Payroll fee. |
| Revenue lines with an order # | Go to that trip. Only trips not already in Trips are offered for import. |
| Revenue lines without an order # | Credits (ET VT YT VS YS and others). |

**Year-to-date estimates:**
- **Where they came from:** the 2026 numbers through Dec 4 first came from Prime's year-to-date totals, spread evenly across 49 weeks. Those documents are marked `est:true`, and a lump-sum student-pay entry covered earlier students.
- **Replacing them:** importing statements dated on or before `meta/import.ytdThrough` offers **Replace the estimates**. That deletes the estimated weeks, the non-Prime student pay through that date, and any student left with no pay or tagged expenses. It then imports the real weeks.
- **Coverage check:** settlement weeks are Fridays. A statement covers a Friday if it is within 3 days of it.

**Where this stands:** the owner had all 49 statements in hand and was about to run the full import with **Replace the estimates**.
Ask whether it was done before assuming the estimates are gone.

## 5. Other features (all in `public/index.html`)

- **Views:**
  - Overview: where each dollar went, a net-by-month sparkline, monthly bars, and tapping a month opens its breakdown.
  - Fuel, Trips, Expenses: lists grouped by month.
  - Receipts vault, Fixed costs (typical-week template editor), Students, Maintenance, Taxes.
  - Reports: P&L, trips, customers, fuel by state, expense detail, fixed, students, tax worksheet, and a **tax package with receipts**.
  - Settings, plus a guide (**?**) and search everything (magnifying glass, or **/** on a keyboard).
- **Receipts:**
  - **Files:** photos are shrunk to at most 1,800 px and saved as WebP (JPEG where the browser can't make WebP). PDFs are kept as they are.
  - **Auto-fill:** on the self-hosted app, `readReceipt()` cleans up the photo (grey, flattened lighting, stretched contrast) and sends it to `/api/ocr`.
    `parseReceipt()` then pulls out the total, date, store and category. It fills only boxes the owner hasn't filled or touched, and outlines them in pink.
- **Reports** download as **PDF** (`rpPDF()`, jsPDF + autotable). The tax package adds one receipt per page, numbered R1, R2… CSV is still available.
- **Maintenance:** items are due every so many miles and/or months, counted down from the highest fuel-log odometer, which is remembered in `meta/odometer`.
  "Due soon" means within 14 days or the last tenth of the interval. **Done today** resets an item. Ported from the owner's other app, `z354prance/cabover`.
- **"Needs a look" ticker** at the top of Overview shows: maintenance due or overdue, unattached receipts, a quarterly tax payment due within 21 days, and no Prime statement in over 10 days.
  - The **⋯** button opens a list where notices can be dismissed.
  - Each notice key encodes its situation, so a dismissed notice returns only when the situation changes. Example: `prime:<last statement date>`.
- **New-entry defaults:** new fuel stops and expenses start with the latest trip #. New **trips start blank** (the owner asked for this).

## 6. How to change and ship

1. **Edit `public/index.html` directly.** It is now the source of truth.
   Previous sessions edited a claude.ai-artifact copy and generated this file from it, but that working copy no longer exists.
   Keep the `window.LOCAL_APP=1; window.PDFJS_BASE="/vendor/pdfjs/"` script, the `<script src="/adapter.js">` tag, and the manifest and icon links in `<head>`.
2. **Run locally:** `DATA_DIR=/tmp/hh PORT=8099 APP_PASSWORD= node server.js`. It needs Node 22 or newer. Install the `tesseract` binary to test receipt OCR.
   For realistic data, use a copy of the owner's `seed.json` or `ledger.db` kept **outside** the repo.
3. **Test in a real browser** at phone (390 px) and desktop widths, in light and dark. Playwright was used for this.
   Each time, check the browser console for errors and confirm a fresh reload still shows saved data.
4. **Commit and push to `main`.** The GitHub Action builds the image in about 40 seconds. The owner then uses **Force Update** on the container in Unraid's Docker tab.
5. **Watch out for these:**
   - The page uses `*{min-width:0}`. Flex children that must not shrink need `flex:none`; the ticker broke on this once.
   - Strings inside the `GUIDE` array are single-quoted JS, so apostrophes must be written as `\'`.
   - Never rebuild a list's HTML while the user is typing in it. The template editor lost typed amounts this way and was fixed by updating only the total.
   - Never write a whole settings document from a stale in-memory copy. See `meta/odometer`.

**claude.ai copy.** An older copy runs as a claude.ai artifact, slug `f5413202-547e-43b5-a130-128e4a0403c1`, on the previous account.
It stopped receiving updates after the receipt-OCR and PDF work. The owner uses **only Unraid**, so don't maintain it unless asked.

## 7. Open items and ideas

- Confirm the full 49-statement import with **Replace the estimates** was run. Afterwards the 2026 numbers come from real weeks, and the coverage banner reads "All 49 weeks".
- **2025 data:** none exists in the app. The owner may provide a spreadsheet or Prime statements to import into 2025.
- **Door lettering:** the owner may send USDOT and MC numbers for a door-lettering version of the logo. The logo pack (SVG, PDF, PNG; full color, one color, and a wide version) was delivered as a zip outside the repo. The badge source is `public/icon.svg`.
- **Receipt OCR:** it was tested on generated photo-like receipts. Real faded or crumpled thermal paper will be less reliable, which is why filled boxes are outlined for checking.
  If accuracy disappoints, an optional Claude-vision setting with the owner's own API key would do much better.
- **Unraid GHCR access:** if Unraid reports "denied" when pulling `ghcr.io/z354prance/hyperhaul`, make the package public under GitHub → Packages → hyperhaul → Package settings.
