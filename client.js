/* dsh-workspace-local — Client half (no build chain; plain React.createElement).
 *
 * Surfaces:
 *   - sidebar row + center page "Workspace" (feature switches, task plan
 *     board, shutdown countdown bar, event log)
 *   - feature 1 behaviour that only a browser can do: switch back to the
 *     conversation panel, Notification, optional sound. The Host event
 *     "session-ended" arrives over our own SSE channel; window waking is the
 *     Host half's job (PowerShell user32), so this file stays desktop-agnostic.
 *
 * Failure policy: never throw out of apply() — a plugin must not take the
 * whole GUI down; all DOM/transport problems degrade to a log line.
 */
window.__ModuleLoader__.load({
  // The factory id MUST equal the package name: the host serves this artifact
  // as /plugins/<package>/client.js and the browser module table is keyed by it.
  id: 'dsh-workspace-local',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useMemo, useRef, useState } = React;
    const h = React.createElement;

    const PANEL_ID = 'dsh-workspace-local';
    const NS = 'dsh-workspace-local';
    // document-relative (page carries <base href="./">; leading slash breaks
    // proxied/tunneled deployments — same lesson as the official task board #1707)
    const PREFIX = 'api/dsh-workspace-local';
    // Mirror of POWER_ACTIONS in lib/shutdown.js: the UI is a picker over this.
    const POWER_ACTIONS = ['shutdown', 'restart', 'sleep', 'hibernate', 'lock', 'screenoff'];
    // Mirror of the sleep routes in lib/native.js (requestSuspend).
    const SLEEP_METHODS = ['suspend', 'ntsetpowerstate', 'systempowerstate'];

    const ZH = {
      'entry.label': '工作台',
      'meta.heading': '工作台自动化',
      'meta.sub': '会话自动返回 · 睡前关机',
      'features.title': '功能开关',
      'card.return.title': '会话结束唤窗',
      'card.return.sub': '会话跑完时把 DSH 窗口带到前台，并能顺带提示音、切回对话页。',
      'card.sleep.title': '睡前电源动作',
      'card.sleep.sub': '机器空闲到设定时长后执行关机/睡眠等动作；默认演练，不会真关机。',
      'summary.return': '唤窗',
      'summary.night': '守夜',
      'summary.last': '最近事件',
      'state.on': '开',
      'state.off': '关',
      'state.armed': '已武装',
      'state.unarmed': '未武装',
      'summary.none': '还没有事件',
      'log.all': '全部',
      'log.problems': '只看问题',
      'log.empty': '还没有事件记录',
      'confirm.arm': '确认武装守夜？空闲 {0} 分钟后将执行「{1}」{2}。',
      'confirm.dry': '（当前是演练，不会真关机）',
      'confirm.real': '（真实执行，会真的关机/睡眠）',
      'confirm.testWake': '3 秒后会把 DSH 窗口抢到前台，确认继续？',
      'error.hint': '如果刚装完或刚升级，先重启 DSH 或刷新页面；仍然不行就点「诊断」把结果发给我。',
      'feature.autoReturn': '会话结束自动返回 DSH',
      'feature.autoReturn.hint': '会话跑完时切回对话页、弹系统通知，并唤回 DSH 桌面窗口。',
      'feature.sleepTask': '睡前最后一个任务',
      'feature.sleepTask.hint': '所有会话空闲满设定时长后自动关机（默认演练模式）。',
      'opt.wakeWindow': '唤回桌面窗口',
      'opt.switchPanel': '切回对话页',
      'opt.notify': '系统通知',
      'opt.sound': '提示音',
      'opt.sound.hint': '会话结束时响两声「噔」，与系统通知开关无关。',
      'opt.soundTest': '试听',
      'opt.soundFailed': '无法播放提示音：浏览器还没允许音频，先点一下页面任意位置。',
      'opt.wakeOnPrompt': '问答/授权请求时也唤窗',
      'opt.wakeMethod': '唤窗方式',
      'wake.auto': '自动（只在进程内，不弹窗）',
      'wake.native': '进程内 FFI',
      'wake.powershell': 'PowerShell 脚本（会被杀软拦截）',
      'wake.allowPowerShell': '允许用 PowerShell 兜底（会触发杀软“隐藏执行 PowerShell”弹窗）',
      'wake.diagnose': '诊断',
      'wake.diagnosis': '诊断信息（可复制给我）',
      'wake.test': '测试唤窗（3 秒后）',
      'wake.testPending': '3 秒后唤起 —— 现在可以切到别的窗口，观察它有没有被拉到前台。',
      'wake.testOk': '唤窗成功',
      'wake.testFail': '唤窗失败：{0}',
      'wake.cloakedHint': '窗口被系统隐藏了（通常是它在另一个虚拟桌面，或被托盘收起来了）：按 Win+Tab 看它是不是在别的桌面。',
      'wake.titleSuffix': '窗口标题匹配（末尾）',
      'opt.preventIdleSleep': '布防期间阻止闲置睡眠',
      'opt.dryRun': '演练模式（不真关机）',
      'opt.graceMinutes': '空闲多少分钟后关机',
      'opt.snoozeMinutes': '小睡时长（分钟）',
      'opt.minutesHint': '可填小数：0.1 = 6 秒，0.5 = 30 秒，1.5 = 90 秒。',
      'shutting.title': '电源状态',
      'shutting.idle': '已布防：空闲中，等满 {0} 分钟后{1}',
      'shutting.countdown': '{0} 后{1}',
      'shutting.busy': '忙碌中，已暂停',
      'shutting.snoozed': '已暂停，{0} 前不会{1}',
      'shutting.fired': '已触发{0}{1}（已锁定，不会重复触发）',
      'shutting.dryrunSuffix': '（演练）',
      'shutting.snoozeFor': '小睡 {0} 分钟',
      'shutting.rearm': '重新布防',
      'shutting.resume': '恢复监控',
      'shutting.cancel': '今晚不{0}（明早 08:00 恢复布防）',
      'shutting.unarmed': '功能已开启，但尚未布防（本机启动后不会自动开始计时）',
      'shutting.arm': '现在布防',
      'opt.armOnStart': '应用启动时自动布防',
      'opt.armOnStartHint': '关闭时：每次重启应用，这个功能的开关会回到关闭状态，要手动打开并点「现在布防」；开启后：启动即开启并计时（适合夜间无人值守）',
      'opt.powerAction': '到点执行',
      'opt.sleepMethod': '睡眠方式',
      'opt.sleepMethodHint': '三种入口最终都交给系统电源管理器；它们在现代待机（S0）机器上的表现可能不同。如果某一种把你带进了「休眠」（要重新开机、出厂商 logo），换成另一种再试。',
      'sleepMethod.suspend': '挂起（SetSuspendState）',
      'sleepMethod.ntsetpowerstate': '内核（NtSetSystemPowerState，开始菜单同款）',
      'sleepMethod.systempowerstate': '系统电源态（SetSystemPowerState）',
      'dock.unarmed': '尚未布防',
      'dock.armed': '已布防，等待空闲',
      'power.shutdown': '关机',
      'power.restart': '重启',
      'power.sleep': '睡眠',
      'power.hibernate': '休眠',
      'power.lock': '锁屏',
      'power.screenoff': '仅息屏（不睡眠）',
      'dock.title': '电源状态（可拖动）',
      'dock.drag': '拖动可移动位置，双击标题重置',
      'dock.collapse': '折叠',
      'dock.expand': '展开',
      'log.title': '最近事件',
      'log.clear': '清空',
      'common.save': '保存',
      'common.cancel': '取消',
      'common.ok': '好',
      'error.offline': '无法连接 Host（dsh-workspace-local 服务未运行？）',
      'error.action': '操作失败：{0}',
      'notify.title': 'DSH 会话已完成',
    };
    const EN = {
      'entry.label': 'Workspace',
      'meta.heading': 'Workspace Automation',
      'meta.sub': 'auto-return · sleep-time shutdown',
      'features.title': 'Features',
      'card.return.title': 'Wake on session end',
      'card.return.sub': 'Bring the DSH window to the front when a session finishes, with an optional chime and panel switch.',
      'card.sleep.title': 'Bedtime power action',
      'card.sleep.sub': 'Run the chosen power action after the machine is idle; dry-run by default, nothing is really shut down.',
      'summary.return': 'Wake',
      'summary.night': 'Watch',
      'summary.last': 'Last event',
      'state.on': 'on',
      'state.off': 'off',
      'state.armed': 'armed',
      'state.unarmed': 'idle',
      'summary.none': 'no events yet',
      'log.all': 'All',
      'log.problems': 'Problems only',
      'log.empty': 'no events yet',
      'confirm.arm': 'Arm the watch? After {0} idle minutes it will run "{1}"{2}.',
      'confirm.dry': ' (dry run — nothing is shut down)',
      'confirm.real': ' (for real — this shuts the machine down)',
      'confirm.testWake': 'The DSH window will be pulled to the front in 3 seconds. Continue?',
      'error.hint': 'If you just installed or upgraded, restart DSH or reload the page; if it still fails, press Diagnose and send me the output.',
      'feature.autoReturn': 'Return to DSH when sessions finish',
      'feature.autoReturn.hint': 'Switch back to the conversation, notify, and wake the DSH desktop window.',
      'feature.sleepTask': 'Last task before sleep',
      'feature.sleepTask.hint': 'Shut down after everything has been idle for the set minutes (dry-run by default).',
      'opt.wakeWindow': 'Wake desktop window',
      'opt.switchPanel': 'Switch back to chat',
      'opt.notify': 'System notification',
      'opt.sound': 'Chime',
      'opt.sound.hint': 'Two beats when a session finishes — independent of system notifications.',
      'opt.soundTest': 'Preview',
      'opt.soundFailed': 'Cannot play the chime yet: the browser has not allowed audio — click the page once first.',
      'opt.wakeOnPrompt': 'Also wake for questions / approvals',
      'opt.wakeMethod': 'Wake method',
      'wake.auto': 'Auto (in-process only, no pop-up)',
      'wake.native': 'In-process FFI',
      'wake.powershell': 'PowerShell script (antivirus flags it)',
      'wake.allowPowerShell': 'Allow the PowerShell fallback (triggers antivirus "hidden PowerShell" warnings)',
      'wake.diagnose': 'Diagnose',
      'wake.diagnosis': 'Diagnostics (paste this back to me)',
      'wake.test': 'Test wake (in 3 s)',
      'wake.testPending': 'Firing in 3 seconds — switch to another window now and watch what happens.',
      'wake.testOk': 'Window focused',
      'wake.testFail': 'Wake failed: {0}',
      'wake.cloakedHint': 'The shell is hiding that window (usually another virtual desktop, or the tray): check Win+Tab.',
      'wake.titleSuffix': 'Window title suffix',
      'opt.preventIdleSleep': 'Block idle sleep while armed',
      'opt.dryRun': 'Dry run (do not really shut down)',
      'opt.graceMinutes': 'Shutdown after idle minutes',
      'opt.snoozeMinutes': 'Snooze length (minutes)',
      'opt.minutesHint': 'Decimals are allowed: 0.1 = 6 s, 0.5 = 30 s, 1.5 = 90 s.',
      'shutting.title': 'Power status',
      'shutting.idle': 'Armed: idle, waiting out the {0} grace before {1}',
      'shutting.countdown': '{1} in {0}',
      'shutting.busy': 'busy — countdown paused',
      'shutting.snoozed': 'paused until {0}',
      'shutting.fired': '{0} fired{1} (latched — no repeat)',
      'shutting.dryrunSuffix': ' (dry run)',
      'shutting.snoozeFor': 'Snooze {0}m',
      'shutting.rearm': 'Re-arm',
      'shutting.resume': 'Resume watching',
      'shutting.cancel': 'Not tonight (re-arm at 08:00)',
      'shutting.unarmed': 'Feature is on but not armed (this app does not start counting on its own)',
      'shutting.arm': 'Arm now',
      'opt.armOnStart': 'Arm automatically on app start',
      'opt.armOnStartHint': 'Off: the switch comes back off after a restart and you arm it by hand. On: the app starts armed (good for unattended nights).',
      'opt.powerAction': 'When it fires',
      'opt.sleepMethod': 'Sleep route',
      'opt.sleepMethodHint': 'All three hand the request to the same power manager; they differ in the entry point and behave differently on modern-standby (S0) machines. If one drops you into hibernate (firmware logo, slow boot), switch to another and try again.',
      'sleepMethod.suspend': 'Suspend (SetSuspendState)',
      'sleepMethod.ntsetpowerstate': 'Kernel (NtSetSystemPowerState, the Start-menu route)',
      'sleepMethod.systempowerstate': 'System power state (SetSystemPowerState)',
      'dock.unarmed': 'Not armed',
      'dock.armed': 'Armed, waiting for idle',
      'power.shutdown': 'shutdown',
      'power.restart': 'restart',
      'power.sleep': 'sleep',
      'power.hibernate': 'hibernate',
      'power.lock': 'lock screen',
      'power.screenoff': 'display off only',
      'dock.title': 'Power (drag me)',
      'dock.drag': 'Drag to move; double-click the title to reset',
      'dock.collapse': 'Collapse',
      'dock.expand': 'Expand',
      'log.title': 'Recent events',
      'log.clear': 'clear',
      'common.save': 'Save',
      'common.cancel': 'Cancel',
      'common.ok': 'OK',
      'error.offline': 'Cannot reach the Host (is dsh-workspace-local running?)',
      'error.action': 'Action failed: {0}',
      'notify.title': 'DSH session finished',
    };

    let translate = (key, ...args) => {
      const dict = ZH;
      let text = dict[key] ?? EN[key] ?? key;
      args.forEach((arg, index) => { text = text.split('{' + index + '}').join(String(arg)); });
      return text;
    };
    let language = 'zh';

    // ── transport ─────────────────────────────────────────────────────────
    async function fetchState() {
      const response = await fetch(PREFIX + '/state', { credentials: 'same-origin' });
      if (!response.ok) throw new Error('state ' + response.status);
      return response.json();
    }
    async function sendAction(action) {
      const response = await fetch(PREFIX + '/action', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok === false) {
        throw new Error(payload.error ?? ('http ' + response.status));
      }
      return payload;
    }
    function openEvents(onEvent) {
      let source = null;
      let closed = false;
      const connect = () => {
        if (closed) return;
        try {
          source = new EventSource(PREFIX + '/events', { withCredentials: true });
        } catch (error) {
          console.debug('dsh-workspace-local SSE unavailable', error);
          return;
        }
        source.onmessage = frame => {
          try { onEvent(JSON.parse(frame.data)); } catch (error) { console.debug('dsh-workspace-local bad frame', error); }
        };
        source.onerror = () => {
          // EventSource retries by itself; drop and let the poll loop cover us.
        };
      };
      connect();
      return () => {
        closed = true;
        if (source) source.close();
      };
    }

    // A snapshot shared by surfaces outside the workspace page (the dock above
    // the composer). The page keeps its own state so its optimistic updates and
    // error handling stay local; this store is deliberately read-mostly.
    const live = { state: null, listeners: new Set(), endedListeners: new Set(), started: false };
    function publishLive(next) {
      if (!next) return;
      // Remember when this snapshot landed: serverTime alone goes stale as soon
      // as it arrives, and a surface that draws a countdown from it would show
      // a frozen clock until the next poll.
      live.state = Object.assign({}, next, { receivedAt: Date.now() });
      for (const listener of Array.from(live.listeners)) {
        try { listener(live.state); } catch (error) { console.debug('dsh-workspace-local live listener failed', error); }
      }
    }
    function ensureLive() {
      if (live.started) return;
      live.started = true;
      fetchState().then(publishLive).catch(() => { live.started = false; });
      openEvents(message => {
        const type = message && message.type;
        if (type === 'session-ended') {
          // Session-end side effects belong to the module, not to a panel: the
          // conversation page only mounts the dock, so a handler living in the
          // workspace page's effect never ran for the ordinary case (finish a
          // task while chatting) — the chime and the notification silently did
          // nothing there. Fan the event out to whoever subscribed in apply().
          for (const listener of Array.from(live.endedListeners)) {
            try { listener(message.payload); } catch (error) { console.debug('dsh-workspace-local session-ended listener failed', error); }
          }
          return;
        }
        if (type === 'snapshot' || type === 'state-changed' || type === 'shutdown-phase' || type === 'shutdown-fired') {
          fetchState().then(publishLive).catch(() => {});
        }
      });
    }
    /** Run an action from a non-page surface and republish the new snapshot. */
    async function actLive(action) {
      try {
        const payload = await sendAction(action);
        if (payload.state) publishLive(payload.state);
        else publishLive(await fetchState());
      } catch (error) {
        console.debug('dsh-workspace-local live action failed', error);
      }
    }
    function useLiveState() {
      const [state, setState] = useState(live.state);
      useEffect(() => {
        live.listeners.add(setState);
        ensureLive();
        if (live.state) setState(live.state);
        return () => { live.listeners.delete(setState); };
      }, []);
      return state;
    }

    /** Subscribe to session-ended even when no workspace panel is mounted. */
    function onSessionEnded(listener) {
      live.endedListeners.add(listener);
      return () => { live.endedListeners.delete(listener); };
    }

    // ── session-end chime ─────────────────────────────────────────────────
    // One AudioContext for the whole page: browsers cap how many a page may
    // create, and only the first one a user gesture unlocked can ever make a
    // sound. The old code built a fresh context per chime, never resumed it and
    // played 0.08 gain for 0.9 s — inaudible next to a system notification.
    let audioCtx = null;
    let audioUnlockBound = false;
    function audioContext() {
      const AudioCtor = window.AudioContext ?? window.webkitAudioContext;
      if (!AudioCtor) return null;
      if (!audioCtx) {
        try { audioCtx = new AudioCtor(); } catch (issue) {
          console.debug('dsh-workspace-local audio unavailable', issue);
          return null;
        }
      }
      return audioCtx;
    }
    function unlockAudio() {
      const ctx = audioContext();
      if (!ctx) return;
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        Promise.resolve(ctx.resume()).catch(() => {});
      }
    }
    /**
     * Autoplay policies keep a fresh context suspended until the page sees a
     * gesture. Arming the listeners once means the first click anywhere (or the
     * preview button) makes later end-of-session chimes reliable.
     */
    function bindAudioUnlock() {
      if (audioUnlockBound) return;
      audioUnlockBound = true;
      try {
        window.addEventListener('pointerdown', unlockAudio, true);
        window.addEventListener('keydown', unlockAudio, true);
      } catch (issue) {
        console.debug('dsh-workspace-local audio unlock binding failed', issue);
      }
    }
    /** Two falling beats (~0.55 s): a cue, not a melody. */
    function scheduleChime(ctx) {
      const at = ctx.currentTime;
      const beats = [{ hz: 880, at: 0 }, { hz: 660, at: 0.22 }];
      for (const beat of beats) {
        const start = at + beat.at;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.frequency.setValueAtTime(beat.hz, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.22, start + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.3);
        osc.start(start);
        osc.stop(start + 0.32);
      }
    }
    /** Play the chime; false only when this browser has no Web Audio at all. */
    function playChime() {
      try {
        bindAudioUnlock();
        const ctx = audioContext();
        if (!ctx) return false;
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          // Start the beats after the resume lands, otherwise they are
          // scheduled on a clock that is not running and never sound.
          Promise.resolve(ctx.resume()).then(() => scheduleChime(ctx)).catch(() => {});
          return true;
        }
        scheduleChime(ctx);
        return true;
      } catch (issue) {
        console.debug('dsh-workspace-local chime failed', issue);
        return false;
      }
    }

    function formatClock(ms) {
      if (!ms) return '-';
      const date = new Date(ms);
      const pad = n => String(n).padStart(2, '0');
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
        ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }
    function formatDuration(ms) {
      if (ms === null || ms === undefined) return '-';
      const total = Math.max(0, Math.round(ms / 1000));
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const seconds = total % 60;
      const pad = n => String(n).padStart(2, '0');
      return hours > 0 ? hours + ':' + pad(minutes) + ':' + pad(seconds) : minutes + ':' + pad(seconds);
    }
    /**
     * One line of state for the minimised pill. It reuses the same templates
     * the expanded bar uses, so the two can never disagree about the wording.
     */
    function dockHeadline(watchdog, settings, nowMs) {
      const sleepTask = (settings && settings.sleepTask) || {};
      const verb = translate('power.' + (sleepTask.action || 'shutdown'));
      const phase = watchdog && watchdog.phase;
      const now = Number(nowMs ?? Date.now());
      if (phase === 'countdown') {
        const grace = Number(watchdog.graceMs ?? 0);
        const since = watchdog.idleSince === null || watchdog.idleSince === undefined
          ? now
          : Number(watchdog.idleSince);
        return translate('shutting.countdown', formatDuration(Math.max(0, since + grace - now)), verb);
      }
      if (phase === 'snoozed') return translate('shutting.snoozed', formatClock(watchdog.snoozeUntil), verb);
      if (phase === 'fired') {
        const suffix = sleepTask.dryRun === false ? '' : translate('shutting.dryrunSuffix');
        return translate('shutting.fired', verb, suffix);
      }
      if (phase === 'disabled') return translate('dock.unarmed');
      return translate('dock.armed');
    }


    // ── styles (one injected tag, theme-token friendly) ───────────────────
    const CSS_ID = 'dsh-workspace-local-styles';
    // Theme tokens come from the shell (cordis_inspect_query Theme/listTokens):
    // --dsw-alias-* are the only names that actually resolve. The dotted
    // --dsw-color-* guesses used before did not, so the cards inherited the
    // slot's text colour while painting their own dark surface — dark on dark.
    const TOKEN = {
      fg: 'var(--dsw-alias-label-primary, #1f2328)',
      fg2: 'var(--dsw-alias-label-secondary, #5b6169)',
      base: 'var(--dsw-alias-bg-base, #ffffff)',
      surface: 'var(--dsw-alias-bg-layer-1, #f6f7f9)',
      surface2: 'var(--dsw-alias-bg-layer-2, #eceef2)',
      overlay: 'var(--dsw-alias-bg-overlay, #ffffff)',
      border: 'var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
      border2: 'var(--dsw-alias-border-l2, rgba(128,128,128,.45))',
      brand: 'var(--dsw-alias-brand-primary, #247bbf)',
      error: 'var(--dsw-alias-state-error-primary, #d64545)',
      warn: 'var(--dsw-alias-state-warn-primary, #b06f00)',
      idle: 'var(--dsw-alias-state-idle-primary, #8b9099)',
    };
    function ensureStyles() {
      if (document.getElementById(CSS_ID)) return;
      const style = document.createElement('style');
      style.id = CSS_ID;
      style.textContent = [
        `.dw-root{display:flex;flex-direction:column;gap:16px;padding:16px;max-width:980px;margin:0 auto;`,
        ` width:100%;box-sizing:border-box;color:${TOKEN.fg};font-size:14px;`,
        // the page can grow past the panel; without this the extra cards are
        // simply clipped (there is no window scrollbar behind the layout)
        ' height:100%;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;',
        ' scrollbar-gutter:stable;-webkit-overflow-scrolling:touch;padding-bottom:28px}',
        '.dw-root *{box-sizing:border-box}',
        '.dw-head h2{margin:0;font-size:18px}',
        `.dw-head p{margin:4px 0 0;color:${TOKEN.fg2};font-size:12px}`,
        `.dw-card{border:1px solid ${TOKEN.border};border-radius:12px;`,
        ` padding:12px 14px;background:${TOKEN.surface}}`,
        `.dw-card h3{margin:0 0 10px;font-size:14px;color:${TOKEN.fg}}`,
        '.dw-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0}',
        '.dw-row .dw-label{display:flex;flex-direction:column;gap:2px;min-width:0}',
        `.dw-row .dw-label small{color:${TOKEN.fg2};font-size:11px;line-height:1.4}`,
        '.dw-sub{margin:2px 0 8px 22px;display:flex;flex-direction:column;gap:2px}',
        '.dw-sub .dw-row{padding:3px 0}',
        `.dw-switch{flex:0 0 auto;width:40px;height:22px;border-radius:11px;border:none;cursor:pointer;`,
        ` position:relative;background:${TOKEN.surface2};box-shadow:inset 0 0 0 1px ${TOKEN.border2};`,
        ' transition:background .15s,box-shadow .15s}',
        `.dw-switch[data-on=true]{background:${TOKEN.brand};box-shadow:inset 0 0 0 1px ${TOKEN.brand}}`,
        '.dw-switch::after{content:"";position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;',
        ` background:${TOKEN.fg2};box-shadow:0 1px 2px rgba(0,0,0,.25);transition:left .15s,background .15s}`,
        '.dw-switch[data-on=true]::after{left:20px;background:#fff}',
        '.dw-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:2px}',
        '.dw-inline{display:inline-flex;align-items:center;gap:8px}',
        `.dw-btn{border:1px solid ${TOKEN.border2};background:${TOKEN.surface};`,
        ` color:${TOKEN.fg};border-radius:8px;padding:4px 10px;font-size:12px;cursor:pointer}`,
        `.dw-btn:hover{background:${TOKEN.surface2}}`,
        `.dw-btn.primary{background:${TOKEN.brand};color:#fff;border-color:transparent}`,
        `.dw-btn.danger{color:${TOKEN.error};border-color:${TOKEN.error};background:transparent}`,
        `.dw-input,.dw-select{width:100%;border:1px solid ${TOKEN.border2};`,
        ` background:${TOKEN.base};color:${TOKEN.fg};border-radius:8px;padding:6px 8px;font-size:13px;`,
        ' font-family:inherit}',
        '.dw-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
        `.dw-bar.warn{border-color:${TOKEN.error};background:${TOKEN.surface}}`,
        // Floating card: fixed so it hovers over the conversation and can be
        // dragged; the slot it is registered in only supplies a mount point.
        // Opaque overlay surface + explicit label colour: it floats over
        // arbitrary content, so it cannot rely on inherited colour.
        `.dw-float{position:fixed;z-index:60;width:min(440px,94vw);border-radius:14px;padding:8px 10px 10px;`,
        ` border:1px solid ${TOKEN.border2};background:${TOKEN.overlay};color:${TOKEN.fg};`,
        ' box-shadow:0 12px 34px rgba(0,0,0,.3)}',
        '.dw-float.dragging{opacity:.94}',
        '.dw-float-head{display:flex;align-items:center;gap:6px;padding:2px 2px 6px;cursor:grab;user-select:none;',
        ' touch-action:none}',
        '.dw-float-head:active{cursor:grabbing}',
        `.dw-grip{color:${TOKEN.fg2};letter-spacing:2px;font-size:12px}`,
        `.dw-float-title{flex:1;font-size:12px;color:${TOKEN.fg2};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
        `.dw-icon{border:0;background:transparent;color:${TOKEN.fg2};cursor:pointer;font-size:13px;`,
        ' line-height:1;padding:2px 6px;border-radius:4px}',
        '.dw-icon:hover{background:' + TOKEN.surface2 + '}',
        '.dw-float .dw-card{border:0;background:transparent;box-shadow:none;padding:0}',
        '.dw-float .dw-bar{justify-content:flex-start}',
        '.dw-float.collapsed{width:auto;min-width:150px;padding-bottom:8px}',
        '.dw-float.collapsed .dw-float-title{cursor:pointer}',
        `.dw-hint{font-size:12px;line-height:1.5;color:${TOKEN.fg2};margin:-2px 0 6px}`,
        '.dw-compact{padding:4px 6px;font-size:12px;gap:8px}',
        '.dw-compact .dw-num{width:56px}',
        '.dw-compact .dw-btn{padding:3px 9px;font-size:12px}',
        '.dw-select{width:auto;min-width:120px;appearance:auto;padding-right:4px}',
        '.dw-num{width:74px}',
        '.dw-log{display:flex;flex-direction:column;gap:4px;max-height:220px;overflow:auto;font-size:12px}',
        '.dw-log .dw-entry{display:flex;gap:8px;line-height:1.5}',
        `.dw-log .dw-entry time{flex:0 0 auto;color:${TOKEN.fg2}}`,
        `.dw-error{color:${TOKEN.error};font-size:12px}`,
        `.dw-error .dw-error-hint{display:block;margin-top:4px;color:${TOKEN.fg2}}`,
        `.dw-sub{margin:-4px 0 10px;font-size:12px;line-height:1.5;color:${TOKEN.fg2}}`,
        '.dw-summary{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}',
        `.dw-stat{border:1px solid ${TOKEN.border};border-radius:10px;padding:10px 12px;` +
        ` background:${TOKEN.surface};display:flex;flex-direction:column;gap:4px;min-width:0}`,
        `.dw-stat-label{font-size:12px;color:${TOKEN.fg2}}`,
        '.dw-stat-value{font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dw-stat.on .dw-stat-value{color:#2e7d32}',
        '.dw-stat.warn .dw-stat-value{color:#b26a00}',
        `.dw-stat.off .dw-stat-value{color:${TOKEN.fg2}}`,
        '.dw-chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px}',
        `.dw-chip{border:1px solid ${TOKEN.border2};background:transparent;color:${TOKEN.fg2};` +
        ' border-radius:999px;padding:2px 10px;font-size:12px;cursor:pointer}',
        `.dw-chip.on{background:${TOKEN.surface2};color:${TOKEN.fg}}`,
        '.dw-log{min-height:96px}',
        '.dw-entry.ok span{color:#2e7d32}',
        '.dw-entry.warn span{color:#b26a00}',
        `.dw-entry.bad span{color:${TOKEN.error}}`,
        '.dw-skeleton{display:flex;flex-direction:column;gap:10px;padding:16px}',
        `.dw-skeleton i{display:block;height:14px;border-radius:6px;background:${TOKEN.surface2};` +
        ' animation:dw-pulse 1.2s ease-in-out infinite}',
        '@keyframes dw-pulse{0%,100%{opacity:.45}50%{opacity:1}}',
        '@media (max-width:640px){.dw-root{padding:10px;gap:12px}.dw-summary{grid-template-columns:1fr}}',
      ].join('');
      document.head.appendChild(style);
    }

    // ── tiny components ───────────────────────────────────────────────────
    function Switch({ on, onChange }) {
      return h('button', {
        class: 'dw-switch',
        type: 'button',
        role: 'switch',
        'aria-checked': on,
        'data-on': on ? 'true' : 'false',
        onClick: () => onChange(!on),
      });
    }
    function ToggleRow({ labelKey, hintKey, on, onChange, children }) {
      return h('div', null,
        h('div', { class: 'dw-row' },
          h('div', { class: 'dw-label' },
            h('span', null, translate(labelKey)),
            hintKey ? h('small', null, translate(hintKey)) : null),
          h(Switch, { on: Boolean(on), onChange })),
        children ? h('div', { class: 'dw-sub' }, children) : null);
    }

    function PowerBar({ watchdog, settings, nowMs, onAction, compact }) {
      const phase = watchdog.phase;
      // Clock skew between host and browser, captured once at mount.
      const [skew] = useState(() => Date.now() - Number(nowMs ?? Date.now()));
      const [tick, setTick] = useState(0);
      const [minutes, setMinutes] = useState(() => {
        const stored = Number(settings && settings.sleepTask && settings.sleepTask.snoozeMinutes);
        return Number.isFinite(stored) && stored > 0 ? stored : 30;
      });
      const live = phase === 'countdown' || phase === 'snoozed';
      // The ticker is keyed on the phase only and deliberately NOT gated on
      // document.visibilityState: skipping it while the tab was hidden left the
      // countdown frozen when the user came back (the effect never re-ran).
      useEffect(() => {
        if (!live) return undefined;
        const timer = setInterval(() => setTick(value => value + 1), phase === 'countdown' ? 1000 : 15_000);
        const onVisible = () => setTick(value => value + 1);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
        return () => {
          clearInterval(timer);
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
        };
      }, [phase, live]);
      void tick;
      if (!settings || !settings.sleepTask) return null;
      const now = Date.now() - skew;
      const action = (settings.sleepTask && settings.sleepTask.action) || 'shutdown';
      const verb = translate('power.' + action);
      let text = '';
      let warn = false;
      const graceText = formatDuration(watchdog.graceMs);
      // "disabled" means the watchdog is not armed: the feature can be on and
      // still idle (armOnStart is off), so offer the arm button instead of
      // pretending nothing is configured.
      if (phase === 'disabled') {
        return h('div', { class: 'dw-card dw-bar' + (compact ? ' dw-compact' : '') },
          h('div', null, h('b', null, translate('shutting.title') + ': '), translate('shutting.unarmed')),
          h('div', { class: 'dw-actions' },
            h('button', { class: 'dw-btn primary', type: 'button', onClick: () => onAction({ type: 'armShutdown' }) }, translate('shutting.arm'))));
      }
      if (phase === 'busy') text = translate('shutting.busy');
      else if (phase === 'armed-wait') text = translate('shutting.idle', graceText, verb);
      else if (phase === 'snoozed') text = translate('shutting.snoozed', formatClock(Math.max(now, watchdog.snoozeUntil ?? now)), verb);
      else if (phase === 'countdown') {
        const remaining = Math.max(0, (watchdog.idleSince ?? now) + (watchdog.graceMs ?? 0) - now);
        text = translate('shutting.countdown', formatDuration(remaining), verb);
        warn = true;
      } else if (phase === 'fired') {
        text = translate('shutting.fired', verb, settings.sleepTask.dryRun !== false ? translate('shutting.dryrunSuffix') : '');
        if (watchdog.firedAt) text += ' · ' + formatClock(watchdog.firedAt);
      }
      // Arm-lock or snooze both need an explicit way out; the countdown states
      // get the configurable snooze plus "not tonight".
      const paused = phase === 'snoozed' || phase === 'fired';
      const running = phase === 'countdown' || phase === 'armed-wait';
      const applyMinutes = () => {
        // Fractions are allowed: 0.5 = 30 s. The host clamps to MIN_MINUTES.
        const wanted = Math.min(1440, Math.max(0.1, Math.round((Number(minutes) || 30) * 100) / 100));
        setMinutes(wanted);
        return wanted;
      };
      return h('div', { class: 'dw-card dw-bar' + (warn ? ' warn' : '') + (compact ? ' dw-compact' : '') },
        h('div', null, h('b', null, translate('shutting.title') + ': '), text),
        (paused || running) && h('div', { class: 'dw-actions' },
          paused && h('button', {
            class: 'dw-btn', type: 'button',
            onClick: () => onAction({ type: 'rearmWatchdog' }),
          }, translate(phase === 'fired' ? 'shutting.rearm' : 'shutting.resume')),
          running && h('label', { class: 'dw-inline' },
            h('input', {
              class: 'dw-input dw-num', type: 'number', min: 0.1, max: 1440, step: 0.1, value: minutes,
              onChange: e => setMinutes(e.target.value),
              onBlur: () => {
                const wanted = applyMinutes();
                if (Number(settings.sleepTask.snoozeMinutes) !== wanted) {
                  onAction({ type: 'setSettings', settings: { sleepTask: { snoozeMinutes: wanted } } });
                }
              },
            }),
            h('button', {
              class: 'dw-btn', type: 'button',
              onClick: () => {
                const wanted = applyMinutes();
                if (Number(settings.sleepTask.snoozeMinutes) !== wanted) {
                  onAction({ type: 'setSettings', settings: { sleepTask: { snoozeMinutes: wanted } } });
                }
                onAction({ type: 'snoozeShutdown', minutes: wanted });
              },
            }, translate('shutting.snoozeFor', String(Math.min(1440, Math.max(0.1, Math.round((Number(minutes) || 30) * 100) / 100))))),
          ),
          // Was a 365-day snooze, which showed up as "8759:54:34" in the UI.
          // Now it means "not tonight": re-arm at the next 08:00.
          h('button', { class: 'dw-btn danger', type: 'button', onClick: () => onAction({ type: 'cancelShutdown' }) }, translate('shutting.cancel', verb))));
    }

    /** Coarse severity of a log line, for colouring and the "problems" filter. */
    function classifyEntry(entry) {
      const name = String((entry && entry.event) || '').toLowerCase();
      if (/(fail|error|refus|denied|cloak|crash|offline)/.test(name)) return 'bad';
      if (/(fire|shutdown|power|sleep|hibernate|snooze|arm|diagnose)/.test(name)) return 'warn';
      if (/(woke|wake|return|attention|chime)/.test(name)) return 'ok';
      return '';
    }

    /** Real side effects (focus theft, armed shutdown) ask once, with parameters. */
    function confirmAction(message) {
      if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
      try { return window.confirm(message) === true; } catch (issue) { return true; }
    }

    /** The one confirmation that matters: arming a real power action. */
    function confirmArmed(settings) {
      const sleepTask = (settings && settings.sleepTask) || {};
      const verb = translate('power.' + (sleepTask.action || 'shutdown'));
      const minutes = String(Number(sleepTask.graceMinutes) || 0);
      const note = sleepTask.dryRun === false ? translate('confirm.real') : translate('confirm.dry');
      return confirmAction(translate('confirm.arm', minutes, verb, note));
    }

    function EventLog({ entries, onClear }) {
      const [onlyProblems, setOnlyProblems] = useState(false);
      const rows = (entries || [])
        .filter(entry => !onlyProblems || classifyEntry(entry) === 'bad' || classifyEntry(entry) === 'warn')
        .slice(0, 30);
      return h('div', { class: 'dw-card' },
        h('div', { class: 'dw-bar' },
          h('h3', null, translate('log.title')),
          h('button', { class: 'dw-btn', type: 'button', onClick: onClear }, translate('log.clear'))),
        h('div', { class: 'dw-chips' },
          h('button', {
            class: 'dw-chip' + (onlyProblems ? '' : ' on'), type: 'button',
            onClick: () => setOnlyProblems(false),
          }, translate('log.all')),
          h('button', {
            class: 'dw-chip' + (onlyProblems ? ' on' : ''), type: 'button',
            onClick: () => setOnlyProblems(true),
          }, translate('log.problems'))),
        h('div', { class: 'dw-log' }, rows.length === 0
          ? h('div', { class: 'dw-hint' }, translate('log.empty'))
          : rows.map((entry, index) => h('div', { class: 'dw-entry ' + classifyEntry(entry), key: entry.at + '-' + index },
            h('time', null, formatClock(entry.at)),
            h('span', null, entry.event + (entry.detail ? ' — ' + entry.detail : ''))))));
    }

    /** Three tiles: is the wake on, is the watch armed, what happened last. */
    function StatusStrip({ settings, watchdog, entries }) {
      const returnOn = settings.features.autoReturn !== false
        && (settings.autoReturn.wakeWindow !== false || settings.autoReturn.wakeOnPrompt !== false);
      const sleepOn = settings.features.sleepTask !== false;
      const armed = Boolean(watchdog && watchdog.armed === true);
      const last = Array.isArray(entries) && entries.length ? entries[0] : null;
      const stat = (key, labelKey, value, tone) => h('div', { class: 'dw-stat ' + tone, key },
        h('span', { class: 'dw-stat-label' }, translate(labelKey)),
        h('span', { class: 'dw-stat-value' }, value));
      return h('div', { class: 'dw-summary' },
        stat('r', 'summary.return', returnOn ? translate('state.on') : translate('state.off'), returnOn ? 'on' : 'off'),
        stat('n', 'summary.night', sleepOn ? (armed ? translate('state.armed') : translate('state.unarmed')) : translate('state.off'),
          sleepOn ? (armed ? 'on' : 'warn') : 'off'),
        stat('l', 'summary.last', last ? formatClock(last.at) + ' · ' + last.event : translate('summary.none'),
          last ? (classifyEntry(last) || 'off') : 'off'));
    }

    // ── floating power card ───────────────────────────────────────────────
    // The card lives in the composer dock slot but is positioned fixed, so it
    // floats over the conversation and can be dragged anywhere. Where it sits
    // is a user preference, not host state: localStorage is enough, and it
    // keeps working while the host restarts.
    const DOCK_KEY = 'dsh-workspace-local:dock';

    function readDockLayout() {
      try {
        const raw = window.localStorage?.getItem(DOCK_KEY);
        if (!raw) return { x: null, y: null, collapsed: false };
        const parsed = JSON.parse(raw) || {};
        return {
          x: Number.isFinite(parsed.x) ? parsed.x : null,
          y: Number.isFinite(parsed.y) ? parsed.y : null,
          collapsed: parsed.collapsed === true,
        };
      } catch (issue) {
        console.debug('dsh-workspace-local dock layout unreadable', issue);
        return { x: null, y: null, collapsed: false };
      }
    }

    function writeDockLayout(layout) {
      try {
        window.localStorage?.setItem(DOCK_KEY, JSON.stringify(layout));
      } catch (issue) {
        console.debug('dsh-workspace-local dock layout not saved', issue);
      }
    }

    /** Keep the card inside the viewport; the default spot is bottom-right. */
    function clampDock(layout, size) {
      const viewWidth = Number(window.innerWidth) || 1280;
      const viewHeight = Number(window.innerHeight) || 800;
      const width = Math.max(200, Math.min(size.width || 320, viewWidth - 24));
      const height = Math.max(48, Math.min(size.height || 120, viewHeight - 24));
      const minX = 8;
      const minY = 8;
      const maxX = Math.max(minX, viewWidth - width - 8);
      const maxY = Math.max(minY, viewHeight - height - 8);
      const x = Number.isFinite(layout.x) ? layout.x : maxX;
      const y = Number.isFinite(layout.y) ? layout.y : maxY;
      return {
        x: Math.min(maxX, Math.max(minX, x)),
        y: Math.min(maxY, Math.max(minY, y)),
      };
    }

    /**
     * Same status bar, floating over every conversation page. It keeps its own
     * snapshot so it works without the workspace panel open, and renders
     * nothing while feature 3 is off.
     */
    function PowerDock() {
      const state = useLiveState();
      const [layout, setLayout] = useState(readDockLayout);
      const [grab, setGrab] = useState(null);
      const [size, setSize] = useState({ width: 0, height: 0 });
      const dockRef = useRef(null);
      const layoutRef = useRef(layout);
      layoutRef.current = layout;

      // A minimised pill draws its own one-line countdown, and the snapshot is
      // only refetched on events or the 60s poll. Without a local ticker the
      // pill showed the same "0:50" until some unrelated event refreshed it.
      const phase = state && state.watchdog ? state.watchdog.phase : 'disabled';
      const [tick, setTick] = useState(0);
      const ticking = phase === 'countdown';
      useEffect(() => {
        if (!ticking) return undefined;
        const timer = setInterval(() => setTick(value => value + 1), 1000);
        return () => clearInterval(timer);
      }, [ticking]);
      void tick;
      const now = state && Number.isFinite(Number(state.serverTime))
        ? Number(state.serverTime) + (Date.now() - Number(state.receivedAt ?? Date.now()))
        : Date.now();

      // Measure once the card is on screen (its height changes when collapsed)
      // so dragging and clamping use real dimensions.
      useEffect(() => {
        const node = dockRef.current;
        if (!node || typeof node.getBoundingClientRect !== 'function') return;
        const rect = node.getBoundingClientRect();
        if (!rect || !rect.width) return;
        setSize(current => (current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height }));
      }, [layout.collapsed, state]);

      // A spot saved on a wide screen must not strand the card off-screen on a
      // phone over the tunnel; re-clamp whenever the viewport changes.
      useEffect(() => {
        const onResize = () => setLayout(current => ({ ...current, ...clampDock(current, size) }));
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, [size.width, size.height]);

      const onPointerDown = event => {
        if (event.button !== undefined && event.button !== 0) return;
        // Never start a drag from a control: preventDefault here used to eat
        // the click that the collapse button needed, which made the button
        // look dead.
        const target = event.target;
        if (target && typeof target.closest === 'function' && target.closest('button')) return;
        const origin = clampDock(layoutRef.current, size);
        setGrab({ pointerId: event.pointerId, offsetX: event.clientX - origin.x, offsetY: event.clientY - origin.y });
        try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* not supported */ }
      };
      const onPointerMove = event => {
        if (!grab || (event.pointerId !== undefined && grab.pointerId !== event.pointerId)) return;
        const next = clampDock({ x: event.clientX - grab.offsetX, y: event.clientY - grab.offsetY }, size);
        setLayout(current => ({ ...current, ...next }));
      };
      const onPointerUp = () => {
        if (!grab) return;
        setGrab(null);
        writeDockLayout(layoutRef.current);
      };
      const toggleCollapsed = () => {
        setLayout(current => {
          const next = { ...current, collapsed: !current.collapsed };
          writeDockLayout(next);
          return next;
        });
      };

      // Hooks above run unconditionally; the bail-outs below are render-time
      // only, which keeps the hook order stable.
      if (!state || !state.settings || !state.settings.sleepTask) return null;
      if (!state.settings.features || !state.settings.features.sleepTask) return null;
      // An unarmed watchdog still gets the card: it carries the arm button.
      if (!state.watchdog) return null;
      const position = clampDock(layout, size);
      // Minimised, the card keeps the grip and one line of state: it stays
      // useful (you can still read the countdown) instead of turning into an
      // empty box with a mystery icon.
      const collapsed = layout.collapsed === true;
      return h('div', {
        class: 'dw-float' + (collapsed ? ' collapsed' : '') + (grab ? ' dragging' : ''),
        ref: dockRef,
        style: { left: position.x + 'px', top: position.y + 'px' },
      },
        h('div', {
          class: 'dw-float-head',
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel: onPointerUp,
          title: translate('dock.drag'),
        },
          h('span', { class: 'dw-grip', 'aria-hidden': true }, '⠿'),
          h('span', {
            class: 'dw-float-title',
            // While minimised this line is the whole card, so clicking it is
            // the obvious way back to the full bar.
            onClick: collapsed ? toggleCollapsed : undefined,
            // No drag handle small enough to find twice: double-clicking the
            // title puts the card back in its default corner.
            onDoubleClick: () => {
              const next = { x: null, y: null, collapsed: layoutRef.current.collapsed };
              setLayout(next);
              writeDockLayout(next);
            },
          }, collapsed
            ? dockHeadline(state.watchdog, state.settings, now)
            : translate('dock.title')),
          h('button', {
            class: 'dw-icon', type: 'button',
            title: translate(collapsed ? 'dock.expand' : 'dock.collapse'),
            'aria-label': translate(collapsed ? 'dock.expand' : 'dock.collapse'),
            onClick: toggleCollapsed,
          }, collapsed ? '▢' : '—')),
        collapsed ? null : h('div', { class: 'dw-float-body' },
          h(PowerBar, {
            watchdog: state.watchdog,
            settings: state.settings,
            nowMs: now,
            compact: true,
            onAction: action => {
              if (action && action.type === 'armShutdown' && !confirmArmed(state.settings)) return;
              void actLive(action);
            },
          })));
    }

    // ── page ──────────────────────────────────────────────────────────────
    function WorkspacePage() {
      const [state, setState] = useState(null);
      const [error, setError] = useState('');
      const [diagnosis, setDiagnosis] = useState(null);

      const refresh = useCallback(async () => {
        try {
          const snapshot = await fetchState();
          setState(snapshot);
          // Keep the module-level store in step with what the page shows: the
          // session-end handler reads settings from there, and an action that
          // just turned the chime on must not be missed by a stale snapshot.
          publishLive(snapshot);
          setError('');
        } catch (issue) {
          setError(translate('error.offline'));
          console.debug('dsh-workspace-local state fetch failed', issue);
        }
      }, []);

      const runAction = useCallback(async action => {
        try {
          const payload = await sendAction(action);
          if (payload.state) {
            setState(payload.state);
            publishLive(payload.state);
          } else await refresh();
          return payload;
        } catch (issue) {
          setError(translate('error.action', issue.message));
          throw issue;
        }
      }, [refresh]);

      useEffect(() => {
        ensureStyles();
        refresh();
        const closeEvents = openEvents(event => {
          if (event.type === 'snapshot') setState(event.payload);
          else if (event.type === 'state-changed' || event.type === 'shutdown-fired') refresh();
          else if (event.type === 'shutdown-phase') {
            // Show the new phase immediately...
            setState(current => current ? {
              ...current,
              watchdog: { ...current.watchdog, phase: event.payload.phase },
            } : current);
            // ...but patch nothing else by hand: `phase` alone is not enough to
            // render a countdown. The old handler left `idleSince` null, so the
            // bar computed `idleSince ?? now` and displayed the full grace
            // ("1:00") as a frozen constant until some other event refreshed the
            // snapshot. One cheap snapshot fetch per transition fixes that.
            refresh();
          }
          // `session-ended` is handled by the module-level watcher in apply():
          // this effect only exists while the workspace panel is open, and the
          // chime must fire from the conversation page as well.
        });
        // A 30 s poll on top of the SSE stream cost more than it bought: the
        // stream already pushes every mutation, and this fallback only matters
        // when the stream died. 60 s, and never while the tab is hidden.
        const poll = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          refresh();
        }, 60_000);
        const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          closeEvents();
          clearInterval(poll);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [refresh]);

      if (state === null) {
        // Skeleton instead of a bare "…": the first snapshot can be a second
        // away on a cold profile, and a blank page reads as "the plugin is
        // broken". On failure, the hint says what to try before reporting.
        return h('div', { class: 'dw-root' },
          h('div', { class: 'dw-head' },
            h('h2', null, translate('meta.heading')),
            h('p', null, translate('meta.sub'))),
          error ? h('div', { class: 'dw-error' }, error,
            h('span', { class: 'dw-error-hint' }, translate('error.hint'))) : null,
          h('div', { class: 'dw-skeleton' }, h('i'), h('i'), h('i')));
      }
      const settings = state.settings;
      const patchFeature = (key, value) => runAction({ type: 'setSettings', settings: { features: { [key]: value } } }).catch(() => {});
      const patchAuto = (key, value) => {
        if (key === 'notify' && value && 'Notification' in window && Notification.permission === 'default') {
          Notification.requestPermission().catch(() => {});
        }
        runAction({ type: 'setSettings', settings: { autoReturn: { [key]: value } } }).catch(() => {});
      };
      const patchSleep = (key, value) => runAction({ type: 'setSettings', settings: { sleepTask: { [key]: value } } }).catch(() => {});
      const patchWake = (key, value) => runAction({ type: 'setSettings', settings: { wake: { [key]: value } } }).catch(() => {});
      const wake = settings.wake ?? { method: 'auto', titleSuffix: 'DeepSeek Harness', flash: false };
      const patchNight = value => runAction({ type: 'setSettings', settings: { night: { preventIdleSleep: value } } }).catch(() => {});

      // Side-effecting actions ask once and echo their parameters, so "武装"
      // cannot arm a real shutdown by a stray click on a touchpad.
      const guarded = action => {
        const type = action && action.type;
        if (type === 'armShutdown' && !confirmArmed(settings)) return Promise.resolve({ cancelled: true });
        return runAction(action);
      };

      return h('div', { class: 'dw-root' },
        h('div', { class: 'dw-head' },
          h('h2', null, translate('meta.heading')),
          h('p', null, translate('meta.sub'))),
        error ? h('div', { class: 'dw-error' }, error,
          h('span', { class: 'dw-error-hint' }, translate('error.hint'))) : null,
        h(StatusStrip, { settings, watchdog: state.watchdog, entries: state.log }),
        // must be an ELEMENT, not ShutdownBar(): it owns hooks (the 1 s ticker),
        // and calling it inline changes this render's hook count once state
        // arrives — React then throws and unmounts the whole GUI (blank page).
        h(PowerBar, { watchdog: state.watchdog, settings, nowMs: state.serverTime, onAction: a => guarded(a).catch(() => {}) }),
        h('div', { class: 'dw-card' },
          h('h3', null, translate('card.return.title')),
          h('p', { class: 'dw-sub' }, translate('card.return.sub')),
          h(ToggleRow, {
            labelKey: 'feature.autoReturn', hintKey: 'feature.autoReturn.hint',
            on: settings.features.autoReturn, onChange: v => patchFeature('autoReturn', v),
          }, settings.features.autoReturn ? [
            h(ToggleRow, { key: 'w', labelKey: 'opt.wakeWindow', on: settings.autoReturn.wakeWindow, onChange: v => patchAuto('wakeWindow', v) }),
            h(ToggleRow, { key: 'p', labelKey: 'opt.switchPanel', on: settings.autoReturn.switchPanel, onChange: v => patchAuto('switchPanel', v) }),
            h(ToggleRow, { key: 'n', labelKey: 'opt.notify', on: settings.autoReturn.notify, onChange: v => patchAuto('notify', v) }),
            h(ToggleRow, {
              key: 's', labelKey: 'opt.sound', hintKey: 'opt.sound.hint',
              on: settings.autoReturn.sound, onChange: v => patchAuto('sound', v),
            }, h('button', {
              class: 'dw-btn', type: 'button',
              // Doubles as the gesture that unlocks the shared AudioContext, so
              // pressing it once is what makes later end-of-session chimes work.
              onClick: () => { if (!playChime()) setError(translate('opt.soundFailed')); },
            }, translate('opt.soundTest'))),
            h(ToggleRow, { key: 'q', labelKey: 'opt.wakeOnPrompt', on: settings.autoReturn.wakeOnPrompt !== false, onChange: v => patchAuto('wakeOnPrompt', v) }),
            // Wake plumbing: in-process FFI (no window, no anti-virus prompt) is
            // tried first; the PowerShell script stays as a fallback/opt-in.
            h('div', { class: 'dw-row', key: 'm' },
              h('div', { class: 'dw-label' }, h('span', null, translate('opt.wakeMethod'))),
              h('select', {
                class: 'dw-input', value: wake.method,
                onChange: e => patchWake('method', e.target.value),
              }, ['auto', 'native', 'powershell'].map(method => h('option', { key: method, value: method }, translate('wake.' + method))))),
            // The scripted route is the only thing that spawns a child process,
            // and antivirus hardening rules flag exactly that. Off by default;
            // the user opts in here, knowingly.
            h(ToggleRow, {
              key: 'ps', labelKey: 'wake.allowPowerShell',
              on: wake.allowPowerShell === true,
              onChange: v => patchWake('allowPowerShell', v),
            }),
            h('div', { class: 'dw-row', key: 't' },
              h('div', { class: 'dw-label' }, h('span', null, translate('wake.titleSuffix'))),
              h('input', {
                class: 'dw-input', type: 'text', value: wake.titleSuffix ?? '',
                onChange: e => patchWake('titleSuffix', e.target.value),
              })),
            h('div', { class: 'dw-actions', key: 'x' },
              h('button', {
                class: 'dw-btn', type: 'button',
                onClick: () => {
                  // Clicking here means the app is already in front, so a wake
                  // would trivially report "already in front". Ask the host to
                  // wait a few seconds so the user can switch away first.
                  if (!confirmAction(translate('confirm.testWake'))) return;
                  setError(translate('wake.testPending'));
                  runAction({ type: 'testWake', delayMs: 3000 }).then(result => {
                    // Show what the wake actually did, not just a green light.
                    const detail = result?.detail ? ' · ' + result.detail : '';
                    const method = result?.method ? result.method + ': ' : '';
                    const line = result?.focused
                      ? translate('wake.testOk') + ' · ' + method + (result?.reason || 'woke') + detail
                      : translate('wake.testFail', method + (result?.reason || 'unknown') + detail);
                    const hint = result?.reason === 'cloaked' ? ' — ' + translate('wake.cloakedHint') : '';
                    setError(line + hint);
                  }).catch(() => {});
                },
              }, translate('wake.test')),
              h('button', {
                class: 'dw-btn', type: 'button',
                onClick: () => runAction({ type: 'diagnose' }).then(result => {
                  const diagnosis = result?.diagnosis ?? {};
                  const power = typeof diagnosis.power === 'string' ? diagnosis.power : '';
                  const rest = { ...diagnosis };
                  delete rest.power;
                  // Keep the JSON readable, but paste the powercfg text below it
                  // rather than escaping every newline inside a JSON string.
                  setDiagnosis(JSON.stringify(rest, null, 2) + (power ? '\n\n' + power : ''));
                }).catch(() => {}),
              }, translate('wake.diagnose'))),
            diagnosis ? h('div', { class: 'dw-row', key: 'd' },
              h('div', { class: 'dw-label' }, h('span', null, translate('wake.diagnosis'))),
              h('textarea', {
                class: 'dw-input', readOnly: true, rows: 10,
                value: diagnosis, spellcheck: false,
              })) : null,
          ] : null)),
        h('div', { class: 'dw-card' },
          h('h3', null, translate('card.sleep.title')),
          h('p', { class: 'dw-sub' }, translate('card.sleep.sub')),
          h(ToggleRow, {
            labelKey: 'feature.sleepTask', hintKey: 'feature.sleepTask.hint',
            on: settings.features.sleepTask, onChange: v => patchFeature('sleepTask', v),
          }, settings.features.sleepTask ? [
            // Keep-awake used to be a child of the task-plan switch; with plans
            // gone it belongs to the watchdog itself (armed only).
            h(ToggleRow, { key: 'i', labelKey: 'opt.preventIdleSleep', on: settings.night.preventIdleSleep, onChange: patchNight }),
            h('div', { class: 'dw-row', key: 'a' },
              h('div', { class: 'dw-label' }, h('span', null, translate('opt.powerAction'))),
              h('select', {
                class: 'dw-input dw-select',
                value: settings.sleepTask.action ?? 'shutdown',
                onChange: e => patchSleep('action', e.target.value),
              }, POWER_ACTIONS.map(action => h('option', { key: action, value: action }, translate('power.' + action))))),
            // Only sleep/hibernate go through SetSuspendState vs SetSystemPowerState.
            h('div', { class: 'dw-row', key: 'm' },
              h('div', { class: 'dw-label' }, h('span', null, translate('opt.sleepMethod'))),
              h('select', {
                class: 'dw-input dw-select',
                value: settings.sleepTask.sleepMethod ?? 'suspend',
                onChange: e => patchSleep('sleepMethod', e.target.value),
              }, SLEEP_METHODS.map(method => h('option', { key: method, value: method }, translate('sleepMethod.' + method))))),
            h('div', { class: 'dw-hint', key: 'mh' }, translate('opt.sleepMethodHint')),
            h('div', { class: 'dw-row', key: 'g' },
              h('div', { class: 'dw-label' }, h('span', null, translate('opt.graceMinutes'))),
              h('input', {
                class: 'dw-input dw-num', type: 'number', min: 0.1, max: 720, step: 0.1,
                value: settings.sleepTask.graceMinutes,
                onChange: e => patchSleep('graceMinutes', Number(e.target.value)),
              })),
            h('div', { class: 'dw-hint', key: 'gh' }, translate('opt.minutesHint')),
            h('div', { class: 'dw-row', key: 's' },
              h('div', { class: 'dw-label' }, h('span', null, translate('opt.snoozeMinutes'))),
              h('input', {
                class: 'dw-input dw-num', type: 'number', min: 0.1, max: 1440, step: 0.1,
                value: settings.sleepTask.snoozeMinutes ?? 30,
                onChange: e => patchSleep('snoozeMinutes', Number(e.target.value)),
              })),
            h(ToggleRow, { key: 'd', labelKey: 'opt.dryRun', on: settings.sleepTask.dryRun !== false, onChange: v => patchSleep('dryRun', v) }),
            h(ToggleRow, {
              key: 'st', labelKey: 'opt.armOnStart', hintKey: 'opt.armOnStartHint',
              // Unset means "do not arm on start": the watchdog must be armed
              // by the user unless they opt in.
              on: settings.sleepTask.armOnStart === true,
              onChange: v => patchSleep('armOnStart', v),
            }),
          ] : null)),
        // EventLog is stateless, but keep the element form consistent with the
        // components around it.
        h(EventLog, { entries: state.log, onClear: () => runAction({ type: 'clearLog' }).catch(() => {}) }));
    }

    // A page crash must never blank the GUI: catch it and show the message.
    class PageBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error };
      }
      componentDidCatch(error, info) {
        console.error('dsh-workspace-local page crashed', error, info);
      }
      render() {
        if (this.state.error) {
          return h('div', { class: 'dw-root' },
            h('div', { class: 'dw-card' },
              h('h3', null, translate('meta.heading')),
              h('div', { class: 'dw-error' }, String((this.state.error && this.state.error.message) || this.state.error))));
        }
        return this.props.children;
      }
    }

    function WorkspacePanelPage(props) {
      return h(PageBoundary, null, h(WorkspacePage, props));
    }

    /** Desktop notification only; the chime is a separate, independent gate. */
    function notifyFinished() {
      try {
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification(translate('notify.title'), { body: translate('meta.heading'), tag: 'dsh-workspace-local' });
        }
      } catch (issue) {
        console.debug('dsh-workspace-local notify failed', issue);
      }
    }

    // sidebar icon: a small board glyph matching the shell strokes
    function WorkspacePanelIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      }, h('rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 1.5 }),
        h('path', { d: 'M1.5 6h13M5.5 6v7.5' }));
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      apply(ctx) {
        language = (document.documentElement.lang || navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
        try {
          ctx.locale.register(NS, { zh: ZH, en: EN });
          const bound = ctx.locale.bind(NS);
          if (typeof bound === 'function') {
            translate = (key, ...args) => {
              // `bound` is the locale service's t(key, params) — it looks the
              // placeholders up by index inside `params` and throws on a string
              // ("Cannot use 'in' operator to search for '0' in 5:00"), which
              // took the whole panel down. Ask for the template only and fill
              // the placeholders here; never let a locale call throw at render.
              let text;
              try {
                text = bound(key);
              } catch (issue) {
                console.debug('dsh-workspace-local locale lookup failed', issue);
                text = undefined;
              }
              if (typeof text !== 'string' || text === key) text = (language === 'zh' ? ZH : EN)[key] ?? key;
              args.forEach((arg, index) => { text = text.split('{' + index + '}').join(String(arg)); });
              return text;
            };
          }
        } catch (issue) {
          console.debug('dsh-workspace-local locale unavailable, falling back', issue);
        }
        const slots = ctx.slots;
        try {
          window.__dshWorkspaceSelectPanel = id => ctx.layout.selectPanel(id);
          // Session-end side effects are module-level on purpose: the panel
          // effect only exists while the workspace page is open, and the chime
          // must also fire when the user is on the conversation page (or any
          // other panel) when the session finishes.
          ctx.effect(() => {
            ensureLive();
            const off = onSessionEnded(() => {
              const settings = live.state && live.state.settings;
              if (!settings || !settings.features.autoReturn) return;
              if (settings.autoReturn.switchPanel) {
                try {
                  ctx.layout.selectPanel('conversation');
                } catch (issue) {
                  console.debug('dsh-workspace-local panel switch failed', issue);
                }
              }
              // Notification and chime are separate switches; neither gates the
              // other (the old code only chimed inside the notify branch, which
              // is why turning on "chime" alone never made a sound).
              if (settings.autoReturn.notify) notifyFinished();
              if (settings.autoReturn.sound) playChime();
            });
            return () => { off(); };
          });
          const disposers = [];
          disposers.push(slots.inject('sidebar.panellist', () => slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 48,
            label: () => translate('entry.label'),
          }, WorkspacePanelIcon)));
          disposers.push(slots.inject('main', () => slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: NS,
          }, WorkspacePanelPage)));
          // The power bar also docks above the composer, so the countdown is
          // visible while the user works in a conversation instead of only
          // after opening the workspace panel.
          disposers.push(slots.inject('conversation.composer.dock', () => slots.register({
            name: 'conversation.composer.dock',
            id: PANEL_ID + '-power',
            order: 60,
          }, PowerDock)));
          ctx.effect(() => () => {
            for (const dispose of disposers.splice(0)) {
              try { dispose(); } catch { /* ignore */ }
            }
            delete window.__dshWorkspaceSelectPanel;
          });
        } catch (issue) {
          console.error('dsh-workspace-local client mount failed', issue);
        }
      },
    };
  },
});
