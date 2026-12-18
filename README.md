# KUET Strangers 💬

KUET students-der jonno **anonymous one-to-one text chat** — twostrangers.bd-er
feature-set theke inspired, kintu design, naam ar code puropuri alada/original.

> **নাম নয়, কথাই পরিচয়।**

## Features

- 🎭 Account, profile, photo, camera — kichui na. Sudhu text.
- ✨ Mood match: Anything / Small talk / Deep talk / Just for fun
- 🧭 Interest match: 3–6 interest bachle ek-i pochonder manush age khuje (~8s), na pele random
- 🎲 Random 1-to-1 matching, live online / waiting / chatting count
- 💬 Opening question, typing indicator, Bangla + English
- ⏭️ **Next** double-tap confirm, End chat, **Talk again** (60s, duijone raji hole)
- 🛡️ Safety filter: phone number (Bangla digit shoho), link, email, social ID,
  taka chaowa, rude/sexual kotha — auto-block + warning → temporary ban
- 🚩 Report (category shoho) & Block — oi manusher sathe ar match hobe na
- 💚 Bondhu system: duijone bhalo kotha bolle duijoner sommoti-te bondhu save,
  pore online thakle invite diye abar chat. Naam sudhu nijer phone-e.
- 🔖 Chat save on this phone (dine 5-ta, 24 ghontay auto-delete), download as text
- 🌙 Dark / light mode, mobile-first responsive design
- 🔁 Connection chole gele 20s reconnect grace — chat hariye jay na
- 🔐 Backup code diye bondhuder onno phone-e ferot ana

## Privacy model

- Normal chat message **server-e save hoy na** — memory-te thake, chat shesh hole muche jay.
- Sudhu report kora chat-er sesh 50 message moderation review-er jonno rakha hoy (90 din).
- Ban / block / bondhu token — sob **hashed** akare `data/store.json`-e thake.
  Karo naam, number, email kokhono chaowa hoy na.

## Local-e chalao

```bash
npm install
npm start
# http://localhost:3000
```

Duita alada browser/incognito window khule duijon stranger hishebe test koro.

Test chalate:

```bash
npm test
```

## Publish / deploy (real public link)

Eta ekta live WebSocket server, tai sudhu static hosting-e cholbe na.
Jekono Node hosting-e deploy kora jabe:

### Option 1: Render (sohoj, free tier ache)
1. Code-ta GitHub-e push koro.
2. [render.com](https://render.com) → New → Web Service → repo select koro.
3. Build: `npm install` · Start: `npm start` (repo-te `render.yaml` deowa ache).
4. Environment-e `ADMIN_TOKEN` set koro (report dekhar jonno lomba random string).
5. Deploy hole `https://tomar-app.onrender.com` link pabe — setai share koro.
   ⚠️ Free tier ghumiye jay; prothom visitor-er ektu deri hote pare.
   ⚠️ Free tier-e disk thake na, tai restart hole ban/report/bondhu data muche jete pare.
   Serious launch-e paid disk ba database lagbe.

### Option 2: Railway / Fly.io / VPS
- Railway: repo connect korlei `npm start` diye chole.
- VPS (DigitalOcean/Hetzner): `Dockerfile` deowa ache —
  `docker build -t kuet-strangers . && docker run -p 3000:3000 -e ADMIN_TOKEN=... -v $PWD/data:/app/data kuet-strangers`
  Samne Caddy/Nginx diye HTTPS lagao (WebSocket auto-upgrade hobe).

### Nijer domain (jemon kuetstrangers.bd)
Hosting-er custom domain setting-e domain jog kore DNS-e CNAME/A record boshao.
HTTPS hosting-i diye dibe.

## Admin: report review

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://tomar-site/api/admin/reports
# resolve + ban:
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"reportId":"...","banHours":24}' https://tomar-site/api/admin/reports
```

## Environment variables

| Variable | Default | Kaj |
|---|---|---|
| `PORT` | `3000` | Server port (hosting nije set kore) |
| `ADMIN_TOKEN` | *(khali = admin off)* | Report review-er secret |
| `DATA_FILE` | `./data/store.json` | Ban/report/bondhu store |
| `MATCH_WAIT_MS` | `8000` | Interest match khujbar somoy |
| `TRUST_PROXY` | `0` | Proxy-r pechone thakle `1` |

## Boro launch-er age ja lagbe

1. **Moderation manush** — report regular check korar keu. Anonymous chat-e eta sobcheye joruri.
2. **Database** — `data/store.json` theke Postgres/Redis-e jaoa (multi-instance scaling).
3. **Rate limit / bot check** — Cloudflare samne boshao (Turnstile + rate limiting).
4. **Terms & Privacy page** — nijer naam/contact diye, KUET-er official site bole dabi na kore.
5. KUET naam/logo babohar-e university-r permission neowa uchit jodi official mone hoy.

## Tech

Node.js 20+ · `ws` WebSocket · vanilla HTML/CSS/JS (no build step) · ekta matro dependency.
