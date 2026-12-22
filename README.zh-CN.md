# pi 的子代理子系统

[English](README.md)

一个遵循 DSH
[子代理子系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.zh.md)
设计原则的 pi 子代理插件：提供者注册表、受管的**激活（activation）**、由父会话
持有的**持久目录（catalog）**、以 `lead` 为根的模型可见**名字**、同树消息/转向、
中断、模型改派，以及“先子后父”的销毁顺序。

以 GitHub 为主要安装来源；tag 用于锁定精确版本。

```bash
# 安装（对所有会话生效）
pi install git:github.com/Anyiran/dsh-like_subagent@v0.2.0

# 只在本次调用中加载（不要与已安装的包同时使用）
pi -e git:github.com/Anyiran/dsh-like_subagent@v0.2.0
```

包清单是 `package.json` 里的 `pi.extensions`，指向 `./index.ts`。`pi install`
会把声明记录到 `~/.pi/agent/settings.json` 的 `packages` 字段中。本仓库没有发布
到 npm，请使用 git 源或本地源码目录。

卸载 / 回滚：

```bash
pi remove git:github.com/Anyiran/dsh-like_subagent@v0.2.0
# 或恢复安装前的设置备份
cp ~/.pi/agent/settings.json.bak-pre-subagent ~/.pi/agent/settings.json
```

### 基于本地源码开发

```bash
pi install /absolute/path/to/dsh-like_subagent   # settings 指向该目录
pi -e /absolute/path/to/dsh-like_subagent        # 单次调用，不修改 settings
```

本地包原地加载、不复制，修改后在下一次启动或 `/reload` 时生效。不要同时声明本地
路径和 npm 源：pi 会把它们视为不同身份，从而把整棵树加载两次。

> pi 包会执行任意扩展代码。安装非自己编写的包前请先审阅源码。

## 演示

以下内容来自真实运行，而非手工编造：`demo/` 中的脚本会加载本包并驱动 `pi`，
把产物写入 [`demo/output/`](demo/output/)。

![运行中的子代理状态栏](demo/output/widget.png)

上图是子代理运行中、编辑器下方的实时状态栏——从 Windows ConPTY 中运行的真实
TUI 截取，再由 `demo/render_shot.py` 渲染成图片。

并发子代理、嵌套、`subagent_list` 与 `subagent_wait`
（[完整记录](demo/output/tree.md)）：

```text
Subagent tree (3/4 resident):
- outer [inactive | spawn]
  - outer/inner [inactive | spawn | ping]
- auditor [inactive | spawn]

✓ outer - completed, 2.0s
PING

✓ auditor - completed, 4.2s
AUDIT-OK
```

用 `subagent_message` 转向运行中的子代理（[完整记录](demo/output/steer.md)）：
worker 被要求放弃原本的 `OLD` 回复，最终返回 `NEW`。

每次录制都包含一份可读记录和一个过滤后的事件流（`*.events.jsonl`；已去掉流式
增量与系统提示词，并脱敏主机路径）。重新录制：

```bash
python demo/run_demo.py         # tree + steer 两个场景
python demo/run_demo.py --tui   # 状态栏截图（需要 pip install pywinpty pyte pillow）
```

每个进程内子代理都会加载同一个扩展并绑定自己的身份，因此嵌套委派共享同一个
运行时和同一棵树。

## 工具

| 工具 | 用途 |
|---|---|
| `subagent_run` | 委派 1-8 个任务。`provider: spawn`（全新上下文）或 `fork`（继承父会话中已完成的轮次，不含当前未完成轮次）。默认立即返回，并以 `subagent-settled` 通知回报每个子代理；传 `wait: true` 才会在本次调用中阻塞等待。`notify: "silent"` 只用于之后会用 `subagent_wait` 收集结果的调用。 |
| `subagent_wait` | 等待运行中的成员（或指定目标）并读取结果。 |
| `subagent_list` | 查看树结构：名字/路径、深度、状态、提供者、模型。 |
| `subagent_message` | 转向运行中的子代理；对空闲成员开启新一轮；对已关闭成员冷恢复。 |
| `subagent_interrupt` | 取消成员的当前执行。`scope: agent`（默认）只中断它；`tree` 还会中断它的后代，但不会影响兄弟分支。激活和它的收件箱保留。 |
| `subagent_close` | 释放经授权的成员及其后代，腾出容量。持久会话仍可冷恢复。 |
| `subagent_select_model` | 把运行中的子代理改派到其他模型 / 推理强度。 |

`/agents` 会打印树、容量、提供者以及发现的代理预设。

### 主动委派

这个移植追求 DSH 的工作方式，而不是把子代理做成很少使用的可选工具。每个能调用
`subagent_run` 的会话都会获得独立的 `<delegation>` 系统提示词段落：要求模型
无需用户点名，就主动委派非平凡工作；在一条 assistant 消息中同时启动相互独立
的子代理；子代理运行时继续做有用的工作；只剩等待结果时结束本轮，而不是调用
`subagent_wait` 或轮询。默认的异步模式（`wait: false`、`notify: "parent"`）
支撑这一循环：`subagent-settled` 自定义消息会唤醒父代理开始新一轮。

如果模型仍未委派并持续自己探索，运行时在连续 `PI_SUBAGENT_NUDGE_AFTER` 次
工具调用都没有 `subagent_run` 后，会向当前运行注入一次隐藏的
`subagent-delegation-nudge` 提醒（默认 4，设为 0 关闭）。用户明确要求不要使用
子代理时会跳过提醒；任务若已完成，模型也可以忽略它。

### 实时状态栏（TUI）

只要有子代理在运行，编辑器下方就会出现状态栏；最后一个子代理结束后立即消失
（空闲驻留成员不会让它保持显示）：

```
▌ subagents · 2 running · 1 idle
  ● outer/inner · spawn · 0:12 · bash rg "retry" src/
  ● agent-2 · spawn · 0:03 · ✍ checking the retry path…
```

每行显示成员路径、提供者、已用时间和当前活动——最近一次工具调用（带最有用的
参数）或流式文本末尾。最多显示六行，超出时显示
`… +N more running · /agents shows the full tree`。已用时间和活动每 0.5 秒刷新。

状态栏是组件工厂，因此仅限 TUI；RPC 模式只接受字符串组件，请使用 `/agents`
（已记录的差异）。

## 监督者模式

子代理可以审查兄弟子代理，但不能直接控制它们，因此按需求选择形态。

**平级审查（只读）。** 同时启动若干 worker 和一个 reviewer。reviewer 汇总它们
的结果、独立核对事实，然后给出结论；后续处置由最上一级决定。

```text
lead -> worker-a, worker-b, reviewer
reviewer: subagent_list -> subagent_wait(["worker-a","worker-b"]) -> 复核
reviewer: "SUPERVISOR VERDICT: PASS|FAIL"
```

成员可以读取和消息同树的任意其他成员（自己和 `lead` 除外），但
`subagent_interrupt`、`subagent_close`、`subagent_select_model` 只允许用户、
root 或目标的创建祖先执行。因此兄弟 reviewer 只能报告，不能强制执行。
`scope: tree` 的中断也限定在所指定目标的分支内。

**祖先型监督（闭环）。** 只启动一个 supervisor，让它自己 spawn 若干 worker。
作为创建祖先，它可以等待、中断、重试和关闭这些 worker，而 lead 只需面对
supervisor 一个入口。

注意：

- `spawn` 的 reviewer 只能看到兄弟的输出，看不到产生这些输出的任务提示。请把
  验收标准写进它的任务，或让 supervisor 自己撰写任务。
- reviewer 会占用一个驻留名额（`PI_SUBAGENT_LIMIT`，默认 8）。
- `subagent_wait` 会逐个阻塞等待；给 reviewer 设置 `timeoutMs` 以免挂住。

## 约定映射

| DSH 概念 | 实现 |
|---|---|
| `SubagentProvider` | `src/providers.ts`：`spawn` 与 `fork`。`fork` 在父会话最后一个已完成的 assistant 轮次处截断，对应 DSH 复制到 `turn/end` 的种子。`prepareContinuable()` 选择本地执行；外部提供者改为实现 `start()`。 |
| 共享委派指引 | `src/guidance.ts` 为根与子会话渲染独立的 `<delegation>` 段落；如果模型持续自行探索而未调用 `subagent_run`，会注入一次隐藏提醒。 |
| `SubagentCapabilities` | 在任何子代理创建前由 `SubagentRuntime.validateRequest` 校验（`agentOptions`、`agentPreset`、`depthLimit`；`outputSchema` 声明为不支持）。 |
| `SubagentActivation` | `startActivation()` 预留身份、容量和名字，发布子代理，记录目录项，并返回 `{ childId, name, result, dispose() }`。 |
| `SubagentResult` | `{ output, diagnostic?, stopReason, durationMs }`。`stopReason` 把 pi 的结束词汇映射为 `completed / aborted / error / max-tokens / refusal`。 |
| 持久目录 | 一条 `subagent-catalog` 自定义条目追加到**父会话**；子会话记录存放在 `~/.pi/agent/subagent-sessions/<rootSessionId>/`。两者都能跨重启存活。 |
| 名字 | 根为 `lead`；后代是斜杠路径（`outer/inner`），默认取第一个空闲的 `agent-N`。`resolveName` 从不授予权限。 |
| `sendMessage` | `src/runtime.ts`：流式时转向；空闲时开启新一轮；仅存在于目录时冷恢复。外部执行拒绝输入。 |
| `interrupt` / `drainDescendants` | `interruptOne` 先短暂等待 prompt 预处理，再中止。`disposeMember` 先销毁后代。 |
| `listDescendants` | 对存活成员加持久目录做稳定的前序遍历；无法读取的目录只隐藏其分支。 |
| 父级投递 | `delivery: "parent"` 以 `triggerTurn` 向父会话发送 `subagent-settled` 自定义消息，作为运行时通知而非子代理自述文本。 |

## 配置

| 变量 | 默认值 | 含义 |
|---|---|---|
| `PI_SUBAGENT_LIMIT` | `8` | 每棵树的最大驻留子代理数（运行中 + 空闲）。 |
| `PI_SUBAGENT_MAX_DEPTH` | 未设置 | 默认的绝对委派深度上限。 |
| `PI_SUBAGENT_AGENT_SCOPE` | `user` | 预设发现范围：`user`、`project` 或 `both`。 |
| `PI_SUBAGENT_NUDGE_AFTER` | `4` | 未调用 `subagent_run` 而进行的工具调用达到此次数后，注入一次主动提醒；`0` 关闭。 |

项目预设（`.pi/agents/*.md`）由仓库控制提示词。只在你信任的仓库中启用
`project`/`both`。

## 代理预设

带 YAML 前置元数据的 Markdown，发现于 `~/.pi/agent/agents/*.md`；启用项目范围时
还会查找最近的 `.pi/agents/`：

```markdown
---
name: scout
description: Fast codebase reconnaissance
tools: read, grep, find, ls, bash
model: deepseek/deepseek-flash
---

You are a recon specialist. Return compressed, file-and-line accurate findings.
```

预设要求 `spawn`（`fork` 子代理继承父代理的组成）。预设的系统提示词、工具白名单
和模型在创建时应用；子代理始终保留子代理工具，因此委派可以继续嵌套。

## 设计说明

- **身份即会话 id。** 子代理的 `SessionManager` 使用预留 id 创建，因此目录项、
  会话文件和名字三者始终一致。
- **取消是规范行为。** 工具的 abort 信号会取消子代理；`subagent_interrupt`
  取消已接受的一次运行但不丢弃激活。
- **销毁先子后父。** `disposeMember` 递归销毁后代，再中止并释放会话；
  `session_shutdown` 会排空整棵树。
- **外部后端共用同一接缝。** 实现 `SubagentProvider.start()` 返回
  `{ id, result, dispose() }`；这类成员是叶子，拒绝后续输入，并以
  `mode: external` 出现。

## 已知差异

- `outputSchema` / 结构化结果声明为不支持（能力标志）。
- `subagent_wait` 没有默认超时。树可能卡住时（例如后端一直不结束）请传
  `timeoutMs`。
- 没有远程/RPC 接口（`prompt`、`interruptByUser`、`selectModelByUser`），也没有
  浏览器投影；`list_agents` 只读取运行时和父目录。
- 中断仍在 prompt 预处理阶段的子代理，最多会等待两秒让运行变得可观察。

## 测试

```bash
python tests/run_tests.py           # 15 个场景，使用真实模型
python tests/run_tests.py 00 04 05  # 只跑子集
```

- `tests/core/selfcheck.ts` —— 确定性的核心检查（不调用模型）：提供者描述符、
  已完成轮次的 fork 种子裁剪、能力校验拒绝、名字规则/解析、目录持久化、外部输入拒绝、树权限与
  控制权限（自己和兄弟都不能控制目标；tree 中断不会越入兄弟分支）、销毁、提供者移除。
- `tests/run_tests.py` —— 脚本化 `pi` 运行，断言工具结果和事件流：spawn、fork、
  嵌套、容量 + close、转向、中断 + 恢复、深度限制、名字校验、父级投递、冷恢复、
  模型改派、`lead` 保护、预设。

```bash
pip install pywinpty pyte
python tests/tui/test_tui.py        # 在 ConPTY 中运行真实 TUI，验证状态栏
```

场景套件和 TUI 测试都使用隔离的 `PI_CODING_AGENT_DIR`；场景运行器只把认证和
模型元数据复制到临时 agent 目录。TUI 测试还会断言真实的 `~/.pi/agent` 在测试后
逐字节不变。它还会快照 pyte 屏幕缓冲（文本 + 颜色），供
`python demo/run_demo.py --tui` 渲染 `demo/output/widget.png`。

场景矩阵见 [tests/README.md](tests/README.md)。最近一次运行：**15/15 场景通过**、
核心自检 **20/20** 断言、真实终端状态栏测试 **PASS**。

## 开发

```bash
npm install          # 仅 typescript + 宿主 pi 包，用于类型检查
npm run typecheck
```

宿主包（`@earendil-works/pi-*`、`typebox`）在 `peerDependencies` 中声明为 `"*"`，
因为 pi 在运行时提供自己的副本，扩展必须共享它们。它们同时被固定在
`devDependencies`，因此无需全局安装也能对仓库做类型检查；升级 pi 时同步更新这些
固定版本。`tsconfig.json` 使用标准的 `node_modules` 解析，不含任何机器相关路径。

### 发布

```bash
npm run typecheck
python tests/run_tests.py    # 15 个场景，使用真实模型
npm pack --dry-run           # 确认 tarball 只包含运行所需文件
git tag -a vX.Y.Z -m "dsh-like_subagent X.Y.Z" && git push origin vX.Y.Z
```

安装单元是 GitHub Release。npm 发布是可选步骤，本仓库未配置；如果以后启用，
在类型检查通过后执行 `npm publish`，在 CI 中可加 `--provenance`。

`package.json` 的 `files` 会把测试、`tsconfig.json` 和本地产物排除在 tarball 之外，
`demo/` 与演示产物则会包含在内。在同一次提交中升级 `version` 并向
[CHANGELOG.md](CHANGELOG.md) 添加 `## [x.y.z]` 条目，然后打 `vX.Y.Z` tag。
