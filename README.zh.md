# plugin4review

[English](README.md) · **中文**

让一个编程助手负责设计和实现，另一个独立审查代码。插件通过本机安装的 CLI 调用审查工具，共用一套 Node.js 运行时。

| 你使用的工具 | 可选审查工具 | 审查命令 |
| --- | --- | --- |
| [Codex](#在-codex-中审查代码) | pi、Antigravity（agy）或 Devin | `$pi:review`、`$agy:review`、`$devin:review` |
| [Claude Code](#在-claude-code-中安装插件) | pi、Antigravity（agy）或 Devin | `/pi:review`、`/agy:review`、`/devin:review` |
| [pi](#在-pi-中使用-agy-或-devin) | Antigravity（agy）或 Devin | `/agy-review`、`/devin-review` |

Codex 和 Claude Code 都用 `pi`、`agy`、`devin` 作为插件名。源码目录保留宿主前缀，例如 `plugins/codex-pi/`、`plugins/cc-agy/` 和 `pi-packages/pi-devin/`。已安装旧版的用户请参阅[升级说明](#从带前缀的插件名升级)。

## 在 Codex 中审查代码

Codex 负责设计、实现、测试和修复。你可以选择本机的 CLI 独立进行只读审查。仅要求审查时，Codex 会报告问题、严重程度、文件位置和修改建议。要求实现或修复时，Codex 会核实问题、修复确认的缺陷、重跑测试，并可再请同一工具复审一次。

### 安装

准备好 Git、Node.js 18.18 或更高版本、支持[插件](https://developers.openai.com/plugins/build/plugins)的 Codex CLI 和要使用的审查工具。

| 审查工具 | 检查账号 | 在 Codex 中发起审查 |
| --- | --- | --- |
| [pi](https://pi.dev) | 在 pi 中用 `/model` 选择模型，再运行 `pi auth check` | `$pi:review` |
| Antigravity（agy） | 运行 `agy usage`。若无法获取额度摘要，可用一次小范围审查确认是否可用。 | `$agy:review` |
| [Devin](https://docs.devin.ai/cli/reference/commands) | 运行 `devin auth status` | `$devin:review` |

只需添加一次插件市场，再按需执行对应的安装命令。三个插件可以同时安装。

```bash
codex plugin marketplace add suchasplus/plugins4ca
codex plugin add pi@plugin4review
codex plugin add agy@plugin4review
codex plugin add devin@plugin4review
```

如果已在本地克隆仓库，可将第一条命令换成 `codex plugin marketplace add /absolute/path/to/plugins4ca`，无需手动构建。安装后，在要审查的项目里启动新的 Codex 会话。沙箱可能会要求你授权访问审查工具或插件状态目录。

### 发起审查

在 Codex 里输入 `$` 选择技能，或直接用自然语言说明需求。以下每行都是一条独立请求。查询或取消任务时，请使用发起审查时的插件前缀。

```text
$pi:review setup
$pi:review --effort high
$agy:review setup
$agy:review adversarial-review --base main --background
$agy:review status <job-id>
$agy:review result <job-id>
$agy:review cancel <job-id>
$devin:review setup
$devin:review
$devin:review 设计并实现分页功能，写好测试后让 Devin 审查，再修复确认的问题。
$devin:review --scope working-tree --no-web
$devin:review adversarial-review --base main --background 重点检查重试设计
```

- **审查范围** 默认优先检查已暂存、未暂存和未被 Git 忽略的未跟踪文件。工作区干净时，自动检测基准分支。`--base main` 只检查从共同祖先到当前 `HEAD` 的提交。如果要同时覆盖已提交和未提交的改动，请分别审查两个范围。
- **审查模式** 普通审查查找本次变更新引入或加重的问题。`adversarial-review` 侧重质疑设计假设、失败路径和取舍。两种模式都可用 `--model <id>` 选择模型，也可附上关注点。
- **后台任务** 默认等待审查完成。加上 `--background` 后，用返回的任务 ID 查询状态、查看结果或取消任务。CLI 启动后，阶段从 `starting` 变为 `reviewing`。Devin 可能直到结束才输出报告。
- **推理强度** pi 和 agy 均支持 `--effort`，例如 `--effort high`。pi 插件将其转换为 `--thinking`，agy 插件直接传递 `--effort`。
- **Devin 网页搜索** 默认遵循 Devin 的设置。单次审查加 `--no-web` 可禁用网页搜索和 URL 抓取。执行 `$devin:review setup --no-web` 可将此偏好保存到当前仓库，同时作用于手动审查和自动审查。`$devin:review setup --web` 恢复默认行为，保留用户原有的权限限制。
- **数据与用量** 代码会发送给所选工具配置的模型服务，并计入用量。Devin 使用 `--no-web` 时也需要调用模型。审查前请检查未跟踪文件是否包含密钥等敏感信息。
- **Devin 工作区信任** 建议先在该仓库运行一次 `devin`，交互确认是否信任项目配置。也可显式执行 `$devin:review setup --trust-workspace`，让插件在这个仓库跳过 Devin 的信任提示并加载项目配置。使用 `--untrust-workspace` 撤销。
- **本地状态** 每个插件单独保存任务、结果和仓库设置，与 Claude Code 相互独立。默认使用 `$XDG_STATE_HOME/codex-<id>`，未设置该变量时使用 `~/.local/state/codex-<id>`。可通过[配置](#配置)修改路径。

### 可选的自动审查

三个插件的自动审查默认关闭，分别配置。以下示例中的 `devin` 可换成 `pi` 或 `agy`。在 Codex 的 `/hooks` 中检查并信任插件的 `UserPromptSubmit` 和 `Stop` 两个钩子，然后在目标仓库启用。

```text
$devin:review setup --enable-review-gate
```

从下一轮开始，钩子会比较提交请求时和本轮结束时的 Git 状态。没有变化就跳过。有变化时，所选审查工具会收到 Git 变更信息和 Codex 最后一条回复。Git 差异可能包括此前未提交或其他人同时进行的修改，钩子不会猜测是谁用了哪些工具。

如果审查工具发现阻塞问题，Codex 会继续一轮核实并处理。审查失败时只显示警告，避免反复重试。使用 `$devin:review setup --disable-review-gate` 关闭自动审查。

## 在 Claude Code 中安装插件

安装 Git、Node.js 18.18 或更高版本，以及要使用的审查 CLI。登录后可用 `pi auth check`、`agy usage` 或 `devin auth status` 检查账号。如果 agy 无法提供额度摘要，可用一次小范围审查确认是否可用。

在 Claude Code 中运行以下命令。可以把 `pi` 替换为 `agy` 或 `devin`，也可以同时安装多个插件。

```text
/plugin marketplace add suchasplus/plugins4ca
/plugin install pi@plugin4review
/reload-plugins
/pi:setup
/pi:review
```

也可以从终端安装。

```bash
claude plugin marketplace add suchasplus/plugins4ca
claude plugin install pi@plugin4review
```

用 `claude plugin marketplace update plugin4review` 刷新市场，或在 `/plugin` 中开启自动更新。本地安装可用 `/plugin marketplace add /absolute/path/to/plugins4ca`。

### 常用命令

```text
/pi:review
/agy:review --base main --background
/devin:adversarial-review 检查重试是否会导致重复扣款
/pi:review --model anthropic/claude-sonnet-5-5 --effort high
/agy:rescue 调查这个偶发失败的测试
/agy:rescue --write --resume 应用上次建议的修复
/agy:transfer
/pi:status
/pi:result
/pi:cancel
/devin:setup --enable-review-gate
```

`review` 和 `adversarial-review` 都只读，支持指定关注点，并返回结论、严重程度、文件行号和修改建议。`rescue` 默认只诊断或给出补丁，显式传入 `--write` 才允许修改文件。`/agy:setup` 还会尝试通过 `agy usage` 显示各模型池的剩余额度。

### 转移对话

`/<id>:transfer [--background] [--source <session.jsonl>]` 将当前 Claude Code 对话作为上下文，创建一个可继续的后端会话。可以用 `agy --conversation …`、`pi --session …`、`devin --resume …` 在相应工具里继续，也可以在 Claude Code 中使用 `/<id>:rescue --resume …`。

- 只读取 `~/.claude/projects` 或 `$CLAUDE_CONFIG_DIR/projects` 下的记录。优先使用 SessionStart 钩子记录的当前会话路径。如果没有该路径，插件会说明它选用了当前项目最近的记录。
- 只发送主线程中用户与助手的文本，保留最近 128 KB。工具调用、工具输出、子代理对话和系统提醒都会排除。
- 转移会把文本发送给后端模型服务。首轮只读，后端总结进度后等待下一步指令。
- 只有用户可以主动运行转移命令。Claude 不能自行触发。

## 在 pi 中使用 agy 或 Devin

`pi-agy` 和 `pi-devin` 是 [pi](https://pi.dev) 扩展包，与其他插件共用 `core/`。从仓库安装所需的包。

```bash
gh repo clone suchasplus/plugins4ca
cd plugins4ca
pi install "$PWD/pi-packages/pi-agy"
pi install "$PWD/pi-packages/pi-devin"
```

以 Devin 为例，agy 对应的前缀是 `/agy-` 和 `agy_`。

- `/devin-review`、`/devin-adversarial-review`、`/devin-task [--write] [--resume]`、`/devin-status`、`/devin-cancel`、`/devin-setup` 支持后台任务管理。结果会加入对话，不会自行开始新一轮。
- `/devin-setup --enable-review-gate` 为当前仓库启用自动审查。如果本轮改了代码，pi 结束回复前会请 Devin 只读检查。遇到阻塞问题时 pi 会继续处理，每条用户消息最多继续 3 次。
- pi 可按用户要求调用 `devin_review` 和 `devin_task`。允许写入的任务会先请求确认。

详见 [pi-agy 文档](pi-packages/pi-agy/README.md) 和 [pi-devin 文档](pi-packages/pi-devin/README.md)。

## 后端如何工作

命令设计和任务管理参考了 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)。各 CLI 适配器位于 `core/lib/backends/<id>.mjs`。

| 功能 | pi | agy | Devin |
| --- | --- | --- | --- |
| 调用 | `pi --print --mode json`，从标准输入读取提示词 | `agy --input-format stream-json --output-format stream-json`，从标准输入读取提示词 | `devin --prompt-file … --export … --print` |
| 只读审查 | 只启用 `read,grep,find,ls`，加载路径保护脚本 | `--mode plan` 和只含禁止规则的 `--settings` | `--permission-mode normal` 和临时 `--config` |
| 允许写入的委托任务 | pi 默认工具 | `--dangerously-skip-permissions` | `--permission-mode autonomous --sandbox` |
| 结构化输出 | 校验 JSON，必要时请求一次重新格式化 | 原生 `--json-schema` 加校验 | 校验 JSON，必要时请求一次重新格式化 |
| 恢复会话 | `--session` | `--conversation` | 从 ATIF 导出取得 `session_id`，使用 `--resume` |
| 推理强度 | `--effort` 映射到 `--thinking` | `--effort` | 用 `--model` 选择模型变体，如 `swe-2-1-high` |

### 只读限制与临时文件

- 手动审查会对比运行前后的工作区指纹。发现变化时会提示检查，避免把并发修改误当成审查结果。
- pi 通过 `pi-read-guard.mjs` 将读取范围限制在仓库和 Git 目录内，并禁用扩展、MCP、技能和提示词模板。
- agy 的计划模式会继承已有授权。插件额外禁止 Shell、写入、URL、MCP 和凭据路径访问。如果发现计划模式失效，或命令和编辑确实执行，插件会丢弃这次只读结果。工具被拒绝导致会话中止时，插件最多恢复一次，要求跳过被拒绝的工具。
- Devin 的临时配置保留模型和登录设置，只写入禁止规则。它禁止命令执行、编辑、写入、URL 抓取和 MCP 工具，并把原有的询问规则按禁止处理。插件还会限制仓库外的读取。如果父目录条目过多而无法枚举，只能拦截已知的凭据路径。Claude Code 中可以用 `/devin:setup --trust-workspace` 单独信任当前仓库。
- 审查输入超过 192 KiB 时，完整差异会写入 `.git/<id>-review/`，提示词中会附上摘要和路径。如果审查工具无法读取该文件，请先确认它实际检查了哪些内容。
- 取消任务会终止 CLI 进程组。Devin 通过 `--process-model in-process` 运行，避免把工作留给共享守护进程。正常结束和可处理的取消信号都会触发清理。强制杀死进程可能留下临时文件。

## 从带前缀的插件名升级

从 0.2.0 开始，Codex 和 Claude Code 的安装名和命令前缀都使用审查工具的短名。旧命令没有别名。先等后台任务结束，再按所用宿主切换插件。以下以 agy 为例，使用其他工具时把 `agy` 换成 `pi` 或 `devin`。

**Codex**

```bash
codex plugin remove codex-agy@plugin4review
codex plugin marketplace upgrade plugin4review
codex plugin add agy@plugin4review
```

新会话里用 `$agy:review setup` 检查配置。任务记录和仓库设置仍保存在原数据目录。使用自动审查时，请在 `/hooks` 中检查新插件的钩子信任状态。

**Claude Code**

```bash
claude plugin uninstall cc-agy@plugin4review --keep-data
claude plugin marketplace update plugin4review
claude plugin install agy@plugin4review
```

运行 `/reload-plugins`，再用 `/agy:setup` 确认设置。`--keep-data` 会保留旧插件的数据目录。新插件使用短名对应的目录，不会自动导入旧目录中的任务、自动审查和信任设置。

**pi** 的包路径和命令保持不变，无需重新安装。

## 配置

| 环境变量 | 用途 |
| --- | --- |
| `PI_PLUGIN_BINARY`、`AGY_PLUGIN_BINARY`、`DEVIN_PLUGIN_BINARY` | 指定未加入 `PATH` 的 CLI 路径 |
| `CODEX_PI_PLUGIN_DATA`、`CODEX_AGY_PLUGIN_DATA`、`CODEX_DEVIN_PLUGIN_DATA` | 覆盖 Codex 命令和钩子共同使用的插件数据目录 |
| `REVIEW_PLUGIN_TIMEOUT_MS` | 每次运行的超时时间，单位为毫秒，默认 45 分钟。Codex 的 Stop 审查上限为 14 分钟 |
| `REVIEW_PLUGIN_DEBUG_DIR` | 保存调用参数、原始标准输出和错误输出，可能包含代码片段 |

Claude Code 将任务、自动审查和信任设置按仓库保存在各插件自己的数据目录下。

## 开发

提交 PR 或推送到 `main` 时，CI 会在 Ubuntu 和 macOS 上分别使用 Node.js 20 和 22 运行检查。同一 PR 有新提交时，CI 会取消上一轮尚未完成的检查。

```bash
npm run build      # 从 core/ 生成插件、pi 包和两份市场清单
npm run check      # 检查生成文件是否和源代码一致
npm test           # 使用模拟 CLI 和宿主事件，不消耗模型额度
npm run coverage   # 运行测试并生成覆盖率报告
```

请编辑 `core/` 下的源文件，再生成发布目录。仓库布局和适配器约定见 [AGENTS.md](AGENTS.md)。

## 许可

采用 [Apache-2.0](LICENSE) 许可。项目源自 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)，归属说明见 [NOTICE](NOTICE)。
