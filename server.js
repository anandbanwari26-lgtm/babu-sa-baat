const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { randomUUID } = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");
const defaultWebPush = require("web-push");

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(ROOT, "uploads");
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const MAX_MESSAGE_LENGTH = 4000;
const ROOM_CODE_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;
const PUSH_ENDPOINT_HOSTS = ["fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com", "web.push.apple.com"];

function send(socket, value) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
}

async function readJsonBody(req, maxBytes = 16 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function isAllowedPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && PUSH_ENDPOINT_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

function createServer(options = {}) {
  const uploadDir = options.uploadDir || UPLOAD_DIR;
  const dataDir = options.dataDir || DATA_DIR;
  const webPush = options.webPush || defaultWebPush;
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const rooms = new Map();
  const subscriptionsPath = path.join(dataDir, "push-subscriptions.json");
  const vapidPath = path.join(dataDir, "vapid.json");
  const vapidKeys = options.vapidKeys || (() => {
    try {
      return JSON.parse(fs.readFileSync(vapidPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const generated = webPush.generateVAPIDKeys();
      fs.writeFileSync(vapidPath, JSON.stringify(generated, null, 2), { flag: "wx" });
      return generated;
    }
  })();
  webPush.setVapidDetails("mailto:admin@baat.local", vapidKeys.publicKey, vapidKeys.privateKey);

  const subscriptions = new Map();
  try {
    const saved = JSON.parse(fs.readFileSync(subscriptionsPath, "utf8"));
    for (const [room, entries] of Object.entries(saved)) {
      if (!ROOM_CODE_PATTERN.test(room) || !Array.isArray(entries)) continue;
      subscriptions.set(room, new Map(entries
        .filter((entry) => entry.subscription?.endpoint && isAllowedPushEndpoint(entry.subscription.endpoint))
        .map((entry) => [entry.subscription.endpoint, entry])));
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  function persistSubscriptions() {
    const serialized = Object.fromEntries([...subscriptions].map(([room, entries]) => [room, [...entries.values()]]));
    const temporaryPath = `${subscriptionsPath}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(serialized), { flag: "wx" });
    fs.renameSync(temporaryPath, subscriptionsPath);
  }

  async function sendRoomPush(roomCode, payload, senderDeviceId, room) {
    const roomSubscriptions = subscriptions.get(roomCode);
    if (!roomSubscriptions) return;
    const activeDevices = new Set([...room.values()].map((member) => member.deviceId));
    const expired = [];
    const deliveries = [];
    for (const [endpoint, entry] of roomSubscriptions) {
      if (entry.deviceId === senderDeviceId || activeDevices.has(entry.deviceId)) continue;
      deliveries.push(webPush.sendNotification(entry.subscription, JSON.stringify(payload))
        .catch((error) => {
          if (error.statusCode === 404 || error.statusCode === 410) {
            expired.push(endpoint);
            return;
          }
          console.error(`Push delivery failed (${error.statusCode || "network error"}): ${error.message}`);
        }));
    }
    await Promise.all(deliveries);
    if (expired.length) {
      for (const endpoint of expired) roomSubscriptions.delete(endpoint);
      if (roomSubscriptions.size === 0) subscriptions.delete(roomCode);
      persistSubscriptions();
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");

    if (req.method === "GET" && url.pathname === "/api/push/public-key") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ publicKey: vapidKeys.publicKey }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/push/subscribe") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        const status = error.message === "Request body is too large." ? 413 : 400;
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: status === 413 ? error.message : "Invalid subscription request." }));
        return;
      }

      const room = typeof body.room === "string" ? body.room : "";
      const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
      const subscription = body.subscription;
      if (!ROOM_CODE_PATTERN.test(room) || !/^[a-f0-9-]{36}$/i.test(deviceId)
        || !subscription?.endpoint || !isAllowedPushEndpoint(subscription.endpoint)
        || !subscription.keys?.p256dh || !subscription.keys?.auth) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Invalid push subscription." }));
        return;
      }
      try {
        if (!subscriptions.has(room)) subscriptions.set(room, new Map());
        subscriptions.get(room).set(subscription.endpoint, { deviceId, subscription });
        persistSubscriptions();
        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        console.error(`Could not persist push subscription: ${error.message}`);
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Could not save push subscription." }));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/upload") {
      const room = url.searchParams.get("room") || "";
      if (!ROOM_CODE_PATTERN.test(room)) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Invalid room code." }));
        return;
      }

      const id = randomUUID();
      const filePath = path.join(uploadDir, `${id}.data`);
      let decodedName;
      try {
        decodedName = decodeURIComponent(String(req.headers["x-file-name"] || "file"));
      } catch {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Invalid file name." }));
        return;
      }
      const originalName = path.basename(decodedName)
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .slice(0, 180) || "file";
      const contentType = String(req.headers["content-type"] || "application/octet-stream")
        .split(";")[0]
        .slice(0, 120);

      try {
        await pipeline(req, fs.createWriteStream(filePath, { flags: "wx" }));
        const metadata = {
          id,
          room,
          name: originalName,
          type: contentType,
          size: fs.statSync(filePath).size
        };
        await fs.promises.writeFile(`${filePath}.json`, JSON.stringify(metadata), { flag: "wx" });
        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ...metadata, url: `/files/${id}` }));
      } catch (error) {
        await fs.promises.rm(filePath, { force: true });
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Upload failed. Check available disk space and try again." }));
        }
      }
      return;
    }

    const fileMatch = req.method === "GET" && url.pathname.match(/^\/files\/([a-f0-9-]{36})$/);
    if (fileMatch) {
      const filePath = path.join(uploadDir, `${fileMatch[1]}.data`);
      try {
        const metadata = JSON.parse(await fs.promises.readFile(`${filePath}.json`, "utf8"));
        res.writeHead(200, {
          "content-type": metadata.type || "application/octet-stream",
          "content-length": metadata.size,
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(metadata.name)}`,
          "x-content-type-options": "nosniff"
        });
        await pipeline(fs.createReadStream(filePath), res);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(error.code === "ENOENT" ? 404 : 500);
          res.end(error.code === "ENOENT" ? "File not found." : "Unable to read file.");
        } else {
          res.destroy(error);
        }
      }
      return;
    }

    const requestedPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const filePath = path.resolve(PUBLIC_DIR, `.${decodeURIComponent(requestedPath)}`);
    if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`) && filePath !== PUBLIC_DIR) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    try {
      const contents = await fs.promises.readFile(filePath);
      const extension = path.extname(filePath);
      const contentTypes = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".svg": "image/svg+xml"
      };
      res.writeHead(200, {
        "content-type": contentTypes[extension] || "application/octet-stream",
        "x-content-type-options": "nosniff"
      });
      res.end(contents);
    } catch (error) {
      res.writeHead(error.code === "ENOENT" ? 404 : 500);
      res.end(error.code === "ENOENT" ? "Not found" : "Unable to serve file");
    }
  });

  server.requestTimeout = 0;
  const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    webSocketServer.handleUpgrade(req, socket, head, (client) => {
      webSocketServer.emit("connection", client, req);
    });
  });

  webSocketServer.on("connection", (socket, req) => {
    const url = new URL(req.url, "http://localhost");
    const roomCode = url.searchParams.get("room") || "";
    const name = (url.searchParams.get("name") || "Guest").trim().slice(0, 40) || "Guest";
    const deviceId = url.searchParams.get("device") || "";
    if (!ROOM_CODE_PATTERN.test(roomCode)) {
      socket.close(1008, "Invalid room code");
      return;
    }

    const participant = { id: randomUUID(), name, deviceId, socket };
    if (!rooms.has(roomCode)) rooms.set(roomCode, new Map());
    const room = rooms.get(roomCode);
    const participants = [...room.values()].map(({ id, name: participantName }) => ({
      id,
      name: participantName
    }));
    room.set(participant.id, participant);
    send(socket, { type: "welcome", id: participant.id, participants });
    for (const other of room.values()) {
      if (other.id !== participant.id) {
        send(other.socket, { type: "participant-joined", participant: { id: participant.id, name } });
      }
    }

    socket.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        send(socket, { type: "error", message: "Invalid message format." });
        return;
      }

      if (message.type === "chat") {
        const text = typeof message.text === "string" ? message.text.trim() : "";
        if (!text || text.length > MAX_MESSAGE_LENGTH) {
          send(socket, { type: "error", message: `Messages must be 1-${MAX_MESSAGE_LENGTH} characters.` });
          return;
        }
        const outgoing = {
          type: "chat",
          id: randomUUID(),
          participantId: participant.id,
          name: participant.name,
          text,
          timestamp: Date.now()
        };
        for (const member of room.values()) send(member.socket, outgoing);
        void sendRoomPush(roomCode, {
          title: `${participant.name} का message`,
          body: text.slice(0, 180),
          url: `/?room=${encodeURIComponent(roomCode)}`
        }, deviceId, room).catch((error) => console.error(`Could not dispatch room push: ${error.message}`));
      } else if (message.type === "file") {
        if (!message.file || typeof message.file.url !== "string" || !message.file.url.startsWith("/files/")) {
          send(socket, { type: "error", message: "Invalid file link." });
          return;
        }
        const outgoing = {
          type: "file",
          id: randomUUID(),
          participantId: participant.id,
          name: participant.name,
          file: message.file,
          timestamp: Date.now()
        };
        for (const member of room.values()) send(member.socket, outgoing);
        void sendRoomPush(roomCode, {
          title: `${participant.name} ने file भेजी`,
          body: String(message.file.name || "नई file").slice(0, 180),
          url: `/?room=${encodeURIComponent(roomCode)}`
        }, deviceId, room).catch((error) => console.error(`Could not dispatch room push: ${error.message}`));
      } else if (message.type === "signal" && typeof message.to === "string") {
        const recipient = room.get(message.to);
        if (recipient && message.signal && typeof message.signal.type === "string") {
          send(recipient.socket, {
            type: "signal",
            from: participant.id,
            name: participant.name,
            signal: message.signal
          });
        }
      }
    });

    socket.on("close", () => {
      room.delete(participant.id);
      for (const member of room.values()) {
        send(member.socket, { type: "participant-left", id: participant.id });
      }
      if (room.size === 0) rooms.delete(roomCode);
    });
  });

  return { server, webSocketServer };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const { server } = createServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`Baat is ready at http://localhost:${port}`);
  });
}

module.exports = { createServer };
