# Browser tests: chat badge and recording notices

Runs real Chrome (headless) against a production build of the client and a
local API, with a desktop host, a mobile guest invited by email, a late
member, and the guest leaving and rejoining. It checks:

- the unread count on the Chat control (both directions, desktop and mobile)
- "this meeting is being recorded" for everyone when recording starts,
  for late joiners and for rejoiners, and that the notice stays on screen
- "Recording stopped" for everyone, and the REC badge disappearing

## Run it

Needs Google Chrome, a local MongoDB, and ffmpeg. Use a **throwaway** database: the seed
drops it first (it refuses to run unless the name contains `e2e`, `test`
or `scratch`).

```bash
# 1. Install the test dependency (once)
cd e2e && npm install && cd ..

# 2. API on port 4999 with a throwaway DB
cd server
MONGODB_URI=mongodb://localhost:27017/meet_e2e PORT=4999 NODE_ENV=development npx tsx src/server.ts &

# 3. Production build of the client, served on 5173
cd ../client
VITE_API_URL=http://localhost:4999 npx vite build --outDir /tmp/samtal-e2e-dist
npx vite preview --outDir /tmp/samtal-e2e-dist --port 5173 --strictPort &

# 4. Seed a meeting and run the test
cd ../server
MONGODB_URI=mongodb://localhost:27017/meet_e2e npx tsx ../e2e/seed-meeting.mts > ../e2e/.seed.json
cd ../e2e && npm test

# Same again with auto-record on
cd ../server
AUTO_RECORD=1 MONGODB_URI=mongodb://localhost:27017/meet_e2e npx tsx ../e2e/seed-meeting.mts > ../e2e/.seed.json
cd ../e2e && npm test
```

Stop the API and preview servers afterwards. Optional settings:
`APP_URL` (default `http://localhost:5173`) and `CHROME` (default
`/usr/bin/google-chrome`).
