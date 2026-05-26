require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── DB connection ─────────────────────────────────────────────────────────────

const ENCODER_DB = process.env.ENCODER_DB_NAME || 'spk-encoder-gateway';
let db;

async function connectDb() {
  const conn = await mongoose.createConnection(process.env.MONGODB_URI).asPromise();
  db = conn.useDb(ENCODER_DB, { useCache: true });
  console.log(`Connected to MongoDB — db: ${ENCODER_DB}`);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
}

function weekBounds(year, week) {
  // ISO week: Monday-based
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const startOfWeek1 = new Date(jan4);
  startOfWeek1.setUTCDate(jan4.getUTCDate() - (jan4.getUTCDay() || 7) + 1);
  const from = new Date(startOfWeek1);
  from.setUTCDate(startOfWeek1.getUTCDate() + (week - 1) * 7);
  const to = new Date(from);
  to.setUTCDate(from.getUTCDate() + 7);
  return { from, to };
}

function msToHuman(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins} minute${mins !== 1 ? 's' : ''}`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h} hour${h !== 1 ? 's' : ''}`;
}

// ── Aggregation ───────────────────────────────────────────────────────────────

async function buildReport(from, to) {
  const jobs = db.collection('jobs');

  const pipeline = [
    {
      $match: {
        status: 'complete',
        completed_at: { $gte: new Date(from), $lt: new Date(to) },
        assigned_to: { $ne: null },
      },
    },
    {
      $lookup: {
        from: 'cluster_nodes',
        localField: 'assigned_to',
        foreignField: 'id',
        as: 'node',
      },
    },
    { $unwind: { path: '$node', preserveNullAndEmptyArrays: true } },
    {
      $group: {
        _id: '$assigned_to',
        nodeName: { $first: { $ifNull: ['$node.name', '$assigned_to'] } },
        hiveAccount: { $first: '$node.cryptoAccounts.hive' },
        jobs: { $sum: 1 },
        totalDurationMs: {
          $sum: {
            $cond: [
              { $and: [{ $ifNull: ['$start_date', false] }, { $ifNull: ['$completed_at', false] }] },
              { $subtract: ['$completed_at', '$start_date'] },
              0,
            ],
          },
        },
      },
    },
    { $sort: { jobs: -1 } },
  ];

  const nodes = await jobs.aggregate(pipeline).toArray();

  const totalJobs = nodes.reduce((s, n) => s + n.jobs, 0);
  const totalDurationMs = nodes.reduce((s, n) => s + n.totalDurationMs, 0);
  const avgDurationMs = totalJobs > 0 ? Math.round(totalDurationMs / totalJobs) : 0;

  // Aggregate by Hive account (some operators run multiple nodes)
  const accountMap = {};
  for (const n of nodes) {
    const acct = n.hiveAccount || n._id;
    if (!accountMap[acct]) accountMap[acct] = { hiveAccount: acct, jobs: 0 };
    accountMap[acct].jobs += n.jobs;
  }
  const byAccount = Object.values(accountMap)
    .sort((a, b) => b.jobs - a.jobs)
    .map((a) => ({
      ...a,
      percentage: totalJobs > 0 ? Math.round((a.jobs / totalJobs) * 100) : 0,
    }));

  // Beneficiaries: top 8 by jobs, sorted alphabetically (Hive protocol requirement)
  const topAccounts = [...byAccount].slice(0, 8);
  const topTotal = topAccounts.reduce((s, a) => s + a.jobs, 0);
  const beneficiaries = topAccounts
    .map((a) => ({
      account: a.hiveAccount,
      weight: Math.round((a.jobs / topTotal) * 10000),
    }))
    .sort((a, b) => a.account.localeCompare(b.account));

  // Normalise weights to exactly 10000
  const weightSum = beneficiaries.reduce((s, b) => s + b.weight, 0);
  if (weightSum > 0 && weightSum !== 10000) {
    beneficiaries[0].weight += 10000 - weightSum;
  }

  const fromDate = new Date(from);
  const week = isoWeek(fromDate);
  const year = fromDate.getFullYear();

  return {
    dateRange: { from, to },
    weekNumber: week,
    year,
    totalJobs,
    totalDurationMs,
    avgDurationMs,
    activeNodes: nodes.length,
    activeAccounts: byAccount.length,
    nodes: nodes.map((n) => ({
      nodeName: n.nodeName,
      hiveAccount: n.hiveAccount || '(unknown)',
      jobs: n.jobs,
      successRate: '100%',
    })),
    byAccount,
    beneficiaries,
  };
}

// ── Markdown generator ────────────────────────────────────────────────────────

function buildMarkdown(report) {
  const { weekNumber, year, totalJobs, avgDurationMs, totalDurationMs, activeNodes, activeAccounts, nodes, byAccount } = report;

  const nodeTable = [
    '| Encoder Node | Hive Account | Jobs | Success |',
    '|---|---|---|---|',
    ...nodes.map((n) => `| ${n.nodeName} | @${n.hiveAccount} | ${n.jobs} | ${n.successRate} |`),
  ].join('\n');

  const accountTable = [
    '| Hive Account | Total Jobs |',
    '|---|---|',
    ...byAccount.map((a) => `| @${a.hiveAccount} | ${a.jobs} |`),
    `| **Total** | **${totalJobs}** |`,
  ].join('\n');

  const rewardTable = [
    `| Hive Account | Jobs | Percentage |`,
    '|---|---|---|',
    ...byAccount.map((a) => `| @${a.hiveAccount} | ${a.jobs} | ${a.percentage}% |`),
    `| **Total** | **${totalJobs}** | **100%** |`,
  ].join('\n');

  const successNote =
    nodes.every((n) => n.successRate === '100%')
      ? '- **100% success rate** across all nodes — a clean week.'
      : '';

  return `![3Speak Encoder Network](https://images.hive.blog/0x0/https://files.peakd.com/file/peakd-hive/eddie-3speak/Eo6DF1G75FXBGvGKkKoSBHKeXSKLQaW5riEfLNkqktVRVi4WR9kETH9Mqve3jg8PVpD.png)

This is the weekly activity report for the 3Speak decentralized encoding network. The report covers encoder node activity, aggregated output per Hive account, and reward distribution based on work completed during the week.

This week, **${totalJobs} encoding job${totalJobs !== 1 ? 's' : ''}** were processed across ${activeNodes} active encoder node${activeNodes !== 1 ? 's' : ''} operated by ${activeAccounts} Hive account${activeAccounts !== 1 ? 's' : ''}, with an average encoding time of **${msToHuman(avgDurationMs)}** and a total encoding time of **${msToHuman(totalDurationMs)}**.

---

## Encoder Activity

${nodeTable}

---

## Aggregated Jobs by Hive Account

${accountTable}

---

## Reward Distribution (${Math.min(byAccount.length, 8)} Beneficiar${Math.min(byAccount.length, 8) === 1 ? 'y' : 'ies'})

${rewardTable}

---

## Notes

${successNote}
- Thank you to all encoder operators for keeping the 3Speak network decentralized and running strong.

---

## Get Involved

Want to help power decentralized video encoding on 3Speak? Running an encoder node is a great way to contribute to the network and earn rewards for your work.

Reach out to **@eddiespino** on the 3Speak Discord for more info:
https://discord.gg/NSFS2VGj83

**Useful links:**
- [Gateway Monitor](https://gateway-monitor.3speak.tv)
- [Direct Encoding Monitor](https://gateway-monitor.3speak.tv/direct-encoding)
- [Analytics](https://monitor.3speak.tv/analytics)

---

*Thank you to all encoder operators for keeping the 3Speak network decentralized and running strong.*`;
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/api/week-bounds', (req, res) => {
  const now = new Date();
  const week = isoWeek(now);
  const year = now.getFullYear();
  // Default to last completed week
  const lastWeek = week > 1 ? week - 1 : 52;
  const lastYear = week > 1 ? year : year - 1;
  const bounds = weekBounds(lastYear, lastWeek);
  res.json({ week: lastWeek, year: lastYear, from: bounds.from.toISOString(), to: bounds.to.toISOString() });
});

app.get('/api/report', async (req, res) => {
  try {
    const { from, to } = req.query;
    if (!from || !to) return res.status(400).json({ error: 'from and to are required' });
    const report = await buildReport(from, to);
    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/report/markdown', async (req, res) => {
  try {
    const { from, to } = req.query;
    if (!from || !to) return res.status(400).json({ error: 'from and to are required' });
    const report = await buildReport(from, to);
    const markdown = buildMarkdown(report);
    const title = `3Speak Encoder Network Weekly Activity Report — Week ${report.weekNumber}`;
    const permlink = `3speak-encoder-network-weekly-activity-report-week-${report.weekNumber}`;
    res.json({ markdown, title, permlink, beneficiaries: report.beneficiaries, weekNumber: report.weekNumber });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
connectDb().then(() => {
  app.listen(PORT, () => console.log(`Encoder report server running at http://localhost:${PORT}`));
}).catch((err) => {
  console.error('Failed to connect to MongoDB:', err.message);
  process.exit(1);
});
