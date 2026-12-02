# Baat Live

A phone-style, room-code chat website with live text messaging, browser notifications, voice notes, file sharing, and WebRTC voice/video calls.

## Run locally

1. Install Node.js 18 or newer.
2. In PowerShell, run `npm.cmd install`.
3. Run `npm.cmd start`.
4. Open `http://localhost:3000` and share the room link with the other person.

## Deploy with GitHub and Render

The app requires a Node.js web service; GitHub Pages alone cannot run its WebSocket or push server. The included `render.yaml` configures a Render web service, HTTPS, and a persistent disk for uploads and VAPID keys. In Render, create a Blueprint from the public GitHub repository and approve the paid Starter service and 1 GB disk before creating it. Render then deploys the app at an HTTPS `*.onrender.com` address.

Keep the Render disk attached and do not publish `data/`, `uploads/`, or `vapid.json`. The `.gitignore` excludes these local runtime files. A free ephemeral service is not suitable for this app's persistent uploads and VAPID keys.

To join from another device on the same Wi-Fi, open `http://<this-computer's-local-IP>:3000`. Your firewall must allow the connection. Microphone and camera access generally require `localhost` or HTTPS.

## Notes

- Uploads are streamed to the `uploads/` folder without an application-level file-size cap. Practical limits are available disk space, network stability, and the browser/device. Back up or remove this folder to manage storage.
- Chat history is live-only and kept in connected browsers; it is not saved by the server.
- To receive message alerts, each recipient must allow browser notifications using the bell button once. Web Push subscriptions are saved locally and notifications can arrive with the tab in the background or closed, as long as this Node server stays running and the browser/device permits background push. The browser's push service also needs an internet connection.
- Some private/incognito browser windows disable Web Push even when notifications are allowed. In that case the app reports that background push is unavailable; keep the room open to receive live alerts.
- Push subscriptions and generated VAPID private keys are stored in the ignored `data/` folder. Keep `data/vapid.json` when restarting the server so existing subscriptions remain valid.
- `localhost` is a secure context for testing. Push notifications on other devices require serving the app over HTTPS; plain HTTP on a LAN IP cannot register a service worker/push subscription. On iPhone/iPad, web push generally requires a supported iOS version and adding the site to the Home Screen.
- Calls use a public STUN server. Some NAT, firewall, or mobile networks require a TURN service for reliable audio/video; none is configured in this local setup.
- For internet hosting, use HTTPS/WSS, configure a TURN server, set appropriate upload/storage limits and access controls, and run behind a production web server. The room code is a shared access key, not account authentication.
