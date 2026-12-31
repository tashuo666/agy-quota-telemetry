# Agy Quota & Telemetry

**English** | [简体中文](./README.md)

An ultra-lightweight **Quota & Telemetry** plugin for **Antigravity 2.0+**, extracted from [`agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools) and redesigned around a **zero-dependency Sidecar + Event-Driven Browser CDP (`Target.setDiscoverTargets`)** architecture for near-instant startup.

---

## Features

### Quota
- **Composer Quota**: Dual concentric ring (`5h / weekly`) or single ring next to the model selector; click to view all model groups (Gemini / Claude / GPT / Argon), progress bars, reset countdowns, **weekly linear pace reference tick** (daily budget & projected days left), and a one-click refresh button.
- **Composer Quota Halo**: Smooth `ResizeObserver`-driven SVG progress halo around the composer card (semantic or monochrome tone).
- **Overview Quota**: Collapsible "Quota" card inside Antigravity's Overview panel showing `5h` and `7d` pills with reset tooltips.
- **On-Demand Cycle Usage Dashboard**: Open the **Quota & Telemetry** Aux Pane to view **Weekly Quota Cycle / Current 5h Cycle / Today / Last 7 Days** usage — estimated cost, cache savings, total tokens, cache hit %, **root vs. subagent breakdown**, per-pool quota used %, and per-model breakdown. Scanned lazily only when opened (**zero startup overhead**).

### Telemetry & Timing
- **Context Ring**: Real-time context utilization ring with an interactive breakdown popover (System Prompt, Skills, Tools, Chat Messages, Free Space, expandable sub-items, step cached-vs-new input bar, Orchestrator multi-model bars, and an **authoritative nested D1/D2 subagent context tree** showing header total cost, per-node self cost, and subtree totals in parent tooltips).
- **Speed & Sparkline**: Logarithmic speedometer dial + live `tok/s`; click for an interactive dual-line throughput & cache-hit SVG sparkline with crosshair hover readout (TPS/TTFT/sparkline remain main-conversation-only), model/tool time, thinking token share, plus **combined session cost with Main / Subagents breakdown, combined cache savings, subagent tokens/requests, and merged per-model breakdown (incl. subagents)**.
- **Turn Timing & Meta**: Enhances native worked-for labels with accurate durations & completion timestamps, plus an inline metadata strip (model, routing badge, cache hit %, total tokens, `tok/s`, and **split-first per-turn & cumulative cost including recursive subagent spend**, e.g. `~$0.58 + sub $12.29 (Total $12.99)`, attributed per turn window in USD / CNY / HKD / TWD / EUR / GBP / JPY with cache savings).
- **Lazy Tool Details**: Opt-in (off by default) grouped tool call inspection (Commands / Reads / Edits / Searches / Other) with argument titles and output previews loaded only when expanded.

---

## Architecture & Performance

- **Zero external npm dependencies**: Pure Node.js 22.13+ built-ins (`node:sqlite`, `WebSocket`, `node:http`, `node:fs`).
- **~119 KB injected script** (over 95% smaller than upstream's >2.5 MB bundle).
- **Zero Chrome `Debugger` / breakpoint scope-bridging**: Reads React Fiber store/services and local SQLite WAL snapshots directly — **~34 ms** measured live attach latency.
- **Event-driven CDP**: Connects to the browser-level WebSocket from `DevToolsActivePort` and listens to `Target.setDiscoverTargets` (`Target.targetCreated` / `Target.targetInfoChanged` / `Target.targetDestroyed`), with automatic `/json/list` fallback.
- **Non-destructive shortcut handling**: Never overwrites custom wrapper scripts (e.g., proxy `.cmd` launchers) and preserves existing flags such as `--proxy-server=...`.

---

## Install & Uninstall

Requires **Node.js 22.13+** and Antigravity launched with `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`.

```bash
git clone https://github.com/tashuo666/agy-quota-telemetry.git
cd agy-quota-telemetry

# Install alongside other plugins
node scripts/install.mjs

# Install and disable upstream agy-powertools
node scripts/install.mjs --replace-powertools

# Uninstall
node scripts/uninstall.mjs
```

---

## Testing

```bash
node scripts/check-syntax.mjs
node --test tests/*.test.mjs
```

---

## License & Attribution

Licensed under the [MIT License](./LICENSE).

Core Antigravity protobuf schemas, context estimation, speed metrics, and weekly pace calculations are derived from [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) (MIT License, Copyright (c) 2026 WhiteBr1ck and contributors).
