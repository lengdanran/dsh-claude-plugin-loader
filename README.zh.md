# @deepseek-ai/dsh-claude-plugin-loader

[English](README.md) | 中文

> **独立仓库说明。** 本仓库镜像自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 单仓的 `packages/claude-plugin/claude-plugin-loader`，沿用其 MIT 许可证。`@deepseek-ai/dsh-*` peer 依赖在该单仓内构建、尚未发布到 npm，因此这里无法通过 `npm install` 解析；请在单仓检出处运行测试与构建（`pnpm exec vitest run packages/claude-plugin/claude-plugin-loader`）。`docs/design-report.html` 是实现方案的中文设计报告。

一个 Cordis 插件，让 harness 直接加载 **Claude Code 插件**：它发现插件根目录（显式 `plugins` 条目加上递归扫描的 `roots`），解析每个插件被映射的部分，并把每个组件挂载到对应的原生 harness 能力接缝上。插件贡献的一切都由 loader fiber 作为 effect 持有，因此释放 loader 即卸载整个插件表面。

| Claude 组件 | Harness 接缝 |
|---|---|
| `skills/<name>/SKILL.md` | 一个来自 `@deepseek-ai/dsh-skill` 的 `claude-plugin` skill 提供方，覆盖所有已解析 skill |
| `commands/<name>.md` | 一个 `dsh-commands`（`@deepseek-ai/dsh-commands`）斜杠命令，把渲染后的提示词 steer 进 agent |
| `agents/<name>.md` | 每个 agent 一个 `dsh-tool-subagent`（`@deepseek-ai/dsh-tool-subagent`）委派工具（需要 `subagentProvider`） |
| `hooks/hooks.json` | 每个插件一个 `dsh-hooks-claude-code`（`@deepseek-ai/dsh-hooks-claude-code`）桥接实例 |
| `.mcp.json` servers | 每个 server 一个 `dsh-mcp-client`（`@deepseek-ai/dsh-mcp-client`）实例 |

## 配置

```ts
import type { Config } from '@deepseek-ai/dsh-claude-plugin-loader'
const config: Config = {
  plugins: ['/path/to/plugin'],        // optional: explicit plugin roots, each required to carry .claude-plugin/plugin.json
  roots: ['/path/to/marketplace'],     // optional: scan roots searched up to maxScanDepth for plugin roots
  maxScanDepth: 4,                     // optional: directory levels below each roots entry to descend (0–16)
  subagentProvider: 'spawn',           // optional: ctx.subagents provider that mounts plugin agents as delegation tools
  mcpToolCallTimeoutMs: 60_000,        // optional: per-tool-call timeout forwarded to every mounted MCP client
  mcpFailOnStartupError: false,        // optional: whether an MCP server startup failure fails the loader activation
}
```

在 `cordis.yml` 中：

```yaml
- dsh-claude-plugin-loader:
    plugins:
      - ./.claude/plugins/my-plugin
    roots:
      - ./.claude/plugins
    subagentProvider: spawn
```

加载**失败即响亮**：显式根目录缺失、manifest 或组件文件格式错误、插件／命令／agent 名称重复，或两个 MCP server 映射到同一个规范化 `serverName`，都会在加载时带着出错路径抛错。`plugins` 与 `roots` 都未配置时只告警、不挂载。Claude 合法但 harness 无法承接的输入则改为跳过并告警——skill 的 `allowed-tools`、agent 的 `model`／`description` 覆盖、`sse` MCP server、含 `{{…}}` 分组的 agent 正文（persona 接缝会把它当提示词变量插值）、未配置 `subagentProvider` 时的 agent，以及未加载 shell 服务时的 hooks。skill 文件默认开启 `model-invocable`、关闭 `user-invocable`，除非文件显式覆盖；`argument-hint` 成为候选的 `whenToUse`。

命令按 Claude Code 的参数规则渲染：`$ARGUMENTS` 接收完整输入，`$1`…`$9` 接收按空白切分的参数（缺失的为空字符串），两者都未引用的正文追加输入，`${CLAUDE_PLUGIN_ROOT}` 替换为插件的绝对根目录（MCP 的 `command`／`args`／`env`／`cwd`／`url`／header 值同样替换）。命令描述来自 frontmatter 或正文首个非空行。

## Model Experience

### 已加载的 skill

#### What the model sees

每个解析出的 skill 以 SKILL.md 的 `name` 为名进入 skill 目录（source `claude-plugin:<plugin>`，rank 350），带有描述、调用标志和可选的 `whenToUse`。调用 skill 会把其 SKILL.md 正文原样作为 skill 指令加载。

#### Token effect

目录列表只含名称、描述与提示；每个 skill 正文仅在 skill 加载期间消耗 token，并按需重新加载。

#### KV Cache effect

仅追加：skill 正文作为新加入的上下文出现在可复用前缀之后，不改写前缀。

### 插件命令

#### What the model sees

运行插件斜杠命令会把渲染后的命令正文作为用户来源消息 steer 进会话，与手敲命令完全一致。

#### Token effect

每次调用一条用户消息，规模由命令正文加输入决定。

#### KV Cache effect

仅追加；steer 的消息接在可复用前缀之后。

### 插件 agent

#### What the model sees

每个 agent 成为名为 `subagent_<name>` 的委派工具；agent 正文是随每次委派子会话一并发送的 subagent persona。

#### Token effect

每个 agent 一行工具 schema；persona 文本随每次委派子请求重新发送。

#### KV Cache effect

persona 文本属于子会话上下文，不触及父请求前缀。

## Known Limitations and Deferred Work

- **`allowed-tools` 被忽略：**harness 没有按 skill 限定的工具限制，因此受限 skill 会不受限地加载（并告警）。工具控制请改用 guard 与 permission 平面。
- **agent 的 `description`／`model` 覆盖不呈现：**subagent 接缝拥有自己的描述与模型策略，因此覆盖字段告警后被丢弃。
- **不支持 `sse` MCP 传输：**只加载 `stdio` 与 `http`（Streamable HTTP）server；`sse` server 跳过并告警。
- **含 `{{…}}` 分组的 agent 正文会被跳过：**subagent persona 接缝会把 `{{name}}` 引用当作提示词变量插值并在子会话渲染时失败，因此这类 agent 在挂载时跳过并告警；改写花括号即可加载该 agent。
- **hooks 需要已加载的 shell 服务**，并且只运行 `dsh-hooks-claude-code`（`@deepseek-ai/dsh-hooks-claude-code`）映射的那部分 hook 子集；没有 `ctx.shell` 时插件的 hooks 被跳过。
- **每个 server 一个 MCP client**，无工具重映射；除非设置 `mcpFailOnStartupError`，启动失败都会被抑制。
- **只支持本地插件目录：**loader 挂载磁盘上已有的插件；下载或版本化 marketplace 插件不在范围内。要接入 Claude marketplace，先把它的条目 clone 进一个缓存目录，再把 `roots` 指向该缓存（同族插件命令重名冲突时改用 `plugins` 列出选定的条目）。扫描会跳过隐藏目录、`node_modules` 与符号链接，并在遇到插件根目录时停止下钻。
