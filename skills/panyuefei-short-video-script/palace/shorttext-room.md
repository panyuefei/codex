# Shorttext Room

## 适用任务

- 用户要科技产业批评类图文、短图文、朋友圈式判断、饭局/访谈/私信/出差后的观察。
- 用户说“不一定拍视频”“做图文”“这套适合图文”。
- 选题需要观点密度和截图传播，不需要分镜和拍摄方案。

## 必读顺序

1. `context/panyuefei-profile.md`
2. `context/voice.md`（怎么想）
3. `references/short-text-mode.md`
4. `references/tech-industry-critique.md`（科技产业批评时）
5. 用户素材、事实边界和相关记忆

## 运行路线

1. 从真实场景开头，不从行业背景开头。
2. 把个人观感转成共同焦虑。
3. 用 6-10 个编号判断推进，每条第一句必须是判断。
4. 中段补商业账本、产品逻辑、平台机制或组织惯性。
5. 给一个能转述的概念名或状态判断。
6. 结尾用行动暗号，不喊口号。

## 必须产出

- 标题。
- 现场开头。
- 6-10 个编号判断。
- 概念命名或状态判断。
- 行动暗号或转发语。

## 常见坑

- 把短图文写成短视频口播。
- 输出括号画面、分镜、P0/P1/P2、口播提示。
- 编号段像小标题，第一句没有判断。
- 写成公众号长文摘要。

## 打回条件

- 没有现场感。
- 没有编号判断。
- 形态混入短视频分镜或公众号结构。
- 判断太软，没有截图传播价值。

## 工具入口

```bash
node content-agentic/bin/workbench.mjs start "选题" --type shorttext
node content-agentic/bin/draft.mjs <run_id> --input <shorttext.md> --write
node content-agentic/bin/review.mjs <run_id> --write
node content-agentic/bin/ops.mjs <run_id> --write
node content-agentic/bin/publish.mjs <run_id> --platforms "短图文" --write
```

建任务时写 `--type shorttext` 或 `--platforms "短图文"` 都会进短图文路线。这条路线上 `draft.mjs` 写回后直接推进到审核，不经过主创和编导。正文自己写好再用 `--input` 写回；不带 `--input` 时它会拿固定句子填出一篇模板稿，只能看结构，不能交付。`publish.mjs` 要写明 `--platforms "短图文"` 才输出 `shorttext.md`。
