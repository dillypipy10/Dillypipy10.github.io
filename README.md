# People

Static site hosted on GitHub Pages, with a Node.js server for shared Chatterbox messages.

## Run the chat server

Use Node.js 18 or newer. The chat server uses Node's built-in modules and needs no additional packages:

```sh
npm start
```

By default, the server listens on port `8080`, allows the GitHub Pages site origin (`https://dillypipy10.github.io`), and stores the latest 100 messages in `data/messages.json`. The `data/` directory is ignored by Git.

For deployment, run the server on a publicly reachable Node.js host with HTTPS and persistent disk storage. Configure:

- `PORT`: port provided by the hosting service.
- `ALLOWED_ORIGINS`: comma-separated browser origins allowed to connect. Include `https://dillypipy10.github.io`.
- `CHAT_DATA_FILE`: optional path to the JSON message file on persistent storage.
- `TRUST_PROXY=true`: only when the server is behind a trusted reverse proxy that sets `X-Forwarded-For`.

The `GET /health` endpoint can be used as a hosting health check.

## Connect Chatterbox

Set `window.CHAT_SERVER_URL` in `chat-config.js` to the server's public HTTPS origin, for example `https://chat.example.com`, then publish the updated site. Do not include a path, query, or secret in this URL. The frontend also accepts `http://localhost:8080` as a server URL for local testing.

To test the website and server locally, set `CHAT_SERVER_URL` to `http://localhost:8080` and start the server with `ALLOWED_ORIGINS=http://localhost:4173 npm start`. In a second terminal, serve the repository with `python3 -m http.server 4173` and open `http://localhost:4173/Project2.html`.

The app and server are deployed separately: GitHub Pages serves the website, while your Node.js host runs `server.js`. The chat is public and does not have accounts; usernames are not verified. Anyone who can reach the site can read and post messages. The server validates message sizes and languages, limits each client address to 30 messages per minute, and retains only the latest 100 messages. Use persistent storage if messages should survive server restarts.
