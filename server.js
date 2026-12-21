const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const PORT = Number(process.env.PORT || 8080);
const MAX_MESSAGES = 100;
const MAX_REQUEST_BYTES = 8192;
const MESSAGE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 1000;
const ALLOWED_LANGUAGES = new Set([
  "en", "es", "fr", "de", "it", "pt", "zh", "ja", "ar", "hi", "ru", "other"
]);
const DATA_FILE = path.resolve(
  process.env.CHAT_DATA_FILE || path.join(__dirname, "data", "messages.json")
);
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || "https://dillypipy10.github.io")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

let messages = [];
let writeQueue = Promise.resolve();
const eventClients = new Set();
const rateLimits = new Map();

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(data));
}

function applyCors(request, response) {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (!ALLOWED_ORIGINS.has(origin)) return false;

  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
  response.setHeader("Access-Control-Max-Age", "600");
  response.setHeader("Vary", "Origin");
  return true;
}

function isMessage(message) {
  return message &&
    typeof message.username === "string" &&
    message.username.length >= 2 &&
    message.username.length <= 24 &&
    typeof message.text === "string" &&
    message.text.length >= 1 &&
    message.text.length <= 500 &&
    ALLOWED_LANGUAGES.has(message.language) &&
    typeof message.createdAt === "string";
}

async function loadMessages() {
  try {
    const stored = JSON.parse(await fs.readFile(DATA_FILE, "utf8"));
    if (!Array.isArray(stored)) {
      throw new Error("Chat data file must contain a JSON array.");
    }
    if (!stored.every(isMessage)) {
      throw new Error("Chat data file contains an invalid message.");
    }
    return stored.slice(-MAX_MESSAGES);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function persistMessages(nextMessages) {
  await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
  const temporaryFile = DATA_FILE + "." + process.pid + "." + Date.now() + ".tmp";
  await fs.writeFile(temporaryFile, JSON.stringify(nextMessages), { mode: 0o600 });
  await fs.rename(temporaryFile, DATA_FILE);
}

function publishMessages() {
  const event = "data: " + JSON.stringify(messages) + "\n\n";
  for (const client of eventClients) {
    if (!client.write(event)) {
      eventClients.delete(client);
    }
  }
}

function addMessage(message) {
  const operation = writeQueue.then(async () => {
    const nextMessages = [...messages, message].slice(-MAX_MESSAGES);
    await persistMessages(nextMessages);
    messages = nextMessages;
    publishMessages();
    return message;
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

function clientAddress(request) {
  if (TRUST_PROXY) {
    const forwardedFor = request.headers["x-forwarded-for"];
    if (typeof forwardedFor === "string" && forwardedFor.trim()) {
      return forwardedFor.split(",")[0].trim();
    }
  }
  return request.socket.remoteAddress || "unknown";
}

function allowMessage(request) {
  const now = Date.now();
  const address = clientAddress(request);
  let limit = rateLimits.get(address);

  if (!limit || now >= limit.resetAt) {
    limit = { count: 0, resetAt: now + RATE_WINDOW_MS };
  }
  if (limit.count >= MESSAGE_LIMIT) {
    rateLimits.set(address, limit);
    return false;
  }

  limit.count += 1;
  rateLimits.set(address, limit);
  if (rateLimits.size > 10000) {
    for (const [key, value] of rateLimits) {
      if (now >= value.resetAt) rateLimits.delete(key);
    }
  }
  return true;
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;

    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        rejected = true;
        reject(Object.assign(new Error("Request body is too large."), { statusCode: 413 }));
        request.resume();
        return;
      }
      if (!rejected) chunks.push(chunk);
    });
    request.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });
}

async function handleRequest(request, response) {
  if (!applyCors(request, response)) {
    sendJson(response, 403, { error: "Origin is not allowed." });
    return;
  }

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  const url = new URL(request.url, "http://localhost");
  if (request.method === "GET" && url.pathname === "/health") {
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/messages") {
    sendJson(response, 200, messages);
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/events") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    response.write("data: " + JSON.stringify(messages) + "\n\n");
    eventClients.add(response);
    const heartbeat = setInterval(() => response.write(":keepalive\n\n"), 25000);
    response.on("close", () => {
      clearInterval(heartbeat);
      eventClients.delete(response);
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/messages") {
    if (!request.headers["content-type"]?.startsWith("application/json")) {
      sendJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }
    if (!allowMessage(request)) {
      sendJson(response, 429, { error: "Message limit reached. Try again in a minute." });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(await readRequestBody(request));
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : "Invalid JSON." });
      return;
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      sendJson(response, 400, { error: "Message must be a JSON object." });
      return;
    }
    const message = {
      username: typeof payload.username === "string" ? payload.username.trim() : "",
      text: typeof payload.text === "string" ? payload.text.trim() : "",
      language: payload.language,
      createdAt: new Date().toISOString()
    };
    if (!isMessage(message)) {
      sendJson(response, 400, { error: "Enter a 2-24 character username, a message up to 500 characters, and a supported language." });
      return;
    }

    try {
      await addMessage(message);
      sendJson(response, 201, message);
    } catch (error) {
      console.error("Could not save chat message:", error);
      sendJson(response, 500, { error: "The message could not be saved." });
    }
    return;
  }

  sendJson(response, 404, { error: "Not found." });
}

async function start() {
  messages = await loadMessages();
  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      console.error("Request failed:", error);
      if (!response.headersSent) {
        sendJson(response, 500, { error: "Internal server error." });
      } else {
        response.destroy(error);
      }
    });
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log("Chatterbox server listening on port " + PORT + ".");
  });
}

start().catch((error) => {
  console.error("Could not start Chatterbox server:", error);
  process.exitCode = 1;
});
