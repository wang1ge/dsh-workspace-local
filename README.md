# dsh-workspace-local

[![CI](https://github.com/wang1ge/dsh-workspace-local/actions/workflows/ci.yml/badge.svg)](https://github.com/wang1ge/dsh-workspace-local/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.en.md) | 中文

DSH 插件：给「人在白班、机器上夜班」的工作流补两块能力。两项功能各自独立开关，页面在侧栏「工作台」。

![工作台页面：顶部状态摘要，唤窗与睡前电源两张卡片，底部带筛选的事件日志](assets/shot-page.png)

## 安装

要求：Windows（宿主机侧的唤窗与电源动作依赖 Win32）+ DSH 0.2.1 及以上（`engines.dsh` 声明的范围）。

### 从 GitHub 安装（推荐）

在 Harness 侧栏打开**插件**，点右上**添加插件**，在输入框里填下面对应的 spec：

```
github:wang1ge/dsh-workspace-local
```

或者用命令行（`--profile` 填你的 profile 名，Web GUI 一般是 `web`）：

```powershell
dsh plugin --profile web add github:wang1ge/dsh-workspace-local
```

- 也接受完整地址：`https://github.com/wang1ge/dsh-workspace-local`、`git+https://github.com/wang1ge/dsh-workspace-local.git`。
- 要固定到某个分支 / 标签 / 提交，按 pnpm 的写法加 `#<ref>`，例如 `github:wang1ge/dsh-workspace-local#v1.0.3`。
- 首次安装需要能访问 github.com；网络不通时插件页会提示「无法访问 GitHub」并给出「改用国内镜像」，也可以走下面的本地方式。
- 安装成功后默认启用；如果侧栏没有出现「工作台」，重启一次 DSH。

### 从本地目录 / 压缩包安装

「添加插件」和 `dsh plugin add` 都接受本地**绝对路径**，开发时最省事：

```powershell
dsh plugin --profile web add C:\path\to\dsh-workspace-local
```

发布版也可以下载 GitHub Release 里的 `.tgz` 压缩包，填它的绝对路径即可。

### 手动安装（备用）

如果 CLI 和插件页都用不了，可以在 profile 目录（`~/.dsh/profiles/<name>/package.json`）里手动登记，然后重启 DSH：

```json
{
  "dependencies": {
    "dsh-workspace-local": "link:C:/path/to/dsh-workspace-local"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-workspace-local"]
    }
  }
}
```

## 功能

### 1. 会话结束自动返回 DSH（autoReturn）

任何 DSH 会话跑完（`api-session/status` 变为 idle）时：

- 浏览器端：切回对话面板 + 系统通知 / 两声「噔」的提示音（各自独立开关，页面上可「试听」）；
- 若是**最后一个**在跑的会话结束：Host 端把 DSH 窗口唤到前台（仅 Windows）；
- **问答/授权请求时也唤窗**（子开关 `wakeOnPrompt`，默认开）：agent 停下来等审批或提问时同样把你叫回窗口。

唤窗路径（页面里可选，并有「测试唤窗」「诊断」按钮当场验证）：

| 方式 | 说明 |
| --- | --- |
| `auto`（默认） | **只在进程内**：koffi 直接 P/Invoke user32；找不到窗口就如实报告，**不会**偷偷起 PowerShell |
| `native` | 与 `auto` 等价，显式写法 |
| `powershell` | 旧路径（Spawn 隐藏 powershell.exe）；**明确选择**且打开 `允许用 PowerShell 兜底` 才会用 |

为什么默认关掉脚本路径：PowerShell 兜底会 spawn 一个 `-WindowStyle Hidden` 的 powershell.exe，杀软「系统加固」把这种模式判为「隐藏执行 PowerShell」并弹窗（火绒实测）。脚本路径因此改为默认关闭，页面上有独立开关 `wake.allowPowerShell`（默认关）才启用；点「诊断」可以拿到 koffi 搜索路径、窗口列表与最终命中的窗口，用来判断到底是「进程内 FFI 不可用」还是「没找到窗口」。

夜间防睡同理：现在只有进程内 `SetThreadExecutionState`，**任何情况下都不再起子进程**。

窗口匹配顺序：标题**以** `DeepSeek Harness` 结尾（桌面端）→ 标题**包含**该串（例如 Edge 标签页）→ 本进程 pid；标题后缀可在页面修改。

子开关：唤回窗口 / 切面板 / 通知 / 声音 / 问答授权也唤窗。

提示音与系统通知是两个独立开关：`notify` 只负责桌面通知，`sound` 只负责两声「噔」（880 Hz → 660 Hz，约 0.55 秒）。会话结束的监听挂在模块级（`client.js` 的 `apply()` 里），所以人在对话页、工作台页或任何面板时都会响，不再依赖工作台面板是否打开。浏览器自动播放策略要求先有一次用户手势，页面上任意一次点击（或「试听」按钮）都会解锁共享的 `AudioContext`；没有 Web Audio 时页面会给出提示而不是静默失败。

进程内唤窗的前台解锁细节：Windows 只允许「持有当前前台输入队列」的线程调用 `SetForegroundWindow`。所以实现会先把本线程附加到**当前前台窗口所属线程**（而不是目标窗口自己的线程），再 `SetForegroundWindow` → `BringWindowToTop` → `SwitchToThisWindow`，最后解挂；`SwitchToThisWindow` 是异步投递的，因此结果用最多 200ms 的轮询确认，避免把「其实已经拉起来了」误报成失败。`SwitchToThisWindow` 的第二个参数固定传 `false`：传 `true` 等于告诉系统「这是一次 Alt-Tab 切换」，某些机器会把上一个窗口「收起来」，看起来就像它自己关了。

每次唤窗都会记录事实而不是只记成功/失败：`detail` 里带目标窗口 `hwnd`、目标是否 visible/最小化、`cloaked` 值、`onScreen`、以及唤窗后的前台窗口，「测试唤窗」按钮也会把这段文字直接显示出来。判断「为什么明明点了却没反应」时，先看这段 detail（或 `~/.dsh/dsh-workspace-local/log.json` 的 `wake-test-*` / `auto-return-*` 条目）：`hidden` 说明窗口本身被隐藏了，`foreground stayed elsewhere` 说明前台锁没让开。

还有一种更隐蔽的情况：窗口**在另一个虚拟桌面**上。这时它完全可以被设为前台（`fg` 等于目标 hwnd、`visible` 也正常），但用户屏幕上看不到任何东西——只看到一瞬闪烁。实现会先用 `DwmGetWindowAttribute(DWMWA_CLOAKED)` 检查是否被 shell 遮蔽，`cloaked>0` 时如实返回 `reason: 'cloaked'`，页面上提示「按 Win+Tab 看它是不是在别的桌面」，而不是报一个用户看不到的成功。`onScreen=false`（`MonitorFromWindow` 返回 0）则表示窗口被停在所有显示器之外。点「诊断」还会额外给出当前前台窗口的标题，用来确认是不是唤到了别的窗口。

如果 `cloaked=1`（`DWM_CLOAKED_APP`）但用户确信没有别的桌面，那多半是应用自己还持有一个**同标题的孪生窗口**（隐藏的渲染/预加载窗口）。所以选窗口不再「先到先得」：`rankWindows` 给每个候选打分（标题后缀 100 / 标题包含 60 / 属于本进程 40，最小化 −1，不可见 −5，`cloaked>0` 再 −60），`wakeNativeWindow` 按分数前几名逐个尝试，全部失败时在 `detail` 里附 `tried=<hwnd>[/cloaked],…`。点「诊断」还会把这份清单（按分数排序的窗口 + 命中窗口 + 前台窗口，含每个窗口的 hwnd/可见性/cloaked/标题）写进 `log.json` 的 `diagnose` 条目，方便事后排查。

**为什么「测试唤窗」是 3 秒后触发**：你是在工作台页里点这个按钮的，那一瞬间应用本来就是前台，任何唤窗都会诚实地回答「已经在前台」（日志里是 `(already in front)`），看不出真实效果。按钮于是请求宿主等 3 秒再唤——这 3 秒足够你切到 Edge 或别的窗口，然后观察应用到底有没有被拉到前台。

**问答/授权也唤窗为什么曾经完全没反应**（0.4.3 修复）：`approval/request` 与 `user-questions/request` 是 **waterfall** 事件，监听器按注册顺序串行执行，前一个不调用 `next()` 就把它后面的人全部饿死。桌面端自带的 web 客户端转发器（`@deepseek-ai/dsh-api-remotes`，随 `dsh-base`/`dsh-web-app` 先加载）拿到浏览器里的选择后直接 `settled.resolve(outcome.value)` 返回、**不调 `next()`**；本插件注册得晚，于是 `onAttention()` 一次都没执行（旧 `log.json` 里 `attention-*` 条目为 0，而 `session-ended`/`wake-test-ok` 都在正常记录——会话结束走的是 `api-session/*` 的 emit 模式，没有链，所以不受影响）。修复办法是注册时带上 `{ prepend: true, global: true }`（`lib/events.js` 的 `ATTENTION_HOOK_OPTIONS`）：插到链首，先唤窗、再把请求原样 `next()` 下去，不改变任何决定。`test/events.test.js` 里用一个先到先得的内核复现了「排在转发器后面就永不执行」，并断言修复后唤窗发生在答案返回之前。

### 2. 睡前最后一个任务（sleepTask）

**所有 DSH 会话空闲** 持续 N 分钟（默认 5）→ 页面显示倒计时 → 执行设定的电源动作（默认 `shutdown /s /t 20`，20 秒是留给 abort 的窗口）。

电源动作（设置区「到点执行」，`sleepTask.action`）：

| 动作 | 路线 | 说明 |
| --- | --- | --- |
| `shutdown`（默认） | `shutdown.exe /s /t 20` | 20 秒系统宽限，可 `shutdown /a` 撤销 |
| `restart` | `shutdown.exe /r /t 20` | 同上，重启 |
| `sleep` | 进程内，按「睡眠方式」依次尝试 `SetSuspendState(0,0,0)` → `NtSetSystemPowerState(2,2,0)` → `SetSystemPowerState(TRUE,FALSE)`；**三条都被拒（例如都返回 50 ERROR_NOT_SUPPORTED）时自动退到息屏**，detail 里写明「suspend APIs refused … display turned off」 | 不开子进程；能力探测只写日志，成功与否以调用本身为准 |
| `hibernate` | 进程内，同样的三条路线（`SetSuspendState(1,0,0)` / `NtSetSystemPowerState(3,5,0)` / `SetSystemPowerState(FALSE,FALSE)`） | 同上，用 `IsPwrHibernateAllowed()` 探测 |
| `lock` | 进程内 `LockWorkStation()` | 只锁屏，机器继续跑 |
| `screenoff` | 进程内广播 `WM_SYSCOMMAND`/`SC_MONITORPOWER(2)` | 只灭屏、系统照跑；Modern Standby 机器会跟着进入待机，任意键鼠立刻回来。可单独选它来验证息屏是否有效 |

- 状态条同时出现在 **工作台页** 与 **会话页**：会话页那份是**可拖动浮动卡**（`conversation.composer.dock`），拖标题栏移动、双击标题复位；**折叠后不是空盒子**——卡片缩成一枚胶囊，title 位置直接显示当前状态（「3:21 后睡眠」/「已暂停，…」/「尚未布防」），点这一行或 ▢ 按钮展开。位置与折叠状态存 `localStorage`（`dsh-workspace-local:dock`），窗口缩放时自动夹回视口内；按钮上的按下事件不会再被拖动逻辑吃掉（早前的 `preventDefault` 把 click 一起取消了，折叠键看着像坏了）。功能三关闭时两张卡都不渲染。配色只用主题 token（`--dsw-alias-bg-overlay` / `--dsw-alias-label-primary` 等），浅色与深色主题都保持对比度——之前用的是不存在的 `--dsw-color-*`，卡片在深色主题下变成「黑底黑字」；
- **启动不自动布防，开关本身也会复位**：`sleepTask.armOnStart` 默认 `false`。宿主每次启动时，昨天留下的「睡前最后一个任务」开关键会被写回 **关**，页面停在「尚未布防」，点卡片上的 **现在布防**（一步把开关打开并开始计时）才进入状态。想夜间无人值守就打开设置里的「应用启动时自动布防」——它同时会把功能开关保持为开并直接布防。未布防时不会阻止系统睡眠；
- **睡眠方式可选**（`sleepTask.sleepMethod`）：`suspend`（默认，`powrprof!SetSuspendState(0,0,0)`，失败再试其余两条）、`ntsetpowerstate`（`ntdll!NtSetSystemPowerState(2,2,0)`，开始菜单走的同一入口）、`systempowerstate`（`kernel32!SetSystemPowerState(TRUE,FALSE)`）。三条都交给系统电源管理器，只有顺序不同；在只有 S0 的机器上它们的表现可能不同——某种方式若把你带进 **休眠**（出厂商 logo、要重新开机），换另一种再试。**把休眠关掉以后（`powercfg -h off`）如果三条都毫无反应，说明这台固件不认 API 发起的挂起**，只能走系统电源菜单，这不是插件能绕开的（下面「诊断」里的 `powercfg /requests` 会告诉你有没有别的程序在阻止睡眠）；
- 每次睡眠前会 **启用 `SeShutdownPrivilege`**（`OpenProcessToken` + `AdjustTokenPrivileges`）：这是 `SetSuspendState` 的文档要求，缺了它调用返回 0、机器毫无反应。detail 里会写 `[SeShutdownPrivilege enabled]` 或 `[SeShutdownPrivilege not held (1300)]`，失败时还带 `GetLastError()` 数值（1314 = 权限不足），所以「为什么没睡」可以直接从日志判断；
- 睡眠/休眠走的是系统同一套 API，效果等同电源菜单；但**「睡眠」在本机可能变成休眠**：`powercfg /a` 只列出「待机 (S0 低电量待机)」与「休眠」，S3 被固件/S0 取代，S0 之后由系统/驱动进一步进 S4，于是出现「logo + 数十秒 + 只能按电源键」。键鼠唤不醒属于**设备唤醒权限**（`powercfg /devicequery wake_armed`）与 S0 策略，插件不越权改系统电源设置；页面上点「诊断」会把 `powercfg /a`、`powercfg /requests`（谁在阻止睡眠）、可唤醒设备、上次唤醒原因一起列出来；
- `IsPwrSuspendAllowed()` / `IsPwrHibernateAllowed()` **只作为日志信息**：S0 机型这两个探测会返回 false，但真正的挂起仍然有效，所以插件照常调用 `SetSuspendState`，把探测值写进 detail（`IsPwrSuspendAllowed()=false — S1-S3 absent, the call is still authoritative`），由调用结果决定成功与否；
- 默认 **dryRun 演练模式**：只记日志与广播，不真执行——先在页面上看它何时会动手，满意后再关 dryRun；
- 触发一次后进入 **锁定（fired/latched）**：不会五分钟后又偷偷再触发，页面写明「已触发……不会重复触发」，点 **重新布防** 才开始下一轮；
- 倒计时/空闲中可：按设置的小睡时长（默认 30 分钟，页面内可改为 0.1–1440）**小睡**、**恢复监控**（取消小睡立即重新计时）、**今晚不{动作}**（自动在次日 08:00 重新布防）；
- 两个分钟数输入框（空闲时长、小睡时长）**接受小数**：`0.1` = 6 秒、`0.5` = 30 秒、`1.5` = 90 秒；下限 0.1 分钟，避免误填 0 让看门狗在下一个 tick 立刻动手。宿主按毫秒换算（`graceMinutes * 60000`），小数会在设置保存时保留两位；
- 会话状态未知时视为忙（宁可迟关不可早关）；
- 省电：页面只在「倒计时/已暂停」时跑 1 秒或 15 秒计时器，后台标签页与其它状态不跑（回到前台立即补一次刷新，计时器不因切后台而停止）；SSE 之外的兜底轮询从 30 秒放宽到 60 秒且标签页隐藏时跳过。

## 数据与接口

- 状态：`<DSH_HOME>/dsh-workspace-local/settings.json`、`log.json`（原子写，tmp+fsync+rename；损坏自动挪 `.corrupt-*`）。早前版本留下的 `plans.json` 不再读取，可自行删除。
- 路由：`/api/dsh-workspace-local/state|action|events`，仅信任浏览器同源/带 `dsh-auth-*` cookie 的回环请求（裸 curl 403；隧道到 127.0.0.1 的手机请求因带浏览器特征可通过）。

## 开关模型

- patch 行 `config.enabled`：整个插件（Host 引擎+路由）挂载开关，默认 true；
- 页面「功能开关」两项（settings.json 持久化）：各自独立；Host 重启后保持（「睡前最后一个任务」例外，见上文 `armOnStart`）。

## 回退（出问题时怎么办）

改动只有一处行为变化：两个问答/授权监听器改为插在 waterfall 链首。如果它带来问题，按下面的顺序回退，**越靠前越轻**，都不需要改代码即可验证。

**先判断是哪一类问题**，看 `<DSH_HOME>/dsh-workspace-local/log.json` 末尾：

| 现象 | 日志 | 含义 |
| --- | --- | --- |
| 提问/授权时**窗口乱跳**（例如策略插件自动拒绝的请求也把你叫回来） | 有 `attention-woke`，`reason=approval` 但页面上从没出现过弹窗 | 链首的副作用，不是唤窗坏了 |
| 提问/授权时**仍然不唤窗** | 依旧没有 `attention-*` 条目 | 事件没到插件（`bindAttentionEvents` 绑定时会写 `cannot bind …`），与本修复无关 |
| 唤窗失败 | `attention-wake-failed` + `detail`（`hidden` / `cloaked` / `foreground stayed elsewhere`） | 前台锁或窗口状态问题，见上文排查段落 |
| 请求**卡住不返回**（页面一直在等） | 无 `attention-woke` 也可能卡 | 监听器没走 `next()`——属于严重回归，立刻回退 |

**第 1 步 · 关掉开关（秒级，不用重启）**：工作台页把「问答授权也唤窗」（`autoReturn.wakeOnPrompt`）关掉。`onAttention()` 的第一道早退就会生效，链首监听器退化为「看一眼、立刻 `next()`」，请求链路完全不受影响，只是不再唤窗。

**第 2 步 · 撤销这次改动（分钟级）**：

```
cd dsh-workspace-local
git revert <0.4.3 的修复提交>
```

或直接改代码，把 `lib/events.js` 里的

```js
const ATTENTION_HOOK_OPTIONS = { prepend: true, global: true }
```

换成

```js
const ATTENTION_HOOK_OPTIONS = undefined
```

（`ctx.on(name, handler, undefined)` 等价于不传第三个参数，即回到旧的「排在链尾」行为——唤窗重新变成不生效，但绝不影响请求链路。）

**第 3 步 · 整个插件摘掉（彻底）**：把 profile 清单里 `dsh.profile.bundles` 的 `dsh-workspace-local` 一行删掉（`~/.dsh/profiles/<name>/package.json`），重启 DSH。所有唤窗/防睡/睡前任务一起消失，这是「保留 Harness 原样」的兜底。

**回退后要确认的事**：日志里不再出现新的 `attention-*` 条目即为回退成功；请求本身应当照常弹窗、照常返回。若**回退后请求仍然卡住**，那问题不在本插件，检查是否有别的 waterfall 插件（例如策略/审批插件）没有调用 `next()`。

## 开发

```
node test/*.test.js        # 或逐个跑；沙箱内 node --test 会 EPERM
```

185 项测试覆盖：存储/守卫/空闲看门狗（含触发锁定、重新布防、启动不自动布防与手动布防、开关复位、小数分钟换算与下限夹紧）/电源动作（5 种动作路线、能力探测只作日志、`SeShutdownPrivilege` 开启、三条挂起路线与优先级/回退、native 分支、非法值回落）/电源诊断（`powercfg` 四条查询含 `/requests`、GBK 回退、超时与失败降级）/唤窗（含 koffi 绑定的假 api、前台线程附加、cloaked 判定、候选排序）/防睡/事件绑定（含 waterfall 顺序：链尾被转发器饿死、`prepend` 后先唤窗再放行）/服务集成/HTTP 面/客户端渲染（含会话页浮动卡拖动与折叠、折叠态自走倒计时、按钮不触发拖动、未布防时的布防按钮、中文倒计时语序、睡眠方式下拉、占位符零残留回归）/包清单完整性。

包清单完整性（`test/manifest.test.js`）会拦住一类让插件在插件管理器里显示「异常 / 包不可用」的问题：`package.json` 带 UTF-8 BOM 或出现乱码时，Host 的 `JSON.parse` 会抛错，插件管理器就把已安装的包标成 `availability: missing`。手工编辑清单后务必保持无 BOM 的 UTF-8。

### 打包与发布

本插件**没有构建步骤**：源码就是产物，clone 下来即可安装运行，不需要 `pnpm install` 或编译。

```
npm pack --dry-run      # 检查将要打进包里的文件
npm pack                # 生成 dsh-workspace-local-<version>.tgz
```

`package.json` 的 `files` 必须覆盖全部运行期文件（`index.js`、`client.js`、`lib/`、`locale/*.json`、`icon.svg`、`cordis.patch.yml`）；`test/` 不进包。发布到 GitHub 时让 tag 与 `package.json` 的 `version` 对齐（`v1.0.0` ↔ `1.0.0`），这样 `github:wang1ge/dsh-workspace-local#v1.0.0` 可以稳定复现某个版本。也可以 `npm publish` 到 npm registry，安装时直接填包名 `dsh-workspace-local`。

### 发布到 GitHub

本目录就是仓库根（`package.json` 在根上），所以 GitHub 仓库建好后直接推送：先在 GitHub 建空仓库（**不要**勾选 README / .gitignore / license，避免冲突），然后

```powershell
git remote add origin https://github.com/wang1ge/dsh-workspace-local.git
git push -u origin main
git push origin --tags
```

之后每次发版：改 `package.json` 的 `version` 和 `CHANGELOG.md` → 提交 → 打 tag → 推送：

```powershell
git tag -a v1.0.1 -m "1.0.1"
git push --follow-tags
```

嫌手工步骤琐碎的话，用 `publish-workspace-plugin.ps1`（放在 `~/.dsh` 下即可）：它先核对 `version`、tag 与 HEAD 一致，跑全量测试和 `npm pack --dry-run`，列出待推送的提交，再问一次 `推送? (y/N)`，然后推送分支和 tag；如果设置了 `GH_TOKEN`，会顺手建 Release。先加 `-DryRun` 可以只看不动。脚本用的 UTF-8 必须带 BOM，否则 PowerShell 5.1 会把中文读成乱码并报语法错。

`.github/workflows/ci.yml` 会在 Windows 上跑 Node 22.19 与 24 的全量测试，再用 `npm pack --dry-run` 校验打包清单——发布前 CI 绿了再打 tag。

## 已知边界

- 唤窗仅 Windows；非 Windows 或找不到 koffi 时如实报告 `native-unavailable`，不会偷偷起脚本。
- 进程内 FFI 依赖随桌面端附带的 koffi（`resources/app.asar.unpacked/dsh/node_modules/koffi`）；用 `DSH_WORKSPACE_KOFFI` 可指到别处。
- 关机/重启使用系统 `shutdown.exe`；睡眠/休眠/锁屏走进程内 Win32 调用（不 spawn，避免杀软「隐藏执行 PowerShell」提示），调用被系统拒绝时记 `power-fired … failed:` 日志、不重试轰炸。
- 桌面端与 web profile 若同时运行且都布防了「睡前最后一个任务」，两个实例各按自己的看门狗计时（数据目录共用，但定时器不跨进程加锁）——夜间请只留一个实例开着该功能。