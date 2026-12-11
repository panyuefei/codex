# 私人 GPT 插件的调用与升级

账号展示名为“剪辑 agent”。只给脚本或素材时，按当前任务处理剪辑、改片、拉片或监督。若 ChatGPT 当前运行环境能执行 Python，将本插件技能作为工作目录。先运行 `scripts/editor.py begin`，自动装入随包的作者长期规则。用户电脑上的源片、Clipto、剪映工程和设备授权由实际可用的本机连接提供。没有素材的会话先落实分镜、缺片表和审片标准，等材料可访问后续作；将本机路径视作来源标记。

## 每轮与每次发布

- 每轮以本轮参与者、决定或实际文件、观察与下次动作做交接，再按总管的 `finish` 规则收尾。按编辑器的回执操作保存在当前工作区。新运行环境先恢复上次回执并检查未结事项。有私有账户插件写权限时，可把去掉原素材路径、原始对话、个人凭据和客户信息的回收摘要追加到本插件的 `skills/panyuefei-video-editor/references/receipts/`。每次有可写的账户工具时，收尾后由总管完成这一步。先导出完整本地回执，再用 `scripts/cloud_receipt.py --receipt 本轮.json --summary 云用摘要.json --out references/receipts/轮次.json` 生成私有发布件。摘要显式写 case、turn、intent、outcome、approved_for_private_release=true，以及 entries 内每位 role、participant、observation、decision、next。逐项改写去敏后，保留真实判断的含义。工具用固定文本替代原话，用匿名序号替代文件名，核对全员及指纹；打包器拒绝未按此流程处理的回执。用轮次稳定 ID 和同名同内容去重。每次发布携带导出回执格式和内容校验码；干净环境的 begin 会自动恢复已发布回执，同一端已有原始封版时跳过副本。无持久写接口时将回执作为文件交付，明确是否只在本次会话保存。
- 用户明确的长期偏好、已验证方法和真正执行的代码改动才进入可复用规则。由维护端更新技能、角色或 `references/`。本机规则账本有改动时用 `python3 scripts/portable_rules.py export` 导出允许打包的规则、模板决策及外部方法。查阅新内容后从干净临时数据库试运行；保留用户后续撤回和同一真实案例的适用范围。
- 在原账户插件上先用 Plugin Creator 的 `get_plugin_files` 读当前 `plugin_id`、`current_release_id`、`plugin.json` 和将改的文件。包内源文件和本机版本有分叉时先合并；由 [云端插件身份](cloud-identity.json) 与当前账号实读比对，名称及账号可见性须相符。发布相同身份的更高版本，禁止另外创建同名插件。`scripts/package_plugin.py --base-manifest 云端当前清单.json --version 1.2.3 --out /可用目录/剪辑agent.zip` 从当前技能生成完整包；已有云端文件按原路径保留，修改过的源文件先对齐。新版本只存某轮回执时，可用只含原清单和新回执的增量包。
- 用 `update_plugin` 传同一 `plugin_id` 与读到的 `expected_release_id`。遇到版本冲突，重新读回差异并合并。保存成功后读回版本、入口和实际变动的资源或回执，再登记为云端生效。若发布失败，记录待同步的版本和持久文件；重新打开时先查已经存在的发布，成功的上传不重复。
