# Antigravity Quota Stats · 额度用量统计插件

> 专为 **Google Antigravity** 打造的零依赖、免改 `app.asar` 纯原生 Sidecar 插件：**用周额度% / 5h 额度% 直观追踪历史消耗趋势、全员突发重置与每日/每周明细**（无须重启、客户端自动更新永不失效）。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-10b981.svg)](#安装方式)
[![Sidecar](https://img.shields.io/badge/Antigravity-Native%20Sidecar-6366f1.svg)](#安装方式)
[![Zero Deps](https://img.shields.io/badge/Dependencies-0-10b981.svg)](#)

![Antigravity Quota Stats 预览](./docs/preview.png)

---

## ✨ 核心特性

- **零侵入纯原生 Sidecar**：不修改 `resources/app.asar`，不使用 CDP，不杀进程；Antigravity 客户端自动更新后依然正常运行。
- **阶梯面积趋势图**：绿色面积展示**周剩余%**，紫色折线展示**5h 剩余%**，支持 `周期内 / 24小时 / 1周 / 2周 / 30天 / 全部 / 自定义` 切换与 `Gemini / Claude & GPT` 模型池切换。
- **自适应重绘 & 可折叠记忆**：拖动侧边栏宽度时 SVG 图表等比实时重绘（不拉伸字体），顶部趋势卡片支持一键收起并持久记住状态。
- **突发重置追踪**：自动记录本地 180 天额度历史（`quota_history.json`），联动 [ResetGemini](https://resetgemini.com/) RSS 优先标注官方全员突发重置（橘色虚线 + 徽章）。
- **按天 / 按周消耗明细**：
  - 定宽左对齐三列 **`周剩余 | 周消耗 | 5h`**（悬停表头显示完整说明）；
  - 同日重置自动合并为紧凑行（重置前短标记条 + 上下进度条间竖向连接线）；
  - 今日进度条按**真实小时比例**切分刻度线；
  - 预计周重置时间自动区分 `周X / 下周X`，不足 24h 显示 `剩余 XXhXXm`；
  - 重置后第 4 天起自动给出**预计用超 / 预计余 %** 节奏预测。
- **白天 / 黑夜双主题**：自动跟随 Antigravity 外观主题切换配色。

---

## 📦 安装方式

### 方式 1：直接发给 Antigravity 让它帮你安装（最省事）

把下面这段话直接发给你的 Antigravity：

```text
帮我安装这个 Antigravity 原生 Sidecar 插件：
https://github.com/shaojiuli/antigravity-quota-stats
步骤：克隆到本地任意目录后运行 node setup.cjs（不用改 app.asar，也不用重启客户端）。
```

### 方式 2：Windows 一键双击安装

1. 从 [Releases](https://github.com/shaojiuli/antigravity-quota-stats/releases) 下载最新源码包并解压（或 `git clone`）；
2. 双击运行 **`install.bat`**（卸载双击 **`uninstall.bat`**）；
3. 在 Antigravity 对话右上角 **`⋮ → Plugins → 额度用量统计`** 打开即可。

### 方式 3：命令行安装（Windows / macOS / Linux 通用）

```bash
git clone https://github.com/shaojiuli/antigravity-quota-stats.git
cd antigravity-quota-stats
node setup.cjs
```

常用参数：
- `node setup.cjs --pin-toolbar`：同时将该插件固定到顶栏快捷入口
- `node setup.cjs --check`：检查安装与历史数据状态
- `node setup.cjs --uninstall`：卸载插件

> **前置要求**：已安装 **Google Antigravity 2.0+** 与 **Node.js 18+**。

---

## 🙏 致谢与集成版推荐

- 感谢开源项目 **[yunjuanyunshu114-byte/antigravity-observer](https://github.com/yunjuanyunshu114-byte/antigravity-observer)** 提供优秀的 Antigravity Sidecar 架构与额度接口参考。
- 如果你除了额度统计外，还希望同时拥有 **Gemini 猫娘桌面挂件、上下文窗口监控、历史每轮额度与模型记录、免改 `app.asar` 的 CDP 动态注入模式**，欢迎直接使用我的集成版本：
  - 👉 **[shaojiuli/antigravity-observer（v1.5.2-personal.2）](https://github.com/shaojiuli/antigravity-observer/releases/tag/v1.5.2-personal.2)**
