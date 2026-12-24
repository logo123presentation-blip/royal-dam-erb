# Royal Dam Desktop

## Edit the app

- Edit the UI in the root file: `../royal-dam-erp-updated.html`.
- Run `npm run start` to copy the UI and local API, then open Electron.
- Run `npm run dist` to create the Windows installer in `dist/`.
- The current installer is generated in `dist/منظومة-السد-الملكي-Setup-${version}.exe`.
- Run `npm run release` with `GH_TOKEN` set to build and publish a GitHub release.

## Automatic updates

Packaged apps check GitHub for updates eight seconds after startup and every six hours. When a release is found, users see the in-app update prompt, download it, and restart once to install it. Update files replace only the installed application; login tokens remain in Electron user data and company data remains in `Documents\Royal Dam ERP Data`.

To deploy a version, increment `package.json`'s `version`, commit the change, and push a matching tag such as `v5.4.30`. The GitHub Actions workflow builds and publishes the Windows installer and update metadata. Users must be running a packaged build, not `npm run start`, to receive updates.

## Use one PC as the data server

The host PC runs the embedded API on port `3210` and stores the company database in `Documents\Royal Dam ERP Data`. The folder contains the database cache, sync queue, backups, and a `DO_NOT_DELETE_THIS_FOLDER.txt` marker. Keep the host PC and app running while other devices use the system.

On the host PC, create `.env` beside the development app with `ROYAL_DAM_SERVER_MODE=host` (host mode is already the default). On another device, create `.env` with `ROYAL_DAM_SERVER_MODE=client` and `API_BASE_URL=http://HOST-PC-LAN-IP:3210/api`; for an installed build, place that file in the Electron user-data folder shown by the app's installation profile. Then allow the app through Windows Firewall on the Private network. When the host is unavailable, the client uses its encrypted local cache for previously loaded records and queues normal project edits until the host returns. Account registration and AI/file extraction remain online-only.

When the owner signs in on the host PC, the app opens the owner dashboard first. It shows live users through a heartbeat, marks inactive sessions offline, and can suspend or reactivate accounts. The admin API requires the owner role; normal owners are restricted to the host, while the protected `salem` owner account can open the dashboard from another device too.

## Folder guide

- `main.js`, `preload.js`: Electron shell and secure bridge.
- `scripts/`: build-time copy scripts.
- `services/`: local quantity-takeoff services.
- `build/`: application icons used by Electron and Windows.
- `dist/`: current build output only; old builds belong in the root `_archive/` folder.
- `node_modules/`: installed dependencies; do not edit manually.
- `.royal-dam-data/`: local offline data; keep it if you need the desktop data.

`index.html`, `renderer/index.html`, and `local-api.mjs` are generated copies used by the desktop build. Edit their source files instead of editing these copies manually.
