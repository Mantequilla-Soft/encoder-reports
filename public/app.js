/* global hive_keychain */

let currentReport = null;
let currentMarkdown = null;
let currentBeneficiaries = null;

// ── Init ───────────────────────────────────────────────────────────────────────

async function init() {
  await populateWeekSelect();
  document.getElementById('generate-btn').addEventListener('click', generateReport);
  document.getElementById('post-btn').addEventListener('click', postToHive);
  document.getElementById('server-post-btn').addEventListener('click', postViaServer);
  document.getElementById('week-select').addEventListener('change', onWeekChange);
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', onTab));
}

// ── Week selector ──────────────────────────────────────────────────────────────

async function populateWeekSelect() {
  const sel = document.getElementById('week-select');
  let defaultFrom, defaultTo, defaultWeek;

  try {
    const res = await fetch('/api/week-bounds');
    const data = await res.json();
    defaultFrom = data.from.slice(0, 10);
    defaultTo = data.to.slice(0, 10);
    defaultWeek = data.week;

    // Populate last 12 weeks
    const now = new Date();
    for (let i = 0; i < 12; i++) {
      const d = new Date(now);
      d.setUTCDate(d.getUTCDate() - i * 7);
      const week = isoWeek(d);
      const year = d.getUTCFullYear();
      const opt = document.createElement('option');
      opt.value = JSON.stringify(weekBoundsFromWeek(year, week));
      opt.textContent = `Week ${week} ${year}`;
      if (week === defaultWeek) opt.selected = true;
      sel.appendChild(opt);
    }

    sel.appendChild(Object.assign(document.createElement('option'), { value: 'custom', textContent: 'Custom range…' }));
    document.getElementById('from-date').value = defaultFrom;
    document.getElementById('to-date').value = defaultTo;
  } catch (e) {
    console.error(e);
  }
}

function onWeekChange() {
  const sel = document.getElementById('week-select');
  if (sel.value === 'custom') return;
  const bounds = JSON.parse(sel.value);
  document.getElementById('from-date').value = bounds.from.slice(0, 10);
  document.getElementById('to-date').value = bounds.to.slice(0, 10);
}

// ── ISO week helpers (client-side mirror of server) ────────────────────────────

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
}

function weekBoundsFromWeek(year, week) {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const startOfWeek1 = new Date(jan4);
  startOfWeek1.setUTCDate(jan4.getUTCDate() - (jan4.getUTCDay() || 7) + 1);
  const from = new Date(startOfWeek1);
  from.setUTCDate(startOfWeek1.getUTCDate() + (week - 1) * 7);
  const to = new Date(from);
  to.setUTCDate(from.getUTCDate() + 7);
  return { from: from.toISOString(), to: to.toISOString() };
}

// ── Generate ───────────────────────────────────────────────────────────────────

async function generateReport() {
  const from = document.getElementById('from-date').value;
  const to = document.getElementById('to-date').value;
  const errEl = document.getElementById('range-error');

  if (!from || !to) {
    showError(errEl, 'Please select a date range.');
    return;
  }
  if (new Date(from) >= new Date(to)) {
    showError(errEl, '"From" must be before "To".');
    return;
  }
  errEl.classList.add('hidden');

  const btn = document.getElementById('generate-btn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Generating…';

  try {
    const [reportRes, markdownRes] = await Promise.all([
      fetch(`/api/report?from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}`),
      fetch(`/api/report/markdown?from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}`),
    ]);

    if (!reportRes.ok) throw new Error((await reportRes.json()).error);
    if (!markdownRes.ok) throw new Error((await markdownRes.json()).error);

    currentReport = await reportRes.json();
    const mdData = await markdownRes.json();
    currentMarkdown = mdData.markdown;
    currentBeneficiaries = mdData.beneficiaries;

    renderStats(currentReport);
    renderMarkdown(currentMarkdown);
    renderBeneficiaries(currentBeneficiaries);

    document.getElementById('stats-section').classList.remove('hidden');
  } catch (e) {
    showError(errEl, `Error: ${e.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Generate Report';
  }
}

// ── Render stats ───────────────────────────────────────────────────────────────

function renderStats(r) {
  document.getElementById('week-num').textContent = r.weekNumber;
  document.getElementById('stat-jobs').textContent = r.totalCompleted;
  document.getElementById('stat-failed').textContent = r.totalFailed;
  document.getElementById('stat-nodes').textContent = r.activeNodes;
  document.getElementById('stat-accounts').textContent = r.activeAccounts;
  document.getElementById('stat-avg').textContent = msToHuman(r.avgDurationMs);
  document.getElementById('stat-total-time').textContent = msToHuman(r.totalDurationMs);

  // Nodes table
  const nodesTbody = document.getElementById('nodes-tbody');
  nodesTbody.innerHTML = r.nodes.map((n) => `
    <tr>
      <td>${escHtml(n.label)}</td>
      <td class="hive-acct">@${escHtml(n.hiveAccount)}</td>
      <td>${n.completed}</td>
      <td style="color:${n.failed > 0 ? '#f87171' : '#4ade80'}">${n.failed}</td>
      <td style="color:#4ade80">${n.successRate}</td>
    </tr>
  `).join('');

  // Accounts table
  const accountsTbody = document.getElementById('accounts-tbody');
  accountsTbody.innerHTML = r.byAccount.map((a) => `
    <tr>
      <td class="hive-acct">@${escHtml(a.hiveAccount)}</td>
      <td>${a.completed}</td>
      <td>
        <div class="pct-bar">
          <div class="pct-bar-fill" style="width:${a.percentage * 1.4}px"></div>
          <span>${a.percentage}%</span>
        </div>
      </td>
    </tr>
  `).join('');

  // Rewards table
  const rewardsTbody = document.getElementById('rewards-tbody');
  rewardsTbody.innerHTML = r.byAccount.map((a) => {
    const b = r.beneficiaries.find((b) => b.account === a.hiveAccount);
    const weight = b ? `${(b.weight / 100).toFixed(2)}%` : '—';
    return `
    <tr>
      <td class="hive-acct">@${escHtml(a.hiveAccount)}</td>
      <td>${a.completed}</td>
      <td>${a.percentage}%</td>
      <td style="color:#94a3b8">${weight}</td>
    </tr>`;
  }).join('');
}

function renderMarkdown(md) {
  document.getElementById('markdown-preview').textContent = md;
}

function renderBeneficiaries(beneficiaries) {
  const list = document.getElementById('beneficiary-list');
  list.innerHTML = beneficiaries.map((b) => `
    <div class="beneficiary-row">
      <span class="acct">@${escHtml(b.account)}</span>
      <span class="weight">${(b.weight / 100).toFixed(2)}% (weight: ${b.weight})</span>
    </div>
  `).join('');
}

// ── Tabs ───────────────────────────────────────────────────────────────────────

function onTab(e) {
  const name = e.currentTarget.dataset.tab;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  ['nodes', 'accounts', 'rewards'].forEach((t) => {
    document.getElementById(`tab-${t}`).classList.toggle('hidden', t !== name);
  });
}

// ── Post to Hive ───────────────────────────────────────────────────────────────

function postToHive() {
  const statusEl = document.getElementById('post-status');

  if (!currentMarkdown || !currentBeneficiaries) {
    showStatus(statusEl, 'Generate the report first.', 'error');
    return;
  }

  if (!window.hive_keychain) {
    showStatus(statusEl, 'Hive Keychain extension not found. Please install it and refresh.', 'error');
    return;
  }

  const author = document.getElementById('post-author').value.trim();
  const community = document.getElementById('post-community').value.trim();
  const tagsRaw = document.getElementById('post-tags').value.trim();

  if (!author) {
    showStatus(statusEl, 'Author account is required.', 'error');
    return;
  }

  const tags = tagsRaw.split(',').map((t) => t.trim()).filter(Boolean);
  const weekNumber = currentReport.weekNumber;
  const title = `3Speak Encoder Network Weekly Activity Report — Week ${weekNumber}`;
  const permlink = `3speak-encoder-network-weekly-activity-report-week-${weekNumber}`;

  // parent_perm = community tag or first tag (category for root posts)
  const parentPerm = community || tags[0] || 'hive';

  const jsonMetadata = JSON.stringify({
    format: 'markdown',
    app: 'encoder-report/1.0',
    tags,
    ...(community ? { community } : {}),
  });

  // comment_options passed as JSON string — beneficiaries sorted alphabetically (Hive protocol)
  const commentOptions = JSON.stringify({
    author,
    permlink,
    max_accepted_payout: '1000000.000 HBD',
    percent_hbd: 10000,
    allow_votes: true,
    allow_curation_rewards: true,
    extensions: [[0, { beneficiaries: currentBeneficiaries }]],
  });

  const btn = document.getElementById('post-btn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Waiting for Keychain…';

  // requestPost(username, title, body, parent_perm, parent_username, json_metadata, permlink, comment_options, callback)
  window.hive_keychain.requestPost(
    author,
    title,
    currentMarkdown,
    parentPerm,
    '',             // parent_username — empty string for root post
    jsonMetadata,
    permlink,
    commentOptions,
    (response) => {
      btn.disabled = false;
      btn.textContent = 'Post with Hive Keychain';

      if (response.success) {
        showStatus(statusEl, `Posted! tx: ${response.result.id}`, 'success');
      } else {
        showStatus(statusEl, `Keychain error: ${response.message}`, 'error');
      }
    }
  );
}

// ── Post via server key ────────────────────────────────────────────────────────

async function postViaServer() {
  const statusEl = document.getElementById('post-status');

  if (!currentReport) {
    showStatus(statusEl, 'Generate the report first.', 'error');
    return;
  }

  const from = document.getElementById('from-date').value;
  const to = document.getElementById('to-date').value;

  const btn = document.getElementById('server-post-btn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Posting…';

  try {
    const res = await fetch('/api/post-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    showStatus(statusEl, `Posted! permlink: ${data.permlink}`, 'success');
  } catch (e) {
    showStatus(statusEl, `Error: ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Post via Server Key';
  }
}

// ── Utilities ──────────────────────────────────────────────────────────────────

function msToHuman(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showError(el, msg) {
  el.textContent = msg;
  el.classList.remove('hidden');
}

function showStatus(el, msg, type) {
  el.textContent = msg;
  el.className = type === 'error' ? 'error' : 'success';
}

init();
