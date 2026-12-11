"""Resume one speech-led project, including review notes on actual export versions."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys
from urllib.parse import urlsplit

from memory import plan_transaction

FORMAT = "pantan.talk-handoff.v1"
FIELDS = {
    "intake": {"mode", "script", "sources"},
    "logistics": {"item", "status", "evidence"},
    "board": {"board", "done", "pending", "previous", "resolved"},
    "rough": {"board_id", "timeline", "done", "pending", "previous", "resolved"},
    "fine": {"rough_id", "timeline", "done", "pending", "previous", "resolved"},
    "export": {"fine_id", "video", "version", "previous"},
    "feedback": {"version", "origin", "format", "text", "anchor", "screenshot", "document"},
    "applied": {"feedback_id", "version", "change"},
    "verified": {"feedback_id", "version", "review", "evidence"},
    "withdrawn": {"feedback_id", "origin", "text"},
}
FILE_KEYS = {"script", "board", "timeline", "video", "screenshot", "review"}
CHECKS = ("nas", "baidu", "clipto", "editor_handoff", "dual_sync")


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":"))


def text(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("需要填写非空文字")
    return value.strip()


def choice(value, choices):
    if value not in choices:
        raise ValueError(f"{value!r} 应在 {sorted(choices)} 之中")
    return value


def file_ref(value):
    if (not isinstance(value, dict) or set(value) != {"name", "sha256", "bytes"}
            or not re.fullmatch("[a-f0-9]{64}", value["sha256"])
            or type(value["bytes"]) is not int or value["bytes"] <= 0
            or Path(text(value["name"])).name != value["name"]):
        raise ValueError("需要带名称、字节数和 SHA-256 的本地文件凭据")
    return value


def store(db):
    db.execute("""CREATE TABLE IF NOT EXISTS talk_steps (
        seq INTEGER PRIMARY KEY, project TEXT NOT NULL, id TEXT NOT NULL,
        event TEXT NOT NULL, UNIQUE(project,id))""")
    db.execute("""CREATE TABLE IF NOT EXISTS talk_files (
        project TEXT NOT NULL, sha TEXT NOT NULL, local_path TEXT NOT NULL,
        bytes INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, PRIMARY KEY(project,sha))""")


def history(db, case):
    return [json.loads(r[0]) for r in db.execute(
        "SELECT event FROM talk_steps WHERE project=? ORDER BY seq", (case,))]


def path_ref(path, links):
    from handoff import fingerprint
    resolved = Path(path).expanduser().resolve(strict=True)
    stamp = resolved.stat().st_mtime_ns
    item = fingerprint(resolved)
    links.append((item, stamp))
    return {"name": resolved.name, "bytes": item["bytes"], "sha256": item["sha256"]}


def board_index(data):
    if not isinstance(data, dict) or not {"beats","search_queue","motion_library"}.issubset(data):
        return None
    searches = {bid:task for task in data["search_queue"] for bid in task["beats"]}
    result = []
    for beat in data["beats"]:
        bid, visual, motion = beat["id"], beat["visual"], beat["motion"]
        row = {k:beat.get(k) for k in ("id","spoken","start_s","end_s")}
        row.update(visual=visual["decision"], asset_id=visual.get("asset_id"),
                   motion=motion["decision"], templates=[hint["template"] for hint in motion["suggestions"]
                                                        if hint.get("selected")])
        for k in ("sha256","in_s","out_s"):
            if k in visual:
                row[k] = visual[k]
        if bid in searches:
            task = searches[bid]
            what = "补直接证据" if task["purpose"] == "evidence" else "补画面"
            row.update(task=f"{bid} · {what}", sought=task["shot"])
        elif visual["decision"] == "planned_motion":
            row["task"] = f"{bid} · 核验实际渲染动效"
        result.append(row)
    return result


def capture(raw):
    ev = dict(raw)
    links = []
    for key in FILE_KEYS.intersection(ev):
        ev[key] = path_ref(ev[key], links)
    if "sources" in ev:
        if not isinstance(ev["sources"], list):
            raise ValueError("sources 应为本地录音或录像文件列表")
        ev["sources"] = [path_ref(p, links) for p in ev["sources"]]
    if ev.get("kind") == "board":
        if "beat_index" in raw:
            raise ValueError("逐句索引从实际分镜文件提取")
        content = Path(raw["board"]).expanduser().read_bytes()
        if hashlib.sha256(content).hexdigest() != ev["board"]["sha256"]:
            raise ValueError("分镜读取期间发生变化，请重试")
        try:
            data = json.loads(content)
        except (UnicodeDecodeError, json.JSONDecodeError):
            data = None
        index = board_index(data)
        if index is not None:
            ev["beat_index"] = index
    if ev.get("kind") == "verified":
        review = json.loads(Path(raw["review"]).expanduser().read_text())
        ev["review_video_sha256"] = (review.get("artifacts") or {}).get("video_sha256") or review.get("video_sha256")
        if hashlib.sha256(Path(raw["review"]).expanduser().read_bytes()).hexdigest() != ev["review"]["sha256"]:
            raise ValueError("监督记录读取期间发生变化")
    return ev, links


def empty():
    return {"intake": None, "logistics": {}, "board": None, "rough": None, "fine": None,
            "versions": {}, "feedback": {}, "revision": None, "outstanding": []}


def require_id(row, got, label):
    if not row or row["id"] != got:
        raise ValueError(f"{label} 未登记或已被替换，先接回当前工程")


def change(s, e):
    kind = choice(text(e.get("kind")), FIELDS)
    eid = text(e.get("id"))
    allowed = {"id", "kind"} | FIELDS[kind]
    if kind == "board":
        allowed.add("beat_index")
    if kind == "verified":
        allowed.add("review_video_sha256")
    if set(e) - allowed:
        raise ValueError(f"{kind} 有未知字段 {sorted(set(e) - allowed)}")
    for k in FILE_KEYS.intersection(e):
        file_ref(e[k])
    if kind != "intake" and not s["intake"]:
        raise ValueError("口播工程需先登记 intake")
    if kind == "intake":
        if s["intake"]:
            raise ValueError("本工程已登记入口，请沿用原工程")
        choice(e.get("mode"), ("video", "audio", "dual"))
        file_ref(e["script"])
        if not isinstance(e.get("sources"), list) or not e["sources"]:
            raise ValueError("缺少口播原始录音或录像")
        for source in e["sources"]:
            file_ref(source)
        if e["mode"] == "dual" and len({f["sha256"] for f in e["sources"]}) < 2:
            raise ValueError("双系统录制需要相机视频与独立录音两个来源")
        s["intake"] = e
    elif kind == "logistics":
        item = choice(e.get("item"), CHECKS)
        choice(e.get("status"), ("pending", "verified", "unavailable", "not_applicable"))
        text(e.get("evidence"))
        s["logistics"][item] = e
    elif kind in ("board", "rough", "fine"):
        old = s[kind]
        if e.get("previous") != (old["id"] if old else None):
            raise ValueError(f"{kind} 版本已变化，需要引用当前 previous 编号")
        for key in ("done", "pending"):
            if not isinstance(e.get(key), list):
                raise ValueError(f"{key} 应逐项列出")
            for line in e[key]:
                text(line)
        if not e["done"]:
            raise ValueError("需说明本阶段实际已完成什么")
        if kind == "board":
            file_ref(e["board"])
            s["rough"], s["fine"] = None, None
        else:
            previous = "board" if kind == "rough" else "rough"
            require_id(s[previous], e.get(previous+"_id"), previous)
            file_ref(e["timeline"])
        if kind == "rough":
            if s["intake"]["mode"] == "dual" and s["logistics"].get("dual_sync", {}).get("status") != "verified":
                raise ValueError("双系统音画先登记实际同步证据，再登记粗剪")
            s["fine"] = None
        resolved = e.get("resolved", [])
        if not isinstance(resolved,list) or any(x not in s["outstanding"] for x in resolved):
            raise ValueError("resolved 需列出这次已经解决的原待办")
        needs = list(e["pending"])
        for beat in e.get("beat_index", []):
            if "task" in beat:
                needs.append(text(beat["task"]))
        if set(resolved).intersection(needs):
            raise ValueError("同一待办不能同时列为解决和待补")
        s["outstanding"] = list(dict.fromkeys([x for x in s["outstanding"] if x not in resolved] + needs))
        s[kind] = e
    elif kind == "export":
        require_id(s["fine"], e.get("fine_id"), "精剪")
        version = text(e.get("version"))
        if version in s["versions"] or e.get("previous") != s["revision"]:
            raise ValueError("导出版本名已用或前版已更新")
        video = file_ref(e["video"])
        if any(row["video"]["sha256"] == video["sha256"] for row in s["versions"].values()):
            raise ValueError("相同导出文件请沿用已登记版本")
        s["versions"][version] = e
        s["revision"] = version
    elif kind == "feedback":
        fmt = choice(e.get("format"), ("text", "screenshot", "document"))
        choice(e.get("origin"), ("author", "client", "reviewer"))
        for k in ("text", "anchor", "version"):
            text(e.get(k))
        if e["version"] not in s["versions"]:
            raise ValueError("反馈的成片版本尚未登记")
        if ("screenshot" in e) != (fmt == "screenshot") or ("document" in e) != (fmt == "document"):
            raise ValueError("截图意见需附原截图；文档意见需提供文档与批注定位")
        if fmt == "document":
            url = urlsplit(text(e["document"]))
            if url.scheme != "https" or not url.hostname or url.username or url.password:
                raise ValueError("使用私用文档的 HTTPS 链接和 anchor 中的批注位置")
            if re.search(r"(?:^|&)(?:access_token|token|secret|password|pwd|signature)=", url.query, re.I):
                raise ValueError("请使用去掉访问凭据的文档定位链接")
        identity = {k:v for k,v in e.items() if k != "id"}
        for fid,note in s["feedback"].items():
            if identity == {k:v for k,v in note["source"].items() if k != "id"}:
                raise ValueError(f"这条意见已登记为 {fid}，请引用原编号")
        s["feedback"][eid] = {"source": e, "status": "open"}
    else:
        fid = text(e.get("feedback_id"))
        note = s["feedback"].get(fid)
        if not note or note["status"] == "withdrawn":
            raise ValueError("反馈编号无效或已撤回")
        if kind == "withdrawn":
            if e.get("origin") != note["source"]["origin"]:
                raise ValueError("撤回需登记原反馈方的意见")
            text(e.get("text"))
            note.update(status="withdrawn", withdrawal=e)
        else:
            version = text(e.get("version"))
            if version != s["revision"] or version == note["source"]["version"]:
                raise ValueError("修改与复核须绑定较新的当前导出")
            versions = list(s["versions"])
            if versions.index(version) <= versions.index(note["source"]["version"]):
                raise ValueError("返工版本须晚于被批注的导出")
            if kind == "applied":
                text(e.get("change"))
                note.update(status="applied", application=e)
                note.pop("verification", None)
            else:
                if note["status"] != "applied" or note["application"]["version"] != version:
                    raise ValueError("先登记本版实际改动，再对本版复核")
                text(e.get("evidence"))
                file_ref(e["review"])
                if e["review_video_sha256"] != s["versions"][version]["video"]["sha256"]:
                    raise ValueError("复核报告绑定的导出与当前版本不同")
                note.update(status="verified", verification=e)


def resources(events):
    refs = {}
    for event in events:
        for file in [*(event[k] for k in FILE_KEYS.intersection(event)), *event.get("sources", [])]:
            refs[file["sha256"]] = file
    return refs


def project_state(events):
    state = empty()
    for event in events:
        change(state, event)
    return state


def summary(state):
    live = state["versions"].get(state["revision"])
    stages = [("board","分镜与逐句找素材"),("rough","完成粗剪时间线"),("fine","字幕、配乐及动效精剪")]
    next_step = next((label for key,label in stages if not state[key]), None)
    unresolved = [fid for fid,note in state["feedback"].items() if note["status"] not in ("verified","withdrawn")]
    carry = [fid for fid,note in state["feedback"].items() if note["status"] == "verified"
             and note["verification"]["version"] != state["revision"]]
    unresolved += carry
    if not next_step:
        if not live or live["fine_id"] != state["fine"]["id"]:
            next_step = "导出并登记本次精剪版本"
        elif unresolved:
            next_step = "处理或复核本片仍开放的反馈"
        else:
            next_step = "用实际导出的本版完成独立审片与结片回写"
    done = list(dict.fromkeys(x for k in ("board","rough","fine") if state[k] for x in state[k]["done"]))
    return {"revision":state["revision"], "next_step":next_step, "pending":state["outstanding"],
            "done":done, "open_feedback":unresolved, "recheck_on_latest":carry}


def brief_resume_in(db, case):
    store(db)
    events = history(db, case)
    if not events:
        return None
    state = project_state(events)
    return dict(summary(state), case=case, mode=state["intake"]["mode"],
                checkpoints={k:state[k]["id"] for k in ("board","rough","fine") if state[k]},
                logistics={item:e["status"] for item,e in state["logistics"].items()})


def resume_in(db, case):
    store(db)
    events = history(db, case)
    if not events:
        return None
    state = project_state(events)
    refs = resources(events)
    local = {}
    for ind, path, size, stamp in db.execute(
            "SELECT sha,local_path,bytes,mtime_ns FROM talk_files WHERE project=?", (case,)):
        try:
            stat = Path(path).stat()
            if stat.st_size == size and stat.st_mtime_ns == stamp:
                local[ind] = path
        except OSError:
            pass
    return dict(state, **{k:v for k,v in summary(state).items() if k not in state}, case=case,
                files=[dict(ref,local_path=local.get(key),available=key in local) for key,ref in refs.items()])


def feedback_for_export_in(db, case, video_sha):
    """Comments known in this version's review cycle. Author selections stay separate."""
    store(db)
    events = history(db,case)
    snap = []
    version = None
    for e in events:
        if e["kind"] == "export":
            if version is not None:
                break
            if e["video"]["sha256"] == video_sha:
                version = e["version"]
        snap.append(e)
    if version is None:
        return None
    notes = []
    for fid,note in project_state(snap)["feedback"].items():
        source = note["source"]
        row = {key:source[key] for key in ("version","origin","format","text","anchor")}
        row.update(id=fid,status=note["status"])
        for key,field in (("application","change"),("verification","evidence"),("withdrawal","text")):
            if key in note:
                item = note[key]
                row[key] = {k:item[k] for k in ("version",field) if k in item}
        notes.append(row)
    return {"version":version,"video_sha256":video_sha,"feedback":notes}


def projects(args):
    with plan_transaction(args.db) as db:
        store(db)
        cases = [r[0] for r in db.execute("SELECT project FROM talk_steps GROUP BY project ORDER BY MAX(seq) DESC")]
        rows = []
        for case in cases:
            s = brief_resume_in(db,case)
            rows.append({"case":case,"revision":s["revision"],"next_step":s["next_step"],
                         "pending_count":len(s["pending"])+len(s["open_feedback"])})
        return rows


def release_gaps_in(db, case, sha):
    s = resume_in(db, case)
    if not s:
        return []
    active = s["versions"].get(s["revision"])
    gaps = []
    if not active or not s["fine"] or active["fine_id"] != s["fine"]["id"] or active["video"]["sha256"] != sha:
        gaps.append("口播台账尚未绑定此次精剪的实际导出")
    gaps.extend("口播反馈待处理或复核："+f for f in s["open_feedback"])
    gaps.extend("口播项目尚有待办："+p for p in s["pending"])
    return gaps


def add_links(db, case, links):
    for item, stamp in links:
        db.execute("INSERT OR REPLACE INTO talk_files VALUES(?,?,?,?,?)",
                   (case,item["sha256"],item["path"],item["bytes"],stamp))


def save(args):
    raw = json.loads(Path(args.file).read_text())
    event, links = capture(raw)
    case = text(args.case)
    with plan_transaction(args.db) as db:
        store(db)
        events = history(db, case)
        previous = next((x for x in events if x["id"] == event["id"]), None)
        if previous is None:
            change(project_state(events), event)
            db.execute("INSERT INTO talk_steps(project,id,event) VALUES(?,?,?)", (case,event["id"],canonical(event)))
        elif previous != event:
            raise ValueError("此事件编号已用于不同内容，修改须使用新编号")
        add_links(db, case, links)
        return {"case":case,"id":event["id"],"inserted":previous is None}


def resume(args):
    with plan_transaction(args.db) as db:
        return resume_in(db, args.case) or {"case":args.case,"registered":False}


def pack(args):
    from editor import publish_plan
    with plan_transaction(args.db) as db:
        store(db)
        events = history(db,args.case)
    if not events:
        raise ValueError("未找到这个口播项目")
    data = {"format":FORMAT,"case":args.case,"events":events}
    packet = {"payload":data,"sha256":hashlib.sha256(canonical(data).encode()).hexdigest()}
    out = Path(args.out).expanduser().resolve()
    out.parent.mkdir(parents=True,exist_ok=True)
    publish_plan(out, json.dumps(packet, ensure_ascii=False, indent=2)+"\n")
    return {"out":args.out,"sha256":packet["sha256"],"events":len(events)}


def restore(args):
    packet = json.loads(Path(args.file).read_text())
    data = packet["payload"]
    if (data["format"] != FORMAT or data["case"] != args.case or not isinstance(data["events"], list)
            or not data["events"] or hashlib.sha256(canonical(data).encode()).hexdigest() != packet["sha256"]):
        raise ValueError("包指纹、项目或格式不符")
    incoming = data["events"]
    if len({e["id"] for e in incoming}) != len(incoming):
        raise ValueError("接力包中有重复的事件编号")
    project_state(incoming)
    with plan_transaction(args.db) as db:
        store(db)
        current = history(db,args.case)
        shared = min(len(current),len(incoming))
        if current[:shared] != incoming[:shared]:
            raise ValueError("两边已产生不同的修改；保留两个接力包，按具体批注合并")
        for e in incoming[len(current):]:
            db.execute("INSERT INTO talk_steps(project,id,event) VALUES(?,?,?)",(args.case,e["id"],canonical(e)))
        return {"case":args.case,"added":max(0,len(incoming)-len(current)),"state":resume_in(db,args.case)}


def link(args):
    links = []
    ref = path_ref(args.file, links)
    with plan_transaction(args.db) as db:
        store(db)
        if ref["sha256"] not in resources(history(db,args.case)):
            raise ValueError("文件指纹与项目内已登记的文件不同")
        add_links(db,args.case,links)
    return ref


def add_commands(sub):
    actions = {"talk-save":save,"talk-resume":resume,"talk-export":pack,"talk-import":restore,"talk-link":link,"talk-projects":projects}
    for name in actions:
        parser = sub.add_parser(name, help={
            "talk-save":"保存口播制作检查点或版本反馈","talk-resume":"接回该项目的下一步、待办和意见",
            "talk-export":"将单项目接力索引存到私用文件","talk-import":"将同项目接力索引恢复到另一账本",
            "talk-link":"挂回迁移后指纹匹配的本地原件","talk-projects":"查找可接手的口播工程"}[name])
        if name != "talk-projects":
            parser.add_argument("--case",required=True)
        if name in ("talk-save","talk-import","talk-link"):
            parser.add_argument("--file",required=True)
        if name == "talk-export":
            parser.add_argument("--out",required=True)
    return actions


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db")
    actions = add_commands(parser.add_subparsers(dest="command",required=True))
    opts = parser.parse_args()
    try:
        print(json.dumps(actions[opts.command](opts),ensure_ascii=False,indent=2,allow_nan=False))
    except (KeyError, ValueError, TypeError, OSError, sqlite3.Error) as exc:
        sys.exit(str(exc))
