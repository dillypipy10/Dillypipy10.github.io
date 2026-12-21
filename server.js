const http = require("node:http");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const supabaseConfig = require("./supabase-config.json");

const PORT = Number(process.env.PORT || 8080);
const MAX_MESSAGES = 100;
const MAX_REQUEST_BYTES = 8192;
const MESSAGE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 1000;
const LOCAL_RADIUS_MILES = 10;
const EARTH_RADIUS_MILES = 3958.8;
const LOCAL_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_CHAT_SESSIONS = 10000;
const SUPABASE_URL = (process.env.SUPABASE_URL || supabaseConfig.url).replace(/\/+$/, "");
const SUPABASE_PUBLISHABLE_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY || supabaseConfig.publishableKey;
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
let localMessages = [];
let writeQueue = Promise.resolve();
const eventClients = new Set();
const rateLimits = new Map();
const chatSessions = new Map();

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
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  response.setHeader("Access-Control-Max-Age", "600");
  response.setHeader("Vary", "Origin");
  return true;
}

async function verifySupabaseUser(request) {
  const authorization = request.headers.authorization || "";
  const accessToken = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  if (!accessToken) {
    throw Object.assign(new Error("Sign in to use chat."), { statusCode: 401 });
  }

  let response;
  try {
    response = await fetch(SUPABASE_URL + "/auth/v1/user", {
      headers: {
        "apikey": SUPABASE_PUBLISHABLE_KEY,
        "Authorization": "Bearer " + accessToken
      },
      signal: AbortSignal.timeout(8000)
    });
  } catch (error) {
    console.error("Could not verify Supabase session:", error);
    throw Object.assign(new Error("Authentication service is unavailable."), { statusCode: 503 });
  }

  if (response.status === 401 || response.status === 403) {
    throw Object.assign(new Error("Sign in again to use chat."), { statusCode: 401 });
  }
  if (!response.ok) {
    console.error("Supabase user verification failed with HTTP " + response.status + ".");
    throw Object.assign(new Error("Authentication service is unavailable."), { statusCode: 503 });
  }

  const user = await response.json();
  if (!user || typeof user.id !== "string") {
    throw Object.assign(new Error("Authentication service returned an invalid user."), { statusCode: 502 });
  }
  return user;
}

function getChatSession(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return null;
  }
  const session = chatSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    chatSessions.delete(token);
    return null;
  }
  session.expiresAt = Date.now() + LOCAL_SESSION_TTL_MS;
  return session;
}

function revokeChatSession(token) {
  chatSessions.delete(token);
  for (const client of eventClients) {
    if (client.sessionToken !== token) continue;
    clearInterval(client.heartbeat);
    client.response.end();
    eventClients.delete(client);
  }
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

function validLocation(latitude, longitude) {
  return Number.isFinite(latitude) &&
    latitude >= -90 && latitude <= 90 &&
    Number.isFinite(longitude) &&
    longitude >= -180 && longitude <= 180;
}

function distanceMiles(first, second) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDifference = radians(second.latitude - first.latitude);
  const longitudeDifference = radians(second.longitude - first.longitude);
  const firstLatitude = radians(first.latitude);
  const secondLatitude = radians(second.latitude);
  const haversine = Math.sin(latitudeDifference / 2) ** 2 +
    Math.cos(firstLatitude) * Math.cos(secondLatitude) *
    Math.sin(longitudeDifference / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.sqrt(haversine));
}

function messagesForLocation(location) {
  return localMessages
    .filter((message) => distanceMiles(location, message) <= LOCAL_RADIUS_MILES)
    .map(({ username, text, language, createdAt }) => ({ username, text, language, createdAt }));
}

function publishMessages(mode) {
  for (const client of eventClients) {
    if (client.mode !== mode) continue;

    if (!getChatSession(client.sessionToken)) {
      clearInterval(client.heartbeat);
      client.response.end();
      eventClients.delete(client);
      continue;
    }
    const channelMessages = client.mode === "local"
      ? messagesForLocation(client.location)
      : messages;
    const event = "data: " + JSON.stringify(channelMessages) + "\n\n";
    if (!client.response.write(event)) {
      clearInterval(client.heartbeat);
      client.response.end();
      eventClients.delete(client);
    }
  }
}

function addMessage(message, mode, location) {
  if (mode === "local") {
    localMessages = [...localMessages, { ...message, ...location }].slice(-MAX_MESSAGES);
    publishMessages("local");
    return Promise.resolve(message);
  }

  const operation = writeQueue.then(async () => {
    const nextMessages = [...messages, message].slice(-MAX_MESSAGES);
    await persistMessages(nextMessages);
    messages = nextMessages;
    publishMessages("global");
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

  if (request.method === "POST" && url.pathname === "/api/chat-sessions") {
    if (!request.headers["content-type"]?.startsWith("application/json")) {
      sendJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(await readRequestBody(request));
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : "Invalid JSON." });
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
        (payload.mode !== "global" && payload.mode !== "local")) {
      sendJson(response, 400, { error: "Mode must be global or local." });
      return;
    }
    const location = payload.mode === "local"
      ? { latitude: payload.latitude, longitude: payload.longitude }
      : null;
    if (payload.mode === "local" &&
        !validLocation(location.latitude, location.longitude)) {
      sendJson(response, 400, { error: "A valid location is required for local chat." });
      return;
    }

    if (!allowMessage(request)) {
      sendJson(response, 429, { error: "Chat session limit reached. Try again in a minute." });
      return;
    }

    let user;
    try {
      user = await verifySupabaseUser(request);
    } catch (error) {
      sendJson(response, error.statusCode || 503, { error: error.message });
      return;
    }

    if (chatSessions.size >= MAX_CHAT_SESSIONS) {
      const now = Date.now();
      for (const [token, session] of chatSessions) {
        if (session.expiresAt <= now) chatSessions.delete(token);
      }
      if (chatSessions.size >= MAX_CHAT_SESSIONS) {
        sendJson(response, 503, { error: "Chat is temporarily full. Try again later." });
        return;
      }
    }

    const sessionToken = randomBytes(32).toString("base64url");
    chatSessions.set(sessionToken, {
      userId: user.id,
      mode: payload.mode,
      location,
      expiresAt: Date.now() + LOCAL_SESSION_TTL_MS
    });
    sendJson(response, 201, { session: sessionToken });
    return;
  }

  if (request.method === "DELETE" && url.pathname === "/api/chat-sessions") {
    let payload;
    try {
      payload = JSON.parse(await readRequestBody(request));
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : "Invalid JSON." });
      return;
    }
    if (!payload || typeof payload.session !== "string") {
      sendJson(response, 400, { error: "A chat session is required." });
      return;
    }
    if (!allowMessage(request)) {
      sendJson(response, 429, { error: "Chat session limit reached. Try again in a minute." });
      return;
    }

    let user;
    try {
      user = await verifySupabaseUser(request);
    } catch (error) {
      sendJson(response, error.statusCode || 503, { error: error.message });
      return;
    }

    const session = getChatSession(payload && payload.session);
    if (!session || session.userId !== user.id) {
      sendJson(response, 404, { error: "Chat session not found." });
      return;
    }
    revokeChatSession(payload.session);
    response.writeHead(204);
    response.end();
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/messages") {
    const session = getChatSession(url.searchParams.get("session"));
    if (!session) {
      sendJson(response, 401, { error: "Chat session expired. Sign in again." });
      return;
    }
    if (session.mode === "global") {
      sendJson(response, 200, messages);
      return;
    }
    sendJson(response, 200, messagesForLocation(session.location));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/events") {
    const sessionToken = url.searchParams.get("session");
    const session = getChatSession(sessionToken);
    if (!session) {
      sendJson(response, 401, { error: "Chat session expired. Sign in again." });
      return;
    }

    const client = { response, mode: session.mode, location: session.location, sessionToken, heartbeat: null };
    const initialMessages = session.mode === "local"
      ? messagesForLocation(session.location)
      : messages;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    response.write("data: " + JSON.stringify(initialMessages) + "\n\n");
    eventClients.add(client);
    client.heartbeat = setInterval(() => {
      if (!getChatSession(sessionToken)) {
        response.end();
        return;
      }
      response.write(":keepalive\n\n");
    }, 25000);
    response.on("close", () => {
      clearInterval(client.heartbeat);
      eventClients.delete(client);
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/messages") {
    if (!request.headers["content-type"]?.startsWith("application/json")) {
      sendJson(response, 415, { error: "Content-Type must be application/json." });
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
    const session = getChatSession(payload.session);
    if (!session) {
      sendJson(response, 401, { error: "Chat session expired. Sign in again." });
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
    if (!allowMessage(request)) {
      sendJson(response, 429, { error: "Message limit reached. Try again in a minute." });
      return;
    }

    try {
      await addMessage(message, session.mode, session.location);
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
