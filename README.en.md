# dsh-workspace-local

[![CI](https://github.com/wang1ge/dsh-workspace-local/actions/workflows/ci.yml/badge.svg)](https://github.com/wang1ge/dsh-workspace-local/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

English | [中文](README.md)

A DeepSeek Harness plugin for the "humans work the day shift, the machine works the night shift" workflow. Two independent switches, both on a **Workspace** page in the sidebar.

![Workspace page: status strip on top, one card for returning the window and one for the bedtime power action, filtered event log below](assets/shot-page.png)

## What it does

1. **Come back when the turn ends.** When a session finishes, bring the DSH window to the front, switch back to the conversation, show a system notification and/or chime — each of those four is its own switch.
2. **Attention wake.** The same wake-up also fires when the agent asks you a question or requests approval — the two moments you would otherwise miss while away from the desk.
3. **Bedtime power action.** After all sessions have been idle for N minutes, run a shutdown, restart, sleep, hibernate, lock or display-off. Dry-run by default, and the action has to be explicitly armed before it will do anything.

## Requirements

- Windows (the wake-up and power actions are Win32 calls on the host side).
- DSH 0.2.1 or newer (see the `engines.dsh` range in `package.json`).
- The `dsh plugin` command, which ships with DSH.

## Install

From GitHub — in the sidebar open **Plugins**, click **Add plugin**, and paste:

```
github:wang1ge/dsh-workspace-local
```

Or from a terminal (`--profile web` is the usual Web GUI profile):

```powershell
dsh plugin --profile web add github:wang1ge/dsh-workspace-local
```

Pin a release with `#v1.0.2` (or any branch, tag or commit). A local checkout also works: give the plugin manager the absolute path of this directory.

## Settings worth knowing

- **Wake method** — `Auto` stays in-process (no new windows); the PowerShell fallback is only used when the in-process path cannot reach the window.
- **Arming** — the power action stays disarmed until you press *Arm now* (or enable arm-on-start). Arming asks for confirmation and names the action, the idle minutes and whether it is a dry run.
- **Event log** — the last 200 events, filterable to problems only; each line records which window was found, whether it was cloaked, and what the foreground was afterwards.

## Compatibility

- `engines.dsh` is `>=0.2.0-0 <0.2.1-0 || >=0.2.1-rc.1 <0.3.0-0`. The prerelease branch is spelled out on purpose: a range without a prerelease comparator on the same `major.minor.patch` tuple silently excludes prerelease builds of the harness.
- Windows only (`os: ["win32"]`); the client half degrades to a read-only card on other platforms.
- Reference symbols and the window title are configurable, because the desktop shell's title is not a contract.

## Development

```powershell
npm test          # node --test, 191 tests, no network
```

`test/client-ui.test.js` renders the client half in a fake host (the same `__ModuleLoader__` contract the real host uses) and asserts the routes and payloads it posts; `test/service.test.js` covers the waterfalls, the wake paths and the watchdog state machine.

## Limits

- Wake-up needs the desktop app: a browser tab is focused via the shell, which only exists in the Electron shell.
- The power action cannot survive a machine that is already asleep; it fires before sleeping, not after.
- Sleep/hibernate behaviour depends on the firmware: three kernel entry points (`SetSuspendState`, `SetSystemPowerState`, `ExitWindowsEx`) behave differently on modern-standby (S0) machines. The page says so when the machine wakes into hibernate instead.

## License

MIT © wang1ge
