"""
TrueScore v2 – Backend API
===========================
FastAPI server providing 4-signal fake review detection.

Signals:
  1. AI Writing Pattern Detection   – linguistic features of GPT-generated text
  2. Reviewer Profile Analysis      – account age, review history patterns
  3. Review Timing Clustering       – burst detection across review dates
  4. Cross-Product Phrase Fingerprinting – template reuse detection

Run:
    pip install -r requirements.txt
    python server.py
"""

import re
import math
import hashlib
import statistics
from datetime import datetime, timedelta
from collections import Counter, defaultdict
from typing import Optional

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# ── Optional deps with graceful fallback ─────────────────────────────────────
try:
    import textstat
    HAS_TEXTSTAT = True
except ImportError:
    HAS_TEXTSTAT = False

# ─────────────────────────────────────────────────────────────────────────────
# App Setup
# ─────────────────────────────────────────────────────────────────────────────

app = FastAPI(
    title="TrueScore API",
    description="Fake review detection engine — 4 signal model",
    version="2.0.0"
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],   # Chrome extension origin
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─────────────────────────────────────────────────────────────────────────────
# Request / Response Models
# ─────────────────────────────────────────────────────────────────────────────

class ReviewerProfile(BaseModel):
    account_age_days: Optional[int] = None      # How old is the account
    total_reviews: Optional[int] = None          # Total reviews by this user
    five_star_ratio: Optional[float] = None      # % of their reviews that are 5★
    verified_purchase: Optional[bool] = None     # Is this a verified purchase?
    reviewer_name: Optional[str] = None

class ReviewRequest(BaseModel):
    review_id: str
    review_text: str
    review_title: Optional[str] = ""
    star_rating: Optional[int] = None
    review_date: Optional[str] = None           # ISO format: "2024-01-15"
    reviewer: Optional[ReviewerProfile] = None
    product_id: Optional[str] = None            # For cross-product fingerprinting

class BatchAnalysisRequest(BaseModel):
    """
    Send ALL reviews on the page together.
    This enables burst detection and cross-review fingerprinting.
    """
    product_id: str
    original_rating: Optional[float] = None
    reviews: list[ReviewRequest]

class SignalResult(BaseModel):
    score: float           # 0.0 = definitely real, 1.0 = definitely fake
    confidence: float      # How confident is this signal (0–1)
    flags: list[str]       # Human-readable reasons
    weight: float          # How much this signal contributes to final score

class ReviewResult(BaseModel):
    review_id: str
    is_fake: bool
    fake_probability: float         # 0.0–1.0
    true_score_contribution: Optional[float]  # Star rating if real, None if fake
    signals: dict[str, SignalResult]
    primary_reason: str             # Top reason for flagging
    verdict_label: str              # "FAKE" | "SUSPICIOUS" | "AUTHENTIC"

class BatchResult(BaseModel):
    product_id: str
    original_rating: Optional[float]
    true_score: Optional[float]
    reviews: list[ReviewResult]
    summary: dict


# ─────────────────────────────────────────────────────────────────────────────
# In-Memory Phrase Store (Cross-product fingerprinting)
# In production, replace with Redis or a database
# ─────────────────────────────────────────────────────────────────────────────

phrase_registry: dict[str, list[str]] = defaultdict(list)


# ─────────────────────────────────────────────────────────────────────────────
# SIGNAL 1: AI Writing Pattern Detection
# ─────────────────────────────────────────────────────────────────────────────

# Phrases over-represented in AI/incentivized reviews
AI_PHRASE_PATTERNS = [
    # Generic praise templates
    r"exceeded (all )?my expectations",
    r"(highly|strongly) recommend",
    r"(five|5) stars?",
    r"(amazing|incredible|fantastic|outstanding|excellent) (product|quality|item)",
    r"(perfect|perfectly) (suits?|fits?|works?|describes?)",
    r"(best|greatest) (purchase|investment|buy|decision)",
    r"(couldn'?t|could not) be (happier|more pleased|more satisfied)",
    r"(exactly|precisely) as (described|advertised|expected)",
    r"(very|extremely|absolutely) (happy|satisfied|pleased) with",
    r"(life-?changing|game-?changer|must.?have|must.?buy)",
    r"(fast|quick|speedy|prompt) (shipping|delivery|arrival)",
    r"(great|amazing|excellent|wonderful) (seller|vendor|service)",
    r"(love|loving) (this|it|the) (product|item|purchase)",
    r"would (definitely|absolutely|certainly) buy again",
    r"(10|10\/10|10 out of 10)",
    # Off-topic signals (review stuffing)
    r"arrived (quickly|fast|on time|promptly)",
    r"packaging (was|is) (great|good|excellent|perfect|intact)",
    r"great value for (the )?money",
    r"(well|nicely) packaged",
]

# Words statistically common in GPT-generated text
GPT_VOCABULARY = {
    "seamlessly", "effortlessly", "intuitive", "sleek", "robust",
    "versatile", "comprehensive", "noteworthy", "commendable",
    "exceptional", "impeccable", "flawless", "phenomenal", "stellar",
    "remarkable", "outstanding", "superb", "magnificent", "splendid",
    "delightful", "astonishing", "astounding", "breathtaking",
    "revolutionary", "transformative", "innovative", "cutting-edge",
    "state-of-the-art", "top-notch", "first-rate", "high-caliber",
    "well-crafted", "thoughtfully designed", "meticulously",
    "undoubtedly", "unquestionably", "undeniably", "wholeheartedly"
}

def analyze_ai_writing(text: str, title: str = "") -> SignalResult:
    """
    Detects GPT/AI-generated writing patterns using:
    - Template phrase matching
    - GPT vocabulary density
    - Readability (AI writes at consistent, high readability)
    - Sentence length uniformity (AI has low variance)
    - Punctuation patterns
    """
    flags = []
    score_components = []
    full_text = f"{title} {text}".strip()
    words = full_text.lower().split()
    sentences = re.split(r'[.!?]+', full_text)
    sentences = [s.strip() for s in sentences if len(s.strip()) > 3]

    # ── Test 1: Template phrase matching ──
    matched_phrases = []
    for pattern in AI_PHRASE_PATTERNS:
        if re.search(pattern, full_text.lower()):
            matched_phrases.append(pattern.split("(")[0].strip())

    if matched_phrases:
        phrase_score = min(1.0, len(matched_phrases) * 0.25)
        score_components.append(phrase_score)
        flags.append(f"Contains {len(matched_phrases)} AI review template phrase(s)")

    # ── Test 2: GPT vocabulary density ──
    if words:
        gpt_hits = [w for w in words if w.rstrip('.,!?;:') in GPT_VOCABULARY]
        gpt_density = len(gpt_hits) / len(words)
        if gpt_density > 0.03:
            score_components.append(min(1.0, gpt_density * 15))
            flags.append(f"High AI vocabulary density ({len(gpt_hits)} marker words)")

    # ── Test 3: Sentence length uniformity (AI variance is LOW) ──
    if len(sentences) >= 3:
        lengths = [len(s.split()) for s in sentences]
        if max(lengths) > 0:
            variance = statistics.stdev(lengths) if len(lengths) > 1 else 0
            # Real humans have high variance; AI is suspiciously uniform
            if variance < 3.0 and len(sentences) >= 4:
                score_components.append(0.4)
                flags.append("Unusually uniform sentence lengths (AI pattern)")

    # ── Test 4: Readability (AI scores very high on Flesch) ──
    if HAS_TEXTSTAT and len(text) > 50:
        ease = textstat.flesch_reading_ease(text)
        # AI tends to score 60-80 (easy but not too simple)
        if 55 < ease < 85:
            score_components.append(0.2)

    # ── Test 5: Exclamation mark abuse ──
    exclaim_count = full_text.count('!')
    if exclaim_count >= 3:
        score_components.append(min(0.5, exclaim_count * 0.1))
        flags.append(f"Excessive exclamation marks ({exclaim_count})")

    # ── Test 6: Very short or very generic ──
    word_count = len(words)
    if word_count < 10:
        score_components.append(0.5)
        flags.append("Review too short to be genuine")
    elif word_count > 8 and not any(c in full_text for c in [',', ';', '-', '(']):
        score_components.append(0.25)
        flags.append("No natural punctuation variation")

    # ── Test 7: No specifics (real reviews mention product details) ──
    has_specifics = bool(re.search(
        r'\d+|color|colour|size|model|version|compared|issue|problem|broke|stopped|'
        r'returned|replaced|upgrade|downgrade|better than|worse than|however|but|although',
        full_text.lower()
    ))
    if not has_specifics and word_count > 15:
        score_components.append(0.35)
        flags.append("No specific product details mentioned (generic praise)")

    final_score = min(1.0, sum(score_components) / max(1, len(score_components)) * 1.5) if score_components else 0.05
    confidence = min(1.0, len(score_components) * 0.2 + 0.3)

    return SignalResult(
        score=round(final_score, 3),
        confidence=round(confidence, 3),
        flags=flags if flags else ["No AI writing patterns detected"],
        weight=0.35
    )


# ─────────────────────────────────────────────────────────────────────────────
# SIGNAL 2: Reviewer Profile Analysis
# ─────────────────────────────────────────────────────────────────────────────

def analyze_reviewer_profile(profile: Optional[ReviewerProfile], star_rating: Optional[int]) -> SignalResult:
    """
    Detects fake reviewer accounts using:
    - Account age (new accounts = suspicious)
    - 5-star ratio (farm accounts only leave 5 stars)
    - Review volume patterns
    - Unverified purchase flag
    - Generic name patterns
    """
    if not profile:
        return SignalResult(score=0.1, confidence=0.1, flags=["No reviewer data available"], weight=0.25)

    flags = []
    score_components = []

    # ── Test 1: Account age ──
    if profile.account_age_days is not None:
        age = profile.account_age_days
        if age < 30:
            score_components.append(0.9)
            flags.append(f"Account is only {age} days old — high-risk new account")
        elif age < 90:
            score_components.append(0.6)
            flags.append(f"Account less than 3 months old")
        elif age < 180:
            score_components.append(0.2)

    # ── Test 2: Five-star review ratio ──
    if profile.five_star_ratio is not None:
        ratio = profile.five_star_ratio
        if ratio >= 0.95 and (profile.total_reviews or 0) > 3:
            score_components.append(0.85)
            flags.append(f"Leaves 5-star reviews {round(ratio*100)}% of the time — review farm pattern")
        elif ratio >= 0.85:
            score_components.append(0.5)
            flags.append(f"Unusually high 5-star ratio ({round(ratio*100)}%)")

    # ── Test 3: Total review volume extremes ──
    if profile.total_reviews is not None:
        count = profile.total_reviews
        if count > 200 and (profile.five_star_ratio or 0) > 0.8:
            score_components.append(0.75)
            flags.append(f"High-volume reviewer ({count} reviews) with suspiciously positive ratio")
        elif count == 1:
            score_components.append(0.55)
            flags.append("Only ever left 1 review — possible single-use fake account")
        elif count < 3 and (profile.account_age_days or 9999) < 60:
            score_components.append(0.7)
            flags.append("New account with very few reviews")

    # ── Test 4: Unverified purchase ──
    if profile.verified_purchase is False:
        score_components.append(0.45)
        flags.append("Unverified purchase — reviewer may not own the product")

    # ── Test 5: Rating mismatch (5★ review with "bad" language or vice versa) ──
    if star_rating == 5 and profile.five_star_ratio is not None and profile.five_star_ratio < 0.3:
        # Unusually, this person who normally is critical gave 5 stars — could be paid
        score_components.append(0.3)
        flags.append("Star rating inconsistent with reviewer's typical pattern")

    # ── Test 6: Generic name pattern ──
    if profile.reviewer_name:
        name = profile.reviewer_name.strip()
        generic_patterns = [
            r'^[A-Z]\.$',                    # "A."
            r'^Customer$',
            r'^Amazon Customer$',
            r'^\w+\s+\w+\d{2,4}$',          # "John Smith2024"
            r'^[A-Za-z]+[0-9]{3,}$',         # "User12345"
        ]
        for pat in generic_patterns:
            if re.match(pat, name, re.IGNORECASE):
                score_components.append(0.4)
                flags.append(f"Generic/anonymous reviewer name pattern: '{name}'")
                break

    final_score = min(1.0, sum(score_components) / max(1, len(score_components)) * 1.4) if score_components else 0.05
    confidence = min(1.0, 0.2 + len([s for s in score_components if s > 0.4]) * 0.25)

    return SignalResult(
        score=round(final_score, 3),
        confidence=round(confidence, 3),
        flags=flags if flags else ["Reviewer profile appears normal"],
        weight=0.25
    )


# ─────────────────────────────────────────────────────────────────────────────
# SIGNAL 3: Review Timing / Burst Detection
# ─────────────────────────────────────────────────────────────────────────────

def analyze_timing_burst(reviews: list[ReviewRequest]) -> dict[str, float]:
    """
    Detects coordinated fake review campaigns by analyzing timing patterns.
    Returns a dict of review_id -> burst_score.

    Detects:
    - Sudden review burst (many reviews in short window)
    - Reviews all posted same day / same week
    - Suspiciously regular posting intervals (bot behavior)
    """
    burst_scores: dict[str, float] = {}

    # Parse dates
    dated = []
    for r in reviews:
        if r.review_date:
            try:
                dt = datetime.fromisoformat(r.review_date.replace("Z", "+00:00"))
                dated.append((r.review_id, dt))
            except Exception:
                pass

    if len(dated) < 3:
        return {r.review_id: 0.05 for r in reviews}

    dated.sort(key=lambda x: x[1])
    dates_only = [d for _, d in dated]

    # ── Burst window analysis ──
    window_days = 7
    burst_threshold = max(3, len(dated) * 0.35)  # 35% of reviews in 7 days = burst

    for rid, dt in dated:
        window_start = dt - timedelta(days=window_days)
        window_end = dt + timedelta(days=window_days)
        reviews_in_window = sum(1 for d in dates_only if window_start <= d <= window_end)

        burst_ratio = reviews_in_window / len(dated)

        score = 0.0
        if reviews_in_window >= burst_threshold and burst_ratio > 0.4:
            score = min(1.0, burst_ratio * 1.5)
        elif burst_ratio > 0.25:
            score = burst_ratio * 0.8

        burst_scores[rid] = round(score, 3)

    # ── Same-day clustering ──
    day_counts: Counter = Counter()
    for _, dt in dated:
        day_counts[dt.date()] += 1

    max_day_count = max(day_counts.values())
    if max_day_count >= 5 or (max_day_count >= 3 and max_day_count / len(dated) > 0.4):
        # Boost scores for reviews on the most clustered day
        peak_day = max(day_counts, key=day_counts.get)
        for rid, dt in dated:
            if dt.date() == peak_day:
                burst_scores[rid] = min(1.0, burst_scores.get(rid, 0) + 0.4)

    # Fill in missing
    for r in reviews:
        if r.review_id not in burst_scores:
            burst_scores[r.review_id] = 0.05

    return burst_scores

def make_timing_signal(score: float, all_dated: int, total: int) -> SignalResult:
    flags = []
    if score > 0.6:
        flags.append(f"Part of a suspected review burst campaign")
    elif score > 0.3:
        flags.append(f"Posted during an unusually active review period")
    else:
        flags.append("Review timing appears organic")

    return SignalResult(
        score=round(score, 3),
        confidence=round(min(1.0, all_dated / max(total, 1) * 0.8), 3),
        flags=flags,
        weight=0.20
    )


# ─────────────────────────────────────────────────────────────────────────────
# SIGNAL 4: Cross-Product Phrase Fingerprinting
# ─────────────────────────────────────────────────────────────────────────────

def extract_ngrams(text: str, n: int = 5) -> set[str]:
    """Extract character n-grams from text for fingerprinting."""
    words = re.sub(r'[^\w\s]', '', text.lower()).split()
    if len(words) < n:
        return set()
    return {" ".join(words[i:i+n]) for i in range(len(words) - n + 1)}

def get_phrase_fingerprint(text: str) -> str:
    """Create a hash fingerprint of the most distinctive phrase in the review."""
    ngrams = extract_ngrams(text, n=6)
    if not ngrams:
        ngrams = extract_ngrams(text, n=4)
    if not ngrams:
        return hashlib.md5(text.lower()[:50].encode()).hexdigest()
    # Use the longest n-gram as the fingerprint
    best = max(ngrams, key=len)
    return hashlib.md5(best.encode()).hexdigest()[:16]

def analyze_phrase_fingerprint(review: ReviewRequest) -> SignalResult:
    """
    Checks if this review's language has been seen on other products.
    Uses n-gram hashing to detect template reuse without storing full text.
    """
    flags = []
    text = f"{review.review_title or ''} {review.review_text}".strip()
    fingerprint = get_phrase_fingerprint(text)

    # Register this review's phrases
    if review.product_id:
        known_products = phrase_registry[fingerprint]
        if review.product_id not in known_products:
            phrase_registry[fingerprint].append(review.product_id)

    # Check how many OTHER products share this fingerprint
    products_with_fingerprint = phrase_registry.get(fingerprint, [])
    cross_count = len(set(products_with_fingerprint)) - 1  # Exclude current product

    score = 0.0
    if cross_count >= 4:
        score = 0.95
        flags.append(f"Identical phrasing detected across {cross_count} other products — review farm template")
    elif cross_count >= 2:
        score = 0.7
        flags.append(f"Very similar phrasing seen on {cross_count} other products")
    elif cross_count == 1:
        score = 0.4
        flags.append("Similar phrasing pattern seen on 1 other product")
    else:
        # Check for known template n-grams regardless of cross-product data
        template_ngrams = extract_ngrams(text, n=5)
        template_hits = sum(1 for ng in template_ngrams if any(
            phrase in ng for phrase in [
                "highly recommend this product",
                "works exactly as described",
                "great value for money",
                "fast shipping and great",
                "would definitely recommend",
                "exactly what i was looking",
                "very happy with my purchase",
                "product is exactly as",
            ]
        ))
        if template_hits >= 2:
            score = 0.55
            flags.append(f"Contains {template_hits} known review-farm template phrases")
        else:
            flags.append("No cross-product phrase matches found")

    return SignalResult(
        score=round(score, 3),
        confidence=min(1.0, 0.3 + cross_count * 0.15),
        flags=flags,
        weight=0.20
    )


# ─────────────────────────────────────────────────────────────────────────────
# Score Aggregation
# ─────────────────────────────────────────────────────────────────────────────

def aggregate_signals(signals: dict[str, SignalResult]) -> tuple[float, str, str]:
    """
    Weighted average of all signal scores → final fake probability.
    Returns (probability, primary_reason, verdict_label)
    """
    total_weight = sum(s.weight for s in signals.values())
    weighted_sum = sum(s.score * s.weight * s.confidence for s in signals.values())

    if total_weight == 0:
        return 0.1, "Insufficient data", "AUTHENTIC"

    probability = min(1.0, weighted_sum / total_weight * 1.2)

    # Primary reason = highest-scoring signal's first flag
    top_signal = max(signals.values(), key=lambda s: s.score * s.confidence)
    primary_reason = top_signal.flags[0] if top_signal.flags else "Multiple suspicious signals"

    if probability >= 0.65:
        verdict = "FAKE"
    elif probability >= 0.40:
        verdict = "SUSPICIOUS"
    else:
        verdict = "AUTHENTIC"

    return round(probability, 3), primary_reason, verdict


# ─────────────────────────────────────────────────────────────────────────────
# API Endpoints
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/health")
def health():
    return {"status": "ok", "version": "2.0.0", "signals": 4}


@app.post("/analyze/batch", response_model=BatchResult)
def analyze_batch(req: BatchAnalysisRequest):
    """
    Main endpoint. Accepts all reviews from a product page together.
    This enables timing burst detection and cross-review analysis.
    """
    # Pre-compute timing burst scores for all reviews together
    burst_scores = analyze_timing_burst(req.reviews)
    dated_count = sum(1 for r in req.reviews if r.review_date)

    results: list[ReviewResult] = []
    true_ratings: list[float] = []

    for review in req.reviews:
        # Run all 4 signals
        ai_signal       = analyze_ai_writing(review.review_text, review.review_title or "")
        profile_signal  = analyze_reviewer_profile(review.reviewer, review.star_rating)
        timing_signal   = make_timing_signal(
            burst_scores.get(review.review_id, 0.05),
            dated_count,
            len(req.reviews)
        )
        fingerprint_signal = analyze_phrase_fingerprint(review)

        signals = {
            "ai_writing":          ai_signal,
            "reviewer_profile":    profile_signal,
            "timing_burst":        timing_signal,
            "phrase_fingerprint":  fingerprint_signal
        }

        fake_prob, primary_reason, verdict = aggregate_signals(signals)
        is_fake = verdict in ("FAKE", "SUSPICIOUS")

        # Only include in TrueScore if review passes as authentic
        true_score_contribution = None
        if not is_fake and review.star_rating:
            true_score_contribution = float(review.star_rating)
            true_ratings.append(true_score_contribution)

        results.append(ReviewResult(
            review_id=review.review_id,
            is_fake=is_fake,
            fake_probability=fake_prob,
            true_score_contribution=true_score_contribution,
            signals=signals,
            primary_reason=primary_reason,
            verdict_label=verdict
        ))

    # Calculate TrueScore
    true_score = round(sum(true_ratings) / len(true_ratings), 2) if true_ratings else None
    fake_count = sum(1 for r in results if r.is_fake)
    suspicious_count = sum(1 for r in results if r.verdict_label == "SUSPICIOUS")

    return BatchResult(
        product_id=req.product_id,
        original_rating=req.original_rating,
        true_score=true_score,
        reviews=results,
        summary={
            "total": len(results),
            "fake": fake_count,
            "suspicious": suspicious_count,
            "authentic": len(results) - fake_count,
            "fake_percentage": round(fake_count / len(results) * 100) if results else 0,
            "rating_inflation": round((req.original_rating or 0) - (true_score or 0), 2) if true_score and req.original_rating else None,
            "confidence": "high" if dated_count > len(results) * 0.5 else "medium"
        }
    )


@app.post("/analyze/single")
def analyze_single(req: ReviewRequest):
    """Single review endpoint for quick testing."""
    ai_signal = analyze_ai_writing(req.review_text, req.review_title or "")
    profile_signal = analyze_reviewer_profile(req.reviewer, req.star_rating)
    fingerprint_signal = analyze_phrase_fingerprint(req)
    timing_signal = SignalResult(score=0.05, confidence=0.1, flags=["Timing analysis requires batch"], weight=0.20)

    signals = {
        "ai_writing": ai_signal,
        "reviewer_profile": profile_signal,
        "timing_burst": timing_signal,
        "phrase_fingerprint": fingerprint_signal
    }

    fake_prob, primary_reason, verdict = aggregate_signals(signals)

    return {
        "review_id": req.review_id,
        "is_fake": verdict in ("FAKE", "SUSPICIOUS"),
        "fake_probability": fake_prob,
        "verdict_label": verdict,
        "primary_reason": primary_reason,
        "signals": signals
    }


# ─────────────────────────────────────────────────────────────────────────────
# Run
# ─────────────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn
    print("\n🔍 TrueScore API v2.0 starting...")
    print("📡 Listening on http://localhost:8000")
    print("📖 API docs at  http://localhost:8000/docs\n")
    uvicorn.run("server:app", host="0.0.0.0", port=8000, reload=True)
