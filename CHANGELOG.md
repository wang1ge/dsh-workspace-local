# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 1.0.3 — 2026-12-18

### 修复
- 「取消后重挂到次日 08:00」的用例把期望值钉死在 `+08:00`，在 UTC 的 GitHub Actions runner 上差 8 小时，CI 因此报红。改为断言本地墙钟（08:00 整）与不超过 24 小时的间隔，任何时区都成立。

## 1.0.2 — 2026-12-18

### 界面
- 顶部状态摘要条：唤窗、守夜、最近事件一眼可见。
- 页面拆成「回到 DSH 窗口」与「睡前电源」两张卡片，各带一句说明。
- 布防守夜前先确认对话框，写清会睡 / 关 / 重启、多少分钟、是演练还是真实；测试唤醒同样先确认。
- 日志区有数字角标与空态文案，每条按结果着色，可切换「只看问题」。
- 首屏与操作中有骨架占位，不再白屏；错误块补一句可操作提示。

### 发布物料
- `screenshots.json` 加 `assets/` 下三张截图：市场详情页与 README 首屏都有图。
- 新增英文版 `README.en.md`，中文页顶部加 `English | 中文` 切换。
- `package.json` 补 `engines.dsh`（显式写预发布分支，见 README「兼容性」）与 `files` 里的截图、英文文档。
- `contrib/awesome-dsh-plugin.yml`：给 awesome-dsh-plugin 收录 PR 用的条目草稿。

## 1.0.1 — 2026-12-18

修公开发布后暴露的三处粗糙点，功能与 1.0.0 一致：

- CI：测试命令从 `node --test test/` 改成 `node --test`。前者在当前 Node 上会把目录当成单个测试文件，1 秒内 `test failed` 退出，GitHub Actions 两个矩阵 job 全红。
- CI：`actions/checkout` / `actions/setup-node` 升到 v5，消掉 Node 20 弃用警告。
- 包元数据：补 `"os": ["win32"]`，非 Windows 平台上安装时直接报平台不匹配，而不是装完才发现唤窗和电源动作不可用。

## 1.0.0 — 2026-12-09

首个公开发布版本，重点是把插件做成可以直接从 GitHub 安装的形态：

- 打包：`exports` 补上 Host 会解析的 `./icon` 与 `./locale/*.json`；`files` 覆盖全部运行期文件并显式收进 `LICENSE`、`CHANGELOG.md`、`locale/*.json`。
- 新增 MIT `LICENSE`、本 `CHANGELOG`、Windows CI（Node 22.19 / 24，跑全量测试并校验打包文件清单）。
- README 增加安装说明：插件页「添加插件」、`dsh plugin add`、本地目录/压缩包、手动登记 profile 四种方式，以及打包与发布说明。
- 功能与 0.4.3 相同：会话结束返回 DSH、追问与授权时唤窗、睡前电源动作。

## 0.4.3 — 2026-12-07

- 修复：追问（`user-questions/request`）与授权（`approval/request`）弹出时，唤窗逻辑没有挂到事件链生效位置的问题——现在插在 waterfall 链首，并在唤窗后原样 `next()`。
- 修复：会话结束提示音改为独立发声，不再依赖面板是否挂载。
- 工作台「事件记录」不再以成功为分界，最近的记录始终可见。
- 文档：补项目报告与回退说明。

## 0.4.2 — 2026-11-14

- 智能睡眠任务的「停留时长」与「稍后提醒」接受小数分钟。

## 0.4.1 — 2026-11-14

- 电源动作：所有挂起 API 都拒绝时，回退到 `SC_MONITORPOWER`（仅息屏）。

## 0.4.0 — 2026-11-14

- 移除内置任务规划器（迁移到独立插件），`dsh-workspace-local` 只保留唤窗与睡前电源两块能力。

## 0.1.0 – 0.3.4 — 2026-11-13 – 2026-11-14

- 首次版本与密集迭代：会话结束唤回窗口、睡前电源动作（关机 / 重启 / 睡眠 / 休眠 / 锁屏 / 息屏）、koffi 进程内唤窗与 PowerShell 回退、侧栏工作台页面、诊断与事件记录。