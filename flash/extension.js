'use strict';
// Runs in the local VS Code (extensionKind "ui"), on the machine whose taskbar shows this window. CC Pulse runs on
// the remote host and calls `ccPulseFlash.flash` when a Claude Code turn ends while this window is in the background;
// Windows then highlights the taskbar button orange until the window is activated again.
const vscode = require('vscode');
const { execFile } = require('child_process');

// Progress records would otherwise reach stderr as CLIXML and bury a real error message.
const USER32 = `
$ProgressPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CcPulseFlash {
  [StructLayout(LayoutKind.Sequential)]
  public struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
  [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  public static void Tray(IntPtr h) {
    var f = new FLASHWINFO();
    f.cbSize = (uint)Marshal.SizeOf(f); f.hwnd = h;
    f.dwFlags = 2; // FLASHW_TRAY: the taskbar button only
    f.uCount = 3;  // blink 3 times, then stay highlighted until the window is activated
    FlashWindowEx(ref f);
  }
}
'@
`;

// The foreground window and the executable that owns it.
const CAPTURE = `${USER32}
$h = [CcPulseFlash]::GetForegroundWindow(); $owner = 0
[void][CcPulseFlash]::GetWindowThreadProcessId($h, [ref]$owner)
"$([int64]$h)|$((Get-Process -Id $owner).Path)"`;

const flashScript = (hwnd) => `${USER32}
$h = [IntPtr]${hwnd}
if (-not [CcPulseFlash]::IsWindow($h)) { throw 'window ${hwnd} no longer exists' }
[CcPulseFlash]::Tray($h)`;

function powershell(script) {
  // -EncodedCommand (UTF-16LE base64) sidesteps Windows command-line quoting of the quotes inside the script.
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout.trim()),
    );
  });
}

function activate(context) {
  const log = vscode.window.createOutputChannel('CC Pulse Flash', { log: true });
  context.subscriptions.push(log);
  const supported = process.platform === 'win32';
  // Extensions get no handle to their own window, but a window that has just received focus is the foreground
  // window; read it then, and keep it only if it belongs to this VS Code executable. A handle lives as long as the
  // window, so one successful read per window is enough.
  let hwnd = null;
  let capturing = false;
  async function capture() {
    if (!supported || hwnd || capturing) return;
    capturing = true;
    try {
      const [h, owner] = (await powershell(CAPTURE)).split('|');
      if (owner && owner.toLowerCase() === process.execPath.toLowerCase()) {
        hwnd = h;
        log.info(`window handle ${hwnd}`);
      } else log.info(`foreground window belongs to ${owner || 'unknown'}, will retry on next focus`);
    } catch (e) {
      log.error(`reading the window handle failed: ${e.message}`);
    } finally {
      capturing = false;
    }
  }
  async function flash() {
    if (!supported) return false;
    if (!hwnd) {
      log.warn('no window handle yet (it is read when the window gains focus); nothing to highlight');
      return false;
    }
    await powershell(flashScript(hwnd));
    log.info('taskbar button highlighted');
    return true;
  }
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((s) => s.focused && capture()),
    // Called by CC Pulse; a window in the foreground needs no highlight.
    vscode.commands.registerCommand('ccPulseFlash.flash', () => (vscode.window.state.focused ? false : flash())),
    vscode.commands.registerCommand('ccPulseFlash.test', async () => {
      if (!supported) return vscode.window.showWarningMessage('CC Pulse Flash 只支持 Windows。');
      await capture();
      vscode.window.showInformationMessage('5 秒后高亮任务栏按钮，请先切到其他窗口。');
      setTimeout(() => flash().catch((e) => log.error(e.message)), 5000);
    }),
  );
  if (vscode.window.state.focused) capture();
}

module.exports = { activate, deactivate() {} };
