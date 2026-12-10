# Boro Kings ONLINE server

Files (all in ONE folder, no subfolders needed):
server.js          the multiplayer server
accounts.js        logins and cloud saves
package.json       tells Render how to start it
package-lock.json
index.html         the game (replace it when there's a new version)
README.md          this file

## Put it online (Render, free)
1. GitHub: New repository "boro-kings" > "uploading an existing file" > drag in all 5 files > Commit changes.
2. render.com > New > Web Service > pick the repo.
   Language Node, Build `npm install`, Start `npm start`, Instance Free. Deploy.
3. Open https://YOUR-NAME.onrender.com  (check https://YOUR-NAME.onrender.com/health)

## Accounts and cloud saves (do this once)
Players can make an account (username + password) and get 4 story save slots
and 1 online save slot, kept on the server, so new updates never wipe progress.
Passwords are stored scrambled (salted scrypt hash), never as plain text.

Render's free plan wipes files on every redeploy, so the accounts live in a free
Postgres database from Neon:
1. Go to https://neon.com and sign up (the Google button works, no card needed).
2. Create a project (any name, e.g. borokings; pick a US East region).
3. On the project dashboard press "Connect" and copy the connection string.
   It starts with postgresql:// and ends with ?sslmode=require
4. render.com > your boro-kings service > Environment > Add Environment Variable
   Key: DATABASE_URL   Value: (paste the string) > Save. Render redeploys.
5. Open https://YOUR-NAME.onrender.com/health . It should say "accounts":"postgres".
   If it says "accounts":"file", the variable is missing or misspelled.
Keep that connection string private: it is the key to everyone's accounts.

Without DATABASE_URL the game still works, but accounts go in accounts.json and
are lost every time Render redeploys.

Players who already had a save on their device: log in, pick an empty slot, and
press "PUT THIS DEVICE'S SAVE IN SLOT N".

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

## Owner admin page

Open `/admin` on your game's address (for example `https://your-game.onrender.com/admin`) to see every player's username, join date and last save, and to give a player a new temporary password if they forget theirs. Passwords themselves are never stored or shown.

It is off until you add an environment variable on your host: `ADMIN_KEY` set to a long secret (12+ characters) that only you know. On Render: your service › Environment › Add Environment Variable, then save (it redeploys). Type that key on the admin page to log in.
