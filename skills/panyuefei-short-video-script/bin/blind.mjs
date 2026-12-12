#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { extractFinalScript } from "../lib/script-integrity.mjs";
import { loadCoreIndex, readCoreSample } from "../lib/style-fingerprint.mjs";
import {
  BLIND_LINE_PREFIX,
  VOICES,
  blindHash,
  buildRound,
  createRng,
  formatBlindLine,
  pickReferencePairs,
  scoreRounds,
  summarizeBlind,
  toBlindText,
} from "../lib/blind-compare.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = path.join(rootDir, "runs");

function usage() {
  return `用法:
  node content-agentic/bin/blind.mjs pack <脚本文件 | 任务目录 | run_id> --voice <嗓音> [选项]   打包盲比材料
  node content-agentic/bin/blind.mjs pack --core <编号> [选项]                                   拿一篇核心样本当待审稿，校准评审
  node content-agentic/bin/blind.mjs reveal <盲比目录 | 任务目录 | run_id> [--write]             揭晓评审结果

pack 选项:
  --voice 实测亲历|个人宣言|热点爆发   本稿对标哪种嗓音（必填；见 references/style-constitution.md 2.13）
  --form 产品实测                      同形态的核心样本优先当对标稿
  --commercial / --self                商单 / 自选题，同属性的优先
  --rounds 3                           轮数，每轮换一对对标稿
  --exclude 2,45                       不拿这几篇当对标稿（写稿时照着读过的那两篇）
  --out <目录>                         输出目录；任务默认 <任务目录>/blind，文件默认 <文件名>.blind
  --seed <整数>                        固定随机数，复现用
  --force                              覆盖已有的盲比目录

通用选项:
  --write       reveal 时把结果写入 result.json、result.md；是任务目录的还会写进 status.json 和工作台审核区块的“盲比”一行
  --json        输出 JSON

说明:
  每一轮把待审稿和 2 篇同嗓音的核心样本剥成纯口播、打乱成 A/B/C，写成一份评审材料。
  评审材料放在系统临时目录里，和对照表（key.json）不在一处。评审要另起独立上下文：
  一轮一个子代理，只告诉它“读这个文件，照里面的要求做”，不给任务背景，不说哪篇是待审稿。
  子代理会把结果写到评审材料旁边的 verdict.json；它没写成的话，把回复原样存到盲比目录的 verdict-N.json。

判定（口径来自 121 轮校准：AI 稿 50 轮被认出 48 轮；核心样本自己当待审稿 71 轮也被认出 26 轮，但“把握高”的只有 3 轮）:
  不通过   至少 2 轮，每一轮都被认出，其中至少一轮评审把握“高”。照露馅句回修，缺的素材找老潘要。
  存疑     没到不通过，但有一轮被认出且把握“高”，或被认出的轮数超过三分之一。不等于通过：先读露馅句，拿不准就重跑。
  通过     其余。通过只说明评审没挑出它，不等于老潘认。
  少于 3 轮区分力不够，默认 3 轮不要往下调。`;
}

function parseArgs(argv) {
  const args = {
    command: "",
    target: "",
    voice: "",
    form: "",
    commercial: null,
    rounds: 3,
    exclude: [],
    out: "",
    seed: null,
    core: null,
    force: false,
    write: false,
    json: false,
    help: false,
  };
  const rest = [...argv];
  const value = (flag) => {
    const next = rest.shift();
    if (!next || next.startsWith("--")) throw new Error(`${flag} 需要一个值`);
    return next;
  };
  while (rest.length) {
    const item = rest.shift();
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--json") args.json = true;
    else if (item === "--write") args.write = true;
    else if (item === "--force") args.force = true;
    else if (item === "--commercial") args.commercial = true;
    else if (item === "--self") args.commercial = false;
    else if (item === "--voice") args.voice = value(item);
    else if (item === "--form") args.form = value(item);
    else if (item === "--out") args.out = value(item);
    else if (item === "--rounds") args.rounds = Number(value(item));
    else if (item === "--seed") args.seed = Number(value(item));
    else if (item === "--core") args.core = Number(value(item));
    else if (item === "--exclude") {
      args.exclude = value(item)
        .split(/[,，、\s]+/)
        .filter(Boolean)
        .map(Number);
    } else if (!args.command) args.command = item;
    else if (!args.target) args.target = item;
    else throw new Error(`未知参数：${item}`);
  }
  if (!Number.isInteger(args.rounds) || args.rounds < 1 || args.rounds > 9) throw new Error("--rounds 要在 1 到 9 之间");
  if (args.exclude.some((seq) => !Number.isInteger(seq))) throw new Error("--exclude 写核心样本编号，用逗号隔开");
  return args;
}

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function resolvePath(input) {
  const found = [path.resolve(process.cwd(), input), path.join(runsDir, input)].find((item) => fs.existsSync(item));
  if (!found) throw new Error(`找不到：${input}`);
  return found;
}

function readScript(found) {
  if (fs.statSync(found).isDirectory()) {
    const script = extractFinalScript(fs.readFileSync(path.join(found, "workbench.md"), "utf8"));
    if (!script) throw new Error("工作台里还没有【终稿】。");
    return script;
  }
  const text = fs.readFileSync(found, "utf8");
  return text.includes("【终稿】") ? extractFinalScript(text) : text;
}

function pack(args) {
  const index = loadCoreIndex();
  let script;
  let found = "";
  let voice = args.voice;
  let form = args.form;
  let commercial = args.commercial;
  const exclude = [...args.exclude];

  if (args.core !== null) {
    const item = index.items.find((entry) => entry.seq === args.core);
    if (!item) throw new Error(`核心样本里没有 ${args.core}。`);
    script = readCoreSample(item.seq);
    voice = voice || item.voice;
    form = form || item.form;
    if (commercial === null) commercial = item.commercial;
    exclude.push(item.seq);
  } else {
    if (!args.target) throw new Error("要给出待审稿：脚本文件、任务目录或 run_id。");
    found = resolvePath(args.target);
    script = readScript(found);
  }
  if (!voice) throw new Error(`要用 --voice 说明本稿对标哪种嗓音：${VOICES.join("、")}`);

  const candidateText = toBlindText(script);
  if ([...candidateText.replace(/\s/g, "")].length < 300) throw new Error("待审稿口播不到 300 字，做盲比没有意义。");

  const outDir = args.out
    ? path.resolve(process.cwd(), args.out)
    : args.core !== null
      ? path.resolve(process.cwd(), `core-${String(args.core).padStart(3, "0")}.blind`)
      : fs.statSync(found).isDirectory()
        ? path.join(found, "blind")
        : path.join(path.dirname(found), `${path.basename(found, path.extname(found))}.blind`);
  if (fs.existsSync(path.join(outDir, "key.json"))) {
    if (!args.force) throw new Error(`${outDir} 里已经有一次盲比。稿子改过要重做的话加 --force。`);
    fs.rmSync(outDir, { recursive: true, force: true });
  }

  const seed = Number.isInteger(args.seed) ? args.seed : crypto.randomInt(2 ** 31);
  const rng = createRng(seed);
  const pairs = pickReferencePairs({ voice, form, commercial, exclude, rounds: args.rounds, rng, index });
  // 评审材料一轮一个系统临时目录：评审拿到的路径旁边没有对照表，也没有别的轮次
  // （两轮都出现的那一篇就是待审稿）。盲比目录里另存一份留档。
  const rounds = pairs.map((refs, offset) => {
    const judgeDir = fs.mkdtempSync(path.join(os.tmpdir(), "blind-"));
    const built = buildRound({ round: offset + 1, candidateText, refs, rng, verdictFile: path.join(judgeDir, "verdict.json") });
    return { ...built, prompt_file: path.join(judgeDir, "round.md"), verdict_file: path.join(judgeDir, "verdict.json") };
  });

  fs.mkdirSync(path.join(outDir, "judge"), { recursive: true });
  for (const round of rounds) {
    fs.writeFileSync(round.prompt_file, `${round.prompt}\n`);
    fs.writeFileSync(path.join(outDir, "judge", `round-${round.round}.md`), `${round.prompt}\n`);
  }
  fs.writeFileSync(path.join(outDir, "candidate.txt"), `${candidateText}\n`);
  writeJson(path.join(outDir, "key.json"), {
    created_at: new Date().toISOString(),
    target: args.core !== null ? `core:${args.core}` : found,
    calibration: args.core !== null,
    voice,
    form,
    commercial,
    seed,
    script_hash: blindHash(script),
    rounds: rounds.map(({ round, labels, candidate_label, verdict_file }, offset) => ({
      round,
      refs: pairs[offset],
      labels,
      candidate_label,
      verdict_file,
    })),
  });

  return {
    out_dir: outDir,
    voice,
    seed,
    rounds: rounds.map((round, offset) => ({
      round: round.round,
      refs: pairs[offset],
      prompt_file: round.prompt_file,
      verdict_file: round.verdict_file,
    })),
  };
}

function resolveBlindDir(input) {
  const found = resolvePath(input);
  const candidates = [found, path.join(found, "blind")];
  const dir = candidates.find((item) => fs.existsSync(path.join(item, "key.json")));
  if (!dir) throw new Error(`${found} 里没有盲比材料（key.json）。先跑 pack。`);
  return dir;
}

function reveal(args) {
  if (!args.target) throw new Error("要给出盲比目录、任务目录或 run_id。");
  const dir = resolveBlindDir(args.target);
  const key = readJson(path.join(dir, "key.json"));
  if (!key) throw new Error("key.json 读不出来。");
  const candidateText = fs.readFileSync(path.join(dir, "candidate.txt"), "utf8");

  const verdicts = {};
  for (const entry of key.rounds) {
    const saved = path.join(dir, `verdict-${entry.round}.json`);
    const file = [saved, entry.verdict_file].filter(Boolean).find((item) => fs.existsSync(item));
    if (!file) continue;
    verdicts[entry.round] = fs.readFileSync(file, "utf8");
    // 临时目录会被系统清掉，写入时把评审原话留一份在盲比目录。
    if (args.write && file !== saved) fs.copyFileSync(file, saved);
  }
  const result = scoreRounds({ key, verdicts, candidateText });

  // 打包之后稿子又改过，这次盲比就不算数了。
  let stale = false;
  if (!key.calibration && fs.existsSync(key.target)) {
    try {
      stale = blindHash(readScript(key.target)) !== key.script_hash;
    } catch {
      stale = false;
    }
  }

  const output = {
    blind_dir: dir,
    target: key.target,
    calibration: Boolean(key.calibration),
    voice: key.voice,
    stale,
    summary: summarizeBlind(result),
    ...result,
    verdict: stale ? "stale" : result.verdict,
  };

  if (args.write) {
    writeJson(path.join(dir, "result.json"), { checked_at: new Date().toISOString(), ...output });
    fs.writeFileSync(path.join(dir, "result.md"), `${formatResult(output)}\n`);
    const statusPath = path.join(path.dirname(dir), "status.json");
    const status = path.basename(dir) === "blind" ? readJson(statusPath) : null;
    if (status && !key.calibration) {
      const blindCompare = {
        verdict: output.verdict,
        complete: output.complete,
        caught: output.caught,
        caught_high: output.caught_high,
        judged: output.judged,
        total: output.total,
        voice: key.voice,
        stale,
        script_hash: key.script_hash,
        checked_at: new Date().toISOString(),
      };
      writeJson(statusPath, { ...status, blind_compare: blindCompare, updated_at: new Date().toISOString() });
      // 审核区块里已经有盲比那一行的话，同步成这次的结果，工作台上不留“还没做”。
      const workbenchPath = path.join(path.dirname(dir), status.workbench || "workbench.md");
      if (fs.existsSync(workbenchPath)) {
        const workbench = fs.readFileSync(workbenchPath, "utf8");
        const updated = workbench
          .split("\n")
          .map((line) => (line.startsWith(BLIND_LINE_PREFIX) ? formatBlindLine(blindCompare) : line))
          .join("\n");
        if (updated !== workbench) fs.writeFileSync(workbenchPath, updated);
      }
    }
  }
  return output;
}

function formatResult(output) {
  const lines = [`盲比（${output.voice}）：${output.summary}`];
  if (output.stale) lines.push("打包之后稿子改过，这次结果不算数，重新 pack。");
  for (const round of output.rounds) {
    const refs = round.refs.map((seq) => String(seq).padStart(3, "0")).join("、");
    if (!round.judged) {
      lines.push(`- 第 ${round.round} 轮（对标 ${refs}）：还没评`);
      continue;
    }
    const picked = round.caught ? "认出了待审稿" : `选的是核心样本 ${String(round.picked_source).padStart(3, "0")}`;
    lines.push(`- 第 ${round.round} 轮（对标 ${refs}）：${picked}，把握${round.confidence || "未填"}`);
    for (const tell of round.tells) {
      lines.push(`  · ${tell.verbatim ? "" : "（评审改写过，原文里没有这句）"}${tell.quote}`);
      if (tell.why) lines.push(`    ${tell.why}`);
    }
    for (const item of round.missing) lines.push(`  · 缺：${item}`);
  }
  return lines.join("\n");
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.command) {
    console.log(usage());
    process.exit(0);
  }
  if (args.command === "pack") {
    const result = pack(args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`盲比材料已生成：${result.out_dir}（${result.voice}，${result.rounds.length} 轮）`);
      for (const round of result.rounds) console.log(`  第 ${round.round} 轮：${round.prompt_file}`);
      console.log("");
      console.log("下一步：一轮起一个独立子代理，只说“读这个文件，照里面的要求做”；都评完后跑 reveal。");
    }
  } else if (args.command === "reveal") {
    const result = reveal(args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(formatResult(result));
  } else {
    throw new Error(`未知命令：${args.command}`);
  }
} catch (error) {
  console.error(error.message);
  console.error("");
  console.error(usage());
  process.exit(1);
}
