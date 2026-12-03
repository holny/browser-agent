<p align="center">
  <img src="public/brand/icon-source-512.png" width="140" alt="BrowserAgent logo" />
</p>

<h1 align="center">BrowserAgent</h1>

<p align="center">
  <strong>内置引擎与兼容外置引擎兼备的开源浏览器智能体。</strong><br>
  Nanobrowser 的全面进化分支——外置智能体集成、流式消息界面与安全的凭据处理。
</p>

<p align="center">
  English | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#-browseragent-能做什么">它能做什么</a> ·
  <a href="#-为什么不是直接用-nanobrowser">与 Nanobrowser 对比</a> ·
  <a href="#-架构">架构</a> ·
  <a href="#%EF%B8%8F-安装">安装</a> ·
  <a href="#-连接外置智能体">外置智能体</a> ·
  <a href="#-隐私与安全">隐私与安全</a>
</p>

---

## 🧭 BrowserAgent 能做什么

BrowserAgent 是一个生活在 Chrome 侧边栏的 AI 智能体，替你操作浏览器：阅读页面、点击、输入、填表、切换标签页。每一步你都看得见；提交、发送、删除、上传等重要操作会先征求你的同意。

它与其他浏览器智能体的不同，在于**智能来自哪里**：

1. **内置智能体**——接入你自己的模型服务商（OpenAI 兼容、Anthropic、Google、Bedrock），BrowserAgent 自主驱动浏览器。
2. **直连外置智能体**——连接本地 [OpenCode](https://github.com/sst/opencode) V1 或 V2 服务，在面板中直接对话。智能体保留其原生工具（文件、命令行、工程操作），你保留浏览器界面。
3. **外置智能体作为 SubAgent**——内置智能体可以通过 `subagent` 工具把自包含的任务委托给外置智能体，实时查看它的思考、工具调用与回答，并用结果继续浏览器工作。
4. **把浏览器交出去**——对于支持 client-MCP 协议的 V2 服务，BrowserAgent 会在该次运行中把浏览器工具注册给外置智能体。外置智能体直接点击和读取页面，走的是与内置智能体相同的权限防护层。

```mermaid
flowchart LR
  U[用户] --> P[侧边栏]
  P --> RM[运行管理器]
  RM --> B[内置智能体]
  B --> M[模型服务商]
  B --> L[浏览器控制层]
  L --> C[Chrome / Edge 页面]
  RM --> V1[OpenCode V1 服务]
  RM --> V2[OpenCode V2 服务]
  V2 -- client MCP: 浏览器工具 --> L
  B -- subagent 工具 --> V1
  B -- subagent 工具 --> V2
```

后续候选——Claude Code、Codex、OpenClaw、Hermes Agent——在路线图上，尚未实现。

## 🚀 为什么不是直接用 Nanobrowser？

BrowserAgent 始于 [Nanobrowser](https://github.com/nanobrowser/nanobrowser)，保留了它最好的部分（侧边栏、权限模型、确定性的浏览器控制层），然后继续成长：

| 方面 | Nanobrowser | BrowserAgent |
| --- | --- | --- |
| 智能来源 | 仅内置模型服务商 | 内置 **加** 外置 OpenCode V1/V2 智能体——直连对话*与* SubAgent 委托 |
| 外置智能体的浏览器访问 | 无 | V2 智能体通过动态注册的 client-MCP 连接获得 BrowserAgent 浏览器工具，按会话隔离 |
| 模型配置 | 逐个服务商手动录入 | 从已连接的外置智能体自动导入模型（服务商、模型、凭据），按地址与密钥去重 |
| 凭据 | 明文存储 | 导入的模型密钥与服务密码绑定到其端点；拒绝重定向，错误信息脱敏 |
| 流式界面 | 回合结束后出文本 | 实时思考折叠、工具活动、SubAgent 消息气泡（用户任务、助手回答、工具状态）、逐条消息的耗时与工具调用计数 |
| 会话连续性 | 单循环 | 引擎会话按对话复用；上下文占用与逐消息 token/TTFT/吞吐统计 |
| SubAgent 可见性 | — | SubAgent 卡片：引擎标签、实时进度、失败原因与候选模型，验证后才安全续做 |

完整变更列表见下方[「里面有什么」](#-里面有什么简表)；代码同样基于 Apache-2.0，与上游一致。

## 🏗 架构

- `src/browser-control/` —— 确定性控制层，通过 `chrome.debugger` 与 Puppeteer 帧跟踪观察和操作页面。层内没有模型；引用失效即拒绝。
- `src/agent/` —— 内置智能体循环：每对话一个循环、上下文压缩、守卫、`subagent` 工具。
- `src/extension/` —— 后台接线：运行管理器、权限桥、SubAgent 执行器、会话状态、外置引擎（V1/V2）。
- `src/opencode-v1/`、`src/opencode-v2/` —— 外置服务的 HTTP/SSE 客户端。
- `src/llm/` —— 模型服务商、凭据解析、流式传输。
- `src/side-panel/`、`src/options/` —— 面板与设置界面，三种语言。

浏览器控制层对每个动作使用同一身份，引用失效即拒绝，重试发生在派发之前。页面内容边界与智能体指令有助于区分页面数据与指令，但不能消除提示注入风险。

## 🛠 安装

Chrome 或 Edge，从源码安装（Web Store 上架在计划中）：

```bash
git clone https://github.com/holny/browser-agent.git
cd browser-agent
pnpm install && pnpm build
```

然后在 Chrome 打开 `chrome://extensions` → 开启开发者模式 → **加载已解压的扩展程序** → 选择 `dist/`。文件夹请放在固定位置：扩展 ID 由路径决定。

## 🔌 快速开始

1. 打开侧边栏（工具栏图标或 `Alt+Shift+N`）。
2. 在 设置 → Providers 添加模型服务商，或按下文连接外置智能体。
3. 输入任务。看智能体工作；重要的步骤由你批准。

## 🤝 连接外置智能体

设置 → Agents → 添加。两代 OpenCode 都支持：

- **V2**（推荐）：运行中的服务，需支持会话、事件流与 client-MCP 接口。BrowserAgent 会在该次运行中把浏览器工具挂载到智能体的会话上。要求服务构建包含实验性 client-MCP 端点——是否为原版发布可用，请查阅对应服务文档。
- **V1**：运行中的服务，具备会话、事件与按模型端点。直连对话使用服务自身的工程工具，不获得浏览器工具。V1 保活心跳可防止服务闲置退出。

两者均支持：HTTP Basic 服务认证、模型自动导入到内置 provider 列表、按智能体的 SubAgent 默认配置（智能体与模型）、共享项目目录。

## 🧙 SubAgent 委托

让内置智能体把任务交给外置智能体——总结长页面、把结论写入文件、核验链接——SubAgent 卡片会显示任务、引擎、实时思考与工具活动。失败时卡片返回原因、失败的 provider/模型以及候选模型；主智能体会在确认无副作用后显式更换模型。未完成的子会话经验证后可续做；绝不盲目重试。

## 🔒 隐私与安全

- 页面内容带有边界标记，并指示智能体将其视为数据；这些缓解措施不能保证免受提示注入。
- 密钥与服务密码保存在 `chrome.storage.local`。导入的模型密钥与服务密码绑定到其端点；手动配置的 provider 密钥未绑定。能访问你浏览器配置文件的人可以读取它们。
- 重要的浏览器操作（提交、发送、删除、上传）在询问模式下先征求同意；支付、密码和验证码步骤永远由你完成。检测是尽力而为，执行是严格生效。
- 本构建的遥测已禁用，包括自行配置了 PostHog 主机与密钥的自构建。

详情见 [PRIVACY.md](PRIVACY.md) 与 [SECURITY.md](SECURITY.md)。

## 🧪 开发

```bash
pnpm test          # 单元测试
pnpm lint          # ESLint（含导入规则）
pnpm type-check    # TypeScript
pnpm build         # 构建扩展
pnpm fixtures      # 本地 fixture 服务（端口 8787）
pnpm autorun <check>[,<check>…]   # 在 Chrome for Testing 中跑浏览器检查
```

Node 24 LTS、pnpm 10.34.7、WXT 0.21.4。贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)。

## 📦 里面有什么（简表）

- 直连 V1/V2 对话：会话复用、思考流、工具卡片、逐消息统计
- SubAgent 工具：实时子会话、引擎标签、耗时/调用计数、失败诊断与安全续做
- V2 client-MCP 注册：浏览器工具按运行会话隔离
- 从外置智能体自动导入模型：凭据绑定端点，拒绝重定向与回显
- 外置权限与 V1 问题卡片桥接到面板
- 各智能体共享项目目录，重连对账
- 整轮回答复制、上下文占用条、按智能体类型的模型选择器

## ⚖️ 许可与署名

Apache-2.0——见 [LICENSE](LICENSE)。BrowserAgent 是 [Nanobrowser](https://github.com/nanobrowser/nanobrowser)（Apache-2.0）的独立分支；其浏览器控制层设计与权限模型建立在该作品之上。底层依赖 Puppeteer、Vercel AI SDK 与 WXT。"OpenCode" 指 github.com/sst/opencode 的开源项目；BrowserAgent 与其无隶属关系。

## 🗺 路线图

- Claude Code、Codex、OpenClaw、Hermes Agent 适配器
- Web Store 上架
- 更多语言
