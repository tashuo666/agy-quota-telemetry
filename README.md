# Agy Quota & Telemetry

[English](./README_EN.md) | **简体中文**

专为 **Antigravity 2.0+** 打造的极轻量「额度与遥测」插件，精选提炼自 [`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools) 的核心额度与遥测功能，并采用 **轻量 Sidecar + 事件驱动 CDP（`Target.setDiscoverTargets`）** 架构彻底消除启动加载等待。

---

## 核心特性

### 额度显示（Quota）
- **输入框额度（Composer Quota）**：在输入框模型选择器旁实时显示 `5h / 周` 双环或单环剩余额度，点击展开完整各模型组（Gemini / Claude / GPT / Argon）进度条、重置倒计时与 **周额度匀速节奏参考线（日均预算 & 预计可用天数）**，支持一键刷新。
- **输入框额度光环（Composer Quota Halo）**：基于 `ResizeObserver` 紧贴输入框圆角边框绘制柔和的剩余额度弧形光环，支持语义配色与极简单色。
- **概览面板额度（Overview Quota）**：在右侧 Overview 面板自动挂载可折叠的「当前额度」卡片，一目了然查看各模型组 `5h / 周` 状态。
- **本周期用量统计（Cycle Usage，按需懒加载）**：点开侧边栏 `Quota & Telemetry` 插件面板即可查看 **本轮周限额 / 当前 5h 周期 / 今日 / 近 7 天** 的累计估算花费、总消耗 Token、缓存节省与命中率、**主对话与子代理明细拆分**、各额度池已用比例以及按模型消耗分布；仅在打开面板时按需扫描，**启动零额外开销**。

### 遥测与耗时（Telemetry & Timing）
- **上下文窗口环（Context Ring）**：显示当前会话上下文占用百分比，弹窗展示分类条形图（System Prompt / Skills / Tools / Chat Messages / 剩余空间）、可展开子项、本步输入缓存复用率、多模型 Orchestrator 上下文分布，以及 **层级化子代理上下文明细**（按后端递归血缘自动构建 D1/D2 缩进树，顶部展示子代理总费用，单行展示自身费用、悬浮提示含下级子树合计，彻底消除直接查看子代理时的侧边栏串行污染）。
- **速度与遥测曲线（Speed & Sparkline）**：对数速度表盘 + 实时 `tok/s` 读数，点击查看交互式吞吐与缓存命中双曲线（悬停十字准星精确读数，TPS/TTFT/曲线保持主对话口径）、模型/工具用时、思考 Token 占比，以及 **含子代理的本次对话总费用（含主对话/子代理拆分、合并缓存节省、子代理 Token/请求统计与含子代理的按模型费用分布）**。
- **轮次耗时与摘要（Timing & Turn Meta）**：增强原生 `用时` 标签与完成时间提示；在每条回复操作栏旁显示紧凑的模型标签、路由状态、缓存命中率、总消耗 Token、速度，以及 **本轮主/子并列与累计估算费用**（如 `~$0.58 + 子 $12.29 (累计 $12.99)`，按请求时间戳归属到对应轮次窗口，支持多级嵌套与跨轮复用子代理，随「估算对话费用」默认生效，支持 USD / CNY / HKD / TWD / EUR / GBP / JPY 多币种与缓存节省统计）。
- **工具调用详情（Lazy Tool Details）**：可选开启（默认关闭），按需懒加载分组展示工具调用（命令 / 文件读取 / 文件修改 / 搜索 / 其他）、参数与输出预览，不拖慢页面初次渲染。

---

## 为什么加载这么快？（架构对比）

| 维度 | 完整版 `agy-powertools` | 本项目 `agy-quota-telemetry` |
| --- | --- | --- |
| 外部依赖 (`node_modules`) | 包含多项第三方与打包依赖 | **0 外部依赖**（纯 Node.js 22.13+ 原生模块） |
| 注入前端脚本体积 | > 2,500 KB（含多语言/日历/Office/多账号等） | **~119 KB**（减小 >95%） |
| CDP 发现机制 | 定时轮询 `/json/list` | **浏览器级 WebSocket `Target.setDiscoverTargets` 事件驱动**（新窗口毫秒级感知） |
| 注入方式 | 需下载主包 + `Debugger` 断点桥接作用域 | **零 Debugger / 零断点**，直接读取 React Fiber 与本地 SQLite WAL 快照 |
| 实测热附加 / 重开窗口耗时 | 数秒级 | **~34 ms**（浏览器 WS 连接 ~25ms + 注入 ~34ms） |
| 快捷方式安全性 | — | **绝不覆盖自定义启动脚本（如代理 `.cmd`）**，仅在直接指向 `Antigravity.exe` 时安全追加调试参数 |

---

## 环境要求

- **Antigravity 2.0+**（启动参数需包含 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`）
- **Node.js 22.13+**（支持内置 `node:sqlite` 与原生 `WebSocket`）

---

## 快速安装

### 方式一：Node.js 命令行（全平台推荐）

```bash
git clone https://github.com/tashuo666/agy-quota-telemetry.git
cd agy-quota-telemetry

# 仅安装启用本插件
node scripts/install.mjs

# 安装本插件并自动禁用原版 agy-powertools（直接替代）
node scripts/install.mjs --replace-powertools
```

### 方式二：Windows PowerShell

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
# 或直接替代原版 agy-powertools：
powershell -ExecutionPolicy Bypass -File .\install.ps1 --replace-powertools
```

### 方式三：macOS / Linux

```bash
sh ./install.sh
# 或替代原版：
sh ./install.sh --replace-powertools
```

安装完成后重启 Antigravity（或重新打开窗口）即可生效。可在 Antigravity 侧边栏插件面板打开 **Quota & Telemetry** 实时切换各项开关与中英文界面。

---

## 卸载

```bash
node scripts/uninstall.mjs
# 如需同时清除 settings.json 配置数据：
node scripts/uninstall.mjs --remove-data
```

---

## 开发与测试

```bash
# 语法检查
node scripts/check-syntax.mjs

# 运行全部单元与集成测试（含 SQLite WAL 读取、Protobuf 解码、事件驱动 CDP 模拟、Sidecar Web UI 鉴权等）
node --test tests/*.test.mjs
```

---

## 开源协议与致谢

本项目采用 [MIT License](./LICENSE) 开源。

核心数据结构（本地 Antigravity SQLite Protobuf 字段映射、上下文估算与速度/周额度节奏算法）衍生并精简自 [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)（MIT License, Copyright (c) 2026 WhiteBr1ck and contributors），特此致谢。
