'use strict';
const vscode = require('vscode');
const crypto = require('crypto');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const core = require('./core');
const stats = require('./stats');
const { History } = require('./history');
const { Projects, isWithin } = require('./projects');
const { Quota } = require('./quota');
const { compactWindow } = require('./claudeSettings');
const { costParts } = require('./pricing');

// The transcript directory is listed (new sessions, deleted files) and global stats are recomputed every Nth poll.
const RESCAN_EVERY = 10;
// How long the "+18K" / "↑0.4%" change stays in the status bar after a request completes.
const FLASH_MS = 8000;
// A request that rewrote at least this many tokens with less than half served from cache rebuilt the cache.
const CACHE_MISS_TOKENS = 20000;
// Subscription quota: queried at most this often, and only while some transcript was written this recently.
// The usage endpoint is rate limited, so this stays well above the transcript poll.
const QUOTA_EVERY_MS = 5 * 60000;
const QUOTA_ACTIVE_MS = 5 * 60000;
const QUOTA_TICK_MS = 30000;

// Tools whose call waits on the user rather than running: a question, and approving a plan.
const INPUT_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
// Claude Code's Notification hook (in ~/.claude/settings.json) touches <dir>/<session id> when it shows a permission
// prompt or an MCP input dialog; the transcript itself does not record that it is waiting.
const INPUT_DIR = path.join(os.homedir(), '.cache', 'cc-pulse', 'input');
const MARKER_SLACK_MS = 1000;

/** Whether a session stopped at a tool call is waiting for the user's approval or answer rather than running it. */
async function needsInput(st) {
  if (INPUT_TOOLS.has(st.last.tool)) return true;
  try {
    // The prompt shows milliseconds after the tool call is written, and file times come from a coarser clock than
    // the transcript's; the marker of an earlier prompt is older by at least one API round trip.
    return (await fsp.stat(path.join(INPUT_DIR, path.basename(st.file, '.jsonl')))).mtimeMs >= st.last.ts - MARKER_SLACK_MS;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}

/** Version of the local cc-pulse-flash, or null when it is not installed or predates the version command (0.2.0). */
async function localFlashVersion() {
  try {
    return await vscode.commands.executeCommand('ccPulseFlash.version');
  } catch (e) {
    if (/not found/i.test(e && e.message)) return null;
    throw e;
  }
}

function compareVersions(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** USD of the next request's cached prefix: read while the cache lives, written again once it lapsed. */
function renewalCost(c) {
  const long = c.ttl >= 3600;
  const read = costParts({ model: c.model, in: 0, out: 0, cr: c.used, cw: 0, cw5: 0, cw1h: 0 });
  const write = costParts({ model: c.model, in: 0, out: 0, cr: 0, cw: c.used, cw5: long ? 0 : c.used, cw1h: long ? c.used : 0 });
  return read && { now: read.cr, after: write.cw };
}

function fmtTok(n) {
  if (n == null) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(Math.round(n));
}
/** What the context window figure is measured against, and which Claude Code settings file says so. */
function contextBasis(c) {
  const cw = c.compact || { value: null, file: null, errors: [] };
  const src = cw.file ? ` · ${cw.file.replace(os.homedir(), '~')}` : '';
  const broken = cw.errors.length ? `；${cw.errors.map((f) => f.replace(os.homedir(), '~')).join('、')} 解析失败，已跳过` : '';
  // Kept to one line: the hover table wraps both columns once this row outgrows it.
  const reserve = `，预留 ${fmtTok(c.limit - c.window)}`;
  let text;
  if (typeof cw.value === 'number' && cw.value < c.modelWindow) text = `自动压缩阈值 ${fmtTok(cw.value)}${reserve}${src}`;
  else if (typeof cw.value === 'number') text = `模型窗口 ${fmtTok(c.limit)}${reserve}（压缩阈值设为 ${fmtTok(cw.value)}${src}）`;
  // `auto` and unset resolve the same way in stats.js: 400K on a 1M model, else the model's window.
  else if (cw.value === 'auto') text = `自动压缩阈值 ${fmtTok(c.limit)}（auto）${reserve}${src}`;
  else text = `自动压缩阈值 ${fmtTok(c.limit)}（未设置，按 auto）${reserve}`;
  return text + broken;
}
function fmtPct(x) {
  return x == null ? '—' : (x * 100).toFixed(1) + '%';
}
function fmtNum(x, d = 1) {
  return x == null ? '—' : x.toFixed(d);
}
function fmtUsd(x) {
  return x == null ? '—' : x > 0 && x < 0.01 ? '<$0.01' : '$' + x.toFixed(2);
}
const costOf = (t) => ({ in: t.cIn, out: t.cOut, cr: t.cCr, cw: t.cCw });
/** Monospace table for a hover: first column left, the rest right-aligned. ASCII only, so columns line up whatever font fills in. */
function monoTable(head, rows, foot) {
  const all = [head, ...rows, foot];
  const w = head.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => (i ? c.padStart(w[i]) : c.padEnd(w[i]))).join('  ');
  return ['```text', line(head), '-'.repeat(line(head).length), ...rows.map(line), '-'.repeat(line(head).length), line(foot), '```'];
}
/** "↑38% 较上周同期", or '' when there is no baseline to compare with. */
function fmtDelta(c, note = '') {
  return c ? `${c.pct >= 0 ? '↑' : '↓'}${Math.abs(c.pct * 100).toFixed(0)}% 较${c.label}${note}` : '';
}
function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm' + String(s % 60).padStart(2, '0') + 's';
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm';
}
/** Status bar items cannot draw SVG, so the context fill is shown as a quarter-step circle glyph. */
function ring(p) {
  return ['○', '◔', '◑', '◕', '●'][Math.max(0, Math.min(4, Math.round((p || 0) * 4)))];
}
function cacheLeft(cache, now) {
  return cache ? cache.expiresAt - now : null;
}
function modelName(id) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?=$|-|\[)/.exec(id || '');
  if (!m) return id || '—';
  return m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '');
}
function fmtAgo(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 1 ? '刚刚' : m < 60 ? m + ' 分钟前' : m < 1440 ? Math.round(m / 60) + ' 小时前' : Math.round(m / 1440) + ' 天前';
}
/** Time left until a quota reset, to the minute so an open hover card does not change every second. */
function fmtLeft(ms) {
  const m = Math.max(0, Math.ceil(ms / 60000));
  if (m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h' + String(m % 60).padStart(2, '0') + 'm';
  return Math.floor(h / 24) + '天' + (h % 24) + 'h';
}
function md(lines) {
  const m = new vscode.MarkdownString(lines.join('\n'));
  m.supportThemeIcons = true;
  m.isTrusted = { enabledCommands: ['ccPulse.pickSession'] }; // the "切换会话" link in the tooltip
  return m;
}

// A conversation tab of the Claude Code extension: a webview whose viewType contains this.
const CLAUDE_TAB = 'claudeVSCodePanel';
// The label Claude Code gives a conversation that has no title yet, and the rule it applies to the others.
const UNTITLED = 'Claude Code';
const tabLabel = (title) => (title.length > 25 ? title.substring(0, 24) + '…' : title);
const NEW_CONVERSATION = '<new conversation>';
const EDITOR_ENTRY = 'claude-vscode'; // entrypoint of sessions started from the editor panel
const BIND_SLACK_MS = 15000; // a session file may be created slightly before the tab is seen to be untitled
const isClaudeTab = (t) => !!(t && t.input && 'viewType' in t.input && t.input.viewType.includes(CLAUDE_TAB));
// The Claude Code extension's command that opens (resumes) a session in an editor tab. It only finds sessions
// of the open workspace folders (and their git worktrees), so others are resumed in a terminal instead.
const CLAUDE_OPEN = 'claude-vscode.primaryEditor.open';
const UNASSIGNED = '-'; // 全局洞察 filter value for the sessions that belong to no project

class Pulse {
  constructor(context) {
    this.context = context;
    this.states = new Map(); // transcript file -> FileState
    this.current = null; // main session file shown in the status bar
    this.session = null; // sessionStats of the current session
    this.global = null; // { g, daily, cal }
    this.history = new History(context.globalStorageUri.fsPath);
    this.projects = new Projects(context.globalStorageUri.fsPath);
    this.projSig = null; // what the sidebar's 项目 tab last received, so an unchanged list is not posted again
    this.projPruned = false;
    this.gProject = ''; // 全局洞察 restricted to a project id, UNASSIGNED, or '' for every session
    this.rangeCosts = new Map(); // main session file -> cost in the selected range, for the 项目 tab
    this.tick = 0;
    this.busy = false;
    this.prev = null;
    this.flash = null;
    this.range = 'all'; // date range of the 全局洞察 tab, chosen in the panel
    this.pinned = context.workspaceState.get('pinned') || null; // session file the status bar is fixed to, or null to follow the newest
    this.viewing = null; // session of the conversation tab that is active in the editor, NEW_CONVERSATION, or null
    this.fresh = null; // the new (untitled) conversation: { since, file: its session once found, labelled: it has had its own label, previous: session shown before }
    this.blank = new core.FileState(path.join(core.PROJECTS_DIR, 'new-conversation.jsonl')); // stands in for a session with no transcript yet
    this.usage = null; // today / this week over every session
    this.notified = { ctx: new Set(), cache: new Map() }; // what has already been announced, so each is shown once
    this.attention = new Map(); // main session file -> what last needed the user (an answer, or a question / approval), for the taskbar highlight
    this.cacheFlashed = new Map(); // main session file -> cache expiry its renewal reminder was shown for
    this.taskbar = 'idle'; // taskbar status last sent to cc-pulse-flash
    this.localMissing = false; // the local cc-pulse-flash extension is missing or too old in this window
    this.fileErrors = new Set();
    // Parse results are cached per transcript so a restart only parses what was appended since.
    // The extension version is part of the key: a release that changes the parsing never reads an older cache.
    this.cacheDir = path.join(context.globalStorageUri.fsPath, 'cache');
    this.version = context.extension.packageJSON.version;
    this.noCache = false; // set by 重新扫描 to rebuild from the transcripts
    this.pruned = false;

    const mk = (prio) => {
      const it = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, prio);
      it.command = 'ccPulse.open';
      context.subscriptions.push(it);
      return it;
    };
    this.items = { state: mk(103), tokens: mk(102), ctx: mk(101), today: mk(100), quota: mk(99) };
    this.items.quota.command = 'ccPulse.refreshQuota';
    this.quota = new Quota(context.globalStorageUri.fsPath);
    this.quotaBusy = false;

    this.view = null;
    this.logPanel = null;
    this.logTargets = new Map();
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider('ccPulse.sidebar', this, { webviewOptions: { retainContextWhenHidden: true } }),
      vscode.commands.registerCommand('ccPulse.open', () => vscode.commands.executeCommand('workbench.view.extension.ccPulse')),
      vscode.commands.registerCommand('ccPulse.refresh', () => this.fullRescan()),
      vscode.commands.registerCommand('ccPulse.openLog', () => this.openLog()),
      vscode.commands.registerCommand('ccPulse.pickSession', () => this.pickSession()),
      vscode.commands.registerCommand('ccPulse.refreshQuota', () => this.quotaTick(true)),
      vscode.window.tabGroups.onDidChangeTabs((e) => this.onTabChange(e)),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.onTabChange()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('ccPulse')) return;
        this.restartTimer();
        this.tick = 0; // recompute everything with the new settings on the next poll
        this.poll();
      }),
      { dispose: () => (clearInterval(this.timer), clearInterval(this.uiTimer), clearInterval(this.quotaTimer)) },
    );
    this.uiTimer = setInterval(() => this.renderStatus(), 1000);
    this.start();
  }

  async start() {
    try {
      await this.history.load();
      await this.projects.load();
    } catch (e) {
      this.showError(e);
      return;
    }
    this.restartTimer();
    this.poll();
    this.quotaTimer = setInterval(() => this.quotaTick(), QUOTA_TICK_MS);
    this.quotaTick();
    const cfg = this.cfg();
    if (cfg.taskbarStatus || cfg.flashOnDone || cfg.flashCacheExpiry) this.ensureLocal().catch((e) => this.showError(e));
  }

  cfg() {
    const c = vscode.workspace.getConfiguration('ccPulse');
    const w = c.inspect('contextWindows') || {};
    return {
      timeZone: c.get('timeZone') || '',
      // Built-in defaults plus whatever the user set, so adding one model never drops the others.
      windows: { ...w.defaultValue, ...w.globalValue, ...w.workspaceValue },
      pollMs: Math.max(500, c.get('pollIntervalMs')),
      contextWarn: c.get('contextWarn'),
      contextAlert: c.get('contextAlert'),
      cacheWarnMinutes: c.get('cacheWarnMinutes'),
      projectRoots: c.get('projectRoots'),
      showToday: c.get('showToday'),
      followTab: c.get('followTab'),
      notifyContext: c.get('notifyContext'),
      notifyCache: c.get('notifyCache'),
      flashOnDone: c.get('flashOnDone'),
      taskbarStatus: c.get('taskbarStatus'),
      flashCacheExpiry: c.get('flashCacheExpiry'),
      flashCacheMinTokens: c.get('flashCacheMinTokens'),
      showQuota: c.get('showQuota'),
      quotaWarn: c.get('quotaWarn'),
      quotaAlert: c.get('quotaAlert'),
    };
  }

  /**
   * Drives the taskbar button of this window through the local cc-pulse-flash extension, from this window's main
   * sessions:
   * - status: yellow when one waits for the user's approval or answer, else green while one works, else none;
   * - highlight when one writes a new final answer or starts waiting for the user while the window is in the
   *   background. Comparing message ids rather than watching for a state change also catches turns shorter than one
   *   poll; one answer is written as several lines (thinking, text) under one id. A session's first sighting only
   *   sets its baseline, so nothing fires for old answers;
   * - highlight once per expiry when a large 1-hour cache is about to lapse while it is the user's turn.
   */
  async watchSessions(cfg) {
    const now = Date.now();
    const dirs = new Set(this.workspaceDirs());
    const background = !vscode.window.state.focused;
    let status = 'idle';
    let flash = false;
    for (const st of this.states.values()) {
      if (st.isSub || !dirs.has(path.dirname(st.file))) continue;
      const { kind } = stats.sessionState(st, now);
      const input = kind === 'tool' && (await needsInput(st));
      if (input) status = 'input';
      else if ((kind === 'generating' || kind === 'tool') && status === 'idle') status = 'working';
      const id = st.last.id || st.last.ts;
      const key = kind === 'waiting' ? id : input ? 'input:' + id : null;
      const prev = this.attention.get(st.file);
      if (prev === undefined) this.attention.set(st.file, key);
      else if (key !== null && key !== prev) {
        this.attention.set(st.file, key);
        if (cfg.flashOnDone) flash = true;
      }
      if (cfg.flashCacheExpiry && kind === 'waiting' && background) {
        const c = stats.cacheBrief(st);
        const left = c && c.expiresAt - now;
        if (c && c.ttl >= 3600 && c.used >= cfg.flashCacheMinTokens && left > 0 && left <= cfg.cacheWarnMinutes * 60000 && this.cacheFlashed.get(st.file) !== c.expiresAt) {
          this.cacheFlashed.set(st.file, c.expiresAt);
          flash = true;
        }
      }
    }
    if (!cfg.taskbarStatus) status = 'idle';
    if (status !== this.taskbar) {
      // Recorded before the call, so a failing call is reported once rather than on every poll.
      this.taskbar = status;
      await this.callLocal('ccPulseFlash.status', status);
    }
    if (flash && background) await this.callLocal('ccPulseFlash.flash');
  }

  /** Runs a command of the local cc-pulse-flash extension; one that is missing or too old is skipped from then on. */
  async callLocal(command, ...args) {
    if (this.localMissing) return;
    try {
      await vscode.commands.executeCommand(command, ...args);
    } catch (e) {
      if (!/not found/i.test(e && e.message)) throw e;
      this.localMissing = true; // ensureLocal installs it; it works after the window is reloaded
    }
  }

  /**
   * Installs the cc-pulse-flash VSIX shipped in this extension when the local copy is missing or older. Given a VSIX,
   * VS Code installs an extensionKind "ui" extension on the local machine even from a remote window.
   */
  async ensureLocal() {
    const dir = path.join(this.context.extensionPath, 'flash');
    const vsix = (await fsp.readdir(dir)).find((f) => /^cc-pulse-flash-\d+\.\d+\.\d+\.vsix$/.test(f));
    if (!vsix) throw new Error(`${dir} 里没有 cc-pulse-flash 的 VSIX，打包时漏掉了`);
    const shipped = vsix.slice('cc-pulse-flash-'.length, -'.vsix'.length);
    const local = await localFlashVersion();
    if (local && compareVersions(local, shipped) >= 0) return;
    await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(path.join(dir, vsix)));
    // A first install starts right away; an update runs only after a reload.
    if ((await localFlashVersion()) === shipped) {
      this.localMissing = false;
      return;
    }
    const pick = await vscode.window.showInformationMessage(`CC Pulse：已在本机${local ? '把 cc-pulse-flash 更新到' : '安装 cc-pulse-flash'} ${shipped}，重新加载窗口后任务栏状态和高亮才生效。`, '重新加载窗口');
    if (pick) await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  restartTimer() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.poll(), this.cfg().pollMs);
  }

  fullRescan() {
    this.noCache = true;
    this.states.clear();
    this.current = null;
    this.prev = null;
    this.tick = 0;
    this.poll();
  }

  /**
   * Reads one file's new bytes; a file Claude Code deleted is dropped. Any other failure is
   * reported once for that file and does not stop the other files from being read.
   */
  async read(st) {
    try {
      return await core.readIncrement(st);
    } catch (e) {
      if (e.code === 'ENOENT') {
        this.states.delete(st.file);
        return true;
      }
      if (!this.fileErrors.has(st.file)) {
        this.fileErrors.add(st.file);
        this.showError(new Error(`${path.basename(st.file)}: ${e.message}`));
      }
      return false;
    }
  }

  workspaceDirs() {
    return (vscode.workspace.workspaceFolders || []).map((f) => core.projectDirFor(f.uri.fsPath));
  }

  pickCurrent() {
    if (this.pinned) {
      if (this.states.has(this.pinned)) return this.pinned;
      this.pinned = null; // the pinned transcript was deleted
      this.context.workspaceState.update('pinned', undefined);
    }
    if (this.viewing === NEW_CONVERSATION) return NEW_CONVERSATION;
    if (this.viewing && this.states.has(this.viewing)) return this.viewing;
    const dirs = new Set(this.workspaceDirs());
    let best = null;
    let bestAny = null;
    for (const st of this.states.values()) {
      if (!core.isMainSession(st.file)) continue;
      if (!bestAny || st.mtimeMs > bestAny.mtimeMs) bestAny = st;
      if (dirs.has(path.dirname(st.file)) && (!best || st.mtimeMs > best.mtimeMs)) best = st;
    }
    return (best || bestAny || {}).file || null;
  }

  async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      const cfg = this.cfg();
      const rescan = this.tick++ % RESCAN_EVERY === 0;
      // Full rescans are slow, so new sessions of the open workspace are looked up on every poll instead.
      const files = rescan
        ? await core.listTranscripts()
        : (await Promise.all(this.workspaceDirs().map((d) => core.listProjectSessions(d)))).flat();
      const fresh = files.filter((f) => !this.states.has(f));
      const loaded = await Promise.all(fresh.map(async (f) => (!this.noCache && (await core.loadState(this.cacheDir, this.version, f))) || new core.FileState(f)));
      this.noCache = false;
      for (const st of loaded) this.states.set(st.file, st);
      let changed = rescan;
      for (const st of [...this.states.values()]) if (await this.read(st)) changed = true;
      if (cfg.taskbarStatus || cfg.flashOnDone || cfg.flashCacheExpiry || this.taskbar !== 'idle') await this.watchSessions(cfg);
      this.syncTab(); // the title of a conversation may reach its transcript after the tab was already switched to
      const next = this.pickCurrent();
      if (next !== this.current) {
        this.setCurrent(next);
        changed = true; // switching session must refresh the status bar even if no file was written
      }
      if (changed) {
        this.usage = stats.usageSummary([...this.states.values()], cfg.timeZone, Date.now());
        this.updateSession(cfg);
        this.postLog();
      }
      if (rescan) {
        await this.updateGlobal(cfg);
        await this.saveCaches();
        if (!this.projPruned) {
          this.projPruned = true;
          await this.projects.prune(new Set(this.mainFiles().map((f) => path.basename(f, '.jsonl'))));
        }
      }
      this.postProjects();
    } catch (e) {
      this.showError(e);
    } finally {
      this.busy = false;
    }
  }

  /** Writes the cache of every transcript that changed; on the first call also drops caches of deleted ones. */
  async saveCaches() {
    if (!this.pruned) {
      this.pruned = true;
      await core.pruneCache(this.cacheDir, [...this.states.keys()]);
    }
    for (const st of this.states.values()) {
      if (!st.dirty) continue;
      try {
        await core.saveState(this.cacheDir, this.version, st);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e; // the transcript was deleted meanwhile
      }
    }
  }

  /** Main session file -> its subagent transcripts. */
  subsByMain() {
    const out = new Map();
    for (const st of this.states.values()) {
      if (!st.isSub) continue;
      const key = core.sessionFileOf(st.file);
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(st);
    }
    return out;
  }

  /** Sessions run by a program rather than typed by the user: SDK entry points, or started in a temporary folder. */
  isAutomated(st) {
    return (!!st.entry && st.entry.startsWith('sdk')) || (!!st.cwd && isWithin(os.tmpdir(), st.cwd));
  }

  /** Name of the registered project a main session belongs to, or null. */
  projectName(st, subsOf) {
    const id = this.projects.classify(st, subsOf.get(st.file) || []).project;
    return id ? this.projects.byId(id).name : null;
  }

  /** Main session files in memory; `inWorkspace` keeps those of the open folders (where a new conversation starts). */
  mainFiles(inWorkspace = false) {
    const dirs = new Set(this.workspaceDirs());
    return [...this.states.values()].filter((st) => core.isMainSession(st.file) && (!inWorkspace || dirs.has(path.dirname(st.file)))).map((st) => st.file);
  }

  /**
   * The session a new (untitled) conversation tab belongs to: one the editor panel created shortly
   * before the tab appeared or since, that no other open tab shows. `/clear` creates its session file
   * at once (with only the command in it), so it can exist before or after the tab is renamed.
   */
  findBorn() {
    const labels = new Set(vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isClaudeTab).map((t) => t.label.trim()));
    return (
      this.mainFiles(true)
        .map((f) => this.states.get(f))
        .filter((st) => st.file !== this.fresh.previous && st.entry === EDITOR_ENTRY && st.firstTs >= this.fresh.since - BIND_SLACK_MS && !labels.has(tabLabel((st.title || st.firstPrompt || '').trim())))
        .sort((a, b) => b.firstTs - a.firstTs)[0] || {}
    ).file;
  }

  /**
   * Follows the Claude Code conversation tab that is active in the editor.
   *  - The tab is titled like its session (cut to 24 characters plus … when longer than 25), so the
   *    session is found by that label; a session without a title is labelled by its first prompt.
   *  - A new conversation, or one just cleared with /clear, is labelled "Claude Code": it shows an
   *    empty session until its session file is found (see findBorn) and stays bound to it.
   *  - Tabs that are not conversations (files, terminals, other webviews) leave the choice as it was.
   *  - A conversation tab that matches nothing else falls back to the newest activity.
   */
  syncTab() {
    if (!this.cfg().followTab) {
      this.viewing = null;
      return;
    }
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (!isClaudeTab(tab)) return;
    const label = tab.label.trim();
    let match = null;
    for (const st of this.states.values()) {
      if (!core.isMainSession(st.file)) continue;
      const name = (st.title || st.firstPrompt || '').trim();
      if (name && tabLabel(name) === label && (!match || st.mtimeMs > match.mtimeMs)) match = st;
    }
    if (match) {
      this.viewing = match.file;
      if (this.fresh && this.fresh.file === match.file) this.fresh.labelled = true; // it has got its own label
      return;
    }
    if (label !== UNTITLED) {
      this.viewing = null;
      return;
    }
    // A tab that had its session's label and is untitled again was cleared: it needs a new session.
    if (this.fresh && this.fresh.labelled) this.fresh = null;
    // `previous`: the session this tab showed until now. After /clear it is not the new conversation, even if it is young.
    if (!this.fresh) this.fresh = { since: Date.now(), file: null, labelled: false, previous: this.viewing && this.viewing !== NEW_CONVERSATION ? this.viewing : null };
    if (!this.fresh.file || !this.states.has(this.fresh.file)) this.fresh.file = this.findBorn() || null;
    this.viewing = this.fresh.file || NEW_CONVERSATION;
  }

  onTabChange(e) {
    // a newly opened untitled conversation starts over, whichever one was pending before
    if (e && e.opened && e.opened.some((t) => isClaudeTab(t) && t.label.trim() === UNTITLED)) this.fresh = null;
    const before = this.current;
    this.syncTab();
    const next = this.pickCurrent();
    if (next === before) return;
    this.setCurrent(next);
    this.updateSession(this.cfg());
    this.postLog();
    this.postProjects();
  }

  setCurrent(file) {
    this.current = file;
    this.prev = null;
    this.flash = null;
  }

  /** Quick pick to fix the status bar to one session, or go back to following the newest. */
  async pickSession() {
    const cfg = this.cfg();
    const now = Date.now();
    const subsOf = this.subsByMain();
    const briefs = [...this.states.values()]
      .filter((st) => core.isMainSession(st.file))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 60)
      .map((st) => stats.sessionBrief(st, subsOf.get(st.file) || [], cfg.projectRoots, now));
    const items = [
      { label: `${this.pinned ? '' : '$(check) '}$(sync) 自动`, description: '跟随当前工作区里最近有动静的会话', file: null },
      ...briefs.map((b) => ({
        label: `${b.file === this.current ? '$(check) ' : ''}${b.title.replace(/\s+/g, ' ').slice(0, 60)}`,
        description: `${b.project} · ${fmtAgo(now - b.lastActivity)}`,
        detail: `${fmtTok(b.total)} · ${fmtUsd(b.cost)}`,
        file: b.file,
      })),
    ];
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: this.pinned ? '已固定一个会话，选“自动”恢复跟随' : '选择状态栏要跟踪的会话（固定后不再自动切换）',
      matchOnDescription: true,
    });
    if (!pick) return;
    this.pinned = pick.file;
    await this.context.workspaceState.update('pinned', pick.file || undefined);
    this.setCurrent(this.pickCurrent());
    this.updateSession(this.cfg());
    this.postLog();
  }

  /** Model of the newest main-session request in any session: a new conversation most likely starts on it. */
  latestModel() {
    let best = null;
    for (const s of this.states.values()) {
      if (s.isSub) continue;
      for (const r of s.reqs.values()) if (!r.side && r.model && !r.model.startsWith('<') && (!best || r.endTs > best.endTs)) best = r;
    }
    return best && best.model;
  }

  updateSession(cfg) {
    const now = Date.now();
    const st = this.current === NEW_CONVERSATION ? this.blank : this.current && this.states.get(this.current);
    if (!st) {
      this.session = null;
      this.renderStatus();
      return;
    }
    const subs = [...this.states.values()].filter((s) => s.isSub && core.sessionFileOf(s.file) === st.file);
    const fallbackModel = st.reqs.size ? null : this.latestModel();
    const s = stats.sessionStats(st, subs, cfg.windows, now, (model) => compactWindow(model, st.cwd), fallbackModel);
    s.context.basis = contextBasis(s.context);
    s.projectName = st === this.blank ? null : this.projectName(st, new Map([[st.file, subs]]));
    const total = stats.totalOf(s.tokens) + stats.totalOf(s.sub);
    if (this.prev && s.steps > this.prev.steps) {
      this.flash = { until: now + FLASH_MS, tokens: total - this.prev.total, ctx: (s.context.pct || 0) - (this.prev.pct || 0) };
    }
    this.prev = { steps: s.steps, total, pct: s.context.pct };
    s.pinned = !!this.pinned;
    // a session with no request and no prompt (nothing but /clear or another command) is shown as a new conversation
    s.blank = st === this.blank || (!st.reqs.size && !st.turns);
    if (s.blank) s.title = '新对话（还没有消息）';
    this.session = s;
    this.renderStatus();
    this.post({ type: 'session', s, now, cfg: this.viewCfg(cfg) });
  }

  async updateGlobal(cfg, merge = true) {
    const now = Date.now();
    const all = [...this.states.values()];
    const subsOf = this.subsByMain();
    let only = null;
    if (this.gProject) {
      only = new Set();
      for (const st of all) {
        if (!core.isMainSession(st.file)) continue;
        const id = this.projects.classify(st, subsOf.get(st.file) || []).project;
        if (this.gProject === UNASSIGNED ? !id && !this.isAutomated(st) : id === this.gProject) only.add(st.file);
      }
    }
    const g = stats.globalInsights(all, { ...cfg, range: this.range, only, projectName: (st) => this.projectName(st, subsOf) }, now);
    this.rangeCosts = stats.sessionCosts(all, cfg.timeZone, this.range, now);
    if (merge && this.history.merge(stats.dailyByModel(all, cfg.timeZone))) await this.history.save();
    const tz = cfg.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const keys = stats.calendarKeys(cfg.timeZone, now);
    this.global = { g, gproj: this.gProject, daily: this.history.days, cal: { ...keys, tz }, hourly: stats.hourlyToday(all, cfg.timeZone, now), cmp: stats.periodComparisons(this.history.days, keys) };
    this.post({ type: 'global', ...this.global, now });
  }

  setRange(range) {
    if (!stats.isRangeKey(range) || range === this.range) return;
    this.range = range;
    this.refreshGlobal();
  }

  /** `v` comes from the webview: a project id, UNASSIGNED or ''; anything else (e.g. a removed project) means all. */
  setGProject(v) {
    const next = v === UNASSIGNED || (typeof v === 'string' && this.projects.byId(v)) ? v : '';
    if (next === this.gProject) return;
    this.gProject = next;
    this.refreshGlobal();
  }

  /** Recomputes the insights without touching the history, e.g. for another range, filter or project setup. */
  refreshGlobal() {
    if (!this.global) return;
    this.updateGlobal(this.cfg(), false)
      .then(() => this.postProjects())
      .catch((e) => this.showError(e));
  }

  viewCfg(cfg) {
    return { contextWarn: cfg.contextWarn, contextAlert: cfg.contextAlert, cacheWarnMinutes: cfg.cacheWarnMinutes };
  }

  /**
   * Assigns a status bar property only when its value changed. Re-assigning an identical value
   * still re-renders the item, which made an open hover card flicker once per second.
   */
  put(item, prop, value) {
    const sig = value instanceof vscode.MarkdownString ? value.value : value instanceof vscode.ThemeColor ? 'c:' + value.id : value;
    const seen = item._seen || (item._seen = {});
    if (prop in seen && seen[prop] === sig) return;
    seen[prop] = sig;
    item[prop] = value;
  }

  /** Newest write to any transcript, i.e. the last time Claude Code was used on this machine. */
  lastActivity() {
    let t = 0;
    for (const st of this.states.values()) if (st.mtimeMs > t) t = st.mtimeMs;
    return t;
  }

  /**
   * Keeps the quota current without hammering the usage endpoint:
   *  - at start, unless another window queried it within QUOTA_EVERY_MS;
   *  - every QUOTA_EVERY_MS while transcripts are being written (the quota only moves when Claude is used,
   *    though use on other devices is only seen at the next activity here or a click);
   *  - once a window's reset time has passed, since the shown share is then out of date;
   *  - on a click on the status bar item (`force`).
   * Otherwise it only picks up what another window has queried.
   */
  async quotaTick(force = false) {
    if (!this.cfg().showQuota || this.quotaBusy) return;
    const now = Date.now();
    const last = this.quota.last;
    let notBefore = null; // a shared result older than this is queried again
    if (force) notBefore = now;
    else if (!last) notBefore = now - QUOTA_EVERY_MS;
    else {
      const passed = last.data ? [last.data.fiveHour, last.data.sevenDay].filter((w) => w && w.resetsAt > last.at && w.resetsAt <= now).map((w) => w.resetsAt) : [];
      if (passed.length) notBefore = Math.max(...passed);
      else if (now - this.lastActivity() < QUOTA_ACTIVE_MS) notBefore = now - QUOTA_EVERY_MS;
    }
    this.quotaBusy = true;
    try {
      if (notBefore === null) {
        const shared = await this.quota.read();
        if (shared) this.quota.last = shared;
      } else {
        this.quotaFetching = true;
        this.renderQuota();
        await this.quota.refresh(notBefore, now);
      }
    } catch (e) {
      this.showError(e);
    } finally {
      this.quotaBusy = false;
      this.quotaFetching = false;
      this.renderQuota();
    }
  }

  renderQuota() {
    const it = this.items.quota;
    const cfg = this.cfg();
    if (!cfg.showQuota) {
      if (it._shown !== false) (it.hide(), (it._shown = false));
      return;
    }
    const now = Date.now();
    const r = this.quota.last;
    const icon = this.quotaFetching ? '$(sync~spin)' : '$(dashboard)';
    const note = '数据来自官方 `claude` CLI 的实验性接口（`get_usage`），CLI 升级后可能失效。有会话活动时每 5 分钟刷新，到重置时间也会刷新。';
    let bg;
    if (!r) {
      this.put(it, 'text', `${icon} 额度`);
      this.put(it, 'tooltip', md(['**订阅额度** · 正在查询…', '', note]));
    } else if (r.error) {
      this.put(it, 'text', `${icon} 额度 $(warning)`);
      this.put(it, 'tooltip', md([
        '**订阅额度** · 查询失败',
        '',
        r.error.replace(/[\n|]/g, ' '),
        '',
        `${fmtAgo(now - r.at)}查询 · 点击重试`,
        '',
        note,
      ]));
    } else {
      const d = r.data;
      const pctOf = (w) => (w ? Math.round(w.pct * 100) + '%' : '—');
      this.put(it, 'text', `${icon} 5h ${pctOf(d.fiveHour)} · 周 ${pctOf(d.sevenDay)}`);
      const top = Math.max(...[d.fiveHour, d.sevenDay].filter(Boolean).map((w) => w.pct));
      if (top >= cfg.quotaAlert) bg = new vscode.ThemeColor('statusBarItem.errorBackground');
      else if (top >= cfg.quotaWarn) bg = new vscode.ThemeColor('statusBarItem.warningBackground');
      const when = new Intl.DateTimeFormat('zh-CN', { timeZone: cfg.timeZone || undefined, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      const row = (name, w) =>
        w ? `| ${name} | ${pctOf(w)} | ${when.format(w.resetsAt)}（${w.resetsAt > now ? '还剩 ' + fmtLeft(w.resetsAt - now) : '已重置，等待刷新'}） |` : `| ${name} | — | — |`;
      this.put(it, 'tooltip', md([
        `**订阅额度**${d.plan ? ' · ' + d.plan[0].toUpperCase() + d.plan.slice(1) : ''}`,
        '',
        '| | 已用 | 重置时间 |',
        '|---|---:|---|',
        row('5 小时', d.fiveHour),
        row('7 天', d.sevenDay),
        '',
        `${fmtAgo(now - r.at)}更新 · 点击立即刷新`,
        '',
        note,
      ]));
    }
    this.put(it, 'backgroundColor', bg);
    if (!it._shown) (it.show(), (it._shown = true));
  }

  renderStatus() {
    this.renderQuota();
    const s = this.session;
    const it = this.items;
    if (!s) {
      this.put(it.state, 'text', '$(pulse) CC Pulse');
      this.put(it.state, 'tooltip', '还没有找到 Claude Code 会话记录（~/.claude/projects）');
      this.put(it.state, 'backgroundColor', undefined);
      it.state.show();
      it.state._shown = true;
      for (const k of ['tokens', 'ctx', 'today']) (it[k].hide(), (it[k]._shown = false));
      return;
    }
    const cfg = this.cfg();
    const now = Date.now();
    const flash = this.flash && now < this.flash.until ? this.flash : null;

    // ---- state / speed / cache countdown
    const { kind } = s.state;
    const left = cacheLeft(s.cache, now);
    // While Claude works the next request renews the cache, so the lapse warning only applies when it is your turn.
    const working = kind === 'generating' || kind === 'tool';
    const renewal = s.cache && s.model && s.context.used ? renewalCost({ ...s.cache, used: s.context.used, model: s.model }) : null;
    let cacheText = '';
    let bg;
    let fg;
    if (left !== null) {
      cacheText = left > 0 ? ` · 缓存 ${left >= 60000 ? Math.ceil(left / 60000) + '分' : Math.ceil(left / 1000) + '秒'}` : ' · 缓存已过期';
      if (!working && left > 0 && left <= cfg.cacheWarnMinutes * 60000) bg = new vscode.ThemeColor('statusBarItem.warningBackground');
      if (!working && left <= 0) fg = new vscode.ThemeColor('disabledForeground');
    }
    this.put(it.state, 'backgroundColor', bg);
    this.put(it.state, 'color', fg);
    this.put(it.state, 'text', `${this.pinned ? '$(pin)' : '$(pulse)'} ${s.blank ? '新对话' : `${fmtNum(s.speed.latest)} tok/s${cacheText}`}`);
    const stateLine = s.blank ? '新对话，发出第一条消息后开始统计' : { generating: '正在生成回复', tool: '正在执行工具（也可能在等你批准权限）', waiting: '等你回复', idle: '空闲' }[kind];
    this.put(it.state, 'tooltip', md([
      `**${stateLine}** · ${s.model || ''}${s.effort ? ' · ' + s.effort : ''}`,
      `会话：${(s.title || '').replace(/[|\n]/g, ' ').slice(0, 50)}${s.projectName ? '  ' : ''}`, // two spaces: a line break in Markdown
      s.projectName ? `项目：${s.projectName.replace(/[|\n]/g, ' ')}` : '',
      '',
      '| | |',
      '|---|---:|',
      `| 最新请求 | **${fmtNum(s.speed.latest)}** tok/s |`,
      `| 会话平均 | ${fmtNum(s.speed.avg)} tok/s |`,
      `| 峰值 | ${fmtNum(s.speed.peak)} tok/s |`,
      `| 平均请求耗时 | ${fmtNum(s.speed.avgLatency)} s |`,
      s.cache
        ? `| 缓存（${s.cache.ttl >= 3600 ? '1 小时' : '5 分钟'}档） | ${left > 0 ? (left >= 60000 ? '剩 ' + Math.ceil(left / 60000) + ' 分钟' : '不足 1 分钟') : '已过期'} |`
        : '| 缓存 | — |',
      renewal ? `| 缓存部分（${fmtTok(s.context.used)}） | 现在回复 ${fmtUsd(renewal.now)} / 过期后 ${fmtUsd(renewal.after)} |` : '',
      '',
      '速率 = 输出 token ÷ 请求总耗时（含等待首字的时间）。缓存从最后一次请求结束开始计时，每次请求都会续期。',
      '',
      `[切换会话](command:ccPulse.pickSession)${this.pinned ? ' · 已固定这个会话' : ''}`,
    ]));

    // ---- tokens
    const total = stats.totalOf(s.tokens) + stats.totalOf(s.sub);
    this.put(it.tokens, 'text', `$(database) ${fmtTok(total)}${flash && flash.tokens > 0 ? ' +' + fmtTok(flash.tokens) : ''}`);
    const miss = s.lastHit !== null && s.lastHit < 0.5 && s.lastCw >= CACHE_MISS_TOKENS;
    this.put(it.tokens, 'backgroundColor', miss ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined);
    this.put(it.tokens, 'tooltip', md([
      `**Token 用量** · 本会话 ${total.toLocaleString()}（含子代理）`,
      miss ? `\n$(warning) 最近一次请求缓存未命中，重新写入了 ${fmtTok(s.lastCw)} token` : '',
      '',
      '| | |',
      '|---|---:|',
      `| 缓存命中率 | ${fmtPct(s.hit)} |`,
      `| 缓存读取 | ${fmtTok(s.tokens.cr)} |`,
      `| 未缓存输入 | ${fmtTok(s.tokens.in)} |`,
      `| 缓存写入 | ${fmtTok(s.tokens.cw)} |`,
      `| 输出（含思考） | ${fmtTok(s.tokens.out)} |`,
      `| 子代理 | ${fmtTok(stats.totalOf(s.sub))} |`,
      `| 估算费用 | ${fmtUsd(s.tokens.cost + s.sub.cost)} |`,
      '',
      '费用按 API 价格折算，仅供参考。',
    ]));

    // ---- context
    const pct = s.context.pct;
    const up = flash && Math.abs(flash.ctx) >= 0.0005 ? ` ${flash.ctx > 0 ? '↑' : '↓'}${(Math.abs(flash.ctx) * 100).toFixed(1)}%` : '';
    this.put(it.ctx, 'text', `${ring(pct)} ${fmtPct(pct)} · ${s.turns}轮${up}`);
    this.put(
      it.ctx,
      'backgroundColor',
      pct >= cfg.contextAlert
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : pct >= cfg.contextWarn
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined,
    );
    this.put(it.ctx, 'tooltip', md([
      `**上下文窗口** · ${fmtPct(pct)} 已用`,
      '',
      '| | |',
      '|---|---:|',
      `| 已用 / 压缩点 | ${fmtTok(s.context.used)} / ${fmtTok(s.context.window)} |`,
      `| 窗口依据 | ${s.context.basis.replace(/\|/g, '/')} |`,
      `| 轮数 · 步数 | ${s.turns} 轮 · ${s.steps} 步 |`,
      `| 自动压缩 | ${s.context.compactions} 次 |`,
      `| 会话 | ${(s.title || '').replace(/[|\n]/g, ' ').slice(0, 40)} |`,
      '',
      pct >= cfg.contextWarn ? '上下文偏大：可以在任务的自然断点主动 `/compact`，或开新会话。' : '',
    ]));
    // ---- today, over every session
    const u = this.usage;
    const cmp = (this.global && this.global.cmp) || {};
    if (cfg.showToday && u) {
      this.put(it.today, 'text', `$(graph) 今日 ${fmtTok(u.today.total)} · ${fmtUsd(u.today.cost)}`);
      const tc = costOf(u.today);
      this.put(it.today, 'tooltip', md([
        '**今日用量** · 全部会话',
        '',
        `### ${fmtUsd(u.today.cost)}`,
        [`${fmtTok(u.today.total)} Token`, `${u.today.reqs} 次`, cmp.today && fmtDelta(cmp.today, '（今日未结束）')].filter(Boolean).join(' · '),
        '',
        ...monoTable(
          ['Model', 'Token', 'Cost', 'Write', 'Read', 'Other'],
          u.models.map((m) => [modelName(m.model), fmtTok(m.total), fmtUsd(m.cost), fmtUsd(m.parts.cw), fmtUsd(m.parts.cr), fmtUsd(m.parts.in + m.parts.out)]),
          ['Total', fmtTok(u.today.total), fmtUsd(u.today.cost), fmtUsd(tc.cw), fmtUsd(tc.cr), fmtUsd(tc.in + tc.out)],
        ),
        '',
        `缓存命中率 ${fmtPct(u.today.hit)}  `,
        `本周 ${fmtTok(u.week.total)} · ${fmtUsd(u.week.cost)} · ${u.week.reqs} 次${cmp.week ? ' · ' + fmtDelta(cmp.week) : ''}`,
        '',
        '---',
        'Cost 费用 = Write 写入 + Read 读取 + Other 其余  ',
        '写入、读取指缓存；其余为未缓存输入和输出  ',
        '按 API 价格折算，仅供参考。',
      ]));
      if (!it.today._shown) (it.today.show(), (it.today._shown = true));
    } else if (it.today._shown !== false) {
      it.today.hide();
      it.today._shown = false;
    }
    for (const k of ['state', 'tokens', 'ctx']) {
      if (!it[k]._shown) (it[k].show(), (it[k]._shown = true));
    }
    this.notify(s, left, cfg);
  }

  /** Opt-in heads-up for a context that is nearly full or a prompt cache about to lapse; each is shown once. */
  notify(s, left, cfg) {
    // Skip sessions that have been quiet for a long time (e.g. one left over from yesterday).
    if (s.state.kind === 'idle') return;
    const id = s.sessionId;
    if (cfg.notifyContext) {
      if (s.context.pct >= cfg.contextAlert) {
        if (!this.notified.ctx.has(id)) {
          this.notified.ctx.add(id);
          vscode.window.showWarningMessage(`上下文已用 ${fmtPct(s.context.pct)}（${fmtTok(s.context.used)} / ${fmtTok(s.context.window)}）。可以在任务的自然断点 /compact，或开新会话。`);
        }
      } else if (s.context.pct < cfg.contextWarn) this.notified.ctx.delete(id); // compacted: announce again next time
    }
    if (cfg.notifyCache && s.cache && s.state.kind === 'waiting' && left > 0 && left <= 60000 && this.notified.cache.get(id) !== s.cache.expiresAt) {
      this.notified.cache.set(id, s.cache.expiresAt);
      vscode.window.showInformationMessage('提示缓存不到 1 分钟就过期了。现在继续对话可以续期；过期后下一次请求要重新写入缓存，费用更高。');
    }
  }

  showError(e) {
    const msg = e && e.message ? e.message : String(e);
    this.put(this.items.state, 'text', '$(warning) CC Pulse');
    this.put(this.items.state, 'tooltip', 'CC Pulse 出错：' + msg);
    this.items.state.show();
    console.error('[cc-pulse]', e);
  }

  mediaUri() {
    return vscode.Uri.joinPath(this.context.extensionUri, 'media');
  }

  html(webview, scripts) {
    const media = this.mediaUri();
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
    const js = scripts.map((s) => `<script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(media, s))}"></script>`).join('');
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${css}"></head>
<body><div id="app"></div>${js}</body></html>`;
  }

  // ---- request log: shown in the sidebar and, at full width, in an editor tab.
  // Each place keeps its own query (scope, sort, page); `logTargets` maps place -> { webview, visible, q }.

  setLogQuery(key, webview, visible, q) {
    this.logTargets.set(key, { webview, visible, q });
    this.postLog();
  }

  postLog() {
    const all = [...this.states.values()];
    const st = this.current && this.states.get(this.current);
    const sessionTitle = st ? st.title || st.firstPrompt : null;
    const opts = { timeZone: this.cfg().timeZone, now: Date.now() };
    for (const t of this.logTargets.values()) {
      if (!t.visible()) continue;
      const res = stats.requestLog(all, { ...t.q, session: this.current }, opts);
      t.webview.postMessage({ type: 'log', ...res, sessionTitle, now: Date.now() });
    }
  }

  openLog() {
    if (this.logPanel) {
      this.logPanel.reveal();
      return;
    }
    const p = vscode.window.createWebviewPanel('ccPulse.log', 'CC Pulse 请求日志', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.mediaUri()],
    });
    p.webview.html = this.html(p.webview, ['log.js', 'log-page.js']);
    p.webview.onDidReceiveMessage((m) => {
      if (m && m.type === 'query') this.setLogQuery('editor', p.webview, () => p.visible, m.q);
    });
    p.onDidChangeViewState(() => this.postLog());
    p.onDidDispose(() => {
      this.logPanel = null;
      this.logTargets.delete('editor');
    });
    this.logPanel = p;
  }

  // ---- sidebar

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.mediaUri()] };
    view.webview.html = this.html(view.webview, ['log.js', 'panel.js']);
    view.webview.onDidReceiveMessage((m) => {
      if (m && m.type === 'ready') {
        this.setRange(m.range);
        this.setGProject(m.gproj);
        this.pushAll();
      } else if (m && m.type === 'range') this.setRange(m.range);
      else if (m && m.type === 'gproj') this.setGProject(m.project);
      else if (m && m.type === 'refresh') this.fullRescan();
      else if (m && m.type === 'openLog') this.openLog();
      else if (m && m.type === 'pick') this.pickSession();
      else if (m && m.type === 'query') this.setLogQuery('sidebar', view.webview, () => view.visible, m.q);
      else if (m && typeof m.type === 'string' && /^(proj|sess)|^copy$/.test(m.type)) this.projMessage(m);
    });
    view.onDidChangeVisibility(() => {
      if (!view.visible) return;
      this.pushAll();
      this.postLog();
    });
    view.onDidDispose(() => {
      this.view = null;
      this.logTargets.delete('sidebar');
    });
  }

  pushAll() {
    const now = Date.now();
    if (this.session) this.post({ type: 'session', s: this.session, now, cfg: this.viewCfg(this.cfg()) });
    if (this.global) this.post({ type: 'global', ...this.global, now });
    this.postProjects(true);
  }

  // ---- projects tab

  /** The main session with this id; the id comes from the webview, so it must name a session that exists. */
  sessionById(id) {
    const st = typeof id === 'string' && [...this.states.values()].find((s) => core.isMainSession(s.file) && path.basename(s.file, '.jsonl') === id);
    if (!st) throw new Error('会话已不存在（可能被 Claude Code 清理了）');
    return st;
  }

  /** Every main session that has at least one message, with its subagent transcripts. */
  mainSessions() {
    const subsOf = this.subsByMain();
    return [...this.states.values()].filter((st) => core.isMainSession(st.file) && (st.reqs.size || st.turns)).map((st) => ({ st, subs: subsOf.get(st.file) || [] }));
  }

  /** Projects, and every session that has at least one message, with the project it belongs to and why. */
  projectsPayload() {
    const now = Date.now();
    const pinned = new Set(this.projects.pins);
    const archived = new Set(this.projects.archived);
    const cur = this.current && this.current !== NEW_CONVERSATION ? path.basename(this.current, '.jsonl') : null;
    const sessions = this.mainSessions().map(({ st, subs }) => {
      const id = path.basename(st.file, '.jsonl');
      const c = this.projects.classify(st, subs);
      return {
        id,
        title: st.title || st.firstPrompt || '(无标题)',
        project: c.project,
        how: c.how,
        pinned: pinned.has(id),
        archived: archived.has(id),
        auto: this.isAutomated(st),
        last: st.mtimeMs,
        created: st.firstTs || st.mtimeMs,
        state: stats.sessionState(st, now).kind,
        cost: this.rangeCosts.get(st.file) || 0,
      };
    });
    return { type: 'projects', projects: this.projects.list, sessions, current: cur, range: this.range };
  }

  postProjects(force = false) {
    if (!this.view || !this.view.visible) return;
    const msg = this.projectsPayload();
    const sig = JSON.stringify(msg);
    if (!force && sig === this.projSig) return;
    this.projSig = sig;
    this.view.webview.postMessage({ ...msg, now: Date.now() });
  }

  /** Folders to offer in the new-project dialog that still exist. */
  async suggestions() {
    const items = this.projects.suggest(this.mainSessions().filter(({ st }) => !this.isAutomated(st)));
    const out = [];
    for (const it of items) {
      try {
        if ((await fsp.stat(it.path)).isDirectory()) out.push({ ...it, name: path.basename(it.path) });
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    return out;
  }

  /**
   * Opens a session: in a Claude Code editor tab when its transcript belongs to an open workspace folder (the only
   * ones that extension finds) and the extension is installed, otherwise with `claude --resume` in a terminal
   * started in the session's folder.
   */
  async openSession(st, terminal) {
    const id = path.basename(st.file, '.jsonl');
    if (!terminal && this.workspaceDirs().includes(path.dirname(st.file)) && (await vscode.commands.getCommands(true)).includes(CLAUDE_OPEN)) {
      await vscode.commands.executeCommand(CLAUDE_OPEN, id);
      return;
    }
    if (!/^[\w-]+$/.test(id)) throw new Error(`会话 ID 不能用于命令行：${id}`); // it is typed into a shell
    if (!st.cwd) throw new Error('会话记录里没有启动目录，无法在终端恢复');
    try {
      await fsp.stat(st.cwd);
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error(`启动目录已不存在：${st.cwd}`);
      throw e;
    }
    const title = (st.title || st.firstPrompt || id).replace(/\s+/g, ' ');
    const t = vscode.window.createTerminal({ name: `Claude · ${title.length > 20 ? title.slice(0, 19) + '…' : title}`, cwd: st.cwd });
    t.show();
    t.sendText(`claude --resume ${id}`);
  }

  /** Requests of the 项目 tab. A failure is shown in the webview, never swallowed. */
  async projMessage(m) {
    const reply = (msg) => this.view && this.view.webview.postMessage(msg);
    const subsOf = (st) => this.subsByMain().get(st.file) || [];
    try {
      switch (m.type) {
        case 'projSave':
          try {
            await this.projects.upsert({ id: m.id, name: m.name, folders: m.folders });
          } catch (e) {
            reply({ type: 'projSaved', ok: false, error: e.message, missing: e.missing || [] });
            return;
          }
          reply({ type: 'projSaved', ok: true });
          break;
        case 'projRemove': {
          const p = this.projects.byId(m.id);
          if (!p) throw new Error('项目不存在');
          const ok = await vscode.window.showWarningMessage(`移除项目「${p.name}」？只取消登记，不会删除目录和会话。`, { modal: true }, '移除');
          if (ok !== '移除') return;
          await this.projects.remove(m.id);
          break;
        }
        case 'projSuggest':
          reply({ type: 'suggest', items: await this.suggestions() });
          return;
        case 'projPick': {
          const uris = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true, openLabel: '添加' });
          if (uris && uris.length) reply({ type: 'picked', paths: uris.map((u) => u.fsPath) });
          return;
        }
        case 'projNew': {
          const p = this.projects.byId(m.id);
          if (!p) throw new Error('项目不存在');
          const dir = p.paths.length === 1 ? p.paths[0] : await vscode.window.showQuickPick(p.paths, { placeHolder: `在「${p.name}」的哪个目录里新建会话` });
          if (!dir) return;
          const t = vscode.window.createTerminal({ name: `Claude · ${p.name}`, cwd: dir });
          t.show();
          t.sendText('claude');
          return;
        }
        case 'sessOpen':
          await this.openSession(this.sessionById(m.id), !!m.terminal);
          return;
        case 'sessMove': {
          const st = this.sessionById(m.id);
          await this.projects.move(st, subsOf(st), typeof m.project === 'string' ? m.project : '');
          break;
        }
        case 'sessAuto':
          await this.projects.autoAssign(this.sessionById(m.id));
          break;
        case 'sessPin':
          await this.projects.mark('pins', this.sessionById(m.id), !!m.on);
          break;
        case 'sessArchive':
          await this.projects.mark('archived', this.sessionById(m.id), !!m.on);
          break;
        case 'copy':
          if (typeof m.text === 'string') await vscode.env.clipboard.writeText(m.text);
          return;
        default:
          return;
      }
      // Project names and membership show up in the status bar, the 全局洞察 filter and its rankings too.
      if (this.gProject && this.gProject !== UNASSIGNED && !this.projects.byId(this.gProject)) this.gProject = '';
      this.updateSession(this.cfg());
      this.refreshGlobal();
      this.postProjects(true);
    } catch (e) {
      reply({ type: 'toast', text: e.message || String(e) });
    }
  }

  post(msg) {
    if (this.view && this.view.visible) this.view.webview.postMessage(msg);
  }
}

let pulse = null;

function activate(context) {
  pulse = new Pulse(context);
}

// Flush what changed since the last periodic save.
function deactivate() {
  return pulse && pulse.saveCaches();
}

module.exports = { activate, deactivate };
