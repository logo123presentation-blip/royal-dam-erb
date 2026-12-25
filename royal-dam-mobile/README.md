# Royal Dam Android client

This APK is a client for the Royal Dam API running on the owner PC. It does not move the database into the phone.

## Connection model

- Start the Royal Dam desktop app on the host PC.
- Put the phone and PC on the same Wi‑Fi network.
- In the APK login screen, enter `http://PC-LAN-IP:3210/api` and save it.
- Allow the desktop app through Windows Firewall on the Private network.

The APK keeps a local encrypted/browser cache for previously loaded data and queues supported project edits while the PC is temporarily unreachable. New shared data and account authentication require the PC server to be online.

For access from outside the home network, use a private VPN such as Tailscale between the phone and PC. Do not port-forward the API directly to the public internet.

## Build

```powershell
npm install
npm run android:build
```

The debug APK is created at `android/app/build/outputs/apk/debug/app-debug.apk`.
