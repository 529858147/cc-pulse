'use strict';
// Runs in the local VS Code (extensionKind "ui"), on the machine whose taskbar shows this window. CC Pulse runs on
// the remote host and drives the taskbar button through two commands:
//   ccPulseFlash.status  working → green moving bar, input → yellow bar (Claude waits on you), idle → no bar
//   ccPulseFlash.flash   blink, then stay orange until the window is activated (a turn ended, or a cache is lapsing)
const vscode = require('vscode');
const { spawn } = require('child_process');
const readline = require('readline');

// One long-lived PowerShell reads commands line by line, so the C# below is compiled once instead of per call.
// Progress records would otherwise reach stderr as CLIXML.
const HOST = `
$ProgressPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ITaskbarList3 {
  void HrInit(); void AddTab(IntPtr h); void DeleteTab(IntPtr h); void ActivateTab(IntPtr h); void SetActiveAlt(IntPtr h);
  void MarkFullscreenWindow(IntPtr h, [MarshalAs(UnmanagedType.Bool)] bool full);
  void SetProgressValue(IntPtr h, ulong done, ulong total);
  void SetProgressState(IntPtr h, int flags);
}
[ComImport, Guid("56fdf344-fd6d-11d0-958a-006097c9a090"), ClassInterface(ClassInterfaceType.None)]
public class CcTaskbarList {}
public static class CcPulseTaskbar {
  [StructLayout(LayoutKind.Sequential)]
  public struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
  [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  static ITaskbarList3 bar;
  public static void Flash(IntPtr h) {
    var f = new FLASHWINFO();
    f.cbSize = (uint)Marshal.SizeOf(f); f.hwnd = h;
    f.dwFlags = 2; // FLASHW_TRAY: the taskbar button only
    f.uCount = 3;  // blink 3 times, then stay highlighted until the window is activated
    FlashWindowEx(ref f);
  }
  // 0 none, 1 indeterminate (green, moving), 8 paused (yellow)
  public static void Progress(IntPtr h, int state) {
    if (bar == null) { bar = (ITaskbarList3)new CcTaskbarList(); bar.HrInit(); }
    if (state == 8) bar.SetProgressValue(h, 1, 1);
    bar.SetProgressState(h, state);
  }
}
'@
function Window([string]$s) {
  $h = [IntPtr][int64]$s
  if (-not [CcPulseTaskbar]::IsWindow($h)) { throw "window $s no longer exists" }
  $h
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $p = $line.Split(' ')
    $out = switch ($p[0]) {
      'foreground' {
        $h = [CcPulseTaskbar]::GetForegroundWindow(); $owner = 0
        [void][CcPulseTaskbar]::GetWindowThreadProcessId($h, [ref]$owner)
        "$([int64]$h)|$((Get-Process -Id $owner).Path)"
      }
      'flash' { [CcPulseTaskbar]::Flash((Window $p[1])); '' }
      'progress' { [CcPulseTaskbar]::Progress((Window $p[1]), [int]$p[2]); '' }
      default { throw "unknown command $($p[0])" }
    }
    [Console]::Out.WriteLine("ok $out")
  } catch {
    [Console]::Out.WriteLine("err $($_.Exception.Message -replace '\\s+', ' ')")
  }
  [Console]::Out.Flush()
}
`;

const PROGRESS = { idle: 0, working: 1, input: 8 };

/** The PowerShell host, started on first use and again after it exits; requests are answered in order. */
class Shell {
  constructor(log) {
    this.log = log;
    this.proc = null;
    this.pending = [];
  }
  start() {
    const encoded = Buffer.from(HOST, 'utf16le').toString('base64');
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      const req = this.pending.shift();
      if (!req) return;
      clearTimeout(req.timer);
      if (line.startsWith('ok ')) req.resolve(line.slice(3));
      else req.reject(new Error(line.replace(/^err /, '')));
    });
    proc.stderr.on('data', (d) => this.log.warn(`powershell: ${String(d).trim()}`));
    proc.on('exit', (code) => {
      this.log.info(`powershell host exited (${code})`);
      if (this.proc === proc) this.proc = null;
      for (const req of this.pending.splice(0)) (clearTimeout(req.timer), req.reject(new Error('powershell host exited')));
    });
    this.proc = proc;
  }
  send(cmd) {
    if (!this.proc) this.start();
    return new Promise((resolve, reject) => {
      // The first request also waits for the C# to compile.
      const timer = setTimeout(() => {
        this.log.error(`no answer to "${cmd}", restarting the powershell host`);
        this.dispose();
      }, 30000);
      this.pending.push({ resolve, reject, timer });
      this.proc.stdin.write(cmd + '\n');
    });
  }
  dispose() {
    if (this.proc) this.proc.kill();
  }
}

function activate(context) {
  const log = vscode.window.createOutputChannel('CC Pulse Flash', { log: true });
  context.subscriptions.push(log);
  const supported = process.platform === 'win32';
  const shell = new Shell(log);
  context.subscriptions.push({ dispose: () => shell.dispose() });
  // Extensions get no handle to their own window, but a window that has just received focus is the foreground
  // window; read it then, and keep it only if it belongs to this VS Code executable. A handle lives as long as the
  // window, so one successful read per window is enough.
  let hwnd = null;
  let capturing = false;
  // The bar CC Pulse asked for; kept so it can be applied once the handle is known.
  let wanted = 'idle';
  let shown = 'idle';
  async function capture() {
    if (!supported || hwnd || capturing) return;
    capturing = true;
    try {
      const [h, owner] = (await shell.send('foreground')).split('|');
      if (owner && owner.toLowerCase() === process.execPath.toLowerCase()) {
        hwnd = h;
        log.info(`window handle ${hwnd}`);
        await applyStatus();
      } else log.info(`foreground window belongs to ${owner || 'unknown'}, will retry on next focus`);
    } catch (e) {
      log.error(`reading the window handle failed: ${e.message}`);
    } finally {
      capturing = false;
    }
  }
  async function applyStatus() {
    if (!hwnd || wanted === shown) return;
    const next = wanted;
    await shell.send(`progress ${hwnd} ${PROGRESS[next]}`);
    shown = next;
    log.info(`taskbar status ${next}`);
  }
  async function flash() {
    if (!hwnd) {
      log.warn('no window handle yet (it is read when the window gains focus); nothing to highlight');
      return false;
    }
    await shell.send(`flash ${hwnd}`);
    log.info('taskbar button highlighted');
    return true;
  }
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((s) => s.focused && capture()),
    // Called by CC Pulse; a window in the foreground needs no highlight.
    vscode.commands.registerCommand('ccPulseFlash.flash', () => (!supported || vscode.window.state.focused ? false : flash())),
    // Called by CC Pulse whenever the state of this window's sessions changes. Accepted even before the window
    // handle is known; it is applied then.
    vscode.commands.registerCommand('ccPulseFlash.status', async (state) => {
      if (!supported) return false;
      if (!(state in PROGRESS)) throw new Error(`unknown taskbar status ${state}`);
      wanted = state;
      await applyStatus();
      return true;
    }),
    // CC Pulse asks for this to decide whether the copy installed here is older than the one it ships.
    vscode.commands.registerCommand('ccPulseFlash.version', () => context.extension.packageJSON.version),
    vscode.commands.registerCommand('ccPulseFlash.test', async () => {
      if (!supported) return vscode.window.showWarningMessage('CC Pulse Flash 只支持 Windows。');
      await capture();
      if (!hwnd) return vscode.window.showWarningMessage('还没拿到窗口句柄，点一下 VS Code 窗口后再试。');
      vscode.window.showInformationMessage('请切到其他窗口：5 秒后绿色进度条，再过 4 秒变黄，再过 4 秒清除并变橙。');
      const after = (ms, fn) => new Promise((r) => setTimeout(r, ms)).then(fn);
      const restore = wanted;
      try {
        await after(5000, () => shell.send(`progress ${hwnd} ${PROGRESS.working}`));
        await after(4000, () => shell.send(`progress ${hwnd} ${PROGRESS.input}`));
        await after(4000, () => shell.send(`progress ${hwnd} ${PROGRESS.idle}`).then(() => shell.send(`flash ${hwnd}`)));
        log.info('test sequence done');
      } catch (e) {
        log.error(`test failed: ${e.message}`);
        vscode.window.showErrorMessage(`CC Pulse Flash 测试失败：${e.message}`);
      } finally {
        shown = 'idle';
        wanted = restore;
        await applyStatus().catch((e) => log.error(e.message));
      }
    }),
  );
  if (vscode.window.state.focused) capture();
}

module.exports = { activate, deactivate() {} };
