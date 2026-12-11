"""Freeze two independent, anonymous scene comparisons before revealing the version map."""
import argparse
import json
from pathlib import Path

from cold_review import DIMENSIONS, ITEM_MIN, ROOT, TOTAL_MIN, digest, interval, read, require, words


def votes(ballot, excluded=()):
    films = {f["rank"]: f["duration"] for f in read(ROOT/"references/full-film-study-index.json")["films"]}
    ranks = set()
    for item in ballot["references"]:
        rank = item["rank"]
        require(type(rank) is int and rank in films and rank not in excluded
                and interval(item, films[rank]) and words(item["lesson"]), "参照片时码或借鉴动作无效")
        ranks.add(rank)
    require(len(ranks) >= 2, "每名评审至少参照两条本人终稿")
    result = {}
    for row in ballot["picks"]:
        key = row["id"]
        require(words(key) and key.isascii() and key.isalnum() and key not in result, "匿名编号无效或重复")
        require(row["pick"] in ("X", "Y", "neither") and type(row["revise"]) is bool
                and words(row["risk"]) and words(row["reason"]), "须给出选择、时码依据、取舍及是否返工")
        if row["pick"] == "neither":
            require(row["revise"] and words(row.get("alternative")),
                    "两案退回要写出第三种剪法，并标记返工")
        for variant in ("X", "Y"):
            scores = row[variant]
            require(isinstance(scores, list) and len(scores) == len(DIMENSIONS)
                    and all(type(n) is int and 0 <= n <= 20 for n in scores), "两版都须按五项分别打分")
        result[key] = row
    require(result, "没有匿名片段")
    return result


def decide(rows):
    if any(row["pick"] == "neither" for row in rows):
        return {"release": None, "reasons": ["两案均有缺口，重做第三案并重新独审"],
                "alternatives": [r["alternative"] for r in rows if r["pick"] == "neither"]}
    reasons = []
    if rows[0]["pick"] != rows[1]["pick"]:
        reasons.append("评审分歧")
    scores = [row[row["pick"]] for row in rows]
    if any(sum(s) < TOTAL_MIN for s in scores):
        reasons.append("总分不足")
    if any(min(s) < ITEM_MIN for s in scores):
        reasons.append("单项不足")
    if any(row["revise"] for row in rows):
        reasons.append("仍需返工")
    return {"release": None if reasons else rows[0]["pick"], "reasons": reasons}


def verify(panel, excluded=()):
    require(len(panel["judges"]) == 2 and len(panel["ballots"]) == 2, "需两位独立审片人")
    require(panel["ballots"][0] != panel["ballots"][1], "两份审片意见完全重复")
    names = [s.strip().casefold() for s in panel["judges"]]
    require(all(names) and names[0] != names[1], "评审身份重复")
    a, b = [votes(ballot, excluded) for ballot in panel["ballots"]]
    require(a.keys() == b.keys() == panel["samples"].keys(), "候选与两份独立投票须逐段一一对应")
    return {k: decide([a[k], b[k]]) for k in a}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--media", type=Path, required=True)
    parser.add_argument("--judge", nargs=2, action="append", metavar=("ID", "JSON"), required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    identities, paths = zip(*args.judge)
    require(len(paths) == 2 and digest(paths[0]) != digest(paths[1]), "不能重复提交同一份评分")
    ballots = [read(p) for p in paths]
    ids = votes(ballots[0])
    samples = {k: {v: digest(args.media / (k+v+".mp4")) for v in ("X", "Y")} for k in ids}
    panel = dict(judges=identities, ballots=ballots, samples=samples)
    panel["decisions"] = verify(panel)
    with args.out.open("x", encoding="utf-8") as f:
        json.dump(panel, f, ensure_ascii=False, indent=2)
    print(json.dumps({"sha256": digest(args.out), "decisions": panel["decisions"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
