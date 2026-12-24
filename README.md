# منظومة السد الملكي — Cloud ERP

The original RTL Arabic interface remains in `royal-dam-erp-updated.html`. The desktop app has a LAN host mode: one trusted Windows PC runs the embedded API, and the company database plus rolling backups stay in `Documents\Royal Dam ERP Data` on that PC. Other devices use client mode and connect through the same router; they do not store company records locally.

## Single-PC data server over the router

1. Install and start the app on the trusted host PC. Host mode is the default and listens on port `3210`.
2. Keep the folder `Documents\Royal Dam ERP Data` intact. It contains the database cache, pending queue, backups, and a `DO_NOT_DELETE_THIS_FOLDER.txt` marker.
3. Find the host PC's private LAN address, such as `192.168.1.20`. On each client device, set `ROYAL_DAM_SERVER_MODE=client` and `API_BASE_URL=http://192.168.1.20:3210/api` in the app's `.env` file under its Electron user-data folder.
4. Allow the app through Windows Firewall on the Private network only. All devices must be connected to the same trusted router. When the host is unavailable, previously loaded client data remains in an encrypted Electron cache and normal project edits are queued locally; the queue uploads automatically after the host returns. New account registration and AI/file extraction require the host connection.

## 1. Create a MySQL database

1. Create a managed MySQL database with a strong application user and password.
2. Copy its MySQL connection string, for example `mysql://USER:PASSWORD@HOST:3306/royal-dam`.
3. Restrict network access to the cloud service where possible and enable provider backups.

## 2. Deploy the API (Render)

1. Push this folder to a private GitHub repository.
2. In Render, choose **New → Blueprint** and select the repository; `render.yaml` creates the service.
3. Set `DATABASE_URL` to the MySQL string. Render generates `JWT_SECRET`; leave `CORS_ORIGIN=*` for the desktop app.
4. Deploy and open `https://YOUR-SERVICE.onrender.com/health`. It should return `{ "ok": true }`. Render provides HTTPS by default.
5. Locally, enter `royal-dam-api`, copy `.env.example` to `.env`, set `INITIAL_ADMIN_PASSWORD` to a strong password, run `npm install`, `npm run seed`, then `npm start`. Run `npm run seed` once against the deployed database too (with its production environment values) to create the initial accounts.

## 3. Configure and build the desktop installer

1. In `royal-dam-desktop`, copy `.env.example` to `.env` and set `API_BASE_URL=https://YOUR-SERVICE.onrender.com/api`.
2. Run `npm install` then `npm run start` for development.
3. Run `npm run dist` to create the Windows NSIS installer (plus macOS/Linux targets when built on their respective platforms).
4. Install the same generated installer on a second device. Sign in with the same account; creating a project on one device appears automatically on the other within 20 seconds or immediately when it receives focus.

## Data migration, backups, and rollback

- Export a JSON backup from the old app before switching. From `royal-dam-api`, run `npm run migrate -- path/to/backup.json` with production `DATABASE_URL` configured. It imports business data; users are intentionally excluded because old backups can contain plaintext passwords. Run `npm run seed` and reset passwords instead.
- Owners can export data through `GET /api/backup` and restore a validated backup using `POST /api/backup/restore`.
- Atlas backups are the primary rollback mechanism. Test a restore procedure before relying on it in production.

## Security notes

Never commit `.env`, database credentials, or a production Electron encryption key. Electron uses context isolation and disables Node integration; cloud credentials and sync traffic should travel only over HTTPS. The local device cache is compressed for resilience but is not an encrypted database; protect the Windows account and use the app's backup export for an additional copy.
