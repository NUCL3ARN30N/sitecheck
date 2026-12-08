let techMap = {};
let categoriesMap = {};

const FEATURE_DEFAULTS = {
  versionDetection: true,
  emailDetection:   true,
  geolocation:      true,
  whois:            true,
  sslCert:          true,
  emailProvider:    true,
  securityHeaders:  true,
};

let currentFeatures = { ...FEATURE_DEFAULTS };

function applyTheme(theme) {
  document.body.classList.toggle('light-mode', theme === 'light');
}

function updateSettingUI(setting, value) {
  document.querySelectorAll(`.setting-opt[data-setting="${setting}"]`).forEach(btn => {
    btn.classList.toggle('active', btn.dataset.value === value);
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  const storageDefaults = {
    theme: 'dark',
    loadMode: 'on-click',
    ...Object.fromEntries(Object.entries(FEATURE_DEFAULTS).map(([k, v]) => [`feat_${k}`, v])),
  };

  const settings = await new Promise(resolve =>
    chrome.storage.sync.get(storageDefaults, resolve)
  );

  applyTheme(settings.theme);
  updateSettingUI('theme', settings.theme);
  updateSettingUI('loadMode', settings.loadMode);

  for (const key of Object.keys(FEATURE_DEFAULTS)) {
    currentFeatures[key] = settings[`feat_${key}`];
  }

  // Declared before any early return: the settings handlers below read them
  let lastResponse = null;
  let scanBlocked = false;

  document.querySelectorAll('.setting-opt').forEach(btn => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.setting;
      const val = btn.dataset.value;
      await chrome.storage.sync.set({ [key]: val });
      updateSettingUI(key, val);
      if (key === 'theme') applyTheme(val);
    });
  });

  document.querySelectorAll('[data-feature]').forEach(cb => {
    cb.checked = currentFeatures[cb.dataset.feature] !== false;
    cb.addEventListener('change', async () => {
      const key = cb.dataset.feature;
      currentFeatures[key] = cb.checked;
      await chrome.storage.sync.set({ [`feat_${key}`]: cb.checked });
      // Immediately reflect changes that don't need new network calls
      if (lastResponse && ['versionDetection', 'emailDetection', 'securityHeaders'].includes(key)) {
        renderTechData(lastResponse);
      }
    });
  });

  // Tab switching — use btn from closure so icon clicks don't break targeting.
  // Registered before any early return so Settings stays reachable on every page.
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.target).classList.add('active');
    });
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let url = null;
  try { url = new URL(tab?.url); } catch {}

  const isWeb = url?.protocol === 'http:' || url?.protocol === 'https:';
  const isFile = url?.protocol === 'file:';

  if (!isWeb && !isFile) {
    document.getElementById('current-domain').textContent = 'Unsupported page';
    document.getElementById('rescan-btn').classList.add('hidden');
    showTechMessage('fa-ban', 'SiteCheck can only scan websites and local files.');
    showDetailsMessage('fa-ban', 'Site details are only available for websites.');
    return;
  }

  const hostname = url.hostname;
  const label = isFile
    ? decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || 'Local file')
    : hostname;
  document.getElementById('current-domain').textContent = label;

  try {
    const [cats, techs] = await Promise.all([
      fetch('categories.json').then(r => r.json()),
      fetch('technologies.json').then(r => r.json()),
    ]);
    categoriesMap = cats;
    techMap = techs;
    fetchTechData();
  } catch (e) {
    console.error('Failed to load local json', e);
    document.getElementById('loading').textContent = 'Failed to load dataset.';
  }

  document.getElementById('export-csv').addEventListener('click', () => {
    if (lastResponse) exportCSV(label, lastResponse.detected);
  });

  document.getElementById('copy-stack').addEventListener('click', () => {
    if (!lastResponse) return;
    const text = buildStackText(label, lastResponse.detected);
    navigator.clipboard.writeText(text).then(() => {
      const btn = document.getElementById('copy-stack');
      const orig = btn.innerHTML;
      btn.innerHTML = '<i class="fa-solid fa-check"></i> Copied!';
      setTimeout(() => { btn.innerHTML = orig; }, 1500);
    });
  });

  document.getElementById('tech-search').addEventListener('input', () => {
    if (lastResponse) renderTechData(lastResponse);
  });

  document.getElementById('rescan-btn').addEventListener('click', () => {
    const btn = document.getElementById('rescan-btn');
    if (btn.disabled || scanBlocked) return;
    btn.disabled = true;
    btn.classList.add('spinning');
    requestScan();
    setTimeout(() => { btn.disabled = false; btn.classList.remove('spinning'); }, 2000);
  });

  document.getElementById('collapse-all-btn').addEventListener('click', () => {
    const groups = document.querySelectorAll('.category-group');
    const allCollapsed = Array.from(groups).every(g => g.classList.contains('collapsed'));
    groups.forEach(g => g.classList.toggle('collapsed', !allCollapsed));
    updateCollapseAllBtn();
  });

  function updateCollapseAllBtn() {
    const btn = document.getElementById('collapse-all-btn');
    if (!btn) return;
    const groups = document.querySelectorAll('.category-group');
    if (groups.length === 0) return;
    const allCollapsed = Array.from(groups).every(g => g.classList.contains('collapsed'));
    btn.querySelector('i').className = `fa-solid ${allCollapsed ? 'fa-angles-down' : 'fa-angles-up'}`;
    btn.title = allCollapsed ? 'Expand all' : 'Collapse all';
  }

  function renderTechData(response) {
    if (scanBlocked) return;
    document.getElementById('loading').classList.add('hidden');

    // Page info (headers, redirects, timing, emails) is shown even when no technology matched
    if (response) renderPageInfo(response);

    if (!response || !response.detected || response.detected.length === 0) {
      document.getElementById('no-results').classList.remove('hidden');
      document.getElementById('results').classList.add('hidden');
      document.getElementById('export-bar').classList.add('hidden');
      document.getElementById('search-bar').classList.add('hidden');
      return;
    }

    document.getElementById('no-results').classList.add('hidden');
    lastResponse = response;

    // Build grouped Map: catName → Map<techName, {name, icon, version, website}>
    const grouped = {};
    response.detected.forEach(item => {
      const t = techMap[item.name];
      if (!t) return;
      const cats = t.cats?.length ? t.cats : ['other'];
      cats.forEach(catId => {
        const catName = categoriesMap[catId]?.name ?? 'Other';
        if (!grouped[catName]) grouped[catName] = new Map();
        const existing = grouped[catName].get(item.name);
        if (!existing || (!existing.version && item.version)) {
          grouped[catName].set(item.name, {
            name: item.name,
            icon: t.icon || null,
            version: item.version || null,
            website: t.website || null,
          });
        }
      });
    });

    const query = document.getElementById('tech-search').value.toLowerCase().trim();
    const resultsEl = document.getElementById('results');
    const prevScroll = resultsEl.scrollTop;
    resultsEl.innerHTML = '';

    let hasVisible = false;
    for (const category of Object.keys(grouped).sort()) {
      const techArray = Array.from(grouped[category].values())
        .sort((a, b) => a.name.localeCompare(b.name));
      const filtered = query ? techArray.filter(t => t.name.toLowerCase().includes(query)) : techArray;
      if (filtered.length === 0) continue;
      hasVisible = true;

      const groupEl = document.createElement('div');
      groupEl.className = 'category-group';

      const titleEl = document.createElement('div');
      titleEl.className = 'category-title';
      titleEl.textContent = category;
      const chevron = document.createElement('i');
      chevron.className = 'fa-solid fa-chevron-down category-chevron';
      titleEl.appendChild(chevron);
      titleEl.addEventListener('click', () => { groupEl.classList.toggle('collapsed'); updateCollapseAllBtn(); });

      const listEl = document.createElement('div');
      listEl.className = 'tech-items-list';

      filtered.forEach(tech => {
        const itemEl = document.createElement('div');
        itemEl.className = 'tech-item';
        if (tech.website) {
          itemEl.classList.add('clickable');
          itemEl.title = `Open ${tech.website}`;
          itemEl.addEventListener('click', () => chrome.tabs.create({ url: tech.website }));
        }

        if (tech.icon) {
          const img = document.createElement('img');
          img.src = `images/icons/${tech.icon}`;
          img.className = 'tech-icon';
          img.alt = `${tech.name} logo`;
          img.addEventListener('error', () => img.remove());
          itemEl.appendChild(img);
        } else {
          const placeholder = document.createElement('div');
          placeholder.className = 'tech-icon-placeholder';
          itemEl.appendChild(placeholder);
        }

        const nameEl = document.createElement('span');
        nameEl.className = 'tech-name';
        nameEl.textContent = tech.name;
        itemEl.appendChild(nameEl);

        if (tech.version && currentFeatures.versionDetection) {
          const verEl = document.createElement('span');
          verEl.className = 'tech-version';
          verEl.textContent = tech.version;
          itemEl.appendChild(verEl);
        }

        listEl.appendChild(itemEl);
      });

      groupEl.appendChild(titleEl);
      groupEl.appendChild(listEl);
      resultsEl.appendChild(groupEl);
    }

    if (!hasVisible && query) {
      const msg = document.createElement('div');
      msg.className = 'state-message';
      setStateMessage(msg, 'fa-magnifying-glass', `No match for "${query}"`);
      resultsEl.appendChild(msg);
    }

    resultsEl.classList.remove('hidden');
    document.getElementById('export-bar').classList.remove('hidden');
    document.getElementById('search-bar').classList.remove('hidden');
    resultsEl.scrollTop = prevScroll;

    const total = response.detected.length;
    const badge = document.getElementById('tech-count');
    badge.textContent = `${total} found`;
    badge.classList.remove('hidden');

    updateCollapseAllBtn();
  }

  function renderPageInfo(response) {
    const waf = detectWAFCDN(response.headers);
    const cdnBadge = document.getElementById('cdn-badge');
    if (waf) { cdnBadge.textContent = waf; cdnBadge.classList.remove('hidden'); }
    else { cdnBadge.classList.add('hidden'); }

    renderConnection(response.protocol, response.responseTime);
    renderRedirectChain(response.redirectChain || []);

    const emailsEl = document.getElementById('val-emails');
    if (!currentFeatures.emailDetection) emailsEl.textContent = 'Disabled';
    else if (response.emails?.length > 0) emailsEl.textContent = response.emails.join(', ');
    else emailsEl.textContent = 'None';

    if (!currentFeatures.securityHeaders) {
      document.getElementById('val-security').innerHTML = '<div class="sec-disabled">Disabled</div>';
      document.getElementById('security-score').classList.add('hidden');
    } else if (response.headers && Object.keys(response.headers).length > 0) {
      renderSecurityHeaders(response.headers);
    } else {
      // Headers are only captured for page loads seen by the background worker
      document.getElementById('val-security').innerHTML = '<div class="sec-disabled">No headers captured — reload the page</div>';
      document.getElementById('security-score').classList.add('hidden');
    }
  }

  function fetchTechData() {
    chrome.runtime.sendMessage({ type: 'GET_TAB_DATA', tabId: tab.id }, (response) => {
      if (chrome.runtime.lastError) {
        renderTechData(null);
        return;
      }
      renderTechData(response);
    });
  }

  function exportCSV(domain, detected) {
    const rows = [['Domain', 'Category', 'Technology', 'Version']];

    const grouped = {};
    detected.forEach(item => {
      const t = techMap[item.name];
      if (!t) return;
      const cats = t.cats?.length ? t.cats : ['other'];
      cats.forEach(catId => {
        const catName = categoriesMap[catId]?.name ?? 'Other';
        if (!grouped[catName]) grouped[catName] = new Map();
        if (!grouped[catName].has(item.name)) grouped[catName].set(item.name, item.version || '');
      });
    });

    for (const [cat, techVersions] of Object.entries(grouped).sort()) {
      for (const [name, version] of [...techVersions.entries()].sort()) {
        rows.push([domain, cat, name, version]);
      }
    }

    const csv = rows.map(r =>
      r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')
    ).join('\r\n');

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `sitecheck-${domain}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(blobUrl);
  }

  function requestScan() {
    chrome.tabs.sendMessage(tab.id, { type: 'RESCAN_DOM' }, () => {
      if (!chrome.runtime.lastError) return;
      // No content script in the tab yet (page opened before install, or file access granted later):
      // inject it, then ask for a scan — in On Click mode it would otherwise never scan.
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
        .then(() => {
          chrome.tabs.sendMessage(tab.id, { type: 'RESCAN_DOM' }, () => void chrome.runtime.lastError);
        })
        .catch(() => {
          scanBlocked = true;
          document.getElementById('rescan-btn').classList.add('hidden');
          showTechMessage('fa-lock', isFile
            ? 'Can\'t read this file. Enable "Allow access to file URLs" for SiteCheck in your browser\'s extension settings.'
            : 'The browser doesn\'t allow extensions to scan this page.');
        });
    });
  }

  requestScan();

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'SITECHECK_RESULTS' || message.type === 'SITECHECK_EMAILS' || message.type === 'SITECHECK_PERF') {
      fetchTechData();
    }
  });

  if (isFile) {
    showDetailsMessage('fa-file', 'Site details aren\'t available for local files.');
  } else {
    fetchDetails(hostname);
  }
});

function setStateMessage(el, icon, text) {
  const i = document.createElement('i');
  i.className = `fa-solid ${icon}`;
  el.replaceChildren(i, ` ${text}`);
}

// Replaces the Technologies tab content with a message (used instead of an endless spinner)
function showTechMessage(icon, text) {
  ['loading', 'results', 'export-bar', 'search-bar'].forEach(id => document.getElementById(id).classList.add('hidden'));
  const el = document.getElementById('no-results');
  setStateMessage(el, icon, text);
  el.classList.remove('hidden');
}

function showDetailsMessage(icon, text) {
  setStateMessage(document.getElementById('details-loading'), icon, text);
}

function renderConnection(protocol, responseTime) {
  const connEl = document.getElementById('val-connection');
  connEl.innerHTML = '';

  if (!protocol && responseTime == null) {
    const empty = document.createElement('div');
    empty.className = 'detail-val';
    empty.textContent = '—';
    connEl.appendChild(empty);
    return;
  }

  const row = document.createElement('div');
  row.className = 'connection-row';

  if (protocol) {
    const p = protocol.toLowerCase();
    let text, cls;
    if (p === 'h3' || p.includes('quic')) { text = 'HTTP/3'; cls = 'h3'; }
    else if (p === 'h2')                  { text = 'HTTP/2'; cls = 'h2'; }
    else                                  { text = protocol.toUpperCase(); cls = 'h11'; }
    const badge = document.createElement('span');
    badge.className = `proto-badge ${cls}`;
    badge.textContent = text;
    row.appendChild(badge);
  }

  if (responseTime != null) {
    const timing = document.createElement('span');
    timing.className = 'conn-timing';
    timing.textContent = responseTime < 1000
      ? `${responseTime}ms load time`
      : `${(responseTime / 1000).toFixed(1)}s load time`;
    row.appendChild(timing);
  }

  connEl.appendChild(row);
}

function detectWAFCDN(headers) {
  if (!headers) return null;
  const server = (headers['server'] || '').toLowerCase();
  const checks = [
    [() => !!(headers['cf-ray'] || server.includes('cloudflare')),              'Cloudflare'],
    [() => !!(headers['x-amz-cf-id'] || headers['x-amz-cf-pop']),              'CloudFront'],
    [() => !!(headers['x-fastly-request-id'] || server.includes('fastly')),    'Fastly'],
    [() => !!(headers['x-akamai-transformed'] || headers['akamai-cache-status']), 'Akamai'],
    [() => !!(headers['x-sucuri-id'] || server.includes('sucuri')),            'Sucuri WAF'],
    [() => !!(headers['x-iinfo']),                                              'Imperva'],
    [() => !!(headers['x-vercel-id']),                                         'Vercel'],
    [() => !!(headers['x-nf-request-id']),                                     'Netlify'],
    [() => !!(headers['x-github-request-id']),                                 'GitHub Pages'],
    [() => !!(headers['fly-request-id']),                                      'Fly.io'],
  ];
  for (const [test, name] of checks) {
    try { if (test()) return name; } catch {}
  }
  return null;
}

function renderRedirectChain(chain) {
  const el = document.getElementById('val-redirects');
  el.innerHTML = '';

  if (!chain || chain.length === 0) {
    el.innerHTML = '<div class="detail-val">Direct (no redirects)</div>';
    return;
  }

  // Build ordered URL list: [start → ... → final]
  const steps = [];
  for (const hop of chain) {
    if (steps.length === 0) steps.push({ url: hop.from, status: hop.status });
    else steps[steps.length - 1].status = hop.status;
    steps.push({ url: hop.to, status: null });
  }

  const div = document.createElement('div');
  div.className = 'redirect-chain';

  steps.forEach(({ url, status }, i) => {
    const row = document.createElement('div');
    row.className = 'redirect-step';

    const urlEl = document.createElement('span');
    urlEl.className = 'redirect-url';
    urlEl.textContent = url;
    urlEl.title = url;
    row.appendChild(urlEl);

    if (status !== null) {
      const statusEl = document.createElement('span');
      statusEl.className = `redirect-status ${status >= 300 && status < 400 ? 's3xx' : 's2xx'}`;
      statusEl.textContent = `${status} →`;
      row.appendChild(statusEl);
    } else {
      const finalEl = document.createElement('span');
      finalEl.className = 'redirect-final';
      finalEl.textContent = 'final';
      row.appendChild(finalEl);
    }

    div.appendChild(row);
  });

  el.appendChild(div);
}

function buildStackText(domain, detected) {
  const grouped = {};
  detected.forEach(item => {
    const t = techMap[item.name];
    if (!t) return;
    const cats = t.cats?.length ? t.cats : ['other'];
    cats.forEach(catId => {
      const catName = categoriesMap[catId]?.name ?? 'Other';
      if (!grouped[catName]) grouped[catName] = new Map();
      if (!grouped[catName].has(item.name)) grouped[catName].set(item.name, item.version || null);
    });
  });

  const lines = [`${domain}\n`];
  for (const [cat, techs] of Object.entries(grouped).sort()) {
    lines.push(cat);
    for (const [name, version] of [...techs.entries()].sort()) {
      lines.push(`  ${name}${version ? ` ${version}` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

function renderSecurityHeaders(headers) {
  const checks = [
    { key: 'content-security-policy',   label: 'CSP' },
    { key: 'strict-transport-security', label: 'HSTS' },
    { key: 'x-frame-options',           label: 'X-Frame-Opt' },
    { key: 'x-content-type-options',    label: 'X-Content-Type' },
    { key: 'referrer-policy',           label: 'Referrer-Policy' },
    { key: 'permissions-policy',        label: 'Permissions' },
  ];

  const el = document.getElementById('val-security');
  el.innerHTML = '';

  let score = 0;
  for (const { key, label } of checks) {
    const present = !!(headers?.[key]);
    if (present) score++;

    const row = document.createElement('div');
    row.className = 'security-row';
    row.title = present ? `${key}: ${headers[key]}` : `${key}: missing`;

    const badge = document.createElement('span');
    badge.className = `sec-badge ${present ? 'pass' : 'fail'}`;
    badge.textContent = present ? '✓' : '✗';

    const labelEl = document.createElement('span');
    labelEl.className = 'sec-label';
    labelEl.textContent = label;

    row.appendChild(badge);
    row.appendChild(labelEl);
    el.appendChild(row);
  }

  const scoreEl = document.getElementById('security-score');
  scoreEl.textContent = `${score}/${checks.length}`;
  scoreEl.className = `security-score ${score >= 5 ? 'good' : score >= 3 ? 'ok' : 'bad'}`;
  scoreEl.classList.remove('hidden');
}

const MX_PROVIDERS = [
  { re: /google|googlemail/i,                      name: 'Google Workspace' },
  { re: /outlook|protection\.outlook|microsoft/i,  name: 'Microsoft 365' },
  { re: /amazonses/i,                              name: 'Amazon SES' },
  { re: /mailgun/i,                                name: 'Mailgun' },
  { re: /sendgrid/i,                               name: 'SendGrid' },
  { re: /proofpoint/i,                             name: 'Proofpoint' },
  { re: /mimecast/i,                               name: 'Mimecast' },
  { re: /zoho/i,                                   name: 'Zoho Mail' },
  { re: /fastmail/i,                               name: 'Fastmail' },
  { re: /icloud/i,                                 name: 'iCloud Mail' },
];

function matchEmailProvider(host) {
  for (const { re, name } of MX_PROVIDERS) {
    if (re.test(host)) return name;
  }
  return null;
}

function identifyEmailProvider(mxRecords) {
  for (const mx of mxRecords) {
    const p = matchEmailProvider(mx);
    if (p) return p;
  }
  return null;
}

async function fetchSSLInfo(hostname) {
  const parts = hostname.split('.');
  const apexDomain = parts.length > 2 ? parts.slice(-2).join('.') : hostname;

  // crt.sh: try exact hostname, then wildcard on apex domain (catches *.domain.tld certs)
  const crtQueries = hostname !== apexDomain ? [hostname, `%25.${apexDomain}`] : [`%25.${apexDomain}`];
  for (const query of crtQueries) {
    try {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 7000);
      const r = await fetch(`https://crt.sh/?q=${query}&output=json`, { signal: ctrl.signal });
      clearTimeout(tid);
      if (r.ok) {
        const data = JSON.parse(await r.text());
        if (Array.isArray(data) && data.length > 0) {
          const cert = data.sort((a, b) => new Date(b.not_after) - new Date(a.not_after))[0];
          return formatSSLResult(cert.not_after, cert.issuer_name);
        }
      }
    } catch {}
  }

  // Fallback: CertSpotter with apex domain
  try {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 7000);
    const r = await fetch(`https://api.certspotter.com/v1/issuances?domain=${apexDomain}&include_subdomains=true&expand=issuer&limit=10`, { signal: ctrl.signal });
    clearTimeout(tid);
    if (r.ok) {
      const data = await r.json();
      if (Array.isArray(data) && data.length > 0) {
        const cert = data.sort((a, b) => new Date(b.not_after) - new Date(a.not_after))[0];
        return formatSSLResult(cert.not_after, cert.issuer?.friendly_name || cert.issuer?.name || null);
      }
    }
  } catch {}

  return 'Unavailable';
}

function formatSSLResult(notAfter, issuerName) {
  const expiry = new Date(notAfter);
  const daysLeft = Math.ceil((expiry - Date.now()) / 86400000);
  const issuerMatch = issuerName?.match(/O=([^,]+)/);
  const issuer = issuerMatch ? issuerMatch[1].replace(/"/g, '').trim() : issuerName || null;
  const status = daysLeft < 0 ? ' (expired)' : daysLeft < 30 ? ` (${daysLeft}d — expiring soon)` : ` (${daysLeft}d left)`;
  return issuer ? `${issuer} · expires ${expiry.toLocaleDateString()}${status}` : `Expires ${expiry.toLocaleDateString()}${status}`;
}

function extractRdapRegistrar(data) {
  const entity = data.entities?.find(e => e.roles?.includes('registrar'));
  if (!entity) return null;
  const vcard = entity.vcardArray?.[1] ?? [];
  const fn  = vcard.find(f => f[0] === 'fn')?.[3];
  const org = vcard.find(f => f[0] === 'org')?.[3];
  return fn || org || entity.ldhName || null;
}

async function fetchRegistrar(hostname) {
  const parts = hostname.split('.');
  const domain = parts.length > 2 ? parts.slice(-2).join('.') : hostname;

  const timedFetch = (url) => {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 6000);
    return fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(tid));
  };

  // RDAP bootstrap — resolves to the authoritative RDAP server for any TLD
  try {
    const r = await timedFetch(`https://rdap.org/domain/${domain}`);
    if (r.ok) {
      const name = extractRdapRegistrar(await r.json());
      if (name) return name;
    }
  } catch {}

  // who-dat — WHOIS proxy covering TLDs that lack RDAP
  try {
    const r = await timedFetch(`https://who-dat.as93.net/${domain}`);
    if (r.ok) {
      const data = await r.json();
      if (data.registrar?.name) return data.registrar.name;
    }
  } catch {}

  return 'Unknown';
}

async function fetchDetails(hostname) {
  document.getElementById('details-loading').classList.add('hidden');
  document.getElementById('details-content').classList.remove('hidden');

  // DNS A + MX in parallel
  let firstIp = '';
  const [dnsResult, mxResult] = await Promise.allSettled([
    fetch(`https://cloudflare-dns.com/dns-query?name=${hostname}&type=A`, { headers: { accept: 'application/dns-json' } }).then(r => r.json()),
    currentFeatures.emailProvider
      ? fetch(`https://cloudflare-dns.com/dns-query?name=${hostname}&type=MX`, { headers: { accept: 'application/dns-json' } }).then(r => r.json())
      : Promise.resolve(null),
  ]);

  if (dnsResult.status === 'fulfilled') {
    const d = dnsResult.value;
    const ips = d.Answer?.map(a => a.data).join(', ') ?? 'Not found';
    firstIp = d.Answer?.[0]?.data ?? '';
    document.getElementById('val-dns').textContent = ips;
    document.getElementById('val-ip').textContent = firstIp || 'Unknown';
  } else {
    document.getElementById('val-dns').textContent = 'Lookup failed';
    document.getElementById('val-ip').textContent = 'Unknown';
  }

  if (!currentFeatures.emailProvider) {
    document.getElementById('val-mx').textContent = 'Disabled';
  } else if (mxResult.status === 'fulfilled' && mxResult.value) {
    const rawRecords = mxResult.value.Answer?.map(a => a.data) ?? [];
    const mxEl = document.getElementById('val-mx');

    if (rawRecords.length === 0) {
      mxEl.textContent = 'No MX records';
    } else {
      const parsed = rawRecords.map(r => {
        const parts = r.trim().split(/\s+/);
        return { priority: parseInt(parts[0]) || 0, host: parts.slice(1).join(' ').replace(/\.$/, '') };
      }).sort((a, b) => a.priority - b.priority);

      mxEl.innerHTML = '';
      parsed.forEach(({ priority, host }) => {
        const provider = matchEmailProvider(host);
        const row = document.createElement('div');
        row.className = 'mx-row';

        const prioEl = document.createElement('span');
        prioEl.className = 'mx-prio';
        prioEl.textContent = priority;

        const hostEl = document.createElement('span');
        hostEl.className = 'mx-host';
        hostEl.textContent = host;

        row.appendChild(prioEl);
        row.appendChild(hostEl);

        if (provider) {
          const provEl = document.createElement('span');
          provEl.className = 'mx-provider';
          provEl.textContent = provider;
          row.appendChild(provEl);
        }

        mxEl.appendChild(row);
      });
    }
  } else {
    document.getElementById('val-mx').textContent = 'Lookup failed';
  }

  if (!currentFeatures.sslCert) {
    document.getElementById('val-ssl').textContent = 'Disabled';
  } else {
    document.getElementById('val-ssl').textContent = 'Loading...';
    fetchSSLInfo(hostname).then(text => {
      document.getElementById('val-ssl').textContent = text;
    });
  }

  // Geo + WHOIS in parallel (geo needs firstIp)
  const [geoResult, whoisResult] = await Promise.allSettled([
    currentFeatures.geolocation && firstIp
      ? fetch(`http://ip-api.com/json/${firstIp}`).then(r => r.json())
      : Promise.resolve(null),
    currentFeatures.whois
      ? fetchRegistrar(hostname)
      : Promise.resolve('Disabled'),
  ]);

  const geo = geoResult.status === 'fulfilled' ? geoResult.value : null;
  document.getElementById('val-geo').textContent =
    !currentFeatures.geolocation ? 'Disabled' :
    geo?.status === 'success'
      ? `${geo.city}, ${geo.regionName}, ${geo.country} (${geo.isp})`
      : 'Unavailable';

  document.getElementById('val-whois').textContent =
    whoisResult.status === 'fulfilled' ? whoisResult.value : 'Unknown';
}
