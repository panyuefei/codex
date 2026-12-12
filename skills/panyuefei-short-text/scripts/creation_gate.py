#!/usr/bin/env python3
"""Validate a recorded editorial review and research coverage; never score prose.

Only Python's standard library is used. Evidence membership and hashes are
mechanical checks; recorded readings and judgments are not independently proven.
"""

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path


RUBRIC = {
    "originality": (20, 16),
    "voice": (20, 16),
    "information": (15, 12),
    "emotion": (15, 12),
    "anti_ai": (10, 8),
    "reference": (10, 7),
    "form": (10, 7),
}
CHANNELS = ("web", "bilibili", "xiaohongshu")
REAL_READS = {"full_text", "transcript", "viewed_segment", "image_viewed"}
SOCIAL_PLATFORMS = {"bilibili", "xiaohongshu", "other_social"}
EXIT_CODES = {"ready": 0, "rewrite": 2, "limited": 3, "invalid": 4}


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def finite_number(value):
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def reject_constant(value):
    raise ValueError("JSON contains a non-finite numeric constant")


def parse_finite_float(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("JSON numeric exponent is out of range")
    return number


def load_json(path, label, errors):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"), parse_constant=reject_constant, parse_float=parse_finite_float)
    except (OSError, UnicodeError, ValueError, RecursionError):
        errors.append(f"{label}: unreadable UTF-8 JSON or invalid JSON syntax/numbers")
        return None


def read_draft(path, errors):
    try:
        raw = Path(path).read_bytes()
        text = raw.decode("utf-8")
    except (OSError, UnicodeError):
        errors.append("draft: unreadable UTF-8 file")
        return "", ""
    if not text.strip():
        errors.append("draft: must not be empty")
    return text, hashlib.sha256(raw).hexdigest()


def validate_review(review, draft, digest):
    errors = []
    result = {
        "valid_record": False,
        "quality_pass": False,
        "total": None,
        "threshold": 85,
        "reviewer": None,
        "dimensions": {},
        "hard_failures": [],
        "rewrite_reasons": [],
    }
    if not isinstance(review, dict):
        return result, ["review: root must be an object"]
    if type(review.get("version")) is not int or review["version"] != 1:
        errors.append("review.version: must be integer 1")
    if review.get("form") not in ("video", "short_text"):
        errors.append("review.form: must be video or short_text")
    result["form"] = review.get("form")
    if not digest or review.get("draft_sha256") != digest:
        errors.append("review.draft_sha256: missing or stale; review the current draft again")
    reviewer = review.get("reviewer")
    if (
        not isinstance(reviewer, dict)
        or reviewer.get("mode") not in ("independent", "self")
        or not nonempty(reviewer.get("id"))
    ):
        errors.append("review.reviewer: needs mode independent|self and a nonempty id")
    else:
        result["reviewer"] = {"mode": reviewer["mode"], "id": reviewer["id"]}
    scores = review.get("scores")
    if not isinstance(scores, dict) or set(scores) != set(RUBRIC):
        errors.append("review.scores: must contain exactly the seven rubric keys")
        scores = scores if isinstance(scores, dict) else {}
    total = 0
    numeric_complete = True
    for dimension, (maximum, minimum) in RUBRIC.items():
        item = scores.get(dimension)
        prefix = f"review.scores.{dimension}"
        if not isinstance(item, dict):
            errors.append(f"{prefix}: must be an object")
            numeric_complete = False
            continue
        score = item.get("score")
        score_valid = finite_number(score) and 0 <= score <= maximum
        if not score_valid:
            errors.append(f"{prefix}.score: must be a finite number from 0 to {maximum}; booleans are invalid")
            numeric_complete = False
        else:
            total += score
        evidence = item.get("evidence")
        evidence_valid = isinstance(evidence, list) and bool(evidence)
        if not evidence_valid:
            errors.append(f"{prefix}.evidence: needs at least one actual draft excerpt")
        else:
            for index, quote in enumerate(evidence):
                if not nonempty(quote) or quote not in draft:
                    errors.append(f"{prefix}.evidence[{index}]: must be a nonempty verbatim excerpt of this draft")
                    evidence_valid = False
        if not nonempty(item.get("rationale")):
            errors.append(f"{prefix}.rationale: must be nonempty")
        if "repair" in item and not isinstance(item["repair"], str):
            errors.append(f"{prefix}.repair: must be a string when present")
        if score_valid and score < minimum and not nonempty(item.get("repair")):
            errors.append(f"{prefix}.repair: a below-minimum dimension requires a concrete nonempty repair plan")
        result["dimensions"][dimension] = {
            "score": score if score_valid else None,
            "maximum": maximum,
            "minimum": minimum,
            "passes_minimum": score_valid and score >= minimum,
            "evidence": evidence if evidence_valid else [],
            "rationale": item.get("rationale") if isinstance(item.get("rationale"), str) else "",
            "repair": item.get("repair") if isinstance(item.get("repair"), str) else "",
        }
        if score_valid and score < minimum:
            result["rewrite_reasons"].append(f"{dimension}: {score} < required {minimum}/{maximum}")
    failures = review.get("hard_failures")
    if not isinstance(failures, list):
        errors.append("review.hard_failures: must be an array, including when empty")
    else:
        for index, failure in enumerate(failures):
            if not isinstance(failure, dict) or not nonempty(failure.get("reason")) or not nonempty(failure.get("repair")):
                errors.append(f"review.hard_failures[{index}]: needs nonempty reason and repair")
            else:
                result["hard_failures"].append({"reason": failure["reason"], "repair": failure["repair"]})
        if failures:
            result["rewrite_reasons"].append("hard_failures: editorial failures remain unresolved")
    if numeric_complete:
        result["total"] = round(total, 6)
        if total < 85:
            result["rewrite_reasons"].append(f"total: {result['total']} < required 85/100")
    result["valid_record"] = not errors
    result["quality_pass"] = not errors and not result["rewrite_reasons"]
    return result, errors


def validate_hotness(source, prefix, errors):
    hotness = source.get("hotness")
    if hotness not in ("expression_reference", "high_interaction", "relative_breakout"):
        errors.append(f"{prefix}.hotness: unsupported label")
    metrics = source.get("metrics")
    numeric_metrics = {}
    if metrics is not None:
        if not isinstance(metrics, dict):
            errors.append(f"{prefix}.metrics: must be an object of numeric observations")
        else:
            for key, value in metrics.items():
                if key == "observed_at":
                    if not nonempty(value):
                        errors.append(f"{prefix}.metrics.observed_at: must be nonempty")
                elif not nonempty(key) or not finite_number(value) or value < 0:
                    errors.append(f"{prefix}.metrics: observations must be finite nonnegative numbers")
                else:
                    numeric_metrics[key] = value
    observed_at = source.get("observed_at")
    if observed_at is None and isinstance(metrics, dict):
        observed_at = metrics.get("observed_at")
    if hotness in ("high_interaction", "relative_breakout"):
        if not numeric_metrics:
            errors.append(f"{prefix}: {hotness} needs numeric metrics")
        if not nonempty(observed_at):
            errors.append(f"{prefix}: {hotness} needs observed_at")
    if hotness == "relative_breakout" and not nonempty(source.get("comparison_basis")):
        errors.append(f"{prefix}: relative_breakout needs comparison_basis")


def validate_research(research):
    errors = []
    gaps = []
    result = {
        "valid_record": False,
        "coverage_pass": False,
        "scope": None,
        "scope_note": "",
        "channels": {},
        "sources": [],
        "actual_read_source_ids": [],
        "social_visual_source_ids": [],
        "gaps": gaps,
    }
    if not isinstance(research, dict):
        return result, ["research: root must be an object"]
    scope = research.get("scope")
    result["scope"] = scope
    if scope not in ("full", "user_limited"):
        errors.append("research.scope: must be full or user_limited")
    if scope == "user_limited" and not nonempty(research.get("user_limit_reason")):
        errors.append("research.user_limit_reason: authorized limited scope needs an explicit reason")
    result["scope_note"] = (
        "Only the user-authorized limited scope is assessed; this is not full research coverage."
        if scope == "user_limited" else "Full workflow coverage is assessed."
    )
    if scope == "user_limited":
        result["user_limit_reason"] = research.get("user_limit_reason", "")
    requirements = research.get("requirements")
    if not isinstance(requirements, dict) or type(requirements.get("video_understanding")) is not bool:
        errors.append("research.requirements.video_understanding: must be a boolean")
        video_required = False
    else:
        video_required = requirements["video_understanding"]
    result["video_understanding_required"] = video_required
    channels = research.get("channels")
    if not isinstance(channels, dict) or not set(CHANNELS).issubset(channels):
        errors.append("research.channels: web, bilibili and xiaohongshu records are required")
        channels = channels if isinstance(channels, dict) else {}
    requested = set()
    for name in CHANNELS:
        item = channels.get(name)
        prefix = f"research.channels.{name}"
        if not isinstance(item, dict):
            errors.append(f"{prefix}: must be an object")
            continue
        status = item.get("status")
        if status not in ("read", "attempted", "blocked", "not_requested"):
            errors.append(f"{prefix}.status: unsupported status")
        if status == "not_requested" and scope != "user_limited":
            errors.append(f"{prefix}: not_requested is allowed only for user_limited scope")
        if status != "not_requested":
            requested.add(name)
        attempts = item.get("attempts")
        valid_attempts = []
        if not isinstance(attempts, list):
            errors.append(f"{prefix}.attempts: must be an array")
        else:
            for index, attempt in enumerate(attempts):
                if not isinstance(attempt, dict) or not all(nonempty(attempt.get(key)) for key in ("query", "method", "result")):
                    errors.append(f"{prefix}.attempts[{index}]: needs nonempty query, method and result")
                else:
                    valid_attempts.append({key: attempt[key] for key in ("query", "method", "result")})
        result["channels"][name] = {"status": status, "attempts": valid_attempts}
        if status != "not_requested" and not valid_attempts:
            gaps.append(f"{name}: no recorded search/read attempt")
        if status == "blocked":
            gaps.append(f"{name}: requested channel remains blocked")
    sources = research.get("sources")
    if not isinstance(sources, list):
        errors.append("research.sources: must be an array")
        sources = []
    ids = set()
    real_sources = []
    for index, source in enumerate(sources):
        prefix = f"research.sources[{index}]"
        if not isinstance(source, dict):
            errors.append(f"{prefix}: must be an object")
            continue
        error_count = len(errors)
        for key in ("id", "url", "title"):
            if not nonempty(source.get(key)):
                errors.append(f"{prefix}.{key}: must be nonempty")
        source_id = source.get("id")
        if nonempty(source_id):
            if source_id in ids:
                errors.append(f"{prefix}.id: duplicate source id")
            ids.add(source_id)
        platform = source.get("platform")
        if not isinstance(platform, str) or platform not in {"web"} | SOCIAL_PLATFORMS:
            errors.append(f"{prefix}.platform: unsupported platform")
        level = source.get("read_level")
        is_real_read = isinstance(level, str) and level in REAL_READS
        if not isinstance(level, str) or level not in REAL_READS | {"metadata"}:
            errors.append(f"{prefix}.read_level: unsupported reading level")
        for key in ("locator", "observation", "application"):
            if not isinstance(source.get(key), str):
                errors.append(f"{prefix}.{key}: must be a string")
            elif is_real_read and not nonempty(source[key]):
                errors.append(f"{prefix}.{key}: actual reading needs a specific nonempty record")
        validate_hotness(source, prefix, errors)
        # Keep useful audit detail; never copy source content or the entire draft.
        result["sources"].append({key: source[key] for key in (
            "id", "url", "title", "platform", "read_level", "locator", "observation",
            "application", "hotness", "metrics", "observed_at", "comparison_basis"
        ) if key in source})
        if is_real_read and len(errors) == error_count:
            real_sources.append(source)
    result["actual_read_source_ids"] = [source["id"] for source in real_sources]
    social_visuals = [source for source in real_sources if source["platform"] in SOCIAL_PLATFORMS and source["read_level"] == "viewed_segment"]
    result["social_visual_source_ids"] = [source["id"] for source in social_visuals]
    for name in CHANNELS:
        item = channels.get(name)
        if isinstance(item, dict) and item.get("status") == "read":
            if not any(source["platform"] == name for source in real_sources):
                errors.append(f"research.channels.{name}: read status has no valid same-platform actual-reading source")
    if "web" in requested and not any(source["platform"] == "web" for source in real_sources):
        gaps.append("web: no actual source reading recorded")
    social_requested = bool(requested & {"bilibili", "xiaohongshu"})
    if social_requested and not any(source["platform"] in SOCIAL_PLATFORMS for source in real_sources):
        gaps.append("social: no full text, transcript, viewed segment or viewed image recorded")
    if video_required and not social_visuals:
        gaps.append("video: no social viewed_segment with locator, observation and application; transcripts/images/metadata do not provide video-visual coverage")
    result["valid_record"] = not errors
    result["coverage_pass"] = not errors and not gaps
    result["video_claim_boundary"] = (
        "A viewed_segment supports only the recorded segment; it does not certify full-video viewing."
    )
    return result, errors


def check_records(draft_path, review_path, research_path):
    errors = []
    draft, digest = read_draft(draft_path, errors)
    review = load_json(review_path, "review", errors)
    research = load_json(research_path, "research", errors)
    quality, review_errors = validate_review(review, draft, digest)
    coverage, research_errors = validate_research(research)
    errors.extend(review_errors)
    errors.extend(research_errors)
    if errors:
        status = "invalid"
    elif not quality["quality_pass"]:
        status = "rewrite"
    elif not coverage["coverage_pass"]:
        status = "limited"
    else:
        status = "ready"
    return {
        "version": 1,
        "status": status,
        "exit_code": EXIT_CODES[status],
        "draft_sha256": digest,
        "quality_pass": quality["quality_pass"],
        "research_complete": coverage["coverage_pass"],
        "quality": quality,
        "coverage": coverage,
        "errors": errors,
        "limits": [
            "This script validates recorded scores, exact evidence membership, version hash and coverage fields; it does not score semantic quality.",
            "It does not browse, independently verify tool execution or certify that a reading actually happened.",
            "Editorial scores and engagement labels are not predictions of viral reach or audience response.",
            "Quality scores cannot compensate for missing research coverage; ready does not mean user acceptance or permission to publish.",
        ],
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    hash_command = commands.add_parser("hash", help="SHA-256 of the exact UTF-8 draft file bytes")
    hash_command.add_argument("--draft", required=True)
    check_command = commands.add_parser("check", help="Validate recorded editorial review and research coverage")
    for name in ("draft", "review", "research", "out"):
        check_command.add_argument(f"--{name}", required=True)
    args = parser.parse_args(argv)
    if args.command == "hash":
        errors = []
        _, digest = read_draft(args.draft, errors)
        if errors:
            print("Invalid draft: use a nonempty UTF-8 file.", file=sys.stderr)
            return EXIT_CODES["invalid"]
        print(digest)
        return 0
    result = check_records(args.draft, args.review, args.research)
    try:
        output = Path(args.out)
        input_paths = {Path(item).resolve() for item in (args.draft, args.review, args.research)}
        if output.resolve() in input_paths:
            print("Invalid output: --out must not overwrite a draft or input record.", file=sys.stderr)
            return EXIT_CODES["invalid"]
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    except (OSError, ValueError, TypeError, RecursionError):
        print("Unable to write validation report; check the output path and records.", file=sys.stderr)
        return EXIT_CODES["invalid"]
    print(json.dumps({"status": result["status"], "quality_pass": result["quality_pass"], "research_complete": result["research_complete"]}, ensure_ascii=False))
    if result["status"] == "invalid":
        print("Invalid records; see the validation report for field-level errors.", file=sys.stderr)
    return result["exit_code"]


if __name__ == "__main__":
    sys.exit(main())
