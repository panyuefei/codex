#!/usr/bin/env python3
"""Bind the current editing turn, director's recipe, approved settings and local timeline."""
import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import sqlite3

sys.dont_write_bytecode = True
from memory import plan_transaction
import film_learning
import motion_preferences as preferences

ROOT = Path(__file__).resolve().parents[1]
REF = ROOT / "references"
RENDER_KEYS = {"width", "height", "fps", "burn_captions", "caption_style"}
DIRECTOR_KEYS = {"opening", "cutting", "evidence", "sound", "captions", "ending"}


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def encode(value):
    return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n"


def output_new(path, value):
    path = Path(path)
    # A new revision never clobbers a previously referenced plan.
    data = encode(value)
    with path.open("x", encoding="utf-8") as target:
        target.write(data)


def ledger(db, *args, item=None):
    cmd = [sys.executable, str(ROOT / "scripts/memory.py")]
    if db:
        cmd.extend(["--db", db])
    p = subprocess.run(cmd + list(args), input=encode(item) if item else None, capture_output=True, text=True)
    if p.returncode:
        raise ValueError(p.stderr.strip())
    return json.loads(p.stdout)


def merge(base, overrides):
    for k, v in overrides.items():
        if isinstance(v, dict) and isinstance(base.get(k), dict):
            merge(base[k], v)
        else:
            base[k] = copy.deepcopy(v)


def series_frame(w, h):
    f = read(REF / "published-style.json")["series_frame"]
    if w*16 != h*9:
        raise ValueError("潘谈原版动态框适用 9:16 竖屏，横版或其他比例请按本期指定的包装。")
    scale = w / f["canvas"][0]
    if scale != 1:
        x,y,a,b = f["viewport"]
        x0,y0,x1,y1 = (2*round(k*scale/2) for k in (x,y,x+a,y+b))
        f["viewport"] = [x0,y0,x1-x0,y1-y0]
        for k in ("subtitle_center", "subtitle_bar_xyxy"):
            f[k] = [round(v*scale) for v in f[k]]
        for k in ("size_px","margin_bottom_px"):
            f["caption_style"][k] = round(f["caption_style"][k]*scale)
        f["canvas"] = [w,h]
    return f


def source_frame_file(f):
    # Resolve only the exact author-supplied movie. Never manufacture a fallback.
    candidates = [ROOT.parent / f["source_workspace_relative"]]
    if os.getenv("PANTAN_FRAME_FILE"):
        candidates.insert(0, Path(os.environ["PANTAN_FRAME_FILE"]).expanduser())
    for path in candidates:
        if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == f["sha256"]:
            return str(path.resolve())
    raise ValueError("请重新链接模板中心的潘视频框.mp4原件，或设置 PANTAN_FRAME_FILE。不能用静帧或相似文件代替。")


def apply_series_frame(settings, family, brief, overrides, base, template, memory):
    active = any(r["event_id"] == "栏目20261210/本人动态底框直用" for r in memory["rules"])
    render = settings["render"]
    selection = settings["packaging"]
    specified = "packaging" in overrides or template is not None
    series = str(brief.get("series") or brief.get("栏目") or "").strip()
    is_series = series in ("潘谈", "潘谈署名", "潘谈口播", "潘视频框", "潘越飞", "潘谈竖版")
    same = is_series or (not series and family == "studio")
    supported = render.get("width",0)*16 == render.get("height",0)*9
    excluded = brief.get("already_framed") or brief.get("full_screen") or not same or not supported
    inherited = (base or {}).get("series_frame_auto", False)
    if not specified and inherited and (excluded or not active):
        settings["packaging"] = "none"
        if not overrides.get("render",{}).get("caption_style"):
            render.pop("caption_style",None)
        return False
    if specified or excluded or not active:
        return False
    if selection not in ("none","author-frame-202612","pan-video-frame"):
        return False
    if base and selection=="none" and base.get("series_frame_opt_out"):
        return False
    if selection=="author-frame-202612" or (inherited and (render["width"],render["height"]) !=
                          (base.get("published_style",{}).get("reference_frame",{}).get("canvas") or [0,0])):
        render["caption_style"] = dict(overrides.get("render",{}).get("caption_style",{}))
    settings["packaging"] = "pan-video-frame"
    return True


def validate_settings(settings, looks):
    allowed = {"packaging", "render", "directions", "frame_design"}
    if not isinstance(settings, dict) or set(settings) - allowed:
        raise ValueError("settings accepts packaging, render, directions and frame_design")
    pack = settings["packaging"]
    if pack not in ("pan-video-frame", "none", "green-grid", "silver-board", "author-frame-202612"):
        raise ValueError("unknown packaging")
    render = settings["render"]
    if not isinstance(render, dict) or render.keys() - RENDER_KEYS:
        raise ValueError("unsupported render setting")
    for key in ["width", "height"]:
        val = render[key]
        if type(val) is not int or not 64 <= val <= 7680 or val % 2:
            raise ValueError(f"{key} must be even, 64–7680")
    if type(render["fps"]) is not int or not 10 <= render["fps"] <= 120 or type(render["burn_captions"]) is not bool:
        raise ValueError("invalid fps or burn_captions")
    if not isinstance(render.get("caption_style", {}), dict) or set(render.get("caption_style", {})) - {"font","size_px","margin_bottom_px","outline_px"}:
        raise ValueError("unsupported caption_style")
    if pack == "pan-video-frame":
        f = series_frame(render["width"],render["height"])
        for key,value in f["caption_style"].items():
            render.setdefault("caption_style",{}).setdefault(key,value)
    if pack == "author-frame-202612":
        reference = read(REF / "published-style.json")["reference_frame"]
        if [render["width"], render["height"]] != reference["canvas"]:
            raise ValueError("本人署名原框适用 1080×1920 竖屏，请按实际画幅选框")
        caption_style = render.setdefault("caption_style", {})
        for key, value in reference["caption_style"].items():
            caption_style.setdefault(key, value)
    if not isinstance(settings["directions"], dict) or set(settings["directions"]) - DIRECTOR_KEYS:
        raise ValueError("unknown director direction")
    for guidance in settings["directions"].values():
        if not isinstance(guidance, str) or not guidance.strip():
            raise ValueError("director direction must be text")
    design = settings["frame_design"]
    fields = set(looks["green-grid"]) | {"brand"}
    if not isinstance(design, dict) or set(design) - fields:
        raise ValueError("unknown frame_design field")
    for key, value in design.items():
        if key.endswith("_window"):
            if not isinstance(value, list) or len(value) != 4 or any(type(n) not in (float,int) or not 0 <= n <= 1 for n in value):
                raise ValueError("window requires four normalized numbers")
            x, y, w, h = value
            if w <= 0 or h <= 0 or x+w > 1.000001 or y+h > 1.000001:
                raise ValueError("window outside canvas")
        elif key == "brand":
            if not isinstance(value, str) or "\n" in value:
                raise ValueError("brand must be single-line text")
        elif not isinstance(value,str) or not re.fullmatch("#[0-9A-Fa-f]{6}",value):
            raise ValueError(f"invalid color for {key}")


def approved_settings(memory, recipe, key):
    scopes = ["global", recipe["family"], recipe["id"]]
    versions = sorted([t for t in memory["templates"] if t["key"] == (key or "default")],
                      key=lambda t: scopes.index(t["scope"]))
    if key and key not in ("author-frame-202612","pan-video-frame") and not versions:
        raise ValueError("no approved template with that key for this scope")
    settings = {"render":{"width":1080,"height":1920,"fps":25,"burn_captions":True},
                "packaging":"none","directions":{},"frame_design":{}}
    if key in ("author-frame-202612","pan-video-frame") and not versions:
        settings["packaging"] = key  # Explicit selection of a reference; approved versions stay empty.
    for template in versions:
        merge(settings, template["settings"])
    sources = [{k: t[k] for k in ("event_id", "scope", "key", "version")} for t in versions]
    return settings, sources


def motion_cards(args):
    cards = read(REF / "motion-library.json")["templates"]
    return [card for card in cards if card["current"]
            and (args.tag is None or preferences.exact(card, [args.tag]))]


def cited_page_ready(page):
    """Bind an attributed page to the exact passage the director saw on that page."""
    if not isinstance(page, dict) or not all(isinstance(page.get(k), str) and page[k].strip()
                                             for k in ("source", "asset", "page_text", "quote")):
        return False
    return " ".join(page["quote"].split()) in " ".join(page["page_text"].split())


def group_motion_notes(brief, fps, preference):
    """Plan staggered overlays without shifting footage, dialogue or a shared accent."""
    groups = []
    for scene in brief.get("motion_scenes", []):
        objects = scene.get("objects", [])
        if len(objects) < 2 and scene.get("group_motion") is not True:
            continue
        intent = scene.get("sync_intent")
        if scene.get("requires_original_footage"):
            mode = "protect_source"
        elif isinstance(intent, str) and intent.strip():
            mode = "intentional_sync"
        else:
            mode = "stagger"
        row = {"scene":scene["id"], "objects":objects, "mode":mode}
        if mode == "stagger":
            row["trial_offset_frames"] = [max(1,round(fps*2/30)), max(2,round(fps*5/30))]
            row["action"] = "先锁口播与碰撞接点，再按遮挡、受力和行程分别试排起动与落定。帧数是试放幅度，避免逐件等差延迟。"
        elif mode == "intentional_sync":
            row["reason"] = intent.strip()
        else:
            row["reason"] = "保留现场发生顺序和原始表演，新增装饰才可单独调时。"
        groups.append(row)
    return {"rule":preference["lesson"], "fps":fps, "scenes":groups,
            "review":"原速看主次，半速复查最拥挤的起动和落点。检查齐起齐停、排队、穿插与遮挡。仅判断新增群体动效。",
            "guide":"references/motion-direction.md"}


def motion_matches(brief):
    """Recommend by scene. Only a director's versioned choice marks a template as selected."""
    scenes = brief.get("motion_scenes", [])
    if not isinstance(scenes, list):
        raise ValueError("motion_scenes 应为分段列表")
    catalog = read(REF / "motion-library.json")["templates"]
    result = {"catalog": "references/motion-library.json", "matches": [], "cards": []}
    external = read(REF / "external-motion-examples.json")["sources"] if scenes else []
    result["reference_examples"] = []
    result["input_checks"] = []
    previous_line = ""
    ids = set()
    for scene in scenes:
        if not isinstance(scene, dict) or not isinstance(scene.get("id"), str) or not scene["id"].strip():
            raise ValueError("每个动效候选段需要非空 id")
        name = scene["id"].strip()
        if name in ids:
            raise ValueError(f"动效段 id 重复：{name}")
        ids.add(name)
        tags, objects = scene.get("tags", []), scene.get("objects", [])
        spoken = scene.get("spoken", "")
        if (not isinstance(tags, list) or not isinstance(objects, list) or
                any(not isinstance(s, str) or not s.strip() for s in tags + objects) or
                not isinstance(spoken, str) or type(scene.get("requires_original_footage", False)) is not bool):
            raise ValueError(f"{name} 的 tags、objects 应为文字列表，spoken 为原话，requires_original_footage 为布尔值")
        if scene.get("purpose") == "evidence" and not scene.get("source_page"):
            scene = dict(scene, requires_original_footage=True)
        chosen = scene.get("use_template")
        if chosen is not None and (not isinstance(chosen, str) or "@" not in chosen):
            raise ValueError(f"{name} 选用时需写明 use_template 的模板 id@版本")
        if not tags and scene.get("composite"):
            import host_motion
            tags = host_motion.infer(scene, catalog)
        # On-screen labels may be shorter than the spoken phrases that trigger them.
        words = [s.strip() for s in objects]
        anchors = scene.get("spoken_terms", words)
        if (not isinstance(anchors, list) or len(anchors) != len(words)
                or any(not isinstance(s, str) or not s.strip() for s in anchors)):
            raise ValueError(f"{name} 的 spoken_terms 应按对象顺序逐一提供对应的实录用词")
        remainder = spoken
        in_order = True
        if spoken:
            for anchor in anchors:
                _, found, remainder = remainder.partition(anchor.strip())
                if not found:
                    in_order = False
                    break
        # Confirmed samples are creative references, never permission to substitute their footage.
        prior = scene.get("context_before", "")
        if not isinstance(prior, str):
            raise ValueError("context_before 应为本段相邻的原话")
        suggestions = preferences.suggest(scene, catalog, tags)
        result["reference_examples"].extend(preferences.examples(scene, external, tags, prior if "context_before" in scene else previous_line))
        previous_line = spoken if not scene.get("requires_original_footage") and scene.get("purpose") != "evidence" else ""
        suggested_ids = {r["template"] for r in suggestions}
        hits = []
        for card in catalog:
            rule = card["match"]
            if rule.get("layer") == "background":
                continue  # A continuous bottom track is selected by the plan, never by a spoken word.
            versioned = f"{card['id']}@{card['version']}"
            # A source-backed rewind can also be requested by its spoken action.
            rewind_cue = rule.get("requires_time_rewind") and (
                isinstance(scene.get("time_rewind"), dict)
                or any(phrase in spoken for phrase in rule.get("spoken_triggers", []))
            )
            if not (chosen == versioned or preferences.exact(card, tags) or rewind_cue
                    or versioned in suggested_ids):
                continue
            opener = scene.get("object_opener")
            real_opener = rule.get("requires_object_opener") and isinstance(opener, dict) and opener.get("material") == "实拍"
            evidence = rule.get("evidence_block")
            supports_real_take = rule.get("requires_field_take") or real_opener or (
                evidence and evidence.get("supports_original_footage", True))
            if scene.get("requires_original_footage") and not supports_real_take:
                continue
            if evidence:
                take = scene.get(evidence["key"])
                if not isinstance(take, dict) or not all(isinstance(take.get(k), str) and take[k].strip()
                                                         for k in evidence["fields"]):
                    continue
                anchor = evidence.get("spoken_anchor")
                if anchor and take[anchor] not in spoken:
                    continue
                if evidence.get("by_phrase") and (len(words) < 2 or not spoken.strip() or not in_order):
                    continue
            elif rule.get("requires_field_take"):
                take = scene.get("field_take")
                if not spoken.strip() or not isinstance(take, dict) or not all(
                        isinstance(take.get(k), str) and take[k].strip() for k in ("source", "action", "result")):
                    continue
            elif rule.get("requires_object_opener"):
                if not isinstance(opener, dict) or not all(isinstance(opener.get(k), str) and opener[k].strip()
                        for k in ("object", "question", "change", "pickup", "source")):
                    continue
                if opener.get("material") not in ("实拍", "视觉示意", "实拍与示意") or opener["pickup"].strip() not in spoken:
                    continue
            elif rule.get("requires_source_page"):
                if not cited_page_ready(scene.get("source_page")):
                    continue
            elif len(words) != rule["object_count"] or not in_order or len(set(words)) != len(words):
                continue
            if rule.get("requires_time_rewind"):
                rewind = scene.get("time_rewind")
                source = rewind.get("source") if isinstance(rewind, dict) else None
                # A spoken cue can suggest a rewind before the director attaches its record.
                if (chosen or not spoken.strip()) and not (isinstance(source, str) and source.strip()):
                    continue
            if rule.get("requires_cutaway"):
                cutaway = scene.get("cutaway")
                if not isinstance(cutaway, dict) or not all(isinstance(cutaway.get(k), str)
                        and cutaway[k].strip() for k in ("source", "anchor")):
                    continue
            if rule.get("requires_common_record"):
                group = scene.get("record_group")
                if not isinstance(group, dict) or not all(
                    isinstance(group.get(k), str) and group[k].strip() for k in ("center", "source")
                ):
                    continue
                carriers = group.get("carriers")
                if (not isinstance(carriers, list) or len(carriers) != len(words)
                        or not all(isinstance(s, str) and s.strip() for s in carriers)
                        or len({s.strip() for s in carriers}) != len(words)):
                    continue
            if chosen is None and not card["current"]:
                continue
            if chosen and (chosen != versioned or (rule.get("selection_needs_spoken") and not spoken.strip())):
                continue
            hits.append({"scene": name, "template": card["id"], "version": card["version"],
                         "selected": chosen == versioned})
            if card not in result["cards"]:
                result["cards"].append(card)
        if chosen and not hits:
            raise ValueError(f"{name} 选用的版本 {chosen} 未满足本段条件；请核对标签、对象、原声、原页引文、回溯出处、剖面依据与外形参照或现场素材与结果")
        matched = {h["template"]+"@"+h["version"] for h in hits}
        result["input_checks"].extend(q for q in suggestions if q["template"] not in matched)
        result["matches"].extend(hits)
    return result


def source_plan(db, args, recipe, stored=None):
    if args.base_plan:
        path = Path(args.base_plan).expanduser().resolve()
        stored = db.execute("SELECT * FROM plans WHERE output_path=?", (str(path),)).fetchone()
        if path.is_file():
            raw = path.read_bytes()
            if stored and raw != stored["payload"].encode():
                raise ValueError("指定的基准方案已和归档版本不同，请指定未经修改的版本")
        elif stored:
            raw = stored["payload"].encode()
        else:
            raise ValueError(f"指定的基准方案不可读且没有本机快照：{path}")
    else:
        if not stored:
            return None, None
        path = Path(stored["output_path"])
        raw = stored["payload"].encode()
    base = json.loads(raw)
    if not isinstance(base, dict) or (base.get("format"), base.get("case"), base.get("family"), base.get("recipe")) != (
            "panyuefei.edit-plan.v1", args.case, recipe["family"], recipe["id"]):
        raise ValueError("基准方案必须来自同一作品、同一主类和同一剪法")
    if not isinstance(base.get("brief"), dict) or not isinstance(base.get("template_versions"), list):
        raise ValueError("基准方案的简报或模板版本无效")
    return base, {"path": str(path), "turn": base["turn"], "sha256": hashlib.sha256(raw).hexdigest()}


def publish_plan(path, payload):
    """Reserve the final name with an atomic link. An interrupted identical publication is recoverable."""
    raw = payload.encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".editing-plan-") as temp:
        temp.write(raw)
        temp.flush()
        try:
            os.link(temp.name, path)
        except FileExistsError:
            if path.is_symlink() or not path.is_file() or path.read_bytes() != raw:
                raise ValueError(f"方案输出位置已有不同内容，请用新的版本路径：{path}")


def template_round_check(args, quote):
    """A local diagnostic, never a claim about chat coverage or a private release."""
    if not re.search("模[板版]|动效", args.case) and not re.search("模[板版]库|动效试样|模板中心",quote):
        return {}
    import template_health
    report = template_health.check(args.db, case=args.case)
    report.pop("turns", None)
    report["previous_pending"] = [t for t in report["pending"] if t != args.turn]
    return {"template_health": report}


def begin(args):
    from portable_rules import seed
    from handoff import (active_input, candidate_lesson, handoff_summary, last_round_next_change, open_turn,
                         pending, participants, recalled_receipts)
    seed(args.db)
    if "/handoff/" in args.turn or args.turn.endswith("/close") or "/portable/" in args.turn:
        raise ValueError("请使用独立的用户消息 ID 作为轮次")
    item = dict(type="feedback", level="case", kind="observe", event_id=args.turn,
                case=args.case, scope=args.scope, quote=args.quote, lesson=args.lesson)
    roles = sorted(set(args.roles) | {"manager"})
    result = open_turn(args.db, item, roles)
    rows = ledger(args.db, "history", "--case", args.case)
    active_input(rows, args.case, args.turn)
    case_memory = ledger(args.db, "recall", "--case", args.case, "--scope", args.scope)
    prior = [r for r in case_memory["case_notes"] if r["event_id"].endswith("/close")
             and r["event_id"] != args.turn + "/close"]
    carry = []
    if prior:
        last_turn = prior[-1]["event_id"][:-6]
        _, records = participants(rows, last_turn)
        latest = {(r["role"], r.get("participant", r["role"])): r for r in records}
        carry = [handoff_summary(record) for record in latest.values()]
    imported = recalled_receipts(case_memory["case_notes"])
    from talk_workflow import brief_resume_in
    with plan_transaction(args.db) as db:
        studio = brief_resume_in(db, args.case)
    if studio is not None:
        result["studio_resume"] = studio
    return {**result, **template_round_check(args, args.quote), "assigned": roles, "pending": pending(rows), "last_handoffs": carry,
            "last_round_next_change": last_round_next_change(rows, args.turn),
            "standing": [r["lesson"] for r in case_memory["rules"]],
            "related_candidates": [candidate_lesson(r) for r in case_memory["related_lessons"]],
            "imported_receipts": [r["source"] for r in imported], "imported_handoffs": imported}


def studio_board(db, case):
    """Read the registered per-beat design, bound to the exact local board file."""
    from talk_workflow import resume_in
    state = resume_in(db, case)
    if not state or not state["board"] or "beat_index" not in state["board"]:
        return None, [], []
    record = state["board"]
    sha = record["board"]["sha256"]
    selected = [row for row in record["beat_index"] if row["templates"]]
    previews = [row for row in record["beat_index"] if row.get("motion") == "reference_preview"]
    if not selected and not previews:
        return sha, [], []
    path = next((f["local_path"] for f in state["files"]
                 if f["sha256"] == sha and f["available"]), None)
    if not path:
        raise ValueError("本期选用的动效存在于已登记分镜，请用 talk-link 挂回同指纹的分镜，再生成精剪方案")
    raw = Path(path).read_bytes()
    if hashlib.sha256(raw).hexdigest() != sha:
        raise ValueError("分镜已改变，请将新版另行登记")
    rows = {beat["id"]:beat for beat in json.loads(raw)["beats"]}
    scenes = []
    for row in selected:
        scene = rows[row["id"]]["motion"].get("director_scene", {})
        if scene.get("id") != row["id"] or scene.get("use_template") not in row["templates"]:
            raise ValueError("该分镜缺少已选模板的执行参数，请重新运行 talk-match 并登记新版分镜")
        scenes.append(scene)
    for row in previews:
        current = rows[row["id"]]["motion"].get("preview_scene")
        if current and current.get("id") == row["id"] and not current.get("use_template"):
            scenes.append(current)
    return sha, [s["id"] for s in scenes], scenes


def start(args):
    context = read(REF / "profiles.json")
    recipe = next((r for r in context["recipes"] if r["id"] == args.recipe), None)
    if not recipe:
        raise ValueError("unknown recipe (see profiles.json)")
    event = ledger(args.db, "get", args.turn)
    entry = event["event"]
    if not event["active_record"] or entry["type"] != "feedback" or entry["case"] != args.case:
        raise ValueError("plan requires this case's active turn feedback event")
    family = recipe["family"]
    memory = ledger(args.db, "recall", "--case", args.case, "--scope", family, "--scope", args.recipe)
    overrides = read(args.settings) if args.settings else {}
    brief_edits = read(args.brief) if args.brief else {}
    if not isinstance(overrides, dict) or not isinstance(brief_edits, dict):
        raise ValueError("settings and creative brief overrides must be objects")
    if family == "field" and isinstance(brief_edits.get("field_candidates"), dict):
        from field_candidates import clipto_rows
        brief_edits["field_candidates"] = clipto_rows(brief_edits["field_candidates"])
    path = Path(args.out).expanduser().absolute()
    if path.is_symlink():
        raise ValueError("不能将方案输出到符号链接")
    path = path.resolve()
    with plan_transaction(args.db) as db:
        existing = db.execute("SELECT * FROM plans WHERE output_path=?", (str(path),)).fetchone()
        if not existing and db.execute("SELECT 1 FROM events WHERE event_id=?",
                                       (args.turn + "/close",)).fetchone():
            raise ValueError("该轮次已经收尾，请先为新的修改登记新轮次。")
        latest = None
        if not existing and not args.base_plan:
            latest = db.execute("SELECT * FROM plans WHERE case_name=? AND recipe=? ORDER BY seq DESC LIMIT 1",
                                (args.case, args.recipe)).fetchone()
        base, lineage = source_plan(db, args, recipe, latest)
        request = {"case":args.case, "turn":args.turn, "recipe":args.recipe, "template":args.template,
                   "settings":overrides,"brief":brief_edits,"base":lineage if args.base_plan else None}
        if args.roles:
            request["roles"] = sorted(set(args.roles) | {"manager"})
        request_hash = hashlib.sha256(json.dumps(request,sort_keys=True,ensure_ascii=False,allow_nan=False).encode()).hexdigest()
        if existing:
            if existing["request_hash"] != request_hash:
                raise ValueError("该路径已归档另一份方案，请给返修方案指定新路径")
            payload = existing["payload"]
            result = json.loads(payload)
        else:
            if base and not args.template:
                settings, versions = base["settings"], base["template_versions"]
            else:
                settings, versions = approved_settings(memory, recipe, args.template)
            merge(settings, overrides)
            brief = dict(base["brief"]) if base else {}
            brief.pop("cold_review_scenes", None)  # Review targets belong to this revision.
            brief.pop("source_cues", None)  # Source and delivery times must be aligned again.
            # Source-relative field_actions survive cuts until explicitly replaced.
            merge(brief, brief_edits)
            frame_auto = apply_series_frame(settings, family, brief, overrides, base, args.template, memory)
            if settings["packaging"] == "pan-video-frame" and not base and "fps" not in overrides.get("render", {}) and not versions:
                settings["render"]["fps"] = read(REF / "published-style.json")["series_frame"]["fps"]
            validate_settings(settings, read(REF / "looks.json"))
            import scene_guard
            scene_guard.brief_points(brief)
            board_sha, board_ids = None, []
            if family == "studio":
                board_sha, board_ids, selected_scenes = studio_board(db, args.case)
                if board_sha:
                    previous_ids = (base or {}).get("studio_workflow", {}).get("board_scene_ids", [])
                    # A reference never displaces a deliberate per-project version selection.
                    locked = {s["id"] for s in brief_edits.get("motion_scenes", []) if s.get("use_template")}
                    locked.update(s["id"] for s in brief.get("motion_scenes", [])
                                  if s.get("use_template") and s["id"] not in previous_ids)
                    selected_scenes = [s for s in selected_scenes if s.get("use_template") or s["id"] not in locked]
                    board_ids = [s["id"] for s in selected_scenes]
                    replaced = (set(previous_ids) - locked) | set(board_ids)
                    brief["motion_scenes"] = [s for s in brief.get("motion_scenes", [])
                                              if s["id"] not in replaced] + selected_scenes
            effective = dict(recipe)
            effective.update(settings["directions"])
            published = read(REF / "published-style.json")
            research = read(REF / published["current_reference"])
            research_dir = Path(research["证据目录"])
            techniques = read(REF / research["技巧快照"]) if "技巧快照" in research else read(research_dir / research["分片技巧"])
            ranks = published["current_by_recipe"][args.recipe]
            excluded = brief.get("excluded_reference_ranks", [])
            if not isinstance(excluded, list) or any(type(i) is not int or not 1 <= i <= 96 for i in excluded):
                raise ValueError("excluded_reference_ranks 需要 1 到 96 的片号列表")
            ranks = [rank for rank in ranks if rank not in excluded]
            recent_openings = read(REF / "recent-openings.json")["samples"]
            style_references = {
                "framework_policy": published["framework_policy"],
                "reference": published["current_reference"],
                "current_examples": ranks,
                "techniques": [x for x in techniques if x["rank"] in ranks],
                "opening_examples": [x for x in recent_openings if x["rank"] in ranks],
                "selection_note": published["selection_note"],
            }
            study = REF / "full-film-study-index.json"
            if study.is_file():
                style_references["full_film_examples"] = [
                    film for film in read(study)["films"] if film["rank"] in ranks]
                style_references["full_film_source"] = study.name
            if settings["packaging"] == "pan-video-frame":
                style_references["reference_frame"] = series_frame(settings["render"]["width"], settings["render"]["height"])
            elif settings["packaging"] == "author-frame-202612":
                style_references["reference_frame"] = published["reference_frame"]
            style_references["evidence_directory"] = str(research_dir)
            active = {event["event_id"] for event in memory["rules"]}
            checks = [k for k, ids in published["check_rules"].items() if active.intersection(ids)]
            script_study = read(REF / "script-film-examples.json")
            script_study["examples"] = [example for example in script_study["examples"]
                                        if args.recipe in example["recipes"] and example["rank"] not in excluded]
            result = {"format":"panyuefei.edit-plan.v1","case":args.case,"turn":args.turn,"family":family,
                      "recipe":args.recipe,"director":effective,"brief":brief,"settings":settings,
                      "published_style":style_references,"delivery_checks":checks,"script_to_cut":script_study,
                      "motion_library":motion_matches(brief),
                      "roles":request.get("roles", ["manager","director","operator","reviewer"]),
                      "role_recovery":"per-turn-v2", "review_protocol":"full-export-v1", "cold_review_protocol":"author-panel-v2",
                      "scene_guard":scene_guard.GUIDE,
                      "film_learning":film_learning.checks_for_plan(db, args.case, family, args.recipe),
                      "template_versions":versions,"base_plan":lineage,"memory":memory}
            if family == "field":
                import field_cut
                field_cut.actions(brief)
                result["field_cut"] = field_cut.GUIDE
                import field_candidates
                result["field_candidates"] = field_candidates.build(brief)
            result["series_frame_auto"] = frame_auto
            result["series_frame_opt_out"] = (settings["packaging"] == "none" and
                ("packaging" in overrides or bool((base or {}).get("series_frame_opt_out"))))
            timing = next((r for r in memory["rules"] if r["event_id"] == "动效20261210/同场多物件错峰"), None)
            if timing:
                result["group_motion"] = group_motion_notes(brief, settings["render"]["fps"], timing)
            if family == "studio":
                import host_motion
                result["host_motion_questions"] = host_motion.questions(brief)
                result["studio_workflow"] = {
                    "protocol": "pantan.studio.v1", "guide": "references/studio-workflow.md",
                    "stages": ["实录与素材交接", "按实录分镜", "逐句配素材", "核粗剪", "字幕配乐与动效精剪", "按导出版本审改"],
                    "match": "talk-match", "checkpoint": "talk-save", "resume": "talk-resume",
                    "board_sha256": board_sha, "board_scene_ids": board_ids,
                    "creative_reference_ranks": ranks,
                }
            payload = encode(result)
            db.execute("INSERT INTO plans(output_path,case_name,recipe,request_hash,payload) VALUES(?,?,?,?,?)",
                       (str(path),args.case,args.recipe,request_hash,payload))
        publish_plan(path, payload)
    if result.get("roles"):
        handoff(args, "assign", "--roles", *result["roles"])
        handoff(args, "record", "--role", "manager", "--artifact", str(path),
                "--observation", "本轮已生成方案，记录适用角色、当前参照片与召回的个人要求。",
                "--next", "导演依据本轮方案落实开场、栏目版式和配乐。")
    return {"plan":str(path),"recipe":args.recipe,"templates":result["template_versions"],
            "base_plan":result.get("base_plan")}


def make_frame(path, settings, title):
    package = settings["packaging"]
    if package == "pan-video-frame":
        f = series_frame(settings["render"]["width"],settings["render"]["height"])
        return {"background":source_frame_file(f), "viewport":f["viewport"], "sha256":f["sha256"],
                "source_fps":f["fps"],"source_frames":f["frames"],"loop":True}
    if package == "author-frame-202612":
        reference = read(REF / "published-style.json")["reference_frame"]
        source = ROOT / reference["overlay"]
        pixels = source.read_bytes()
        if hashlib.sha256(pixels).hexdigest() != reference["sha256"]:
            raise ValueError(f"署名原框素材和已核验的指纹不符：{source}")
        path.write_bytes(pixels)
        return {"overlay":path.name, "viewport":reference["viewport"]}
    looks = read(REF / "looks.json")
    design = dict(looks[package])
    design.update(settings["frame_design"])
    w, h = (settings["render"][key] for key in ("width","height"))
    rect = design["portrait_window" if h >= w else "landscape_window"]
    box = [int(round(v*n/2))*2 for v,n in zip(rect,[w,h,w,h])]
    box[2] = min(box[2], w-box[0])
    box[3] = min(box[3], h-box[1])
    if min(box[2:]) < 2:
        raise ValueError("frame window is too small")
    if not isinstance(title, str) or "\n" in title:
        raise ValueError("frame title must be one line")
    data = dict(design, width=w, height=h, viewport=box, package=package, title=title, brand=design.get("brand","潘越飞"))
    swift = shutil.which("swift")
    if not swift:
        raise ValueError("macOS Swift toolchain is required to draw the selected frame")
    subprocess.run([swift,str(ROOT/"scripts/frame.swift"),str(path)], input=encode(data),text=True,check=True)
    return {"overlay":path.name,"viewport":box}


def local(base, source):
    p = Path(source).expanduser()
    return str((base / p).resolve()) if not p.is_absolute() else str(p.resolve())


def verified_materials(book):
    if not book:
        return {}
    checked = subprocess.run([sys.executable,str(ROOT/"scripts/materials.py"),"--book",str(book),"handoff"],
                             capture_output=True,text=True)
    if checked.returncode:
        raise ValueError("素材交接失败：" + checked.stderr.strip())
    return {item["id"]:(item,group["need"]) for group in json.loads(checked.stdout) for item in group["ready"]}


def prepare_segments(cut, base, book, fps):
    """Resolve evidence and keep editorial notes separate from the renderer's media fields."""
    evidence = verified_materials(book)
    decisions = []
    elapsed = 0.0
    for track in ("clips","broll","music"):
        if not isinstance(cut.get(track, []), list):
            raise ValueError(f"{track} 应为数组")
        for segment in cut.get(track,[]):
            info = {k:segment.pop(k) for k in ("why","claim") if k in segment}
            material = segment.pop("material_id",None)
            if material is not None:
                if track != "broll" or material not in evidence or "source" in segment:
                    raise ValueError(f"{material}: use a ready handoff video on broll and omit source")
                candidate,need = evidence[material]
                if need["media"] != "video":
                    raise ValueError(f"{material}: local B-roll input must be a video")
                start = segment.setdefault("start",candidate["in_s"])
                if start < candidate["in_s"] or start + segment["duration"] > candidate["out_s"] + 1e-7:
                    raise ValueError(f"{material}: cut outside the verified source interval")
                segment["source"] = candidate["local_path"]
                info.update(material_id=material,need_id=need["id"],original_url=candidate.get("page_url"),
                            sha256=candidate["snapshot"]["sha256"],use=need["use"],credit=candidate.get("credit"))
            for key in ("source","audio_source"):
                if key in segment:
                    segment[key] = local(base,segment[key])
            start = segment["start"]
            if track == "clips":
                at,end = elapsed,segment["end"]
                elapsed += end - start
            else:
                at,end = segment["at"],start + segment["duration"]
            info.update(track=track,source=segment["source"],source_in=start,source_out=end,
                        output_in_frame=int(at*fps+0.5),output_out_frame=int((at+end-start)*fps+0.5))
            decisions.append(info)
    return decisions


def build(args):
    plan = read(args.plan)
    if plan.get("format") != "panyuefei.edit-plan.v1":
        raise ValueError("unexpected plan format")
    if plan.get("role_recovery") == "per-turn-v2":
        args.case, args.turn = plan["case"], plan["turn"]
        handoff(args, "assign", "--roles", "operator")
    settings = plan["settings"]
    validate_settings(settings, read(REF / "looks.json"))
    cut = read(args.cut)
    if not isinstance(cut,dict) or set(cut) - {"clips","broll","music","captions","title"} or not cut.get("clips"):
        raise ValueError("cut accepts clips (required), broll, music, captions and title")
    base = Path(args.cut).resolve().parent
    decisions = prepare_segments(cut,base,args.book,settings["render"]["fps"])
    timeline = {"version":1, **settings["render"], "clips":cut["clips"], "captions":cut.get("captions",[]), "broll":cut.get("broll",[])}
    if "music" in cut:
        timeline["music"] = cut["music"]
    dest = Path(args.out).resolve()
    # A retry after publishing the files but before logging the handoff must recover.
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".cut-build-") as folder:
        stage = Path(folder) / "payload"
        stage.mkdir()
        if settings["packaging"] != "none":
            timeline["frame"] = make_frame(stage/"frame.png",settings,cut.get("title",""))
        output_new(stage/"decisions.json",{"case":plan["case"],"turn":plan["turn"],"fps":settings["render"]["fps"],
                   "plan_sha256":hashlib.sha256(Path(args.plan).read_bytes()).hexdigest(),"segments":decisions})
        output_new(stage/"timeline.json",timeline)
        try:
            dest.mkdir()
        except FileExistsError:
            if plan.get("role_recovery") != "per-turn-v2":
                raise
            for item in stage.iterdir():
                existing = dest / item.name
                if not existing.is_file() or existing.read_bytes() != item.read_bytes():
                    raise ValueError("该位置已有不同或未完成的剪辑，请选择新的版本目录。")
        else:
            try:
                os.replace(stage, dest)
            except OSError:
                dest.rmdir()  # Only the empty directory reserved by this attempt.
                raise
    if plan.get("role_recovery") == "per-turn-v2":
        handoff(args, "record", "--role", "operator", "--artifact", str(dest/"timeline.json"),
                "--artifact", str(dest/"decisions.json"), "--observation",
                f"已编译 {len(cut['clips'])} 段主轨、{len(cut.get('broll', []))} 段补镜、"
                f"{len(cut.get('music', []))} 段音乐；画框选用 {settings['packaging']}。",
                "--next", "渲染后按成片时码核实镜头与音轨接点，再交监督复看。")
    return {"timeline":str(dest/"timeline.json"),"packaging":settings["packaging"]}


def capture(args):
    plan = read(args.plan)
    if plan["format"] != "panyuefei.edit-plan.v1" or args.scope not in {"global",plan["family"],plan["recipe"]}:
        raise ValueError("invalid template scope or plan")
    validate_settings(plan["settings"],read(REF/"looks.json"))
    selected = plan["settings"]
    if args.only:
        selected = {}
        for field in args.only:
            value = plan["settings"]
            keys = field.split(".")
            for key in keys:
                if not isinstance(value, dict) or key not in value:
                    raise ValueError(f"指定的模板参数不存在：{field}")
                value = value[key]
            for key in reversed(keys):
                value = {key:value}
            merge(selected, value)
    item = {"type":"template","event_id":args.event,"case":plan["case"],"scope":args.scope,"key":args.key,
            "version":args.version,"settings":selected,"status":"approved" if args.approval else "trial"}
    if args.approval:
        item["confirmation"]=args.approval
    return ledger(args.db,"record","-",item=item)


def handoff(args, command, *extra):
    cli = [sys.executable, str(ROOT/"scripts/handoff.py")]
    if args.db:
        cli += ["--db", str(args.db)]
    result = subprocess.run(cli + [command, "--case", args.case, "--turn", args.turn, *extra],
                            capture_output=True, text=True)
    if result.returncode:
        raise ValueError("角色交接失败：" + (result.stderr or result.stdout).strip())


def finish(args):
    from handoff import close_guard, guarded_write, return_receipt
    original = ledger(args.db, "get", args.turn)
    entry = original["event"]
    if not original["active_record"] or entry["type"] != "feedback" or entry["case"] != args.case:
        raise ValueError("no active input event for this case and turn")
    evidence = ""
    checked_result = {}
    if args.film_feedback and args.status != "reviewed":
        raise ValueError("整片反馈随审定交付回写；历史片可用 film-wrap 单独回写")
    if not args.outcome.strip():
        raise ValueError("请记录本轮实际结果")
    if args.deliver_to and args.status == "note":
        raise ValueError("过程记录不能生成对外交付件")
    if args.status == "note" and args.video:
        raise ValueError("实际视频交付使用 draft 或 reviewed；讨论和研究用 note。")
    media = {"operator": (args.timeline, args.video), "reviewer": (args.report, args.video)}
    files = media if args.status in {"draft", "reviewed"} else None
    rows = ledger(args.db, "history", "--case", args.case)
    if (any(r["event_id"] == args.turn + "/close" for r in rows)
            and any(r["event_id"].startswith(args.turn + "/handoff/") for r in rows)):
        # Replayed close requests for managed turns must not validate changed artifacts.
        close_guard(rows, args.case, args.turn, files)
    if args.status in ("draft","reviewed"):
        if not args.video or not Path(args.video).is_file() or not Path(args.video).stat().st_size:
            raise ValueError("delivery requires an existing video")
        evidence = "；交付文件 " + str(Path(args.video).resolve())
        with plan_transaction(args.db) as db:
            row = db.execute("SELECT payload FROM plans WHERE case_name=? AND json_extract(payload,'$.turn')=? ORDER BY seq DESC LIMIT 1",
                             (args.case, args.turn)).fetchone()
            if not row and not db.execute("SELECT 1 FROM events WHERE event_id=?", (args.turn + "/close",)).fetchone():
                raise ValueError("本轮尚无剪辑方案。请先登记方案和实际分工，再把新成片登记为交付。")
        latest = json.loads(row["payload"]) if row else {}
        has_selected_motion = any(m["selected"] for m in latest.get("motion_library", {}).get("matches", []))
        from cold_review import check as check_cold
        if not all((args.plan, args.timeline, args.cold_report)) or read(args.plan) != latest:
            raise ValueError("视频交付须提交本轮归档方案、时间线及独立冷审评分；未通过只可内部试渲")
        cold = check_cold(args.plan, args.timeline, args.video, args.cold_report)
        evidence += f"；独立审美复核 {cold['score']}/100，文件 {cold['video_sha256'][:12]}"
        if latest.get("delivery_checks") or has_selected_motion:
            if not all((args.plan,args.timeline,args.report)) or read(args.plan) != latest:
                raise ValueError("请用本轮已归档的方案、实际导出时间线和本版监督记录核验交付；过程样例可记作 note。")
            check = [sys.executable,str(ROOT/"scripts/review.py"),"--plan",args.plan,"--timeline",args.timeline,
                     "--video",args.video,"--report",args.report,"--require-style"]
            if latest.get("role_recovery") == "per-turn-v2":
                check.append("--remember")
                if args.db:
                    check.extend(["--db", str(args.db)])
            checked = subprocess.run(check, capture_output=True, text=True)
            if checked.returncode:
                raise ValueError("交付检查未通过：" + (checked.stdout or checked.stderr).strip())
            checked_result = json.loads(checked.stdout)
    if args.status == "reviewed":
        if not all((args.plan,args.timeline,args.report)):
            raise ValueError("reviewed requires plan, timeline and a report bound to this export")
        plan = read(args.plan)
        if plan["case"] != args.case or plan["turn"] != args.turn:
            raise ValueError("review plan belongs to another case or turn")
        if checked_result:
            if checked_result["status"] != "pass":
                raise ValueError("质检未通过：" + encode(checked_result))
        else:
            cmd = [sys.executable,str(ROOT/"scripts/review.py"),"--plan",args.plan,"--timeline",args.timeline,
                   "--video",args.video,"--report",args.report,"--require-pass"]
            res = subprocess.run(cmd,capture_output=True,text=True)
            if res.returncode:
                raise ValueError("质检未通过：" + (res.stdout or res.stderr).strip())
            checked_result = json.loads(res.stdout)
        evidence += "；审片报告 " + str(Path(args.report).resolve())
    note = {"type":"feedback","level":"case","kind":"observe","event_id":args.turn + "/close",
            "case":args.case,"scope":entry["scope"],"quote":entry["quote"],
            "lesson":f"[{args.status}] {args.outcome}" + evidence}
    if args.status in {"draft", "reviewed"}:
        from handoff import fingerprint
        from memory import append_record, validate
        inputs = (film_learning.load_wrap(args.plan, args.timeline, args.video, args.report, args.film_feedback)
                  if args.status == "reviewed" else None)
        video_hash = inputs[2]["video_sha256"] if inputs else fingerprint(args.video)["sha256"]
        if checked_result and checked_result["artifacts"].get("video_sha256") != video_hash:
            raise ValueError("成片在审查后发生变化，请按新版本重新验收")
        with plan_transaction(args.db) as db:
            if inputs and latest.get("studio_workflow", {}).get("protocol") == "pantan.studio.v1":
                from talk_workflow import release_gaps_in, resume_in
                active = resume_in(db, args.case)
                if active is None:
                    raise ValueError("这份口播方案尚无项目进度。先登记本期实录、时间线与导出，再核对本版审片意见。")
                studio_gaps = release_gaps_in(db, args.case, video_hash)
                board = active.get("board") or {}
                if ("beat_index" in board and (latest["studio_workflow"].get("board_sha256")
                                                != board["board"]["sha256"])):
                    studio_gaps.append("当前逐句分镜已更新，需从它生成本轮的精剪方案并复核成片")
                if studio_gaps:
                    raise ValueError("这版口播仍有待核项目：" + "；".join(studio_gaps))
            result = append_record(db, validate(note), lambda rows: close_guard(rows, args.case, args.turn, files))
            film_learning.note_export(db, args.case, args.turn, video_hash, args.status)
            if inputs:
                packet = film_learning.write_wrap(db, *inputs)
                result["film_wrap"] = {"wrap_id":packet["wrap_id"],"lessons":packet["lessons"],
                                       "validations":packet["validations"]}
        if checked_result.get("review_gaps"):
            result["pending_review"] = checked_result["review_gaps"]
        if checked_result.get("defects"):
            result["confirmed_defects"] = checked_result["defects"]
        if checked_result.get("export_audit", {}).get("evidence_file"):
            result["audit_evidence"] = checked_result["export_audit"]["evidence_file"]
    else:
        result = guarded_write(args.db, note, lambda rows: close_guard(rows, args.case, args.turn, files))
    result.update(template_round_check(args, entry["quote"]))
    if args.receipt:
        result["receipt"] = return_receipt(args.db, args.case, args.turn, args.receipt)
    if args.deliver_to:
        from cold_review import copy_verified
        result["deliverable"] = str(copy_verified(args.video, args.deliver_to, cold["video_sha256"]))
    return result


def talk_match(args):
    from talk_matches import match_board, with_libraries
    beats, assets = read(args.beats), read(args.assets)
    if args.library:
        assets = with_libraries(assets, [read(path) for path in args.library])
    board = match_board(beats, assets, audio_only=args.audio_only, use=args.use, probe=args.probe)
    target = Path(args.out).expanduser().absolute()
    target.parent.mkdir(parents=True, exist_ok=True)
    publish_plan(target, encode(board))
    return {"board": str(target), "metrics": board["metrics"], "search_queue": board["search_queue"]}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--db",help="optional isolated memory DB")
    commands=p.add_subparsers(dest="command",required=True)
    from talk_workflow import add_commands
    studio_commands = add_commands(commands)
    match = commands.add_parser("talk-match", help="按实录逐句选画面和动效，合并尚缺的镜头")
    match.add_argument("--beats", required=True, help="口播逐句分镜 JSON 数组")
    match.add_argument("--assets", required=True, help="素材账本或候选数组 JSON")
    match.add_argument("--library", action="append", help="本期可查的个人素材账，只读取明确允许跨项目复用的条目；可重复")
    match.add_argument("--audio-only", action="store_true", help="本期只有独立人声，全片另铺画面")
    match.add_argument("--use", default="内部审片", help="本次交付的用途")
    match.add_argument("--probe", help="用于核对本地素材的 ffprobe 路径")
    match.add_argument("--out", required=True, help="本版新分镜文件，重跑可复用相同内容")
    begin_p = commands.add_parser("begin", help="open any editing turn and declare its actual participants")
    for key in ("case","turn","scope","quote","lesson"):
        begin_p.add_argument("--"+key, required=True)
    begin_p.add_argument("--roles", nargs="+", default=["manager"],
                         choices=("manager","director","operator","reviewer","intelligence"))
    start_p=commands.add_parser("plan",help="resolve case, recipe, feedback, current approved settings")
    start_p.add_argument("--roles", nargs="+", choices=("manager","director","operator","reviewer","intelligence"),
                         help="roles actually assigned for this cut; manager always records the plan")
    for key in ("case","turn","recipe","out"):
        start_p.add_argument("--"+key,required=True)
    for key in ("settings","brief","template","base-plan"):
        start_p.add_argument("--"+key)
    cards_p = commands.add_parser("motion-templates", help="浏览当前动效卡，可按具体剪辑任务标签筛选")
    cards_p.add_argument("--tag", help="例如 三项逐词揭示")
    build_p=commands.add_parser("build",help="compile a cut and optional graphic package to a local timeline")
    for key in ("plan","cut","out"):
        build_p.add_argument("--"+key,required=True)
    build_p.add_argument("--book",help="case material register to bind verified external broll IDs")
    cap_p=commands.add_parser("capture",help="save reusable settings from a plan, excluding project assets and text")
    for key in ("plan","event","scope","key"):
        cap_p.add_argument("--"+key,required=True)
    cap_p.add_argument("--version",type=int,required=True)
    cap_p.add_argument("--approval",help="user's explicit approval to reuse this design")
    cap_p.add_argument("--only",action="append",help="capture just this settings path; repeat for multiple fields")
    close_p=commands.add_parser("finish",help="record the actual outcome and verify any independently reviewed delivery")
    for key in ("case","turn","outcome"):
        close_p.add_argument("--"+key,required=True)
    close_p.add_argument("--status",required=True,choices=["note","draft","reviewed"])
    close_p.add_argument("--receipt", help="also write a portable, checksummed feedback receipt")
    for key in ("video","plan","timeline","report"):
        close_p.add_argument("--"+key)
    close_p.add_argument("--deliver-to", help="审核成功后才在指定位置生成可分享文件")
    close_p.add_argument("--cold-report", help="对本次实际交付文件的独立冷审评分与时码")
    close_p.add_argument("--film-feedback", help="本版补充经验及下片验证 JSON")
    wrap = commands.add_parser("film-wrap", help="给已交片的实际导出补记整片经验和验证")
    for key in ("plan","timeline","video","report"):
        wrap.add_argument("--"+key, required=True)
    wrap.add_argument("--film-feedback")
    wrap.add_argument("--out", help="另存本机可读的完整整片回执")
    export = commands.add_parser("film-export", help="导出指定候选，不附原话和原片")
    export.add_argument("--rule", action="append", required=True, help="稳定编号@版本，可重复")
    export.add_argument("--out", required=True)
    imported = commands.add_parser("film-import", help="在另一账本恢复待验证候选")
    imported.add_argument("--file", required=True)
    lookup = commands.add_parser("film-show", help="按项目回看实际结片回写，可指定历史回执")
    lookup.add_argument("--case", required=True)
    lookup.add_argument("--wrap-id")
    commands.add_parser("film-stats", help="按不同影片与规则计数，核对来源及验证结果")
    args=p.parse_args()
    print(encode({**studio_commands,"talk-match":talk_match,"begin":begin,"plan":start,"motion-templates":motion_cards,
                  "build":build,"capture":capture,"finish":finish,"film-wrap":film_learning.wrap_command,
                  "film-show":film_learning.show,"film-export":film_learning.export_rules,"film-import":film_learning.import_rules,
                  "film-stats":lambda args:film_learning.stats(args.db)}[args.command](args)),end="")


if __name__=="__main__":
    try:
        main()
    except (ValueError, TypeError, KeyError, OSError, sqlite3.Error, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
