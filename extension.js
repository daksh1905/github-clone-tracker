const vscode = require('vscode');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let statusBarItem;
let dashboardPanel = null;
let syncTimer = null;
let isSyncing = false;

/**
 * Make an authenticated GET request to the GitHub REST API.
 */
function githubGet(apiPath, token) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.github.com',
      path: apiPath,
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'vscode-github-clone-tracker'
      }
    };

    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(body ? JSON.parse(body) : null);
          } catch (err) {
            reject(new Error(`Failed to parse GitHub API JSON: ${err.message}`));
          }
        } else if (res.statusCode === 403 || res.statusCode === 404) {
          // Skip individual repos without traffic permission
          resolve(null);
        } else {
          reject(new Error(`GitHub API error ${res.statusCode}: ${body.slice(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.end();
  });
}

/**
 * Persistent JSON storage inside VS Code's globalStorageUri folder.
 */
function getStorageDir(context) {
  const dir = context.globalStorageUri.fsPath;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getHistoryPath(context) {
  return path.join(getStorageDir(context), 'clone-history.json');
}

function loadHistory(context) {
  const filePath = getHistoryPath(context);
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.repos) {
        return parsed;
      }
    } catch {
      // Fall back to empty state if file is corrupted
    }
  }
  return {
    account: null,
    lastSync: null,
    repos: {}
  };
}

function saveHistory(context, history) {
  const filePath = getHistoryPath(context);
  fs.writeFileSync(filePath, JSON.stringify(history, null, 2), 'utf8');
}

/**
 * Detect if the currently opened VS Code workspace belongs to a GitHub repo.
 */
function detectWorkspaceRepo() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }

  const gitConfigPath = path.join(folders[0].uri.fsPath, '.git', 'config');
  if (!fs.existsSync(gitConfigPath)) {
    return null;
  }

  try {
    const content = fs.readFileSync(gitConfigPath, 'utf8');
    const match = content.match(/url\s*=\s*(?:https?:\/\/github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?\s*$/m);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Compute aggregate totals from stored daily history.
 */
function computeRepoTotals(repoData) {
  const daily = repoData.daily || {};
  const dates = Object.keys(daily).sort();
  let totalClones = 0;
  let totalDailyUniques = 0;

  for (const date of dates) {
    totalClones += daily[date].count || 0;
    totalDailyUniques += daily[date].uniques || 0;
  }

  return {
    totalClones,
    totalDailyUniques,
    firstDate: dates.length > 0 ? dates[0] : null,
    lastDate: dates.length > 0 ? dates[dates.length - 1] : null
  };
}

/**
 * Update the VS Code Status Bar item.
 */
function updateStatusBar(history, signedIn) {
  if (!statusBarItem) {
    return;
  }

  if (isSyncing) {
    statusBarItem.text = '$(sync~spin) Syncing clones...';
    statusBarItem.tooltip = 'Fetching GitHub clone traffic...';
    statusBarItem.show();
    return;
  }

  const repoEntries = Object.values(history.repos || {});
  if (!signedIn && repoEntries.length === 0) {
    statusBarItem.text = '$(repo-clone) Track Clones';
    statusBarItem.tooltip = 'Click to sign in with GitHub and track repository clones';
    statusBarItem.show();
    return;
  }

  let grandTotal = 0;
  const workspaceRepoLower = detectWorkspaceRepo();
  let matchedWorkspaceRepo = null;

  for (const repo of repoEntries) {
    const { totalClones } = computeRepoTotals(repo);
    grandTotal += totalClones;
    if (workspaceRepoLower && repo.fullName.toLowerCase() === workspaceRepoLower) {
      matchedWorkspaceRepo = { name: repo.fullName.split('/')[1], totalClones };
    }
  }

  if (matchedWorkspaceRepo) {
    statusBarItem.text = `$(repo-clone) ${matchedWorkspaceRepo.name}: ${matchedWorkspaceRepo.totalClones}`;
    statusBarItem.tooltip = `${matchedWorkspaceRepo.name}: ${matchedWorkspaceRepo.totalClones} all-time clones | All repos: ${grandTotal} clones\nClick to open Clone Tracker Dashboard`;
  } else {
    statusBarItem.text = `$(repo-clone) ${grandTotal} clones`;
    statusBarItem.tooltip = `All-time tracked clones across ${repoEntries.length} repos\nClick to open Clone Tracker Dashboard`;
  }
  statusBarItem.show();
}

/**
 * Fetch all repositories where the signed-in user has push access.
 */
async function fetchUserRepos(token, includePrivate, repoFilter) {
  const filterSet = new Set(repoFilter.map((r) => r.trim().toLowerCase()).filter(Boolean));
  const repos = [];

  for (let page = 1; page <= 5; page++) {
    const batch = await githubGet(
      `/user/repos?affiliation=owner,collaborator&per_page=100&page=${page}&sort=pushed`,
      token
    );
    if (!Array.isArray(batch) || batch.length === 0) {
      break;
    }

    for (const repo of batch) {
      if (!repo.permissions || !repo.permissions.push) {
        continue;
      }
      if (!includePrivate && repo.private) {
        continue;
      }
      if (filterSet.size > 0 && !filterSet.has(repo.full_name.toLowerCase())) {
        continue;
      }
      repos.push(repo);
    }

    if (batch.length < 100) {
      break;
    }
  }

  return repos;
}

/**
 * Sync clone history from GitHub and merge into permanent local storage.
 */
async function syncCloneHistory(context, interactive = false) {
  if (isSyncing) {
    return loadHistory(context);
  }

  const history = loadHistory(context);
  let session;

  try {
    session = await vscode.authentication.getSession('github', ['repo'], {
      createIfNone: interactive
    });
  } catch (err) {
    if (interactive) {
      vscode.window.showErrorMessage(`GitHub sign-in failed: ${err.message}`);
    }
    updateStatusBar(history, false);
    return history;
  }

  if (!session) {
    updateStatusBar(history, false);
    return history;
  }

  isSyncing = true;
  updateStatusBar(history, true);

  try {
    const config = vscode.workspace.getConfiguration('githubCloneTracker');
    const includePrivate = config.get('includePrivate', true);
    const repoFilter = config.get('repoFilter', []);

    const repos = await fetchUserRepos(session.accessToken, includePrivate, repoFilter);
    history.account = session.account.label;

    // Fetch traffic in batches of 5 to avoid GitHub secondary rate limits
    const batchSize = 5;
    for (let i = 0; i < repos.length; i += batchSize) {
      const chunk = repos.slice(i, i + batchSize);
      await Promise.all(
        chunk.map(async (repo) => {
          const traffic = await githubGet(`/repos/${repo.full_name}/traffic/clones?per=day`, session.accessToken);
          if (!traffic || !Array.isArray(traffic.clones)) {
            return;
          }

          if (!history.repos[repo.full_name]) {
            history.repos[repo.full_name] = {
              fullName: repo.full_name,
              htmlUrl: repo.html_url,
              isPrivate: Boolean(repo.private),
              stars: repo.stargazers_count || 0,
              forks: repo.forks_count || 0,
              last14Count: 0,
              last14Uniques: 0,
              daily: {}
            };
          }

          const record = history.repos[repo.full_name];
          record.htmlUrl = repo.html_url;
          record.isPrivate = Boolean(repo.private);
          record.stars = repo.stargazers_count || 0;
          record.forks = repo.forks_count || 0;
          record.last14Count = traffic.count || 0;
          record.last14Uniques = traffic.uniques || 0;

          for (const day of traffic.clones) {
            if (!day.timestamp) {
              continue;
            }
            const dateKey = day.timestamp.slice(0, 10);
            const prev = record.daily[dateKey] || { count: 0, uniques: 0 };
            record.daily[dateKey] = {
              count: Math.max(prev.count, day.count || 0),
              uniques: Math.max(prev.uniques, day.uniques || 0)
            };
          }
        })
      );
    }

    history.lastSync = new Date().toISOString();
    saveHistory(context, history);

    if (interactive) {
      vscode.window.showInformationMessage(`Synced clone stats for ${repos.length} GitHub repositories.`);
    }
  } catch (err) {
    if (interactive) {
      vscode.window.showErrorMessage(`Clone Tracker sync error: ${err.message}`);
    }
  } finally {
    isSyncing = false;
    updateStatusBar(history, true);
    if (dashboardPanel) {
      dashboardPanel.webview.html = buildDashboardHtml(history);
    }
  }

  return history;
}

/**
 * Export full clone history as a CSV file.
 */
async function exportHistoryCsv(context) {
  const history = loadHistory(context);
  const repoNames = Object.keys(history.repos || {}).sort();

  if (repoNames.length === 0) {
    vscode.window.showWarningMessage('No clone history to export yet. Run Sync Now first.');
    return;
  }

  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(getStorageDir(context), 'github-clone-history.csv')),
    filters: { 'CSV Files': ['csv'] }
  });

  if (!uri) {
    return;
  }

  const lines = ['repository,date,clones,daily_uniques'];
  for (const name of repoNames) {
    const daily = history.repos[name].daily || {};
    const dates = Object.keys(daily).sort();
    for (const date of dates) {
      const safeName = `"${name.replace(/"/g, '""')}"`;
      lines.push(`${safeName},${date},${daily[date].count || 0},${daily[date].uniques || 0}`);
    }
  }

  fs.writeFileSync(uri.fsPath, lines.join('\n'), 'utf8');
  vscode.window.showInformationMessage(`Exported clone history to ${uri.fsPath}`);
}

/**
 * Open or reveal the interactive Dashboard Webview.
 */
async function openDashboard(context) {
  const existing = loadHistory(context);
  if (!existing.lastSync) {
    await syncCloneHistory(context, true);
  }

  const history = loadHistory(context);

  if (dashboardPanel) {
    dashboardPanel.reveal(vscode.ViewColumn.One);
    dashboardPanel.webview.html = buildDashboardHtml(history);
    return;
  }

  dashboardPanel = vscode.window.createWebviewPanel(
    'githubCloneTrackerDashboard',
    'GitHub Clone Tracker',
    vscode.ViewColumn.One,
    { enableScripts: true }
  );

  dashboardPanel.webview.html = buildDashboardHtml(history);

  dashboardPanel.webview.onDidReceiveMessage(
    async (message) => {
      if (message.command === 'sync') {
        await syncCloneHistory(context, true);
      } else if (message.command === 'exportCsv') {
        await exportHistoryCsv(context);
      } else if (message.command === 'openDataFolder') {
        vscode.env.openExternal(vscode.Uri.file(getStorageDir(context)));
      } else if (message.command === 'openUrl' && typeof message.url === 'string') {
        vscode.env.openExternal(vscode.Uri.parse(message.url));
      }
    },
    undefined,
    context.subscriptions
  );

  dashboardPanel.onDidDispose(() => {
    dashboardPanel = null;
  });
}

/**
 * Build the HTML/CSS/JS for the VS Code Webview Dashboard.
 */
function buildDashboardHtml(history) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const safeJson = JSON.stringify(history).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>GitHub Clone Tracker</title>
  <style>
    body {
      font-family: var(--vscode-font-family);
      color: var(--vscode-editor-foreground);
      background-color: var(--vscode-editor-background);
      padding: 20px;
      margin: 0;
      line-height: 1.5;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 20px;
      border-bottom: 1px solid var(--vscode-panel-border);
      padding-bottom: 14px;
    }
    .header h1 {
      margin: 0;
      font-size: 20px;
    }
    .subtitle {
      font-size: 12px;
      opacity: 0.75;
    }
    .actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      padding: 7px 14px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 13px;
    }
    button:hover {
      background: var(--vscode-button-hoverBackground);
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      margin-bottom: 22px;
    }
    .card {
      background: var(--vscode-sideBar-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      padding: 14px;
    }
    .card-label {
      font-size: 12px;
      opacity: 0.75;
      margin-bottom: 4px;
    }
    .card-value {
      font-size: 24px;
      font-weight: 600;
    }
    .panel {
      background: var(--vscode-sideBar-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      padding: 16px;
      margin-bottom: 20px;
    }
    .panel-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 14px;
    }
    select, input[type="text"] {
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border);
      padding: 6px 10px;
      border-radius: 4px;
      font-size: 13px;
    }
    .chart-wrap {
      width: 100%;
      overflow-x: auto;
    }
    svg {
      display: block;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    th {
      opacity: 0.8;
      font-weight: 600;
    }
    tbody tr {
      cursor: pointer;
    }
    tbody tr:hover {
      background: var(--vscode-list-hoverBackground);
    }
    tbody tr.selected {
      background: var(--vscode-list-inactiveSelectionBackground);
    }
    .badge {
      font-size: 11px;
      padding: 2px 6px;
      border-radius: 10px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      margin-left: 6px;
    }
    .empty {
      text-align: center;
      padding: 30px;
      opacity: 0.75;
    }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>GitHub Clone Tracker</h1>
      <div class="subtitle" id="metaLine">Loading...</div>
    </div>
    <div class="actions">
      <button id="btnSync">Sync Now</button>
      <button id="btnExport" class="secondary">Export CSV</button>
      <button id="btnFolder" class="secondary">Open Data Folder</button>
    </div>
  </div>

  <div class="cards" id="summaryCards"></div>

  <div class="panel">
    <div class="panel-header">
      <strong id="chartTitle">Daily Clones History</strong>
      <select id="repoSelect"></select>
    </div>
    <div class="chart-wrap" id="chartContainer"></div>
  </div>

  <div class="panel">
    <div class="panel-header">
      <strong>Tracked Repositories</strong>
      <input type="text" id="searchInput" placeholder="Filter repositories..." />
    </div>
    <div id="tableContainer"></div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const historyData = ${safeJson};
    let selectedRepo = '__ALL__';

    document.getElementById('btnSync').addEventListener('click', function () {
      vscode.postMessage({ command: 'sync' });
    });
    document.getElementById('btnExport').addEventListener('click', function () {
      vscode.postMessage({ command: 'exportCsv' });
    });
    document.getElementById('btnFolder').addEventListener('click', function () {
      vscode.postMessage({ command: 'openDataFolder' });
    });

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function summarizeRepos() {
      const list = Object.values(historyData.repos || {}).map(function (repo) {
        const daily = repo.daily || {};
        const dates = Object.keys(daily).sort();
        let totalClones = 0;
        let totalDailyUniques = 0;
        for (let i = 0; i < dates.length; i++) {
          totalClones += daily[dates[i]].count || 0;
          totalDailyUniques += daily[dates[i]].uniques || 0;
        }
        return {
          fullName: repo.fullName,
          htmlUrl: repo.htmlUrl,
          isPrivate: repo.isPrivate,
          stars: repo.stars || 0,
          forks: repo.forks || 0,
          last14Count: repo.last14Count || 0,
          last14Uniques: repo.last14Uniques || 0,
          totalClones: totalClones,
          totalDailyUniques: totalDailyUniques,
          firstDate: dates.length ? dates[0] : '-',
          daily: daily
        };
      });

      list.sort(function (a, b) {
        return b.totalClones - a.totalClones || b.last14Count - a.last14Count;
      });
      return list;
    }

    function renderMeta(repos) {
      const account = historyData.account ? 'Signed in as ' + historyData.account : 'Not signed in yet';
      const synced = historyData.lastSync ? new Date(historyData.lastSync).toLocaleString() : 'Never';
      document.getElementById('metaLine').textContent = account + '  |  Last synced: ' + synced;

      let allTime = 0;
      let last14 = 0;
      let uniqueSum = 0;
      for (let i = 0; i < repos.length; i++) {
        allTime += repos[i].totalClones;
        last14 += repos[i].last14Count;
        uniqueSum += repos[i].totalDailyUniques;
      }

      document.getElementById('summaryCards').innerHTML =
        '<div class="card"><div class="card-label">All-Time Clones</div><div class="card-value">' + allTime + '</div></div>' +
        '<div class="card"><div class="card-label">Last 14 Days</div><div class="card-value">' + last14 + '</div></div>' +
        '<div class="card"><div class="card-label">Daily Unique Sum</div><div class="card-value">' + uniqueSum + '</div></div>' +
        '<div class="card"><div class="card-label">Tracked Repos</div><div class="card-value">' + repos.length + '</div></div>';
    }

    function renderSelect(repos) {
      const sel = document.getElementById('repoSelect');
      let html = '<option value="__ALL__">All Repositories Combined</option>';
      for (let i = 0; i < repos.length; i++) {
        html += '<option value="' + escapeHtml(repos[i].fullName) + '">' + escapeHtml(repos[i].fullName) + '</option>';
      }
      sel.innerHTML = html;
      sel.value = selectedRepo;
      sel.onchange = function () {
        selectedRepo = sel.value;
        renderChart(repos);
        renderTable(repos);
      };
    }

    function renderChart(repos) {
      const container = document.getElementById('chartContainer');
      const titleEl = document.getElementById('chartTitle');
      const aggregated = {};

      for (let i = 0; i < repos.length; i++) {
        const r = repos[i];
        if (selectedRepo !== '__ALL__' && r.fullName !== selectedRepo) {
          continue;
        }
        const dates = Object.keys(r.daily || {});
        for (let j = 0; j < dates.length; j++) {
          const d = dates[j];
          if (!aggregated[d]) {
            aggregated[d] = { count: 0, uniques: 0 };
          }
          aggregated[d].count += r.daily[d].count || 0;
          aggregated[d].uniques += r.daily[d].uniques || 0;
        }
      }

      titleEl.textContent = selectedRepo === '__ALL__'
        ? 'Daily Clones History (All Repos)'
        : 'Daily Clones History (' + selectedRepo + ')';

      const dates = Object.keys(aggregated).sort();
      if (dates.length === 0) {
        container.innerHTML = '<div class="empty">No clone events recorded yet. Click "Sync Now" to pull data from GitHub.</div>';
        return;
      }

      let maxCount = 1;
      for (let i = 0; i < dates.length; i++) {
        if (aggregated[dates[i]].count > maxCount) {
          maxCount = aggregated[dates[i]].count;
        }
      }

      const barW = 24;
      const gap = 8;
      const padLeft = 36;
      const padTop = 16;
      const padBottom = 42;
      const chartH = 170;
      const width = Math.max(520, padLeft + dates.length * (barW + gap) + 20);
      const height = padTop + chartH + padBottom;

      let bars = '';
      for (let i = 0; i < dates.length; i++) {
        const d = dates[i];
        const c = aggregated[d].count;
        const u = aggregated[d].uniques;
        const h = Math.max(2, Math.round((c / maxCount) * chartH));
        const x = padLeft + i * (barW + gap);
        const y = padTop + (chartH - h);
        const shortDate = d.slice(5);

        bars += '<g>';
        bars += '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + h + '" rx="3" fill="var(--vscode-charts-blue, #3794ff)">';
        bars += '<title>' + d + ': ' + c + ' clones (' + u + ' unique)</title></rect>';
        if (c > 0) {
          bars += '<text x="' + (x + barW / 2) + '" y="' + (y - 4) + '" text-anchor="middle" font-size="10" fill="var(--vscode-editor-foreground)">' + c + '</text>';
        }
        if (dates.length <= 20 || i % Math.ceil(dates.length / 15) === 0 || i === dates.length - 1) {
          bars += '<text x="' + (x + barW / 2) + '" y="' + (padTop + chartH + 16) + '" text-anchor="middle" font-size="10" fill="var(--vscode-descriptionForeground)">' + shortDate + '</text>';
        }
        bars += '</g>';
      }

      container.innerHTML =
        '<svg width="' + width + '" height="' + height + '">' +
        '<line x1="' + padLeft + '" y1="' + (padTop + chartH) + '" x2="' + (width - 10) + '" y2="' + (padTop + chartH) + '" stroke="var(--vscode-panel-border)" />' +
        bars +
        '</svg>';
    }

    function renderTable(repos) {
      const container = document.getElementById('tableContainer');
      const query = (document.getElementById('searchInput').value || '').trim().toLowerCase();
      const filtered = repos.filter(function (r) {
        return !query || r.fullName.toLowerCase().indexOf(query) !== -1;
      });

      if (filtered.length === 0) {
        container.innerHTML = '<div class="empty">No matching repositories found.</div>';
        return;
      }

      let rows = '';
      for (let i = 0; i < filtered.length; i++) {
        const r = filtered[i];
        const cls = r.fullName === selectedRepo ? ' class="selected"' : '';
        const badge = r.isPrivate ? '<span class="badge">Private</span>' : '';
        rows += '<tr data-repo="' + escapeHtml(r.fullName) + '"' + cls + '>' +
          '<td><strong>' + escapeHtml(r.fullName) + '</strong>' + badge + '</td>' +
          '<td><strong>' + r.totalClones + '</strong></td>' +
          '<td>' + r.last14Count + '</td>' +
          '<td>' + r.totalDailyUniques + '</td>' +
          '<td>' + r.stars + '</td>' +
          '<td>' + escapeHtml(r.firstDate) + '</td>' +
          '</tr>';
      }

      container.innerHTML =
        '<table>' +
        '<thead><tr><th>Repository</th><th>All-Time Clones</th><th>Last 14 Days</th><th>Daily Uniques</th><th>Stars</th><th>Tracked Since</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>';

      const trList = container.querySelectorAll('tbody tr');
      for (let i = 0; i < trList.length; i++) {
        trList[i].addEventListener('click', function () {
          selectedRepo = this.getAttribute('data-repo');
          document.getElementById('repoSelect').value = selectedRepo;
          renderChart(repos);
          renderTable(repos);
        });
      }
    }

    const repos = summarizeRepos();
    renderMeta(repos);
    renderSelect(repos);
    renderChart(repos);
    renderTable(repos);

    document.getElementById('searchInput').addEventListener('input', function () {
      renderTable(repos);
    });
  </script>
</body>
</html>`;
}

/**
 * Extension activation entry point.
 */
function activate(context) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'githubCloneTracker.openDashboard';
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand('githubCloneTracker.openDashboard', () => openDashboard(context)),
    vscode.commands.registerCommand('githubCloneTracker.syncNow', () => syncCloneHistory(context, true)),
    vscode.commands.registerCommand('githubCloneTracker.exportCsv', () => exportHistoryCsv(context))
  );

  // Silent sync on VS Code startup (won't interrupt if user hasn't signed in yet)
  syncCloneHistory(context, false);

  // Schedule periodic background sync
  const hours = Math.max(1, vscode.workspace.getConfiguration('githubCloneTracker').get('autoSyncHours', 6));
  syncTimer = setInterval(() => {
    syncCloneHistory(context, false);
  }, hours * 60 * 60 * 1000);

  context.subscriptions.push({
    dispose: () => {
      if (syncTimer) {
        clearInterval(syncTimer);
      }
    }
  });
}

function deactivate() {
  if (syncTimer) {
    clearInterval(syncTimer);
  }
}

module.exports = {
  activate,
  deactivate
};