# Hyperhaul (self-hosted)

Your fuel, trips, expenses, fixed costs, students and tax estimates as a web app.
It runs in one Docker container with its own database: a single SQLite file kept in a Docker volume.

On first start it can load starting records from a `seed.json` file: past fuel, trips, expenses, fixed costs and student pay.

**Your data is not in this repository.** `seed.json` holds private business and payroll records, so `.gitignore` keeps it out of git.
Put your own `seed.json` next to the `Dockerfile` before you build, or in the data volume as `/data/seed.json`.
Without one, the app starts empty.

## Run it

You need Docker Desktop on Windows or Mac, or Docker on Linux.

1. Open `docker-compose.yml` and change `APP_PASSWORD` from `change-me` to your own password.
2. In this folder, run:

   ```
   docker compose up -d --build
   ```

3. Open http://localhost:8080 and sign in with any username and your password.

To use it from your phone, open `http://<your computer's IP>:8080`. Then use "Add to Home Screen" to get an app icon.

To stop it, run `docker compose down`. Your data stays in the `ledger-data` volume.

## Unraid

The container image is built automatically by GitHub Actions and published as `ghcr.io/z354prance/hyperhaul:latest`.

1. Load the template. Open the Unraid web terminal (the **>_** icon at the top right) and run:

   ```
   wget -O /boot/config/plugins/dockerMan/templates-user/my-hyperhaul.xml https://raw.githubusercontent.com/z354prance/hyperhaul/main/unraid/hyperhaul.xml
   ```

2. (Optional) Copy your `seed.json` to `/mnt/user/appdata/hyperhaul/` to start with your existing records.
3. Go to **Docker → Add Container** and choose **hyperhaul** from the **Template** list (under User templates). Set a **Password**, then click **Apply**.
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

The **Reports** tab has eight reports: profit & loss, trip profitability, revenue by customer, fuel by month & state, expense detail, fixed costs, students & training, and a tax worksheet.
Each one can cover the full year, a quarter, a month or a custom date range. You can download a report as a CSV or as a printable page, or use **Print** to save it as a PDF.

## Backups

- In the app, **Full backup (JSON)** at the bottom of every page downloads everything.
- The database itself is `/data/ledger.db` inside the container. To copy it out, run `docker cp hyperhaul:/data/ledger.db .`

## Reaching it away from home

Leave the password on. Put it behind something that provides HTTPS before you open it to the internet, for example Tailscale, a Cloudflare Tunnel, or a reverse proxy like Caddy. The built-in password uses HTTP Basic auth, which is only safe over HTTPS.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `APP_PASSWORD` | (none) | Password for the whole app. If it's empty, there's no password. |
| `PORT` | 8080 | Port inside the container |
| `DATA_DIR` | /data | Where `ledger.db` is stored |

## How it's built

- `server.js`: Node 22 with no npm packages. It uses the built-in `node:sqlite`, a small REST API, and live updates over Server-Sent Events, so an entry made on your phone shows up on your laptop.
- `public/index.html`: the app, the same page as the claude.ai version.
- `public/adapter.js`: connects the page to this server's database.
- `seed.json`: your imported records. It's loaded only when the database is empty.
