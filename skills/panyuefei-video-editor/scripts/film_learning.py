"""Evidence-bound film retrospectives and follow-up checks, in the existing editing ledger."""
import hashlib
import json
from pathlib import Path
import re

from memory import inactive_ids, plan_transaction, read_rows

SEED = Path(__file__).resolve().parents[1] / "references/film-learning-seed.json"
CATEGORIES = {"technical", "aesthetic", "positive", "project"}
STAGES = {"materials", "direction", "editing", "graphics", "mix", "review"}
OUTCOMES = {"not_applicable", "pending", "checked", "caught_and_fixed", "author_found_again", "first_cut_kept"}
RULE_FIELDS = ("rule_id", "version", "category", "stage", "scope", "when", "action")


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)


def string(data, key):
    value = data.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"整片回写的 {key} 需要具体内容")
    return value.strip()


def objects(data, key):
    value = data.get(key, [])
    if not isinstance(value, list) or any(not isinstance(x, dict) for x in value):
        raise ValueError(f"{key} 应为逐项记录")
    return value


def store(db):
    db.execute("""CREATE TABLE IF NOT EXISTS film_exports (
        seq INTEGER PRIMARY KEY, project TEXT NOT NULL, turn TEXT NOT NULL, video TEXT NOT NULL,
        phase TEXT NOT NULL, UNIQUE(project,turn,video,phase))""")
    db.execute("""CREATE TABLE IF NOT EXISTS film_wraps (
        seq INTEGER PRIMARY KEY, project TEXT NOT NULL, turn TEXT NOT NULL, video TEXT NOT NULL,
        fingerprint TEXT UNIQUE NOT NULL, data TEXT NOT NULL)""")


    db.execute("""CREATE TABLE IF NOT EXISTS film_imports (
        rule_id TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(rule_id,version))""")


def all_wraps(db):
    store(db)
    return [json.loads(r[0]) for r in db.execute("SELECT data FROM film_wraps ORDER BY seq")]


def note_export(db, case, turn, video, phase):
    """Register each actual delivery once, so a later 'first cut kept' can name a real cut."""
    store(db)
    db.execute("INSERT OR IGNORE INTO film_exports(project,turn,video,phase) VALUES(?,?,?,?)",
               (case, turn, video, phase))


def rule_key(rule):
    return (rule["rule_id"], rule["version"])


def rules(db, wraps):
    result = {}
    for rule in json.loads(SEED.read_text())["checks"] if SEED.is_file() else ():
        result[rule_key(rule)] = rule
    for row in db.execute("SELECT data FROM film_imports"):
        rule = json.loads(row[0])
        result.setdefault(rule_key(rule), rule)
    for packet in wraps:
        for rule in packet["lessons"]:
            # Identical rules observed on a later project retain their original provenance.
            result.setdefault(rule_key(rule), rule)
    return result


def same_project(origin, case):
    return origin.get("case") == case or origin.get("case_sha256") == hashlib.sha256(case.encode()).hexdigest()


def checks_for_plan(db, case, family, recipe):
    available = rules(db, all_wraps(db))
    latest = {}
    for rule in available.values():
        previous = latest.get(rule["rule_id"])
        if previous is None or previous["version"] < rule["version"]:
            latest[rule["rule_id"]] = rule
    return {"format": "pantan.film-learning.v1", "policy": "逐项按适用条件行动，结片时用本片结果核验。作者长期偏好另以本人确认记录为准。", "checks": [
        rule for rule in latest.values()
        if not same_project(rule["origin"], case) and rule["scope"] in ("global", family, recipe)
        and rule["category"] != "project"
    ]}


def project_history(db, case):
    exists = db.execute("SELECT 1 FROM sqlite_master WHERE name='events'").fetchone()
    if not exists:
        return {}, []
    from handoff import events
    rows = [r for r in read_rows(db) if r["case"] == case]
    retired = inactive_ids(rows)
    assigned = {r["event_id"].partition("/handoff/")[0] for r in rows if "/handoff/assign/" in r["event_id"]}
    result = {}
    for row in rows:
        if row["event_id"] not in assigned or row["event_id"] in retired:
            continue
        decisions = [item["decision"] for item, _ in events(rows, row["event_id"])
                     if item["action"] == "record" and item.get("decision")]
        result[row["event_id"]] = dict(turn=row["event_id"], quote=row["quote"], intent=row["lesson"],
                                        decisions=list(dict.fromkeys(decisions)))
    past_findings = [{k:r[k] for k in ("event_id", "timecode", "lesson") if k in r}
                     for r in rows if "/review/" in r["event_id"] and r["event_id"] not in retired]
    return result, past_findings


def verified_author(record, turns):
    turn = string(record, "author_turn")
    quote = string(record, "author_quote")
    if turn not in turns or quote not in turns[turn]["quote"]:
        raise ValueError("作者反馈必须对应本片某轮真实用户输入和该轮实际原话")
    return {"author_turn": turn, "author_quote": quote}


def issue_index(report):
    found = {}
    for issue in objects(report, "issues"):
        issue_id = string(issue, "id")
        if issue_id in found:
            raise ValueError("同个报告的问题编号重复")
        found[issue_id] = issue
    return found


def lesson(item, available, plan, video_hash, issues, turns, report):
    rule = {k: (item.get(k) if k == "version" else string(item, k)) for k in RULE_FIELDS}
    if not re.fullmatch(r"[a-z][a-z0-9_.-]{1,95}", rule["rule_id"]):
        raise ValueError("rule_id 使用稳定、与具体成片无关的英文标识")
    if type(rule["version"]) is not int or rule["version"] < 1:
        raise ValueError("version 须为正整数")
    if rule["category"] not in CATEGORIES or rule["stage"] not in STAGES:
        raise ValueError("经验类别或执行环节无效")
    if rule["scope"] not in {"case", plan["family"], plan["recipe"], "global"}:
        raise ValueError("范围需为本片、该剪法、该片型或通用")
    if rule["category"] == "project" and rule["scope"] != "case":
        raise ValueError("单片事项只作用于此项目")
    origin = {"case": plan["case"], "turn": plan["turn"], "video_sha256": video_hash}
    if item.get("issue_id"):
        issue = issues.get(item["issue_id"])
        if (not issue or issue.get("status") != "resolved" or not issue.get("recheck")
                or issue.get("recheck_video_sha256", video_hash) != video_hash):
            raise ValueError("从问题提取经验须绑定本报告已复核的修复")
        origin.update(issue_id=issue["id"], timecode=string(issue, "timecode"),
                      evidence=string(issue, "recheck"))
    elif item.get("check"):
        check = report_check(item, report)
        origin.update(check=item["check"], evidence=check["evidence"])
    elif not item.get("author_turn"):
        raise ValueError("经验需绑定本版问题、已核检查或作者反馈")
    if rule["category"] == "aesthetic" or item.get("author_turn"):
        origin.update(verified_author(item, turns))
    prior = available.get(rule_key(rule))
    if prior and any(prior[k] != rule[k] for k in RULE_FIELDS):
        raise ValueError("已有规则版本的动作或范围有变化，请使用新版本")
    if not prior and any(x["rule_id"] == rule["rule_id"] and x["version"] >= rule["version"]
                         for x in available.values()):
        raise ValueError("规则新版本须向前递增")
    return dict(rule, origin=origin)


def report_check(item, report):
    name = string(item, "check")
    check = report.get("checks", {}).get(name) or report.get("style_checks", {}).get(name)
    if not isinstance(check, dict) or check.get("status") != "pass":
        raise ValueError(f"本版报告缺少实测通过的 {name} 检查")
    string(check, "evidence")
    return check


def verification(item, assigned, issues, turns, report, first_video, video_hash):
    if type(item.get("version")) is not int or not isinstance(item.get("rule_id"), str):
        raise ValueError("验证须引用稳定规则 ID 和整数版本")
    key = rule_key(item)
    if key not in assigned:
        raise ValueError("下一片验证须引用本方案实际召回的规则及版本")
    outcome = string(item, "outcome")
    if outcome not in OUTCOMES:
        raise ValueError("未知的跨片验证结论")
    result = {"rule_id": key[0], "version": key[1], "outcome": outcome}
    if outcome in {"not_applicable", "pending"}:
        result["reason"] = string(item, "reason")
        return result
    if assigned[key]["origin"]["video_sha256"] == video_hash:
        raise ValueError("复用来源片本身不能作为新的跨片验证")
    if outcome == "checked":
        check = report_check(item, report)
        ids = check.get("rule_ids", [])
        if not isinstance(ids, list) or key[0] not in ids or string(check, "timecode") != string(item, "timecode"):
            raise ValueError("已验结论须对应报告中点名本规则的具体时码检查")
        result.update(check=item["check"], evidence=check["evidence"], timecode=check["timecode"])
    elif outcome == "first_cut_kept":
        if not first_video or item.get("first_cut_sha256") != first_video:
            raise ValueError("首稿保留需要已交付首稿的正确指纹")
        result.update(first_cut_sha256=first_video, **verified_author(item, turns))
    else:
        issue = issues.get(item.get("issue_id"))
        if not issue or issue.get("rule_id") != key[0] or issue.get("rule_version", 1) != key[1]:
            raise ValueError("复发/主动发现必须与本版监督报告内同一规则、版本的问题对应")
        result.update(issue_id=issue["id"], timecode=string(issue, "timecode"), evidence=string(issue, "finding"))
        if outcome == "caught_and_fixed":
            if (issue.get("first_found_by") != "reviewer" or issue.get("status") != "resolved"
                    or report.get("reviewer",{}).get("mode") not in {"self","independent"}
                    or issue.get("recheck_video_sha256", video_hash) != video_hash or not issue.get("recheck")):
                raise ValueError("主动修好需记录由监督首先发现并核实修复")
            result["recheck"] = issue["recheck"]
        else:
            if issue.get("first_found_by") != "author":
                raise ValueError("此问题未记录由作者率先指出")
            result.update(verified_author(item, turns))
    return result


def build_wrap(db, plan, report, signatures, supplemental):
    case, turn, video_hash = plan["case"], plan["turn"], signatures["video_sha256"]
    if (report.get("case", case) != case or report.get("turn", turn) != turn
            or signatures != report.get("artifacts")):
        raise ValueError("结片回写的报告、方案、时间线和实片指纹须一致")
    if not isinstance(supplemental, dict):
        raise ValueError("补充反馈应为对象")
    if supplemental and (supplemental.get("case") != case or supplemental.get("video_sha256") != video_hash):
        raise ValueError("补充反馈须明确引用当前项目与成片指纹")
    existing = all_wraps(db)
    turns, past_findings = project_history(db, case)
    available, issues = rules(db, existing), issue_index(report)
    assigned = {rule_key(r): r for r in plan.get("film_learning", {}).get("checks", [])}
    if "film_learning" in plan:
        matches = db.execute("SELECT payload FROM plans WHERE case_name=? AND recipe=?",(case,plan["recipe"]))
        if not any(hashlib.sha256(row[0].encode()).hexdigest() == signatures["plan_sha256"] for row in matches):
            raise ValueError("新版结片必须使用本库已归档的实际方案")
    for key, r in assigned.items():
        if (key not in available or portable(r) != portable(available[key])
                or same_project(r["origin"], case)):
            raise ValueError("方案引用了未从同库召回的经验，或用来源项目自证")
    in_report = report.get("film_learning", {})
    if not isinstance(in_report, dict):
        raise ValueError("报告 film_learning 应为对象")
    proposed = list(objects(in_report, "lessons")) + objects(supplemental, "lessons")
    for issue in issues.values():
        if issue.get("learning") and issue.get("status") == "resolved":
            proposed.append(dict(issue["learning"], issue_id=issue["id"]))
    learned = []
    for item in proposed:
        learned.append(lesson(item, available, plan, video_hash, issues, turns, report))
    if len({rule_key(r) for r in learned}) != len(learned):
        raise ValueError("同一回写中重复登记规则")
    first = db.execute("SELECT video, phase, turn FROM film_exports WHERE project=? ORDER BY seq LIMIT 1",
                       (case,)).fetchone()
    first_video = first["video"] if first and first["phase"] == "draft" else None
    # A migrated project may have delivered other exports before first-cut tracking existed.
    if first_video and db.execute("SELECT 1 FROM sqlite_master WHERE name='events'").fetchone():
        for old in db.execute("SELECT payload FROM events WHERE json_extract(payload,'$.case')=? ORDER BY seq", (case,)):
            original = json.loads(old[0])
            if original["event_id"] == first["turn"] + "/close":
                break
            if (original["event_id"].endswith("/close")
                    and original.get("lesson","").startswith(("[draft]", "[reviewed]"))):
                first_video = None
                break
    supplied = {}
    for item in objects(in_report, "checks") + objects(supplemental, "checks"):
        key = rule_key(item)
        if key in supplied:
            raise ValueError("同一回写中重复验证规则")
        supplied[key] = verification(item, assigned, issues, turns, report, first_video, video_hash)
    for issue in issues.values():
        key = (issue.get("rule_id"), issue.get("rule_version", 1))
        if key in assigned and key not in supplied:
            owner = issue.get("first_found_by")
            if (owner == "reviewer" and issue.get("status") == "resolved") or (
                    owner == "author" and issue.get("author_turn") and issue.get("author_quote")):
                item = dict(issue, rule_id=key[0], version=key[1], issue_id=issue["id"],
                            outcome="caught_and_fixed" if owner=="reviewer" else "author_found_again")
                supplied[key] = verification(item, assigned, issues, turns, report,
                                             first_video, video_hash)
    for key in assigned:
        if key not in supplied:
            supplied[key] = dict(rule_id=key[0], version=key[1], outcome="pending", reason="未登记本版执行结果")
    return {"format":"pantan.film-wrap.v1","case":case,"turn":turn,"recipe":plan["recipe"],
            "family":plan["family"],"artifacts":signatures,"turns":list(turns.values()),
            "earlier_review_notes":past_findings,
            "issues":[{k:v for k,v in i.items() if k in ("id","timecode","category","first_found_by","finding","owner","rework","status","recheck")}
                      for i in issues.values()],
            "unrouted_issues":[key for key, i in issues.items() if not i.get("rule_id")
                               and not any(r["origin"].get("issue_id") == key for r in learned)],
            "open_checks": [k for k,x in report.get("checks",{}).items() if x.get("status") != "pass"],
            "review_status":report.get("status","not_declared"),
            "author_approval":report.get("author_approval","unreviewed"),"lessons":learned,
            "validations":list(supplied.values())}


def load_wrap(plan_path, timeline_path, video_path, report_path, feedback_path=None):
    from handoff import fingerprint
    from review import probe_media
    plan = json.loads(Path(plan_path).read_text())
    report = json.loads(Path(report_path).read_text())
    media = probe_media(Path(video_path), None)
    if not any(stream.get("codec_type") == "video" for stream in media.get("streams", [])):
        raise ValueError("结片回写必须读取到实际导出的视频轨")
    supplemental = json.loads(Path(feedback_path).read_text()) if feedback_path else {}
    if plan.get("format") != "panyuefei.edit-plan.v1" or not isinstance(report.get("issues"), list):
        raise ValueError("整片回写需要有效的剪辑方案和列明问题的实片监督报告")
    signatures = {key+"_sha256": fingerprint(p)["sha256"] for key,p in
                  (("plan",plan_path),("timeline",timeline_path),("video",video_path))}
    return plan, report, signatures, supplemental


def write_wrap(db, plan, report, signatures, supplemental):
    packet = build_wrap(db, plan, report, signatures, supplemental)
    # Conversation snapshots can grow after closure. Retrying identical evidence reuses the original.
    items = [signatures, report, supplemental]
    if plan.get("studio_workflow", {}).get("protocol") == "pantan.studio.v1":
        from talk_workflow import feedback_for_export_in
        feedback = feedback_for_export_in(db, plan["case"], signatures["video_sha256"])
        if feedback is not None:
            packet["studio_feedback"] = feedback
            items.append(feedback)
    identity = canonical(items)
    token = hashlib.sha256(identity.encode()).hexdigest()
    db.execute("INSERT OR IGNORE INTO film_wraps(project,turn,video,fingerprint,data) VALUES(?,?,?,?,?)",
               (plan["case"],plan["turn"],signatures["video_sha256"],token,canonical(packet)))
    return dict(json.loads(db.execute("SELECT data FROM film_wraps WHERE fingerprint=?", (token,)).fetchone()[0]),
                wrap_id=token)


def wrap_command(args):
    from editor import encode, publish_plan
    inputs = load_wrap(args.plan, args.timeline, args.video, args.report, args.film_feedback)
    with plan_transaction(args.db) as db:
        result = write_wrap(db, *inputs)
        if args.out:
            publish_plan(Path(args.out), encode(result))
    return result


def portable(rule):
    orig = rule["origin"]
    case_key = orig.get("case_sha256") or hashlib.sha256(orig["case"].encode()).hexdigest()
    location = {k:orig[k] for k in ("video_sha256","timecode") if orig.get(k)}
    return {**{k:rule[k] for k in RULE_FIELDS}, "origin":{"case_sha256":case_key, **location}}


def export_rules(args):
    from editor import encode, publish_plan
    with plan_transaction(args.db) as db:
        ruled = rules(db, all_wraps(db))
        selected = []
        for name in dict.fromkeys(args.rule):
            key, sep, version = name.rpartition("@")
            rule = ruled.get((key, int(version))) if sep and version.isdigit() else None
            if not rule or rule["scope"] == "case" or rule["category"] == "project":
                raise ValueError(f"无法移交跨片候选 {name}")
            selected.append(portable(rule))
        body = {"format":"pantan.film-candidates.v1","checks":selected}
        result = {"sha256":hashlib.sha256(canonical(body).encode()).hexdigest(),"packet":body}
        publish_plan(Path(args.out), encode(result))
        return {"out":str(args.out), "rules":len(selected),"sha256":result["sha256"]}


def import_rules(args):
    envelope = json.loads(Path(args.file).read_text())
    body = envelope["packet"]
    if body.get("format") != "pantan.film-candidates.v1" or (
            hashlib.sha256(canonical(body).encode()).hexdigest() != envelope.get("sha256")):
        raise ValueError("跨片候选清单格式或指纹不符")
    with plan_transaction(args.db) as db:
        known = rules(db, all_wraps(db))
        imported = []
        for r in objects(body, "checks"):
            if (set(r) != set(RULE_FIELDS)|{"origin"} or r.get("category") not in CATEGORIES-{"project"}
                    or r.get("stage") not in STAGES or type(r.get("version")) is not int or r["version"] < 1
                    or not re.fullmatch(r"[a-z][a-z0-9_.-]{1,95}", string(r,"rule_id"))
                    or set(r["origin"]) - {"case_sha256","video_sha256","timecode"}
                    or any(not re.fullmatch(r"[a-f0-9]{64}",str(r["origin"].get(f,"")))
                           for f in ("case_sha256","video_sha256")) or string(r,"scope") == "case"):
                raise ValueError("跨片候选的范围、版本或来源无效")
            for field in ("when","action"):
                string(r, field)
            key = rule_key(r)
            if key in known and portable(known[key]) != r:
                raise ValueError("本库存在相同编号版本但内容或来源不同的规则")
            if key not in known:
                db.execute("INSERT INTO film_imports VALUES(?,?,?)", (*key, canonical(r)))
                known[key] = r
                imported.append(f"{key[0]}@{key[1]}")
        return {"imported":imported}


def show(args):
    with plan_transaction(args.db) as db:
        store(db)
        if args.wrap_id:
            row = db.execute("SELECT data,fingerprint FROM film_wraps WHERE project=? AND fingerprint=?",
                             (args.case,args.wrap_id)).fetchone()
        else:
            row = db.execute("SELECT data,fingerprint FROM film_wraps WHERE project=? ORDER BY seq DESC LIMIT 1",
                             (args.case,)).fetchone()
    if not row:
        raise ValueError("此项目尚无所查询的整片回执")
    return dict(json.loads(row["data"]), wrap_id=row["fingerprint"])


def stats(db_path):
    with plan_transaction(db_path) as db:
        packets = all_wraps(db)
    by_project = {}
    recorded_outcomes = {}
    for wrap in packets:
        for check in wrap["validations"]:
            key = (wrap["case"], *rule_key(check))
            recorded_outcomes.setdefault(key, set()).add(check["outcome"])
            previous = by_project.get(key)
            if check["outcome"] != "pending" or previous is None:
                by_project[key] = dict(check, case=wrap["case"], video_sha256=wrap["artifacts"]["video_sha256"])
    counts = {o:0 for o in sorted(OUTCOMES)}
    for check in by_project.values():
        counts[check["outcome"]] += 1
    observed = {name:sum(name in flags for flags in recorded_outcomes.values())
                for name in ("author_found_again", "caught_and_fixed", "first_cut_kept")}
    return {"projects": len({w["case"] for w in packets}), "counts": counts,
            "observed_project_rules":observed, "by_project_rule":list(by_project.values())}
