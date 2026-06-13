require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const path = require('path');
const cron = require('node-cron');
const dhive = require('@hiveio/dhive');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Constants ─────────────────────────────────────────────────────────────────

const BUTTER_ENCODER_NAME = 'Butter';
const BUTTER_HIVE_ACCOUNT = 'joseamenac';

const hiveClient = new dhive.Client(['https://api.hive.blog', 'https://api.deathwing.me']);

// ── DB connection ─────────────────────────────────────────────────────────────

const ENCODER_DB = process.env.ENCODER_DB_NAME || 'threespeak';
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
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const startOfWeek1 = new Date(jan4);
  startOfWeek1.setUTCDate(jan4.getUTCDate() - (jan4.getUTCDay() || 7) + 1);
  const from = new Date(startOfWeek1);
  from.setUTCDate(startOfWeek1.getUTCDate() + (week - 1) * 7);
  const to = new Date(from);
  to.setUTCDate(from.getUTCDate() + 7);
  return { from, to };
}

function lastWeekBounds() {
  const now = new Date();
  const week = isoWeek(now);
  const year = now.getFullYear();
  const lastWeek = week > 1 ? week - 1 : 52;
  const lastYear = week > 1 ? year : year - 1;
  return weekBounds(lastYear, lastWeek);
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
  const embedJobs = db.collection('embed-jobs');

  const pipeline = [
    // All jobs in range, regardless of status
    {
      $match: {
        createdAt: { $gte: new Date(from), $lt: new Date(to) },
        assignedWorker: { $ne: null },
      },
    },
    // Join with embed-encoders on assignedWorker → name
    {
      $lookup: {
        from: 'embed-encoders',
        localField: 'assignedWorker',
        foreignField: 'name',
        as: 'encoder',
      },
    },
    { $unwind: { path: '$encoder', preserveNullAndEmptyArrays: true } },
    // Keep only community encoders and Butter
    {
      $match: {
        $or: [
          { 'encoder.access': 'community' },
          { 'encoder.name': BUTTER_ENCODER_NAME },
        ],
      },
    },
    // Count completed and failed per encoder worker
    {
      $group: {
        _id: '$assignedWorker',
        encoderName: { $first: '$encoder.name' },
        encoderAccess: { $first: '$encoder.access' },
        hiveAccountRaw: { $first: '$encoder.hiveAccount' },
        displayName: { $first: '$encoder.displayName' },
        completed: {
          $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] },
        },
        failed: {
          $sum: { $cond: [{ $in: ['$status', ['failed', 'error']] }, 1, 0] },
        },
        totalDurationMs: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $ifNull: ['$assignedAt', false] },
                  { $ifNull: ['$webhookReceivedAt', false] },
                  { $eq: ['$status', 'completed'] },
                ],
              },
              { $subtract: ['$webhookReceivedAt', '$assignedAt'] },
              0,
            ],
          },
        },
      },
    },
    { $sort: { completed: -1 } },
  ];

  const rawNodes = await embedJobs.aggregate(pipeline).toArray();

  // Resolve hive accounts (Butter is hardcoded)
  const nodes = rawNodes.map((n) => ({
    ...n,
    hiveAccount: n.encoderName === BUTTER_ENCODER_NAME ? BUTTER_HIVE_ACCOUNT : (n.hiveAccountRaw || n._id),
    label: n.displayName || n.encoderName || n._id,
  }));

  const totalCompleted = nodes.reduce((s, n) => s + n.completed, 0);
  const totalFailed = nodes.reduce((s, n) => s + n.failed, 0);
  const totalJobs = totalCompleted + totalFailed;
  const totalDurationMs = nodes.reduce((s, n) => s + n.totalDurationMs, 0);
  const avgDurationMs = totalCompleted > 0 ? Math.round(totalDurationMs / totalCompleted) : 0;

  // Aggregate by Hive account (operators with multiple nodes are combined)
  const accountMap = {};
  for (const n of nodes) {
    const acct = n.hiveAccount;
    if (!accountMap[acct]) accountMap[acct] = { hiveAccount: acct, completed: 0, failed: 0 };
    accountMap[acct].completed += n.completed;
    accountMap[acct].failed += n.failed;
  }
  const byAccount = Object.values(accountMap)
    .sort((a, b) => b.completed - a.completed)
    .map((a) => ({
      ...a,
      percentage: totalCompleted > 0 ? Math.round((a.completed / totalCompleted) * 100) : 0,
      successRate: a.completed + a.failed > 0
        ? Math.round((a.completed / (a.completed + a.failed)) * 100)
        : 100,
    }));

  // Beneficiaries: top 8 by completed jobs, sorted alphabetically (Hive protocol requirement)
  const topAccounts = [...byAccount].slice(0, 8);
  const topTotal = topAccounts.reduce((s, a) => s + a.completed, 0);
  const beneficiaries = topAccounts
    .map((a) => ({
      account: a.hiveAccount,
      weight: topTotal > 0 ? Math.round((a.completed / topTotal) * 10000) : 0,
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
    totalCompleted,
    totalFailed,
    totalDurationMs,
    avgDurationMs,
    activeNodes: nodes.length,
    activeAccounts: byAccount.length,
    nodes: nodes.map((n) => ({
      label: n.label,
      hiveAccount: n.hiveAccount,
      completed: n.completed,
      failed: n.failed,
      successRate: n.completed + n.failed > 0
        ? `${Math.round((n.completed / (n.completed + n.failed)) * 100)}%`
        : '100%',
    })),
    byAccount,
    beneficiaries,
  };
}

// ── Markdown generator ────────────────────────────────────────────────────────

function buildMarkdown(report) {
  const {
    weekNumber, year, totalCompleted, totalFailed, avgDurationMs, totalDurationMs,
    activeNodes, activeAccounts, nodes, byAccount,
  } = report;

  const nodeTable = [
    '| Encoder Node | Hive Account | Completed | Failed | Success Rate |',
    '|---|---|---|---|---|',
    ...nodes.map((n) => `| ${n.label} | @${n.hiveAccount} | ${n.completed} | ${n.failed} | ${n.successRate} |`),
  ].join('\n');

  const accountTable = [
    '| Hive Account | Completed Jobs | Failed Jobs |',
    '|---|---|---|',
    ...byAccount.map((a) => `| @${a.hiveAccount} | ${a.completed} | ${a.failed} |`),
    `| **Total** | **${totalCompleted}** | **${totalFailed}** |`,
  ].join('\n');

  const rewardTable = [
    '| Hive Account | Jobs | Percentage |',
    '|---|---|---|',
    ...byAccount.map((a) => `| @${a.hiveAccount} | ${a.completed} | ${a.percentage}% |`),
    `| **Total** | **${totalCompleted}** | **100%** |`,
  ].join('\n');

  const allPerfect = nodes.every((n) => n.successRate === '100%');
  const successNote = allPerfect ? '- **100% success rate** across all nodes — a clean week.' : '';

  return `![3Speak Encoder Network](https://images.hive.blog/0x0/https://files.peakd.com/file/peakd-hive/eddie-3speak/Eo6DF1G75FXBGvGKkKoSBHKeXSKLQaW5riEfLNkqktVRVi4WR9kETH9Mqve3jg8PVpD.png)

This is the weekly activity report for the 3Speak decentralized encoding network. The report covers encoder node activity, aggregated output per Hive account, and reward distribution based on work completed during the week.

This week, **${totalCompleted} encoding job${totalCompleted !== 1 ? 's' : ''}** were completed across ${activeNodes} active encoder node${activeNodes !== 1 ? 's' : ''} operated by ${activeAccounts} Hive account${activeAccounts !== 1 ? 's' : ''}, with an average encoding time of **${msToHuman(avgDurationMs)}** and a total encoding time of **${msToHuman(totalDurationMs)}**.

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

// ── Hive posting (server-side) ────────────────────────────────────────────────

async function postReportToHive(report) {
  const key = dhive.PrivateKey.fromString(process.env.HIVE_POSTING_KEY);
  const author = process.env.HIVE_POST_AUTHOR;
  const markdown = buildMarkdown(report);
  const title = `3Speak Encoder Network Weekly Activity Report — Week ${report.weekNumber}`;
  const permlink = `3speak-encoder-report-week-${report.weekNumber}-${report.year}`;
  const tags = (process.env.HIVE_POST_TAGS || 'encoding,threespeak,hive,decentralization')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const community = (process.env.HIVE_POST_COMMUNITY || '').trim();
  const parentPerm = community || tags[0];

  const comment = {
    parent_author: '',
    parent_permlink: parentPerm,
    author,
    permlink,
    title,
    body: markdown,
    json_metadata: JSON.stringify({
      format: 'markdown',
      app: 'encoder-report/2.0',
      tags,
      ...(community ? { community } : {}),
    }),
  };

  const commentOptions = {
    author,
    permlink,
    max_accepted_payout: '1000000.000 HBD',
    percent_hbd: 10000,
    allow_votes: true,
    allow_curation_rewards: true,
    extensions: [[0, { beneficiaries: report.beneficiaries }]],
  };

  await hiveClient.broadcast.commentWithOptions(comment, commentOptions, key);
  return permlink;
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/api/week-bounds', (req, res) => {
  const now = new Date();
  const week = isoWeek(now);
  const year = now.getFullYear();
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
    const permlink = `3speak-encoder-report-week-${report.weekNumber}-${report.year}`;
    res.json({ markdown, title, permlink, beneficiaries: report.beneficiaries, weekNumber: report.weekNumber });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/post-report', async (req, res) => {
  try {
    if (!process.env.HIVE_POSTING_KEY || !process.env.HIVE_POST_AUTHOR) {
      return res.status(503).json({ error: 'HIVE_POSTING_KEY and HIVE_POST_AUTHOR must be set in .env' });
    }
    const { from, to } = req.body;
    if (!from || !to) return res.status(400).json({ error: 'from and to are required' });
    const report = await buildReport(from, to);
    const permlink = await postReportToHive(report);
    console.log(`[post] Posted encoder report — Week ${report.weekNumber}, permlink: ${permlink}`);
    res.json({ permlink, weekNumber: report.weekNumber });
  } catch (err) {
    console.error('[post] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

connectDb().then(() => {
  app.listen(PORT, () => console.log(`Encoder report server running at http://localhost:${PORT}`));

  // Sunday midnight UTC — auto-post last week's report
  cron.schedule('0 0 * * 0', async () => {
    try {
      if (!process.env.HIVE_POSTING_KEY || !process.env.HIVE_POST_AUTHOR) {
        console.warn('[cron] Skipping auto-post: HIVE_POSTING_KEY or HIVE_POST_AUTHOR not configured');
        return;
      }
      const { from, to } = lastWeekBounds();
      const report = await buildReport(from, to);
      const permlink = await postReportToHive(report);
      console.log(`[cron] Auto-posted encoder report — Week ${report.weekNumber}, permlink: ${permlink}`);
    } catch (err) {
      console.error('[cron] Auto-post failed:', err.message);
    }
  }, { timezone: 'UTC' });

  console.log('[cron] Sunday midnight UTC auto-post scheduled');
}).catch((err) => {
  console.error('Failed to connect to MongoDB:', err.message);
  process.exit(1);
});
