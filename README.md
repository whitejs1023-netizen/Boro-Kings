# Boro Kings ONLINE server

Files (all in ONE folder, no subfolders needed):
server.js          the multiplayer server
package.json       tells Render how to start it
package-lock.json
index.html         the game (replace it when there's a new version)
README.md          this file

## Put it online (Render, free)
1. GitHub: New repository "boro-kings" > "uploading an existing file" > drag in all 5 files > Commit changes.
2. render.com > New > Web Service > pick the repo.
   Language Node, Build `npm install`, Start `npm start`, Instance Free. Deploy.
3. Open https://YOUR-NAME.onrender.com  (check https://YOUR-NAME.onrender.com/health)

## Updating the game
In the GitHub repo: Add file > Upload files > drag in the new index.html > Commit changes.
Render redeploys by itself.

## Run on your own computer
npm install
npm start
then open http://localhost:3000

MAX_PLAYERS env var sets the player cap (default 40).

## Shared world
The server keeps one world for everyone: the same clock, day and weather
(from the server's clock), and the turf map, which it saves in world.json.
Players near each other share the same pedestrians, traffic and police.
On Render's free plan world.json resets when the server redeploys; turf then
restarts from the first player who joins.
