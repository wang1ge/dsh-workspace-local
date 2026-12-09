/**
 * Read-only power diagnostics.
 *
 * "Sleep does something different on my machine" is almost never a bug in the
 * caller: it depends on which sleep states the firmware offers (S0 modern
 * standby vs S3), whether hibernation is armed, and which devices are allowed
 * to wake the machine. `powercfg` answers all three, so the workspace page
 * shells out to it on demand (one button press) instead of guessing.
 *
 * These are plain console reads: no PowerShell, no elevation, nothing that
 * changes system state.
 */

/** @type {{key: string, label: string, args: string[]}[]} */
export const POWERCFG_QUERIES = [
  { key: 'states', label: '睡眠状态 powercfg /a', args: ['/a'] },
  // Anything holding SYSTEM or DISPLAY required keeps the machine awake even
  // after a successful sleep request — this is where "nothing happened" shows up.
  { key: 'requests', label: '阻止睡眠的请求 powercfg /requests', args: ['/requests'] },
  { key: 'wakeArmed', label: '可唤醒设备 powercfg /devicequery wake_armed', args: ['/devicequery', 'wake_armed'] },
  { key: 'lastWake', label: '上次唤醒 powercfg /lastwake', args: ['/lastwake'] },
];

/** Console tools print in the system code page (936 = GBK on zh-CN). */
export function decodeConsole(buffer) {
  if (!buffer || buffer.length === 0) return '';
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    return utf8;
  }
}

/** Trim a command's output so one page of diagnostics stays readable. */
export function clip(text, limit = 1400) {
  const value = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (value.length <= limit) return value;
  return value.slice(0, limit) + '\n… (' + (value.length - limit) + ' chars cut)';
}

/**
 * @param {{[key: string]: string}} sections
 * @returns {string}
 */
export function summarisePower(sections = {}) {
  const parts = [];
  for (const query of POWERCFG_QUERIES) {
    const text = sections[query.key];
    if (text === undefined) continue;
    parts.push('=== ' + query.label + ' ===');
    parts.push(clip(text));
  }
  return clip(parts.join('\n'), 4000);
}

function runOne(spawn, args, timeoutMs) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn('powercfg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (issue) {
      resolve('\u0000' + String(issue && issue.message ? issue.message : issue));
      return;
    }
    const chunks = [];
    const errors = [];
    let settled = false;
    const finish = text => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish('\u0000timeout after ' + timeoutMs + 'ms');
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.on('data', chunk => chunks.push(chunk));
    child.stderr?.on('data', chunk => errors.push(chunk));
    child.on?.('error', issue => finish('\u0000' + String(issue && issue.message ? issue.message : issue)));
    child.on?.('close', code => {
      const text = decodeConsole(Buffer.concat(chunks)).trim();
      if (code === 0) finish(text);
      else finish('\u0000exit ' + code + (errors.length ? ': ' + decodeConsole(Buffer.concat(errors)).trim() : ''));
    });
  });
}

/**
 * Run every query and hand back text the workspace page can show verbatim.
 * Failures are reported inline, never thrown: diagnostics must not break the
 * panel, and a blocked `powercfg` is itself a useful finding.
 *
 * @param {{spawn?: Function, log?: Function, timeoutMs?: number}} options
 * @returns {Promise<{ok: boolean, text: string, sections: Record<string, string>}>}
 */
export async function collectPowerDiagnostics(options = {}) {
  const spawn = options.spawn;
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 4000;
  const sections = {};
  if (typeof spawn !== 'function') {
    log('power diagnostics: no spawn available');
    return { ok: false, text: 'power diagnostics unavailable (no spawn)', sections };
  }
  for (const query of POWERCFG_QUERIES) {
    const result = await runOne(spawn, query.args, timeoutMs);
    sections[query.key] = result.startsWith('\u0000') ? 'unavailable: ' + result.slice(1) : result;
  }
  const text = summarisePower(sections);
  return { ok: true, text, sections };
}