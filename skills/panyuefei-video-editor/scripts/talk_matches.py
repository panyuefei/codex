"""Assign verified project materials and versioned effects to spoken beats."""
import json
import unicodedata
from urllib.parse import urlsplit

import materials


def norm(text):
    return " ".join(unicodedata.normalize("NFKC", str(text)).casefold().split())


def fact_map(facts):
    if not isinstance(facts, dict) or any(not isinstance(k, str) or not k.strip()
                                          or not isinstance(v, str) or not v.strip()
                                          for k, v in facts.items()):
        raise ValueError("facts 用具名的文字键值记录已核实的主体、事件、动作或数据口径")
    return {norm(k): norm(v) for k, v in facts.items()}


def tags(row, field="tags"):
    values = row.get(field, [])
    if not isinstance(values, list) or any(not isinstance(v, str) or not v.strip() for v in values):
        raise ValueError(field + " 应为非空文字组成的列表")
    return {norm(v) for v in values}


def checked_ids(rows, key):
    if not isinstance(rows, list):
        raise ValueError(key + " 应为列表")
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"].strip():
            raise ValueError(key + " 每条需要稳定 id")
        if row["id"] in seen:
            raise ValueError(key + " 的 id 重复：" + row["id"])
        seen.add(row["id"])


def material_rows(assets):
    needs = {}
    if isinstance(assets, dict) and isinstance(assets.get("candidates"), dict):
        needs = assets.get("needs", {})
        assets = assets["candidates"]
    rows = list(assets.values()) if isinstance(assets, dict) else assets
    checked_ids(rows, "assets")
    return [(a, fact_map(a.get("facts", {})), tags(a),
             a.get("role") or {"evidence": "primary", "illustration": "illustration"}.get(
                 needs.get(a.get("need_id"), {}).get("purpose"))) for a in rows]


def with_libraries(project, libraries):
    """Merge eligible personal catalog entries; the current project keeps its shot bindings."""
    merged = {}
    for row, _, _, role in material_rows(project):
        merged[row["id"]] = dict(row, role=role)
    for library in libraries:
        for row, _, _, role in material_rows(library):
            if row.get("reuse_scope") != "across_projects":
                continue
            key = "catalog/" + row["id"]
            candidate = dict(row, id=key, role=role, catalog_entry=True)
            candidate.pop("need_id", None)
            if key in merged and candidate != merged[key]:
                raise ValueError(f"个人素材库里有两个不同条目使用 {key}，请用稳定的唯一编号")
            merged[key] = candidate
    return list(merged.values())


def report_page(candidate):
    from editor import cited_page_ready

    page = candidate.get("source_page")
    if not cited_page_ready(page) or not str(page.get("locator") or "").strip():
        return None
    return page


def assessed(beat, row, claimed, target, shared, role, use, cache, probe):
    basic = str(row.get("depicts") or "").strip()
    issues = []
    if beat["purpose"] == "evidence":
        if not target:
            issues.append("需列出本句要证明的主体、动作或引文")
        if role != "primary":
            issues.append("本项需要可证明原话的直接证据")
    if set(target) - claimed.keys():
        issues.append("待核 " + "、".join(k for k in target if k not in claimed))
    conflicts = [k for k in target.keys() & claimed.keys() if target[k] != claimed[k]]
    if conflicts:
        issues.append("不符 " + "、".join(sorted(conflicts)))
    missing_style = tags(beat, "style_tags") - tags(row, "style_tags")
    if missing_style:
        issues.append("未满足本期背景风格 " + "、".join(sorted(missing_style)))
    if not basic:
        issues.append("缺对原片中可见动作的记录")
    if not str(row.get("source") or "").strip():
        issues.append("来源未记录")
    if row.get("origin") not in ("original", "third_party", "generated", "reconstruction"):
        issues.append("来源类别未核")
    if row.get("origin") == "third_party":
        link = urlsplit(row.get("page_url") or "")
        if link.scheme not in ("http", "https") or not link.hostname or link.username is not None:
            issues.append("待核对原始发布页")
    if beat.get("quote") or beat.get("source_page_required"):
        page = report_page(row)
        if not page or (beat.get("quote") and norm(beat["quote"]) != norm(page["quote"])):
            issues.append("缺对应原页定位或逐字引文")
    snap = row.get("snapshot") or {}
    if not isinstance(snap, dict) or (snap and (not snap.get("sha256") or not snap.get("media"))):
        issues.append("素材登记缺可复核的源指纹或媒体类型")
        snap = {}
    kind = beat.get("media") or snap.get("media") or row.get("media") or "video"
    if kind not in ("video", "image"):
        issues.append("该文件未提供可剪画面")
    rights = row.get("rights") or {}
    if (not isinstance(rights, dict) or not all(isinstance(rights.get(k), str) and rights[k].strip()
                                                for k in ("status", "basis"))
            or not isinstance(rights.get("uses"), list)):
        issues.append("缺用途依据")
    if not issues:
        need = dict(purpose=beat["purpose"], media=kind, use=use, duration_s=beat.get("duration_s", 0))
        if kind == "video":
            a, b = row.get("in_s"), row.get("out_s")
            if (not materials.positive(a, zero=True) or not materials.positive(b)
                    or b <= a or (snap and (not materials.positive(snap.get("duration_s"))
                                            or b > snap["duration_s"] + 1e-6))):
                issues.append("缺有效源入出点或选段超出视频")
        if not issues:
            issues.extend(materials.status(need, row, probe, cache)["issues"])
    return {"asset_id": row["id"], "issues": issues, "ready": not issues,
            "matching_tags": sorted(shared), "origin": row.get("origin"), "role": role}


def footprint(row):
    return row["snapshot"]["sha256"]


def overlap(used, row):
    previous = used.get(footprint(row), [])
    if row["snapshot"]["media"] == "image":
        detail = row.get("distinct_content_evidence")
        crop = row.get("crop")
        return any(not crop or not detail or crop == prior.get("crop")
                   or detail == prior.get("distinct_content_evidence") for prior in previous)
    return any(row["in_s"] < prior["out_s"] and prior["in_s"] < row["out_s"] for prior in previous)


def visual_selection(row):
    info = {k: row[k] for k in ("id", "source", "origin", "local_path", "in_s", "out_s", "rights",
                                 "page_url", "credit", "verified", "layout_check", "depicts", "clipto_ref",
                                 "clipto_url", "crop", "distinct_content_evidence") if k in row}
    info.update(asset_id=row["id"], sha256=footprint(row), media=row["snapshot"]["media"])
    if info["media"] == "image":
        info["movement"] = row.get("movement") or "从完整画面推近本句所指区域，再停住供观众看清。"
    if report_page(row):
        info["source_page"] = row["source_page"]
    info["decision"] = "assigned_direct" if row["origin"] not in ("generated", "reconstruction") else "assigned_illustration"
    return info


def motion_for(beat, visual, previous, following):
    from editor import motion_matches

    motion = beat.get("motion") or {}
    if not isinstance(motion, dict):
        raise ValueError("motion 应沿用动效分段字段")
    scene = dict(motion, id=beat["id"], spoken=beat["spoken"], purpose=beat["purpose"])
    if beat.get("context_before"):
        scene.setdefault("context_before",beat["context_before"])
    page = visual.get("source_page")
    scene.pop("source_page", None)
    if page:
        scene["source_page"] = page
        if not scene.get("tags"):
            scene["tags"] = ["原文引证"]
    needs_proof = beat["purpose"] == "evidence"
    if needs_proof and not page:
        scene["requires_original_footage"] = True
    out = {"previous_beat": previous, "next_beat": following, "suggestions": [],
           "preview": None, "decision": "none"}
    if needs_proof and not visual.get("asset_id"):
        out["reason"] = "待补直接证据后再定画面"
        return out
    try:
        found = motion_matches({"motion_scenes": [scene]})
    except ValueError as exc:
        if "选用的版本" not in str(exc):
            raise
        out["reason"] = str(exc)
        return out
    if not needs_proof and found.get("input_checks"):
        out["input_checks"] = found["input_checks"]
    if not needs_proof and found["reference_examples"]:
        out["reference_examples"] = found["reference_examples"]
    cards = {(c["id"], c["version"]): c for c in found["cards"] if c["current"]}
    for hit in found["matches"]:
        card = cards.get((hit["template"], hit["version"]))
        if card is None:
            continue
        if needs_proof and page and not card["match"].get("requires_source_page"):
            continue
        out["suggestions"].append({"template": card["id"] + "@" + card["version"], "name": card["name"],
                                    "selected": hit["selected"], "review": card["review"],
                                    "reference": card["reference"]})
    if out["suggestions"]:
        out["decision"] = "selected" if any(h["selected"] for h in out["suggestions"]) else "suggest"
        if out["decision"] == "selected":
            out["director_scene"] = scene
    elif not needs_proof and any(x.get("accepted_example") for x in out.get("reference_examples",[])):
        out.update(decision="reference_preview", reason="先看作者已确认的指定版本。换题重新试样，不把原样片直接剪入。")
        out["preview_scene"] = dict(scene, context_before=scene.get("context_before", ""))
    elif not needs_proof and motion.get("custom_brief"):
        out.update(decision="custom_preview", reason=motion["custom_brief"])
    if out["decision"] != "none":
        out["preview"] = {"include_neighbors": True, "spoken": beat["spoken"],
                          "check": "用本期原声、实际字幕和画幅连放前后两刀，核起落、停留与音乐让位。"}
    return out


def search_spec(beat, target):
    shot = str(beat.get("shot") or beat["spoken"]).strip()
    terms = dict(target)
    signature = json.dumps([beat["purpose"], terms, norm(shot), sorted(tags(beat)), sorted(tags(beat, "style_tags")),
                            norm(beat.get("quote", "")), beat.get("visual_use"), beat.get("media"), beat.get("source_page_required", False)],
                           ensure_ascii=False, sort_keys=True)
    where = ["本次实拍及 Clipto/NAS 已索引片段"]
    if beat.get("quote") or beat.get("source_page_required"):
        where.append("报告或公告发布方原件，定位页、图表与原句")
    elif beat["purpose"] == "evidence":
        where.append("原始发布者、产品官方资料或获准实机片段")
    else:
        where.append("已获准背景素材或明确标识的 AI 示意")
    return signature, {"beats": [], "shot": shot, "facts": beat.get("facts", {}),
                       "purpose": beat["purpose"], "quote": beat.get("quote"), "where": where,
                       "query": " ".join([shot, *beat.get("facts", {}).values(), *sorted(tags(beat)), *sorted(tags(beat, "style_tags"))])}


def match_board(beats, assets, *, audio_only=False, use="内部审片", probe=None):
    """Build a per-beat shortlist from registered materials. No network access or ledger writes."""
    checked_ids(beats, "beats")
    if type(audio_only) is not bool or not isinstance(use, str) or not use.strip():
        raise ValueError("audio_only 需要布尔值，use 指明本次用途")
    rows = material_rows(assets)
    result, queue, used, cache = [], {}, {}, {}
    catalog_ids = set()
    totals = {"beats": len(beats), "candidate_links": 0, "reused_candidates": 0, "assigned_assets": 0,
              "evidence_gaps": 0, "motion_suggested_beats": 0, "motion_selected_beats": 0,
              "custom_preview_beats": 0, "unique_search_tasks": 0}
    for i, beat in enumerate(beats):
        if not isinstance(beat.get("spoken"), str) or not beat["spoken"].strip() or beat.get("purpose") not in ("evidence", "illustration", "host"):
            raise ValueError("每句需含实录 spoken 与 purpose (evidence、illustration 或 host)")
        if "duration_s" in beat and not materials.positive(beat["duration_s"]):
            raise ValueError("duration_s 需要正秒数")
        if "start_s" in beat or "end_s" in beat:
            if not materials.positive(beat.get("start_s"), True) or not materials.positive(beat.get("end_s")) or beat["end_s"] <= beat["start_s"]:
                raise ValueError("口播时码需为真实有效的起止秒数")
            if audio_only:
                # Each audio-only beat is one visual slot. Split the beat to use multiple sources.
                beat = dict(beat, duration_s=max(beat.get("duration_s", 0), beat["end_s"] - beat["start_s"]))
        target, keywords = fact_map(beat.get("facts", {})), tags(beat)
        candidates = []
        for a, facts, terms, role in rows:
            bound = a.get("need_id") == beat["id"]
            shared = keywords & terms
            matching = sum(value == facts.get(k) for k, value in target.items())
            if beat["purpose"] == "host" or not (bound or shared or matching):
                continue
            item = assessed(beat, a, facts, target, shared, role, beat.get("visual_use", use), cache, probe)
            if item["ready"] and overlap(used, a):
                item.update(ready=False, issues=["该源画面与前段已选画面重叠，请选择另一源窗口"])
            candidates.append((item, a, bound))
        candidates.sort(key=lambda c: (not c[0]["ready"], not c[2], -len(c[0]["matching_tags"]),
                                       bool(c[1].get("catalog_entry")), c[1]["id"]))
        preferred = beat.get("asset_id")
        selected = next((c for c in candidates if c[0]["ready"]
                         and (not preferred or c[1]["id"] == preferred)), None)
        if selected:
            item, a, bound = selected
            visual = visual_selection(a)
            visual["role"] = item["role"]
            if beat["purpose"] == "illustration":
                visual["decision"] = "assigned_illustration"
        else:
            visual = {"decision": "placeholder" if audio_only else "host", "asset_id": None,
                      "reason": "纯音频，先按本句原话做动态文字占位" if audio_only else "暂时保留本句本人出镜"}
            if audio_only:
                visual["text"] = beat["spoken"]
        motion_beat = beat
        if i and beats[i-1]["purpose"] != "evidence" and beat["purpose"] != "evidence":
            motion_beat = dict(beat, context_before=beats[i-1]["spoken"])
        motion = motion_for(motion_beat, visual, beats[i-1]["id"] if i else None,
                            beats[i+1]["id"] if i+1 < len(beats) else None)
        if (beat.get("visual_mode") == "motion_only" and beat["purpose"] == "illustration"
                and motion["decision"] == "selected"):
            visual = {"decision": "planned_motion", "asset_id": None, "render_required": True,
                      "template": next(h["template"] for h in motion["suggestions"] if h["selected"])}
        elif selected:
            used.setdefault(footprint(selected[1]), []).append(selected[1])
            totals["assigned_assets"] += 1
        elif beat["purpose"] != "host" or audio_only:
            key, spec = search_spec(beat, target)
            queue.setdefault(key, spec)["beats"].append(beat["id"])
            visual["needs_asset"] = True
            if beat["purpose"] == "evidence":
                totals["evidence_gaps"] += 1
        if motion["suggestions"]:
            totals["motion_suggested_beats"] += 1
            totals["motion_selected_beats"] += motion["decision"] == "selected"
        totals["custom_preview_beats"] += motion["decision"] == "custom_preview"
        ids = {c[1]["id"] for c in candidates}
        totals["reused_candidates"] += len(catalog_ids & ids)
        catalog_ids.update(ids)
        totals["candidate_links"] += len(ids)
        result.append({"id": beat["id"], "spoken": beat["spoken"], "start_s": beat.get("start_s"),
                       "end_s": beat.get("end_s"), "visual": visual, "motion": motion,
                       "candidates": [c[0] for c in candidates]})
    totals["unique_search_tasks"] = len(queue)
    return {"beats": result, "metrics": totals, "search_queue": list(queue.values()),
            "motion_library": "references/motion-library.json"}
