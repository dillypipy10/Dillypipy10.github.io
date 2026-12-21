# People

Static site hosted on GitHub Pages, with a Node.js server for shared Chatterbox messages.

## Run the chat server

Use Node.js 22 or newer to install/build the Supabase client and run the chat server:

```sh
npm start
```

By default, the server listens on port `8080`, allows the GitHub Pages site origin (`https://dillypipy10.github.io`), and stores the latest 100 messages in `data/messages.json`. The `data/` directory is ignored by Git.

For deployment, run the server on a publicly reachable Node.js host with HTTPS. Persistent disk storage is optional; without it, saved global chat history may be lost when the service restarts. Configure:

- `PORT`: port provided by the hosting service.
- `ALLOWED_ORIGINS`: comma-separated browser origins allowed to connect. Include `https://dillypipy10.github.io`.
- `CHAT_DATA_FILE`: optional path to the JSON message file on persistent storage.
- `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`: optional overrides for the public values in `supabase-config.json`.
- `TRUST_PROXY=true`: only when the server is behind a trusted reverse proxy that sets `X-Forwarded-For`.

The `GET /health` endpoint can be used as a hosting health check.

## Deploy the chat server on Render

`render.yaml` requests Render's free Node.js web service and does not request a persistent disk. Create a Blueprint from this repository's `main` branch, choose a region, and review the resources. If Render prompts for a paid plan or disk, cancel instead of confirming. Free services may sleep when idle, and global chat history can be cleared when the service restarts or redeploys.

After the service reports healthy, copy its HTTPS origin into `chat-config.js` as `window.CHAT_SERVER_URL` and publish that site change. The website will not connect to chat until this URL is set. Keep the service to one instance because chat sessions, local messages, and rate limits are held in memory.

## Supabase sign-in

The browser uses the Supabase JavaScript client pinned in `package.json` and bundled locally for the static site. Run `npm run build:supabase` after changing the client or Supabase configuration. The project URL and publishable key are in `supabase-config.json`. The publishable key is intended to be public; never put a Supabase secret or service-role key in the website. The Node server checks user access tokens against Supabase Auth before issuing short-lived chat sessions.

Enable email sign-in in Supabase Auth and configure its Site URL as `https://dillypipy10.github.io` and allowed redirect URLs to include `https://dillypipy10.github.io/Project2.html` (plus the local URL when testing). Production magic-link email delivery may require configuring a custom SMTP provider in Supabase.

To enable Google sign-in, create a Google OAuth client in Google Cloud Console. Set its authorized JavaScript origin to `https://kcozfjrzustmatwyspsk.supabase.co` and its authorized redirect URI to `https://kcozfjrzustmatwyspsk.supabase.co/auth/v1/callback`. Then enable the Google provider under Supabase Auth providers and enter the Google client ID and client secret there. Keep the client secret in Supabase only; never commit it to this repository. Add `https://dillypipy10.github.io/Project2.html` to Supabase's allowed redirect URLs as described above.

Global chat keeps the latest 100 messages in the server's data file; on Render's free service this storage is temporary and history can be lost when the service restarts or redeploys. Local chat asks for browser location only when selected, rounds coordinates to about 0.001 degrees, and matches each message with users within 10 miles. Rounded coordinates are sent in a request body to create a temporary chat session; its token expires after 30 minutes without activity. The server keeps local messages and approximate coordinates in memory only; neither is written to disk, and both are lost when the server restarts. Coordinates are used for matching and are never sent to other chat users. Browser location is not independently verified and may be spoofed.

## Connect Chatterbox

Set `window.CHAT_SERVER_URL` in `chat-config.js` to the server's public HTTPS origin, for example `https://chat.example.com`, then publish the updated site. Do not include a path, query, or secret in this URL. The frontend also accepts `http://localhost:8080` as a server URL for local testing.

To test the website and server locally, set `CHAT_SERVER_URL` to `http://localhost:8080` and start the server with `ALLOWED_ORIGINS=http://localhost:4173 npm start`. In a second terminal, serve the repository with `python3 -m http.server 4173` and open `http://localhost:4173/Project2.html`.

The app and server are deployed separately: GitHub Pages serves the website, while your Node.js host runs `server.js`. Users must sign in with a verified email link; chat display names are not verified. The server validates message sizes and languages and limits each client address to 30 messages per minute.
