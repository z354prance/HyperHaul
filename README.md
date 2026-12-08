# Hyperhaul (self-hosted)

> Picking this project up in a new session? Start with [HANDOFF.md](HANDOFF.md): how it's built, the data model, the Prime statement rules, and what's open.

Your fuel, trips, expenses, fixed costs, students and tax estimates as a web app.
It runs in one Docker container with its own database: a single SQLite file kept in a Docker volume.

On first start it can load starting records from a `seed.json` file: past fuel, trips, expenses, fixed costs and student pay.

**Your data is not in this repository.** `seed.json` holds private business and payroll records, so `.gitignore` keeps it out of git.
Put your own `seed.json` next to the `Dockerfile` before you build, or in the data volume as `/data/seed.json`.
Without one, the app starts empty.

## Run it

You need Docker Desktop on Windows or Mac, or Docker on Linux.

1. Open `docker-compose.yml` and set `APP_PASSWORD` to a starting password. You can change it later in **Settings**.
2. In this folder, run:

   ```
   docker compose up -d --build
   ```

3. Open http://localhost:8080 and sign in with that password.

To use it from your phone, open `http://<your computer's IP>:8080`. Then use "Add to Home Screen" to get an app icon.

To stop it, run `docker compose down`. Your data stays in the `ledger-data` volume.

## Unraid

The container image is built automatically by GitHub Actions and published as `ghcr.io/z354prance/hyperhaul:latest`.

1. Load the template. Open the Unraid web terminal (the **>_** icon at the top right) and run:

   ```
   wget -O /boot/config/plugins/dockerMan/templates-user/my-hyperhaul.xml https://raw.githubusercontent.com/z354prance/hyperhaul/main/unraid/hyperhaul.xml
   ```

2. (Optional) Copy your `seed.json` to `/mnt/user/appdata/hyperhaul/` to start with your existing records.
3. Go to **Docker → Add Container** and choose **hyperhaul** from the **Template** list (under User templates). Set a **Starting password**, then click **Apply**.
4. Open `http://<unraid-ip>:8080`.

The app runs as `nobody:users` (99:100), like other Unraid containers. Your database is at `/mnt/user/appdata/hyperhaul/ledger.db`.
If the pull fails with "denied", make the package public on GitHub: open your profile, go to **Packages → hyperhaul → Package settings**, and change the visibility to **Public**.

## Without compose

```
docker build -t hyperhaul .
docker run -d --name hyperhaul -p 8080:8080 -e APP_PASSWORD=yourpassword -v ledger-data:/data --restart unless-stopped hyperhaul
```

## Prime settlement statements

On the **Fixed costs** tab (or **+ Add**), choose **Upload Prime statement (PDF)**. You can pick several at once.
For each statement, the app reads:

- every fixed deduction: truck payment, APU, insurance, permits, highway tax, fuel tax, mileage charge, tolls and fees
- Prime fuel discounts, which lower your fuel cost
- other Prime pay, such as toll pay and incentives
- student wages, payroll taxes and workers' comp, matched to the student by name (a new student is added if needed)
- trips on the statement that aren't in your Trips yet, which you can add

You review it all before anything is saved. Fuel, DEF, reefer fuel and washes are skipped because they're already in your own logs.
Weeks already covered by the year-to-date numbers (through Dec 4, 2026) are flagged so they aren't counted twice.
The PDF reader (pdf.js) is bundled, so uploads work without internet access.

## Reports

The **Reports** tab has nine reports: profit & loss, trip profitability, revenue by customer, fuel by month & state, expense detail, fixed costs, students & training, a tax worksheet, and a **tax package with receipts**.
Reports download as PDFs (or CSV). The tax package is one PDF for your tax preparer. It combines the P&L, tax worksheet, expense detail, fixed costs, fuel by state and students, and builds in every receipt image full size. Each receipt is numbered (R1, R2…) and matched to its expense. PDF receipts are turned into page images, one receipt per page.
Each one can cover the full year, a quarter, a month or a custom date range. You can download a report as a CSV or as a printable page, or use **Print** to save it as a PDF.

## Receipts

Attach receipt photos or PDFs to expenses: tap **Photo** (camera) or **Upload** in an expense, or use **+ → Snap a receipt** to save one to the **Receipts** vault and attach it later.
Photos are resized to 1800 px and saved as WebP (JPEG on browsers that can't make WebP), usually 100–250 KB each.
When you add a receipt, the server reads it with [Tesseract](https://github.com/tesseract-ocr/tesseract) (built into the image; nothing leaves your server) and fills in the expense's total, date, store and a best-guess category. Only empty boxes are filled, and filled ones are outlined so you can check them. Receipt text is searchable.
On your own server they're plain files in `/data/receipts/`, so back up the whole `/data` folder (on Unraid: `/mnt/user/appdata/hyperhaul`).

## Maintenance

**Maintenance** tracks oil, filters, grease, the DOT inspection, anything you service: every so many miles, months, or both, whichever comes first.
It counts down from the odometer on your latest fuel stop (remembered across years) and flags items due soon or overdue. **Done today** resets an item.
A starter list for an over-the-road tractor is one tap away; change the intervals to match your truck's manual.

**Needs a look**, the strip at the top of Overview, rolls through what's waiting: maintenance coming due, receipts not attached to an expense,
a quarterly tax payment due within three weeks, and a Prime statement you haven't uploaded in over 10 days.
Tap **⋯** to see them all and dismiss any (say, during a vacation). A dismissed notice comes back only when something changes.

## Signing in

Hyperhaul has its own sign-in screen. Each device stays signed in for 90 days.

- `APP_PASSWORD` is only the **starting** password. Once you change it in **Settings → Sign-in & password**, that new password is the one that counts. The stored copy is hashed with scrypt.
- In Settings you can also **Sign out**, **Sign out other devices**, or turn the password off.
- After 8 wrong passwords, that device has to wait 15 minutes.
- **Forgot it?** Add `APP_PASSWORD_RESET=newpassword` to the container, restart, and sign in with it. Then remove that setting and restart again.

Use HTTPS (Tailscale, a Cloudflare Tunnel, or a reverse proxy) before you open Hyperhaul to the internet.

## Backups

- In the app, **Settings → Data → Full backup (JSON)** downloads everything.
- The database itself is `/data/ledger.db` inside the container. To copy it out, run `docker cp hyperhaul:/data/ledger.db .`
- Receipt files are in `/data/receipts/`. The JSON backup doesn't include them, so back up the whole `/data` folder (on Unraid, `/mnt/user/appdata/hyperhaul`).

## Settings

| Variable | Default | What it does |
|---|---|---|
| `APP_PASSWORD` | (none) | Starting password, used until you set one in Settings. |
| `APP_PASSWORD_RESET` | (none) | Recovery: replaces the stored password at startup. Remove it after you sign in. |
| `PORT` | 8080 | Port inside the container |
| `DATA_DIR` | /data | Where `ledger.db` is stored |

## How it's built

- `server.js`: Node 22 with no npm packages. It uses the built-in `node:sqlite`, a small REST API, and live updates over Server-Sent Events, so an entry made on your phone shows up on your laptop.
- `public/index.html`: the app, the same page as the claude.ai version.
- `public/adapter.js`: connects the page to this server's database.
- `seed.json`: your imported records. It's loaded only when the database is empty.
