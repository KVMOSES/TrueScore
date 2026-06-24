'use strict';

const $ = id => document.getElementById(id);

document.addEventListener('DOMContentLoaded', async () => {
  // Load toggle state
  const { enabled } = await chrome.storage.local.get('enabled');
  $('tog').checked = enabled !== false;

  // Check backend
  checkBackend();

  // Load results
  loadResults();
});

$('tog').addEventListener('change', () => {
  chrome.runtime.sendMessage({ type: 'TOGGLE_ENABLED' }, res => {
    $('tog').checked = res?.enabled ?? $('tog').checked;
  });
});

async function checkBackend() {
  const dot    = $('be-dot');
  const status = $('be-status');
  const link   = $('be-link');
  try {
    const res = await fetch('http://localhost:8000/health', { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      dot.className = 'be-dot online';
      status.textContent = 'Backend online';
      link.classList.remove('hidden');
    } else throw new Error();
  } catch {
    dot.className = 'be-dot offline';
    status.textContent = 'Backend offline — run server.py';
  }
}

function loadResults() {
  chrome.runtime.sendMessage({ type: 'GET_SCAN_RESULTS' }, res => {
    if (!res?.results) return setBanner('idle', '🔄', 'Open an Amazon product page to scan.');
    const r = res.results;
    $('panel').classList.remove('hidden');
    $('p-orig').textContent  = r.originalRating ?? '–';
    $('p-true').textContent  = r.trueScore       ?? '–';
    $('p-total').textContent = r.total   ?? 0;
    $('p-fake').textContent  = r.fakeCount ?? 0;
    $('p-sus').textContent   = r.suspicious ?? 0;
    $('p-real').textContent  = r.realCount ?? 0;

    if (r.ratingInflation > 0.1) {
      $('p-inflation').textContent = `⚡ Amazon's rating is inflated by +${r.ratingInflation}★`;
      $('p-inflation').classList.remove('hidden');
    }

    $('p-conf').textContent = r.confidence
      ? `${r.confidence.toUpperCase()} CONFIDENCE · ${r.total} reviews analyzed`
      : '';

    const ts = r.timestamp ? new Date(r.timestamp).toLocaleTimeString() : '';
    $('p-meta').textContent = ts ? `Last scanned at ${ts}` : '';

    const fakes = r.fakeCount ?? 0;
    const sus   = r.suspicious ?? 0;
    if (fakes > 0) {
      setBanner('warn', '⚠️', `${fakes} fake + ${sus} suspicious reviews found`);
    } else if (sus > 0) {
      setBanner('sus-state', '⚡', `${sus} suspicious reviews detected`);
    } else {
      setBanner('ok', '✅', 'All reviews appear authentic');
    }
  });
}

function setBanner(cls, icon, text) {
  const b = $('banner');
  b.className = `banner ${cls}`;
  $('b-icon').textContent = icon;
  $('b-text').textContent = text;
}
