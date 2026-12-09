# Boro Kings: your own website + multiplayer

This folder is the whole game plus a small server that connects players.

```
server.js          the server (serves the game, relays players, filters chat)
package.json       tells the host to install "ws" and run server.js
public/index.html  the game (replace it when there's a new version)
```

## Put it online for free (Render)

1. Make a free GitHub account, then a **new repository** (e.g. `boro-kings`).
2. Click **"uploading an existing file"** and drag in `server.js`, `package.json`,
   `README.md` and the `public` folder. Commit.
3. Make a free account at render.com → **New → Web Service** → pick your repo.
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: Free
4. Render gives you a link like `https://boro-kings-xxxx.onrender.com`.
   That link **is the game**, and everyone who opens it is in the same world.

Free servers sleep after ~15 minutes with nobody on; the first visit after that
takes about a minute to wake up.

## Updating the game
Replace `public/index.html` in your repo with the new BoroKings.html (rename it to
index.html). Render redeploys by itself.

## Run it on your own computer
Install Node.js (nodejs.org), then in this folder:
```
npm install
npm start
```
Open http://localhost:3000. Friends on the same Wi-Fi can open http://YOUR-PC-IP:3000.

## Other things
- Game file on a different site than the server? Open the game with
  `?server=wss://your-server.onrender.com/ws`, or set it in phone > ONLINE.
- Max players: set the `MAX_PLAYERS` environment variable (default 150).
- Check it's running: `/health` shows how many players are on.
- Chat always blocks slurs. Add words to the `BAD` list in server.js.
