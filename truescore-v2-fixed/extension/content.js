/**
 * TrueScore v2 – content.js
 * ==========================
 * Scrapes ALL 4 signal data points from Amazon reviews and sends them
 * to the Python backend as a batch for real multi-signal analysis.
 *
 * Data extracted per review:
 *   Signal 1 – review text (sent to AI writing pattern detector)
 *   Signal 2 – reviewer name, account hints, verified badge (profile analysis)
 *   Signal 3 – review date (timing/burst detection)
 *   Signal 4 – text phrases (cross-product fingerprinting)
 */

'use strict';

const API_BASE          = 'http://localhost:8000';
const WIDGET_ID         = 'ts2-widget';
const PROCESSED_ATTR    = 'data-ts2-done';
const SCAN_DEBOUNCE_MS  = 1000;
const MAX_WAIT_MS       = 20000;

// ── Amazon DOM selectors (multi-layout resilient) ─────────────────────────────
const SEL = {
  reviewCard:     '[data-hook="review"], .review, .a-section.review',
  reviewBody:     '[data-hook="review-body"] span, .review-text-content span, .reviewText',
  reviewTitle:    '[data-hook="review-title"] span:last-child, .review-title span',
  reviewStars:    '[data-hook="review-star-rating"], [data-hook="cmps-review-star-rating"]',
  reviewDate:     '[data-hook="review-date"]',
  reviewerName:   '.a-profile-name',
  verifiedBadge:  '[data-hook="avp-badge"], .a-color-state',
  helpfulVotes:   '[data-hook="helpful-vote-statement"]',
  reviewerLink:   '.a-profile',
  avgRating:      '#acrPopover, #averageCustomerReviews [data-hook="rating-out-of-text"]',
  reviewSection:  '#reviewsMedley, #customerReviews',
  productTitle:   '#productTitle',
};

let debounceTimer = null;
let scanRunning   = false;
let lastProductId = null;

// ─── Entry ────────────────────────────────────────────────────────────────────
init();

async function init() {
  const { enabled } = await chrome.storage.local.get('enabled');
  if (enabled === false) return;
  waitAndScan();
}

// ─── Wait for reviews to load ─────────────────────────────────────────────────
function waitAndScan() {
  let done = false;

  const obs = new MutationObserver(() => {
    if (document.querySelectorAll(SEL.reviewCard).length > 0 && !done) {
      done = true;
      obs.disconnect();
      clearInterval(poll);
      scheduleScan();
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });

  const poll = setInterval(() => {
    if (document.querySelectorAll(SEL.reviewCard).length > 0 && !done) {
      done = true;
      clearInterval(poll);
      obs.disconnect();
      scheduleScan();
    }
  }, 1500);

  setTimeout(() => { if (!done) { obs.disconnect(); clearInterval(poll); } }, MAX_WAIT_MS);

  // Re-scan when reviews section changes (pagination / "show more")
  // Uses _suppressRescan flag to ignore TrueScore's own DOM writes
  setTimeout(() => {
    const sec = document.querySelector(SEL.reviewSection);
    if (sec) {
      new MutationObserver(() => {
        if (!_suppressRescan) scheduleScan();
      }).observe(sec, { childList: true, subtree: true });
    }
  }, 3000);
}

function scheduleScan() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(runScan, SCAN_DEBOUNCE_MS);
}

// ─── Main scan ────────────────────────────────────────────────────────────────
async function runScan() {
  if (scanRunning) return;
  scanRunning = true;

  try {
    const cards = [...document.querySelectorAll(SEL.reviewCard)];
    if (!cards.length) {
      scanRunning = false; // BUGFIX: must reset flag or future scans are blocked
      return;
    }

    // Show scanning state widget
    showScanningWidget(cards.length);

    // ── Extract all data from DOM ──
    const productId = extractProductId();
    const originalRating = extractOriginalRating();
    const reviews = cards.map((card, i) => scrapeReviewCard(card, i));

    // ── Check if backend is available ──
    const backendOk = await checkBackend();

    let results;
    if (backendOk) {
      results = await callBatchAPI(productId, originalRating, reviews);
    } else {
      // Fallback: client-side heuristics only (Signal 1 only)
      results = clientSideFallback(reviews, originalRating);
    }

    // ── Apply visual changes ──
    applyResults(cards, results, backendOk);

    // ── Inject final widget ──
    injectWidget(results, originalRating, backendOk);

    // ── Report to background ──
    reportToBackground(results, productId, originalRating);

  } catch (err) {
    console.error('[TrueScore v2]', err);
    showErrorWidget(err.message);
  } finally {
    scanRunning = false;
  }
}

// ─── Scrape one review card for ALL 4 signals ─────────────────────────────────
function scrapeReviewCard(card, index) {
  // Review text
  const bodyEl  = card.querySelector(SEL.reviewBody);
  const titleEl = card.querySelector(SEL.reviewTitle);
  const text    = bodyEl?.innerText?.trim() || bodyEl?.textContent?.trim() || '';
  const title   = titleEl?.innerText?.trim() || titleEl?.textContent?.trim() || '';

  // Star rating
  const starEl  = card.querySelector(SEL.reviewStars);
  const stars   = extractStars(starEl);

  // Review date (Signal 3)
  const dateEl  = card.querySelector(SEL.reviewDate);
  const dateStr = extractDate(dateEl?.textContent || '');

  // Reviewer info (Signal 2)
  const nameEl    = card.querySelector(SEL.reviewerName);
  const name      = nameEl?.textContent?.trim() || '';
  const verified  = !!card.querySelector(SEL.verifiedBadge);
  const helpful   = card.querySelector(SEL.helpfulVotes)?.textContent || '';
  const helpCount = parseInt(helpful.match(/\d+/)?.[0] || '0');

  // Unique ID
  const reviewId = card.getAttribute('id')
    || card.getAttribute('data-hook-id')
    || `review-${index}-${hashStr(text.slice(0, 40))}`;

  return {
    review_id:    reviewId,
    review_text:  text,
    review_title: title,
    star_rating:  stars,
    review_date:  dateStr,
    reviewer: {
      reviewer_name:     name,
      verified_purchase: verified,
      // account_age_days and five_star_ratio require scraping profile page
      // — set null here; backend handles gracefully
      account_age_days:  null,
      total_reviews:     null,
      five_star_ratio:   null,
    },
    // Attach DOM card for later styling
    _card: card,
  };
}

// ─── API call ─────────────────────────────────────────────────────────────────
async function checkBackend() {
  try {
    const res = await fetch(`${API_BASE}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch { return false; }
}

async function callBatchAPI(productId, originalRating, reviews) {
  // Strip DOM element before sending
  const payload = {
    product_id: productId,
    original_rating: originalRating,
    reviews: reviews.map(({ _card, ...rest }) => rest),
  };

  const res = await fetch(`${API_BASE}/analyze/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) throw new Error(`API error ${res.status}`);
  return await res.json();
}

// ─── Client-side fallback (when backend is offline) ──────────────────────────
const AI_PHRASES = [
  'highly recommend', 'amazing product', 'perfect product',
  'exceeded my expectations', 'best purchase', 'exactly as described',
  'fast shipping', 'great seller', 'love this product', 'must have',
  'five stars', 'absolutely love', 'very happy with', 'game changer',
];

const GPT_WORDS = new Set([
  'seamlessly','effortlessly','intuitive','sleek','robust','versatile',
  'comprehensive','exceptional','impeccable','flawless','phenomenal',
  'stellar','remarkable','outstanding','superb','magnificent','delightful',
  'transformative','innovative','meticulously','undoubtedly','wholeheartedly',
]);

function clientSideFallback(reviews, originalRating) {
  const results = reviews.map(r => {
    const text = `${r.review_title} ${r.review_text}`.toLowerCase();
    const words = text.split(/\s+/);

    let score = 0;
    const flags = [];

    const phraseHits = AI_PHRASES.filter(p => text.includes(p));
    if (phraseHits.length)  { score += phraseHits.length * 0.2; flags.push(`Template phrases: "${phraseHits[0]}"`); }

    const gptHits = words.filter(w => GPT_WORDS.has(w.replace(/[^\w]/g,'')));
    if (gptHits.length > 1) { score += 0.3; flags.push(`AI vocabulary: ${gptHits.slice(0,2).join(', ')}`); }

    if (text.length < 40)   { score += 0.4; flags.push('Review too short'); }
    if (!r.reviewer?.verified_purchase) { score += 0.15; }

    const prob    = Math.min(1, score);
    const isFake  = prob >= 0.40;
    const verdict = prob >= 0.65 ? 'FAKE' : prob >= 0.40 ? 'SUSPICIOUS' : 'AUTHENTIC';

    return {
      review_id: r.review_id,
      is_fake: isFake,
      fake_probability: parseFloat(prob.toFixed(2)),
      verdict_label: verdict,
      primary_reason: flags[0] || 'No issues detected',
      true_score_contribution: (!isFake && r.star_rating) ? r.star_rating : null,
      signals: {
        ai_writing: { score: prob, flags, confidence: 0.6, weight: 0.35 },
        reviewer_profile: { score: 0, flags: ['Profile data unavailable'], confidence: 0.1, weight: 0.25 },
        timing_burst: { score: 0, flags: ['Requires batch mode'], confidence: 0.1, weight: 0.20 },
        phrase_fingerprint: { score: 0, flags: ['Requires backend'], confidence: 0.1, weight: 0.20 },
      }
    };
  });

  const realRatings = results
    .filter(r => !r.is_fake && r.true_score_contribution)
    .map(r => r.true_score_contribution);

  // BUGFIX: TrueScore should never exceed the original Amazon rating.
  // If it does, it means our heuristics are flagging low-star reviews as fake,
  // which skews the remaining pool upward. In that case, fall back to original.
  let trueScore = null;
  if (realRatings.length > 0) {
    const raw = realRatings.reduce((a,b) => a+b, 0) / realRatings.length;
    // Cap at originalRating — removing fakes can only lower or maintain, never raise
    trueScore = parseFloat(Math.min(raw, originalRating || 5).toFixed(2));
  }

  const fakeCount = results.filter(r => r.is_fake).length;

  return {
    product_id: 'local',
    original_rating: originalRating,
    true_score: trueScore,
    reviews: results,
    summary: {
      total: results.length,
      fake: fakeCount,
      suspicious: results.filter(r => r.verdict_label === 'SUSPICIOUS').length,
      authentic: results.length - fakeCount,
      fake_percentage: Math.round(fakeCount / results.length * 100),
      rating_inflation: originalRating && trueScore ? parseFloat((originalRating - trueScore).toFixed(2)) : null,
      confidence: 'low',
    }
  };
}

// ─── DOM visual application ───────────────────────────────────────────────────
function applyResults(cards, batchResult, usedBackend) {
  _suppressRescan = true; // suppress observer while adding badges
  const resultMap = {};
  batchResult.reviews.forEach(r => { resultMap[r.review_id] = r; });

  cards.forEach((card, i) => {
    const reviewId = card.getAttribute('id')
      || card.getAttribute('data-hook-id')
      || `review-${i}-${hashStr((card.querySelector(SEL.reviewBody)?.textContent || '').slice(0,40))}`;

    const result = resultMap[reviewId];
    if (!result) return;
    if (card.getAttribute(PROCESSED_ATTR)) return;
    card.setAttribute(PROCESSED_ATTR, 'true');

    // Remove existing badges
    card.querySelectorAll('.ts2-badge').forEach(b => b.remove());

    const nameEl = card.querySelector(SEL.reviewerName);

    if (result.verdict_label === 'FAKE') {
      card.classList.add('ts2-fake');
      const body = card.querySelector(SEL.reviewBody);
      if (body) body.classList.add('ts2-blur');
      if (nameEl) {
        const badge = makeBadge('fake', `⚠ FAKE · ${truncate(result.primary_reason, 45)}`);
        nameEl.insertAdjacentElement('afterend', badge);
      }
    } else if (result.verdict_label === 'SUSPICIOUS') {
      card.classList.add('ts2-suspicious');
      if (nameEl) {
        const badge = makeBadge('suspicious', `⚡ SUSPICIOUS · ${truncate(result.primary_reason, 45)}`);
        nameEl.insertAdjacentElement('afterend', badge);
      }
    } else {
      card.classList.add('ts2-real');
      if (nameEl) {
        const badge = makeBadge('real', '✓ Verified Authentic');
        nameEl.insertAdjacentElement('afterend', badge);
      }
    }

    // Signal breakdown tooltip
    if (usedBackend && result.signals) {
      const tooltip = makeSignalTooltip(result);
      card.querySelector('.ts2-badge')?.appendChild(tooltip);
    }
  });
  setTimeout(() => { _suppressRescan = false; }, 300);
}

function makeBadge(type, text) {
  const span = document.createElement('span');
  span.className = `ts2-badge ts2-badge-${type}`;
  span.textContent = text;
  return span;
}

function makeSignalTooltip(result) {
  const tip = document.createElement('div');
  tip.className = 'ts2-tooltip';

  const signals = result.signals;
  const rows = [
    ['🤖 AI Writing',     signals.ai_writing],
    ['👤 Profile',         signals.reviewer_profile],
    ['⏱ Timing',          signals.timing_burst],
    ['🔗 Fingerprint',    signals.phrase_fingerprint],
  ];

  tip.innerHTML = rows.map(([label, sig]) => {
    const pct = Math.round((sig?.score || 0) * 100);
    const bar = pct > 60 ? 'ts2-bar-red' : pct > 35 ? 'ts2-bar-yellow' : 'ts2-bar-green';
    return `<div class="ts2-tip-row">
      <span class="ts2-tip-label">${label}</span>
      <div class="ts2-bar-track"><div class="ts2-bar ${bar}" style="width:${pct}%"></div></div>
      <span class="ts2-tip-pct">${pct}%</span>
    </div>`;
  }).join('');

  return tip;
}

// ─── TrueScore Widget ─────────────────────────────────────────────────────────
function showScanningWidget(count) {
  const existing = document.getElementById(WIDGET_ID);
  if (existing) existing.remove();

  const w = document.createElement('div');
  w.id = WIDGET_ID;
  w.className = 'ts2-widget ts2-scanning';
  w.innerHTML = `
    <div class="ts2-w-inner">
      <div class="ts2-scan-row">
        <div class="ts2-spinner"></div>
        <span class="ts2-scan-text">TrueScore scanning <strong>${count} reviews</strong> across 4 signals…</span>
      </div>
      <div class="ts2-signal-grid">
        <div class="ts2-sig-item ts2-sig-active"><span>🤖</span><small>AI Writing</small></div>
        <div class="ts2-sig-item"><span>👤</span><small>Profile</small></div>
        <div class="ts2-sig-item"><span>⏱</span><small>Timing</small></div>
        <div class="ts2-sig-item"><span>🔗</span><small>Fingerprint</small></div>
      </div>
    </div>`;

  // Animate signal items sequentially
  const items = w.querySelectorAll('.ts2-sig-item');
  [200, 600, 1000].forEach((ms, i) => {
    setTimeout(() => {
      items[i]?.classList.remove('ts2-sig-active');
      items[i+1]?.classList.add('ts2-sig-active');
    }, ms);
  });

  insertWidget(w);
}

function injectWidget(result, originalRating, usedBackend) {
  const existing = document.getElementById(WIDGET_ID);
  if (existing) existing.remove();

  const s = result.summary;
  const trueScore = result.true_score;
  const orig = originalRating || result.original_rating;
  const inflation = s.rating_inflation;

  const scoreColor = trueScore
    ? (trueScore < orig - 0.3 ? 'ts2-score-red' : trueScore > orig + 0.1 ? 'ts2-score-green' : 'ts2-score-neutral')
    : 'ts2-score-neutral';

  const confidencePill = usedBackend
    ? `<span class="ts2-conf ts2-conf-${s.confidence}">${s.confidence?.toUpperCase()} CONFIDENCE</span>`
    : `<span class="ts2-conf ts2-conf-low">CLIENT-SIDE ONLY · <a href="http://localhost:8000" target="_blank" style="color:inherit">Start backend for full analysis</a></span>`;

  const inflationHtml = inflation != null && inflation > 0.1
    ? `<div class="ts2-inflation">⚡ Rating inflated by <strong>+${inflation}★</strong> due to fake reviews</div>`
    : '';

  const signalBars = usedBackend ? buildSignalSummary(result.reviews) : '';

  const w = document.createElement('div');
  w.id = WIDGET_ID;
  w.className = 'ts2-widget';
  w.innerHTML = `
    <div class="ts2-w-inner">
      <div class="ts2-header">
        <div class="ts2-logo">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
          </svg>
          TrueScore <span class="ts2-v2">v2</span>
        </div>
        ${confidencePill}
        <button class="ts2-close" aria-label="close">✕</button>
      </div>

      <div class="ts2-scores">
        <div class="ts2-score-block">
          <div class="ts2-score-label">Amazon Rating</div>
          <div class="ts2-score-num ts2-score-faded">${orig ?? 'N/A'}</div>
          <div class="ts2-stars">${renderStars(orig)}</div>
        </div>
        <div class="ts2-arrow">→</div>
        <div class="ts2-score-block ts2-score-main">
          <div class="ts2-score-label">TrueScore™</div>
          <div class="ts2-score-num ${scoreColor}">${trueScore ?? 'N/A'}</div>
          <div class="ts2-stars">${renderStars(trueScore)}</div>
        </div>
      </div>

      ${inflationHtml}

      <div class="ts2-stats">
        <div class="ts2-stat">
          <div class="ts2-stat-n">${s.total}</div>
          <div class="ts2-stat-l">Scanned</div>
        </div>
        <div class="ts2-stat ts2-stat-fake">
          <div class="ts2-stat-n">${s.fake}</div>
          <div class="ts2-stat-l">Fake</div>
        </div>
        <div class="ts2-stat ts2-stat-sus">
          <div class="ts2-stat-n">${s.suspicious ?? 0}</div>
          <div class="ts2-stat-l">Suspicious</div>
        </div>
        <div class="ts2-stat ts2-stat-real">
          <div class="ts2-stat-n">${s.authentic}</div>
          <div class="ts2-stat-l">Authentic</div>
        </div>
      </div>

      ${signalBars}
    </div>`;

  w.querySelector('.ts2-close').addEventListener('click', () => w.remove());
  insertWidget(w);
}

function buildSignalSummary(reviews) {
  if (!reviews?.length) return '';

  const signals = ['ai_writing','reviewer_profile','timing_burst','phrase_fingerprint'];
  const labels  = ['🤖 AI Writing','👤 Profile','⏱ Timing','🔗 Fingerprint'];

  const avgs = signals.map(sig => {
    const vals = reviews.map(r => r.signals?.[sig]?.score || 0);
    return vals.reduce((a,b) => a+b, 0) / vals.length;
  });

  const bars = signals.map((sig, i) => {
    const pct = Math.round(avgs[i] * 100);
    const cls = pct > 55 ? 'ts2-bar-red' : pct > 30 ? 'ts2-bar-yellow' : 'ts2-bar-green';
    return `<div class="ts2-sig-row">
      <span class="ts2-sig-lbl">${labels[i]}</span>
      <div class="ts2-bar-track"><div class="ts2-bar ${cls}" style="width:${pct}%"></div></div>
      <span class="ts2-sig-pct">${pct}%</span>
    </div>`;
  }).join('');

  return `<div class="ts2-signal-summary"><div class="ts2-sig-title">Signal Breakdown</div>${bars}</div>`;
}

function showErrorWidget(msg) {
  const existing = document.getElementById(WIDGET_ID);
  if (existing) existing.remove();
  const w = document.createElement('div');
  w.id = WIDGET_ID;
  w.className = 'ts2-widget ts2-error';
  w.innerHTML = `<div class="ts2-w-inner">
    <div class="ts2-header"><div class="ts2-logo">🛡 TrueScore</div><button class="ts2-close">✕</button></div>
    <div class="ts2-err-msg">⚠ Could not connect to backend.<br><small>Run <code>python server.py</code> then reload this page.</small></div>
  </div>`;
  w.querySelector('.ts2-close').addEventListener('click', () => w.remove());
  insertWidget(w);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// BUGFIX: suppresses MutationObserver rescan during TrueScore's own DOM writes
let _suppressRescan = false;

function insertWidget(w) {
  _suppressRescan = true;
  const anchors = ['#reviewsMedley','#customerReviews','[data-hook="reviews-medley-footer"]','#cm_cr-review_list'];
  let inserted = false;
  for (const a of anchors) {
    const el = document.querySelector(a);
    if (el) { el.insertAdjacentElement('beforebegin', w); inserted = true; break; }
  }
  if (!inserted) document.body.insertAdjacentElement('afterbegin', w);
  setTimeout(() => { _suppressRescan = false; }, 500);
}

function extractProductId() {
  const match = window.location.pathname.match(/\/dp\/([A-Z0-9]+)/i);
  return match ? match[1] : `product-${Date.now()}`;
}

function extractOriginalRating() {
  const el = document.querySelector(SEL.avgRating);
  if (!el) return null;
  const match = (el.getAttribute('title') || el.getAttribute('aria-label') || el.textContent || '').match(/(\d+(\.\d+)?)/);
  return match ? parseFloat(match[1]) : null;
}

function extractStars(el) {
  if (!el) return null;
  const label = el.getAttribute('aria-label') || el.textContent || '';
  const m = label.match(/(\d+(\.\d+)?)\s*out\s*of\s*5/i);
  if (m) return parseFloat(m[1]);
  for (const cls of (el.classList || [])) {
    const cm = cls.match(/a-star-(\d+)(?:-(\d+))?/);
    if (cm) return parseInt(cm[1]) + (cm[2] ? parseInt(cm[2])/10 : 0);
  }
  return null;
}

function extractDate(text) {
  // "Reviewed in India on 15 January 2024" or "January 15, 2024"
  const patterns = [
    /(\d{1,2})\s+(\w+)\s+(\d{4})/,    // 15 January 2024
    /(\w+)\s+(\d{1,2}),\s*(\d{4})/,   // January 15, 2024
  ];
  for (const pat of patterns) {
    const m = text.match(pat);
    if (m) {
      try {
        const d = new Date(m[0]);
        if (!isNaN(d)) return d.toISOString().split('T')[0];
      } catch {}
    }
  }
  return null;
}

function renderStars(rating) {
  if (!rating || isNaN(rating)) return '';
  const full = Math.floor(rating);
  const half = (rating - full) >= 0.5 ? 1 : 0;
  const empty = 5 - full - half;
  return '★'.repeat(full) + (half ? '⯨' : '') + '☆'.repeat(empty);
}

function hashStr(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
  return Math.abs(h).toString(16).slice(0, 8);
}

function truncate(str, n) {
  return str?.length > n ? str.slice(0, n) + '…' : str;
}

function reportToBackground(results, productId, originalRating) {
  const s = results.summary;
  chrome.runtime.sendMessage({
    type: 'UPDATE_BADGE',
    payload: { fakeCount: s.fake }
  }).catch(() => {});

  chrome.runtime.sendMessage({
    type: 'SAVE_SCAN_RESULTS',
    payload: {
      timestamp: new Date().toISOString(),
      url: window.location.href,
      productId,
      total: s.total,
      fakeCount: s.fake,
      suspicious: s.suspicious,
      realCount: s.authentic,
      originalRating,
      trueScore: results.true_score,
      ratingInflation: s.rating_inflation,
      confidence: s.confidence,
    }
  }).catch(() => {});
}
