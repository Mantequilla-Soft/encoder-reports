# 3Speak Encoder Network — Weekly Report Generator

A simple web tool that generates and publishes the weekly activity report for the [3Speak](https://3speak.tv) decentralized encoder network.

It pulls job data from MongoDB, computes the reward distribution by Hive account, generates the standardized markdown post, and publishes it directly to the Hive blockchain via Hive Keychain — with beneficiaries pre-wired from the actual encoding work done that week.

---

## Features

- **Date range picker** — select by ISO week number or custom from/to dates
- **Live stats tables** — encoder nodes, aggregated jobs by account, reward percentages
- **Auto beneficiaries** — weights computed from job share, sorted alphabetically (Hive protocol requirement), capped at 8 accounts
- **Post preview** — full markdown preview before publishing
- **One-click publish** — Hive Keychain `requestPost` with beneficiaries baked in

---

## Stack

- **Backend:** Node.js + Express
- **Database:** MongoDB (`spk-encoder-gateway` database)
  - `jobs` collection — completed encoding jobs
  - `cluster_nodes` collection — DID → node name + Hive account mapping
- **Frontend:** Plain HTML + vanilla JS (no build step)
- **Auth:** [Hive Keychain](https://hive-keychain.com/) browser extension

---

## Setup

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env with your MongoDB URI

# 3. Start the server
npm start
# or for development with auto-reload:
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in a browser that has Hive Keychain installed.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `MONGODB_URI` | — | MongoDB connection string |
| `ENCODER_DB_NAME` | `spk-encoder-gateway` | Database name |
| `PORT` | `3000` | Server port |

---

## How It Works

1. **Query** — fetches `jobs` where `status = 'complete'` and `completed_at` falls within the selected date range
2. **Resolve** — joins with `cluster_nodes` via the `assigned_to` DID field to get node name and Hive account
3. **Aggregate** — groups by node, then by Hive account (operators with multiple nodes are combined), computes job counts and reward percentages
4. **Generate** — fills in the standardized post template (same format every week)
5. **Publish** — calls `hive_keychain.requestPost` with the beneficiary array derived from step 3

---

## Roadmap

- [ ] Cron-based automated posting (no manual trigger needed)
- [ ] Previous week comparison in post body
- [ ] Configurable platform beneficiary cut
- [ ] Email/Discord alert on post success

---

## Related

- [Gateway Monitor](https://gateway-monitor.3speak.tv)
- [3Speak Encoder Network](https://3speak.tv)
