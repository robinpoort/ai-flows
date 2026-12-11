#!/usr/bin/env node
'use strict';

// AI Flows: a local dashboard of Claude Code sessions that are working, waiting
// for you, or were active recently. Live status comes from Claude Code hooks
// (hook.sh writes them to a daily log); titles come from the Claude desktop
// app's session files; transcripts fill in sessions from before the hooks.

const http = require('http');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT) || 4777;
const HOST = '127.0.0.1';
const HOME = os.homedir();
const EVENTS_DIR = process.env.AI_FLOWS_DIR || path.join(HOME, '.claude', 'ai-flows');
const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const DESKTOP_DIR = path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const KEEP_MS = 26 * HOUR; // forget sessions older than this
const LOG_KEEP_DAYS = 7;
const STALE_MS = 20 * MINUTE; // "working" with no sign of life for this long
const CHECK_INTERRUPT_MS = 45 * 1000;
const TAIL_BYTES = 1500 * 1024;
const MAX_EVENTS_PER_SESSION = 600;

const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const WRAP_TOOL = 'mcp__ccd_turn__wrap_up';

// ---------------------------------------------------------------- helpers

function clip(s, n) {
  if (typeof s !== 'string') return s;
  return s.length > n ? s.slice(0, n).trimEnd() + '…' : s;
}

function safeStat(p) {
  try { return fs.statSync(p); } catch { return null; }
}

// Prompts from transcripts can be huge (pasted files). Only a short bit is
// shown, and the regexes below are not linear on hostile input, so clip first.
const MAX_TEXT = 8000;

function cleanPrompt(text) {
  if (typeof text !== 'string') return '';
  return text.slice(0, MAX_TEXT)
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content>/g, '[geplakte tekst]')
    .split('\n').map((l) => l.trimEnd()).join('\n')
    .trim();
}

// Every string in a question, clipped: parts and options come from transcripts
// and can be as long as a transcript line.
function clipQuestion(q) {
  if (!q) return null;
  const c = (v, n) => (typeof v === 'string' ? clip(v, n) : v);
  return {
    ...q,
    text: c(q.text, 1500),
    detail: c(q.detail, 400),
    context: c(q.context, 1500),
    options: (q.options || []).slice(0, 8).map((o) => c(String(o), 200)),
    parts: q.parts ? q.parts.slice(0, 4).map((p) => ({
      ...p,
      header: c(p.header, 100),
      question: c(p.question, 600),
      options: (p.options || []).slice(0, 8).map((o) => ({ label: c(o.label, 200), description: c(o.description, 300) })),
    })) : null,
  };
}

// Quote for a POSIX shell: nothing inside single quotes is expanded.
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Messages the app or Claude Code injects as a "user" turn (task notices,
// side-session reports, CI events). They start a turn but are not your words.
function isAutomated(text) {
  return /^<(task-notification|side-sessions-event|ci-monitor-event|local-command|command-|bash-|system)/.test(text || '');
}

function automatedLabel(text) {
  if (/^<task-notification/.test(text)) return 'Background task reported';
  if (/^<side-sessions-event/.test(text)) return 'Message from another session';
  if (/^<ci-monitor-event/.test(text)) return 'CI notice';
  if (/^<bash-/.test(text)) return 'Shell command';
  if (/^<(command-|local-command)/.test(text)) return 'Slash command';
  return 'Automated message';
}

// The question a finished turn leaves you with, if any.
function trailingQuestion(text) {
  if (typeof text !== 'string') return null;
  const lines = text.slice(-MAX_TEXT).split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const strip = (l) => l.replace(/[*_`>#]+/g, '').replace(/\s+/g, ' ').trim();
  const last = strip(lines[lines.length - 1]);
  if (!/\?\s*[\p{Emoji_Presentation}\p{Extended_Pictographic}]*$/u.test(last)) return null;
  // Keep only the final sentence(s) that hold the question.
  const sentences = last.split(/(?<=[.!])\s+(?=[A-ZÀ-Ý])/);
  const q = sentences.filter((s) => s.includes('?')).join(' ') || last;
  return clip(q, 400);
}

function questionFromTurn(wrap, lastText) {
  if (wrap && typeof wrap.ask === 'string' && wrap.ask.trim()) {
    const options = Array.isArray(wrap.actions)
      ? wrap.actions.map((a) => a && (a.label || a.action)).filter(Boolean)
      : [];
    return { kind: 'wrap', text: wrap.ask.trim(), options, context: wrap.recap || null };
  }
  const q = trailingQuestion(lastText);
  if (q) return { kind: 'text', text: q, options: [], context: null };
  return null;
}

function askFromTool(tool, input) {
  if (tool === 'AskUserQuestion') {
    const qs = Array.isArray(input && input.questions) ? input.questions : [];
    return {
      kind: 'ask',
      text: qs.map((q) => q.question).filter(Boolean).join('\n') || 'There is a question for you',
      options: qs.length === 1 && Array.isArray(qs[0].options) ? qs[0].options.map((o) => o.label).filter(Boolean) : [],
      parts: qs.map((q) => ({
        header: q.header || null,
        question: q.question || '',
        options: Array.isArray(q.options) ? q.options.map((o) => ({ label: o.label, description: o.description || '' })) : [],
        multi: !!q.multiSelect,
      })),
      context: null,
    };
  }
  if (tool === 'ExitPlanMode') {
    return { kind: 'plan', text: 'Plan ready: approve it?', options: [], context: clip(input && input.plan, 1200) || null };
  }
  return null;
}

function projectFromCwd(cwd) {
  if (!cwd) return { name: 'unknown', detail: '' };
  const wt = cwd.match(/^(.*?)\/\.claude\/worktrees\/([^/]+)/);
  if (wt) return { name: path.basename(wt[1]), detail: wt[2] };
  const rel = cwd.startsWith(HOME) ? '~' + cwd.slice(HOME.length) : cwd;
  return { name: path.basename(cwd) || rel, detail: rel };
}

// The folder a session belongs to, the way the Claude app groups its sidebar:
// the folder it was started in, with a worktree counting as its repository. A
// session started from another one sits with that one, as in the app.
function folderOf(desk, cwd) {
  for (let i = 0; i < 5 && desk && desk.parentLocalId; i++) {
    const parent = desktopByLocal.get(desk.parentLocalId);
    if (!parent) break;
    desk = parent;
  }
  let dir = (desk && (desk.originCwd || desk.cwd)) || cwd;
  if (!dir) return { key: '', name: 'No folder', detail: '' };
  const wt = dir.match(/^(.*?)\/\.claude\/worktrees\/[^/]+/);
  if (wt) dir = wt[1];
  const rel = dir.startsWith(HOME) ? '~' + dir.slice(HOME.length) : dir;
  const name = path.basename(dir) || rel;
  // own: the folder's own name, only there when you gave it another one.
  const yours = folderNames.get(dir);
  return yours ? { key: dir, name: yours, own: name, detail: rel } : { key: dir, name, detail: rel };
}

// The names you gave to groups in the dashboard: { folder: name }, in an
// owner-only file. Only a label here: the folder itself keeps its name.
const FOLDERS_FILE = path.join(EVENTS_DIR, 'folders.json');
const FOLDERS_MAX = 500;
// On one line, without characters that reorder text, at most 60 long.
const folderLabel = (v) => Array.from(String(v)
  .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').replace(/[\p{Cc}\s]+/gu, ' ').trim()).slice(0, 60).join('').trim();
const isFolder = (v) => typeof v === 'string' && v.startsWith('/') && v.length <= 1024 && !/\p{Cc}/u.test(v);
let folderNames = new Map();
try {
  const raw = JSON.parse(fs.readFileSync(FOLDERS_FILE, 'utf8'));
  if (raw && typeof raw === 'object') {
    folderNames = new Map(Object.entries(raw).filter(([k, v]) => isFolder(k) && typeof v === 'string')
      .map(([k, v]) => [k, folderLabel(v)]).filter(([, v]) => v).slice(0, FOLDERS_MAX));
  }
} catch {}

function saveFolderNames() {
  fs.mkdirSync(EVENTS_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${FOLDERS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(folderNames)) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, FOLDERS_FILE);
}

// ---------------------------------------------------------------- hook events

const logFiles = new Map(); // file -> { offset, rest }
const eventSessions = new Map(); // sid -> { events: [], tp, cwd, ep }

// The terminal tab a session runs in, from its hooks: the app that started it
// (bundle id) and the terminal (tty). Kept apart from the events, which are
// capped: a long turn would push out the prompt that named it.
const terminals = new Map(); // session id (codex-… for Codex) -> { host, tty, ts }
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/;
const TTY = /^ttys[0-9]{1,4}$/;
function noteTerminal(key, e) {
  if (!TTY.test(e.tty || '') || !BUNDLE_ID.test(e.host || '')) return;
  const was = terminals.get(key);
  if (!was || was.ts <= e.ts) terminals.set(key, { host: e.host, tty: e.tty, ts: e.ts });
}

function ingest(e) {
  if (!e || !e.ts) return;
  if (e.src === 'codex') { ingestCodex(e); return; }
  if (!e.sid) return;
  let s = eventSessions.get(e.sid);
  if (!s) eventSessions.set(e.sid, (s = { events: [], tp: null, cwd: null, ep: null }));
  if (e.tp) s.tp = e.tp;
  if (e.cwd) s.cwd = e.cwd;
  if (e.ep) s.ep = e.ep;
  noteTerminal(e.sid, e);
  // Async hooks may land slightly out of order: keep the list sorted.
  let i = s.events.length;
  while (i > 0 && s.events[i - 1].ts > e.ts) i--;
  s.events.splice(i, 0, e);
  if (s.events.length > MAX_EVENTS_PER_SESSION) s.events.splice(0, s.events.length - MAX_EVENTS_PER_SESSION);
}

// Older installs (and hooks from before `umask 077`) left the log readable for
// other users on this Mac; make the folder and its files owner-only.
function restrict(p, mode) {
  try { if ((fs.statSync(p).mode & 0o777) !== mode) fs.chmodSync(p, mode); } catch {}
}

function readHookLog() {
  restrict(EVENTS_DIR, 0o700);
  let names;
  try {
    names = fs.readdirSync(EVENTS_DIR).filter((n) => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort();
  } catch {
    return false;
  }
  const cutoff = new Date(Date.now() - LOG_KEEP_DAYS * 24 * HOUR).toISOString().slice(0, 10);
  for (const n of names) {
    if (n.slice(7, 17) < cutoff) {
      try { fs.unlinkSync(path.join(EVENTS_DIR, n)); } catch {}
    }
  }
  let changed = false;
  for (const n of names.slice(-2)) {
    const p = path.join(EVENTS_DIR, n);
    const st = safeStat(p);
    if (!st || !st.isFile()) continue;
    if (!logFiles.has(p)) restrict(p, 0o600);
    let f = logFiles.get(p) || { offset: 0, rest: '' };
    if (st.size < f.offset) f = { offset: 0, rest: '' };
    if (st.size > f.offset) {
      const len = st.size - f.offset;
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(p, 'r');
      try { fs.readSync(fd, buf, 0, len, f.offset); } finally { fs.closeSync(fd); }
      f.offset = st.size;
      const lines = (f.rest + buf.toString('utf8')).split('\n');
      f.rest = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        try { ingest(JSON.parse(line)); changed = true; } catch {}
      }
    }
    logFiles.set(p, f);
  }
  return changed;
}

function deriveFromEvents(events) {
  const st = {
    status: 'idle', since: null, lastTs: 0, prompt: null, autoPrompt: null, activity: null,
    wrap: null, ask: null, perm: null, last: null, error: null, model: null,
    subagents: new Map(), turnStart: null, sawTurn: false,
  };
  const set = (status, ts) => { if (st.status !== status) { st.status = status; st.since = ts; } };
  // Only these say something about the session's own turn; a session whose
  // hooks only saw a background agent finish is still best read from its
  // transcript.
  const TURN_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
    'PermissionRequest', 'PermissionDenied', 'Stop', 'StopFailure', 'SessionEnd']);

  for (const e of events) {
    // A session starting or ending is not work in it: closing the app ends
    // every open session at once, which would make them all look active just
    // now. Nor is the reminder that it waits for input.
    const quiet = e.ev === 'SessionStart' || e.ev === 'SessionEnd' ||
      (e.ev === 'Notification' && e.ntype !== 'permission_prompt' && e.ntype !== 'elicitation_dialog');
    if (!quiet) st.lastTs = Math.max(st.lastTs, e.ts);
    if (e.aid) {
      if (e.ev === 'SubagentStart') st.subagents.set(e.aid, { type: e.atype || 'agent', ts: e.ts, activity: null });
      else if (e.ev === 'SubagentStop') st.subagents.delete(e.aid);
      else if (e.ev === 'PreToolUse') {
        const a = st.subagents.get(e.aid) || { type: e.atype || 'agent', ts: e.ts };
        a.activity = { tool: e.tool, sum: e.sum || '', ts: e.ts };
        st.subagents.set(e.aid, a);
      }
      continue;
    }
    if (TURN_EVENTS.has(e.ev)) st.sawTurn = true;
    switch (e.ev) {
      case 'SessionStart':
        if (e.model) st.model = e.model;
        if (st.status === 'ended') set('idle', e.ts);
        if (!st.since) st.since = e.ts;
        break;
      case 'UserPromptSubmit': {
        const text = e.prompt || '';
        if (isAutomated(text)) {
          // Only counts as work once Claude actually responds to it.
          st.autoPrompt = { text: automatedLabel(text), ts: e.ts };
          st.autoTurn = true;
          break;
        }
        st.prompt = { text: cleanPrompt(text), ts: e.ts };
        st.autoPrompt = null;
        st.autoTurn = false;
        st.turnStart = e.ts;
        st.wrap = st.ask = st.perm = st.last = st.error = st.activity = null;
        set('working', e.ts);
        break;
      }
      case 'PreToolUse':
        if (st.autoTurn) {
          st.autoTurn = false;
          st.turnStart = e.ts;
          st.wrap = st.ask = st.last = st.error = null;
        }
        if (QUESTION_TOOLS.has(e.tool)) {
          st.ask = { ...askFromTool(e.tool, e.input), tuid: e.tuid, ts: e.ts };
          set('question', e.ts);
        } else if (e.tool === WRAP_TOOL) {
          st.wrap = { ...(e.input || {}), ts: e.ts };
        } else {
          st.activity = { tool: e.tool, sum: e.sum || '', ts: e.ts };
          st.perm = null;
          if (st.status !== 'question' || !st.ask) set('working', e.ts);
        }
        break;
      case 'PermissionRequest':
        st.perm = { tool: e.tool, sum: e.sum || '', ts: e.ts };
        set('permission', e.ts);
        break;
      case 'Notification':
        if (e.ntype === 'permission_prompt') {
          if (!st.perm) st.perm = { tool: null, sum: e.msg || '', ts: e.ts };
          set('permission', e.ts);
        } else if (e.ntype === 'elicitation_dialog') {
          st.ask = { kind: 'elicitation', text: e.msg || 'An MCP server asks for input', options: [], ts: e.ts };
          set('question', e.ts);
        }
        break;
      case 'PostToolUse':
      case 'PostToolUseFailure':
      case 'PermissionDenied':
        if (st.ask && st.ask.tuid && st.ask.tuid === e.tuid) st.ask = null;
        st.perm = null;
        if ((st.status === 'question' && !st.ask) || st.status === 'permission') set('working', e.ts);
        break;
      case 'Stop': {
        if (st.autoTurn) { st.autoTurn = false; st.wrap = null; if (st.ask && !st.ask.tuid) st.ask = null; }
        st.last = e.last ? { text: e.last, ts: e.ts } : st.last;
        st.perm = null;
        st.activity = null;
        if (st.ask && st.ask.tuid) { set('question', e.ts); break; }
        const q = questionFromTurn(st.wrap, e.last);
        if (q) { st.ask = { ...q, ts: e.ts }; set('question', e.ts); }
        else { st.ask = null; set('done', e.ts); }
        break;
      }
      case 'StopFailure':
        st.error = { text: e.error || 'Unknown error', details: e.details || null, ts: e.ts };
        set('error', e.ts);
        break;
      case 'SessionEnd':
        set('ended', e.ts);
        break;
    }
  }
  return st;
}

// ---------------------------------------------------------------- transcripts

const tailCache = new Map(); // file -> { size, mtimeMs, entries }

function readTail(file) {
  const c = tailCache.get(file);
  if (c && Date.now() - c.checkedAt < 3000) return c;
  const st = safeStat(file);
  if (!st || !st.isFile()) return null;
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) { c.checkedAt = Date.now(); return c; }
  const start = Math.max(0, st.size - TAIL_BYTES);
  const len = st.size - start;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
  const lines = buf.toString('utf8').split('\n');
  if (start > 0) lines.shift();
  const entries = [];
  for (const line of lines) {
    if (!line || line.length > 400000) continue;
    try { entries.push(JSON.parse(line)); } catch {}
  }
  const out = { size: st.size, mtimeMs: st.mtimeMs, checkedAt: Date.now(), entries, derived: null };
  tailCache.set(file, out);
  return out;
}

function userText(msg) {
  const c = msg && msg.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return null;
  if (c.some((x) => x && x.type === 'tool_result')) return null;
  const t = c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n');
  return t || null;
}

function deriveFromTranscript(tail) {
  if (tail.derived) return tail.derived;
  const st = {
    status: 'idle', since: null, lastTs: 0, prompt: null, autoPrompt: null, activity: null,
    wrap: null, ask: null, perm: null, last: null, error: null, model: null,
    title: null, lastPrompt: null, cwd: null, interruptedAt: null, entry: null,
  };
  const set = (status, ts) => { if (st.status !== status) { st.status = status; st.since = ts; } };

  for (const e of tail.entries) {
    if (e.type === 'custom-title' && e.customTitle) st.title = e.customTitle;
    if (e.type === 'last-prompt' && e.lastPrompt) st.lastPrompt = e.lastPrompt;
    if (e.cwd) st.cwd = e.cwd;
    if (e.entrypoint) st.entry = e.entrypoint;
    if (e.isSidechain) continue;
    const ts = e.timestamp ? Date.parse(e.timestamp) : null;
    // Only messages count as activity: the app also writes bookkeeping lines
    // with a time (queue operations, for one, when it closes every session).
    if (ts && (e.type === 'user' || e.type === 'assistant')) st.lastTs = Math.max(st.lastTs, ts);

    if (e.type === 'user' && e.message) {
      const text = userText(e.message);
      if (text != null) {
        if (e.isMeta || e.isCompactSummary) continue;
        if (/^\[Request interrupted by user/.test(text)) {
          st.interruptedAt = ts;
          st.activity = null;
          set('interrupted', ts);
          continue;
        }
        if (isAutomated(text)) {
          st.autoPrompt = { text: automatedLabel(text), ts };
          st.autoTurn = true;
          continue;
        }
        st.prompt = { text: cleanPrompt(text), ts };
        st.autoPrompt = null;
        st.autoTurn = false;
        st.wrap = st.ask = st.last = st.error = st.activity = st.interruptedAt = null;
        set('working', ts);
      } else {
        for (const c of e.message.content || []) {
          if (c && c.type === 'tool_result' && st.ask && st.ask.tuid === c.tool_use_id) st.ask = null;
        }
        if (st.status === 'question' && !st.ask) set('working', ts);
      }
    } else if (e.type === 'assistant' && e.message) {
      const m = e.message;
      if (m.model && !st.model) st.model = m.model;
      if (st.autoTurn) {
        st.autoTurn = false;
        st.wrap = st.ask = st.last = st.error = st.interruptedAt = null;
        set('working', ts);
      }
      const texts = [];
      for (const c of m.content || []) {
        if (!c) continue;
        if (c.type === 'text' && c.text) texts.push(c.text);
        if (c.type === 'tool_use') {
          if (QUESTION_TOOLS.has(c.name)) {
            st.ask = { ...askFromTool(c.name, c.input), tuid: c.id, ts };
            set('question', ts);
          } else if (c.name === WRAP_TOOL) {
            st.wrap = { ...(c.input || {}), ts };
          } else {
            const i = c.input || {};
            const sum = i.command || i.description || i.file_path || i.path || i.pattern || i.url || i.query || '';
            st.activity = { tool: c.name, sum: clip(String(sum).replace(/\s+/g, ' '), 160), ts };
            if (st.status !== 'question') set('working', ts);
          }
        }
      }
      if (m.stop_reason === 'end_turn') {
        if (texts.length) st.last = { text: texts.join('\n\n'), ts };
        st.activity = null;
        if (st.ask && st.ask.tuid) set('question', ts);
        else {
          const q = questionFromTurn(st.wrap, st.last && st.last.text);
          if (q) { st.ask = { ...q, ts }; set('question', ts); }
          else set('done', ts);
        }
      }
    } else if (e.type === 'system' && e.subtype === 'api_error') {
      st.error = { text: clip(String(e.content || e.error || 'API error'), 300), ts };
    }
  }
  tail.derived = st;
  return st;
}

let transcriptIndex = new Map(); // sid -> { file, mtimeMs }
let transcriptScanAt = 0;

function scanTranscripts() {
  const now = Date.now();
  if (now - transcriptScanAt < 4000) return;
  transcriptScanAt = now;
  const next = new Map();
  const starred = starredCliIds();
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR); } catch {}
  for (const d of dirs) {
    const dp = path.join(PROJECTS_DIR, d);
    let files = [];
    try { files = fs.readdirSync(dp); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const fp = path.join(dp, f);
      const st = safeStat(fp);
      if (!st || !st.isFile() || (now - st.mtimeMs > KEEP_MS && !starred.has(f.slice(0, -6)))) continue;
      next.set(f.slice(0, -6), { file: fp, mtimeMs: st.mtimeMs });
    }
  }
  // A starred app session that ran under several Claude Code ids: only the
  // newest of its old transcripts, not one session per id.
  for (const key of stars.keys()) {
    const desk = desktopByLocal.get(key);
    if (!desk) continue;
    const mine = desk.cliIds.filter((id) => next.has(id)).sort((a, b) => next.get(b).mtimeMs - next.get(a).mtimeMs);
    for (const id of mine.slice(1)) if (now - next.get(id).mtimeMs > KEEP_MS) next.delete(id);
  }
  transcriptIndex = next;
}

// ---------------------------------------------------------------- desktop app

const desktopFiles = new Map(); // file -> { mtimeMs, meta }
let desktopByCli = new Map();
let desktopByLocal = new Map();
let desktopScanAt = 0;

function scanDesktop(fresh = false) {
  const now = Date.now();
  if (!fresh && now - desktopScanAt < 5000) return;
  desktopScanAt = now;
  const seen = new Set();
  let accounts = [];
  try { accounts = fs.readdirSync(DESKTOP_DIR); } catch { return; }
  for (const a of accounts) {
    let orgs = [];
    try { orgs = fs.readdirSync(path.join(DESKTOP_DIR, a)); } catch { continue; }
    for (const o of orgs) {
      const dir = path.join(DESKTOP_DIR, a, o);
      let files = [];
      try { files = fs.readdirSync(dir); } catch { continue; }
      for (const f of files) {
        if (!/^local_.*\.json$/.test(f)) continue;
        const fp = path.join(dir, f);
        seen.add(fp);
        const st = safeStat(fp);
        if (!st || !st.isFile()) continue;
        const cached = desktopFiles.get(fp);
        if (cached && cached.mtimeMs === st.mtimeMs) continue;
        try {
          const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
          desktopFiles.set(fp, {
            mtimeMs: st.mtimeMs,
            meta: {
              localId: d.sessionId,
              cliIds: [d.cliSessionId, d.lastAssistantCliSessionId, ...(d.priorCliSessionIds || [])].filter(Boolean),
              title: d.title || null,
              archived: !!d.isArchived,
              cwd: d.cwd || null,
              originCwd: d.originCwd || null,
              parentLocalId: (d.spawnedFrom && typeof d.spawnedFrom.sessionId === 'string' && d.spawnedFrom.sessionId) || null,
              lastActivityAt: d.lastActivityAt || 0,
              lastUserAt: d.latestUserFrameAt || 0,
              lastFocusedAt: d.lastFocusedAt || 0,
              summary: d.postTurnSummary || null,
              model: d.model || null,
            },
          });
        } catch {}
      }
    }
  }
  for (const fp of desktopFiles.keys()) if (!seen.has(fp)) desktopFiles.delete(fp);
  const byCli = new Map();
  for (const { meta } of desktopFiles.values()) {
    for (const id of meta.cliIds) {
      const prev = byCli.get(id);
      if (!prev || prev.lastActivityAt < meta.lastActivityAt) byCli.set(id, meta);
    }
  }
  desktopByCli = byCli;
  desktopByLocal = new Map([...desktopFiles.values()].map(({ meta }) => [meta.localId, meta]));
  // The session you have open in the app is the one you focused last.
  let latest = null;
  for (const { meta } of desktopFiles.values()) if (!latest || meta.lastFocusedAt > latest.lastFocusedAt) latest = meta;
  focusedLocalId = latest ? latest.localId : null;
  checkFront();
}

// Whether the Claude app is the app in front. Together with the session you
// focused last, that says which answer you are looking at right now.
let focusedLocalId = null;
let claudeInFront = false;
function checkFront() {
  execFile('/usr/bin/lsappinfo', ['front'], (err, asn) => {
    if (err || !/^[\w:-]+$/.test(asn.trim())) return;
    execFile('/usr/bin/lsappinfo', ['info', '-only', 'bundleid', asn.trim()], (err2, out) => {
      if (!err2) claudeInFront = /bundleID="com\.anthropic\.claudefordesktop"/.test(out);
    });
  });
}

// ---------------------------------------------------------------- Codex
//
// OpenAI's Codex, the desktop app and the CLI, keeps its conversations
// ("threads") in ~/.codex: a list in an SQLite database, and one rollout file
// per thread with everything that happened in it. Both are only ever read.
// Codex's hooks add the one thing those files miss, that Codex waits for your
// permission: install-hooks.js adds ours to ~/.codex/hooks.json, and Codex
// runs them once you trust them there (Settings > Hooks).
//
// Another tool fits in the same way: find its conversations, read one into a
// status, and return a session in the shape buildSession returns, with its own
// `tool` and `toolName`.

const CODEX_HOME = process.env.AI_FLOWS_CODEX_HOME || path.join(HOME, '.codex');
const CODEX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_ROLLOUT_DIRS = ['sessions', 'archived_sessions'].map((d) => path.join(CODEX_HOME, d) + path.sep);
const codexEvents = new Map(); // thread id -> [hook events]
let codexThreads = new Map(); // thread id -> { id, rollout, cwd, title, name, source, originator, archived, updatedAt }
let codexScanAt = 0;
let codexBusy = false;

function ingestCodex(e) {
  const fromFile = typeof e.tp === 'string' && e.tp.match(/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i);
  const id = CODEX_ID.test(e.sid || '') ? e.sid : fromFile ? fromFile[1] : null;
  if (!id) return;
  noteTerminal('codex-' + id, e);
  let list = codexEvents.get(id);
  if (!list) codexEvents.set(id, (list = []));
  let i = list.length;
  while (i > 0 && list[i - 1].ts > e.ts) i--;
  list.splice(i, 0, e);
  if (list.length > 200) list.splice(0, list.length - 200);
}

const inCodex = (p) => typeof p === 'string' && p.endsWith('.jsonl') &&
  CODEX_ROLLOUT_DIRS.some((d) => path.resolve(p).startsWith(d));

// The newest state database (its number goes up with Codex versions).
function codexDatabase() {
  let names = [];
  try { names = fs.readdirSync(CODEX_HOME); } catch { return null; }
  const dbs = names.map((n) => n.match(/^state_(\d+)\.sqlite$/)).filter(Boolean).sort((a, b) => b[1] - a[1]);
  return dbs.length ? path.join(CODEX_HOME, dbs[0][0]) : null;
}

// Subagents (source is a JSON object) belong to the thread that started them.
// Starred threads (ids checked against CODEX_ID) come along whatever their age.
const codexIn = (ids) => ids.map((id) => `'${id}'`).join(', ') || "''";
const CODEX_QUERIES = [
  (since, ids) => `select id, rollout_path as rollout, cwd, title, name, source, originator, archived,
    coalesce(updated_at_ms, updated_at * 1000) as updatedAt from threads
    where (coalesce(updated_at_ms, updated_at * 1000) > ${since} or id in (${codexIn(ids)})) and source not like '{%'
    order by updatedAt desc limit ${100 + ids.length}`,
  // Databases from older Codex versions lack some of those columns.
  (since, ids) => `select id, rollout_path as rollout, cwd, title, source, archived, updated_at * 1000 as updatedAt
    from threads where (updated_at * 1000 > ${since} or id in (${codexIn(ids)})) and source not like '{%'
    order by updated_at desc limit ${100 + ids.length}`,
];

// The database uses a write-ahead log. While Codex runs, a read-only reader
// shares its lock file (-shm); once Codex has quit that file is gone and a
// read-only open fails ("unable to open database file"). Without a -wal file
// nothing is being written, so the file can be read as immutable: no lock file.
function codexTarget(db) {
  if (fs.existsSync(db + '-wal')) return db;
  return 'file:' + db.split('/').map(encodeURIComponent).join('/') + '?immutable=1';
}

function scanCodex() {
  const now = Date.now();
  if (codexBusy || now - codexScanAt < 4000) return;
  codexScanAt = now;
  const db = codexDatabase();
  if (!db) { codexThreads = scanCodexFiles(now); return; }
  codexBusy = true;
  const since = Math.floor(now - KEEP_MS);
  const starred = starredCodexIds();
  const finish = (rows) => {
    codexBusy = false;
    codexThreads = rows
      ? new Map(rows.filter((r) => r && CODEX_ID.test(r.id)).map((r) => [r.id, r]))
      : scanCodexFiles(Date.now());
  };
  const attempt = (i) => {
    if (i >= CODEX_QUERIES.length) return finish(null);
    execFile('/usr/bin/sqlite3', ['-readonly', '-json', codexTarget(db), CODEX_QUERIES[i](since, starred)],
      { timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
        if (err) { if (i === CODEX_QUERIES.length - 1) logOnce('codex database', err); return attempt(i + 1); }
        try { finish(out.trim() ? JSON.parse(out) : []); } catch (e) { logOnce('codex database', e); attempt(i + 1); }
      });
  };
  attempt(0);
}

// Without the database (no sqlite3, or a layout we do not know): the rollout
// files changed lately, named rollout-<date>-<thread id>.jsonl.
function scanCodexFiles(now) {
  const out = new Map();
  const starred = new Set(starredCodexIds());
  const walk = (dir, depth) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      const fp = path.join(dir, n);
      if (depth < 3 && /^\d+$/.test(n)) { walk(fp, depth + 1); continue; }
      const m = n.match(/^rollout-.*-([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i);
      if (!m || !CODEX_ID.test(m[1])) continue;
      const st = safeStat(fp);
      if (!st || !st.isFile() || (now - st.mtimeMs > KEEP_MS && !starred.has(m[1]))) continue;
      const meta = codexMeta(fp, st.mtimeMs);
      // Subagents (source is an object) belong to the thread that started them.
      if (!meta || (meta.source && typeof meta.source === 'object') || /^\s*\{/.test(meta.source || '')) continue;
      out.set(m[1], {
        id: m[1], rollout: fp, cwd: typeof meta.cwd === 'string' ? meta.cwd : null, title: null, archived: 0,
        source: typeof meta.source === 'string' ? meta.source : null,
        originator: typeof meta.originator === 'string' ? meta.originator : null, updatedAt: st.mtimeMs,
      });
    }
  };
  walk(path.join(CODEX_HOME, 'sessions'), 0);
  return out;
}

// The first line of a rollout says where and how the thread started.
const codexMetaCache = new Map(); // file -> { mtimeMs, meta }
function codexMeta(file, mtimeMs) {
  const c = codexMetaCache.get(file);
  if (c) return c.meta;
  let meta = {};
  try {
    const buf = Buffer.alloc(128 * 1024);
    const fd = fs.openSync(file, 'r');
    let n = 0;
    try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    const text = buf.toString('utf8', 0, n);
    const end = text.indexOf('\n');
    const first = JSON.parse(end >= 0 ? text.slice(0, end) : text);
    if (first && first.type === 'session_meta' && first.payload && typeof first.payload === 'object') meta = first.payload;
  } catch {}
  codexMetaCache.set(file, { mtimeMs, meta });
  if (codexMetaCache.size > 500) codexMetaCache.delete(codexMetaCache.keys().next().value);
  return meta;
}

function codexText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n');
}

// The app puts attached files above your words, which follow "## My request:".
function codexPrompt(text) {
  const t = String(text || '').slice(0, MAX_TEXT * 4);
  const m = t.match(/^##\s*My request(?: for Codex)?:[ \t]*$/m);
  return cleanPrompt(m ? t.slice(m.index + m[0].length) : t);
}

function codexCommand(cmd) {
  if (Array.isArray(cmd)) cmd = cmd.length >= 3 && /^-l?c$/.test(cmd[1]) ? cmd[2] : cmd.join(' ');
  return clip(String(cmd || '').slice(0, 1000).replace(/\s+/g, ' ').trim(), 160);
}

function parseArgs(a) {
  if (typeof a !== 'string') return a;
  try { return JSON.parse(a); } catch { return a; }
}

// What a finished step did, from an item_completed event.
function codexActivity(it) {
  switch (it.type) {
    case 'CommandExecution': return { tool: 'Bash', sum: codexCommand(it.command) };
    case 'FileChange': {
      const files = it.changes && typeof it.changes === 'object' ? Object.keys(it.changes) : [];
      return { tool: 'Edit', sum: files.length > 1 ? `${files[0]} (+${files.length - 1})` : files[0] || '' };
    }
    case 'McpToolCall': {
      const a = parseArgs(it.arguments) || {};
      const sum = typeof a === 'object' ? a.title || a.description || a.query || a.url || a.path || '' : '';
      return { tool: `mcp__${it.server || 'mcp'}__${it.tool || 'tool'}`, sum: clip(String(sum), 160) };
    }
    case 'Extension':
    case 'WebSearch':
      return { tool: it.kind === 'web.search' || it.type === 'WebSearch' ? 'WebSearch' : String(it.kind || 'Extension'), sum: clip(String(it.query || ''), 160) };
    case 'ImageView': return { tool: 'Read', sum: String(it.path || '').replace(/^file:\/\//, '') };
    default: return null;
  }
}

// What a step that just started does, from its tool call.
function codexCallSummary(args) {
  const a = parseArgs(args);
  if (a && typeof a === 'object') {
    const v = a.title || a.description || (a.cmd && codexCommand(a.cmd)) || (a.command && codexCommand(a.command)) || a.path || a.query || a.url || '';
    return clip(String(v).replace(/\s+/g, ' '), 160);
  }
  const text = String(a || '').slice(0, 2000);
  const cmd = text.match(/cmd:\s*"((?:[^"\\]|\\.){1,400})/);
  return clip((cmd ? cmd[1].replace(/\\"/g, '"') : text.split('\n')[0]).replace(/\s+/g, ' ').trim(), 160);
}

function deriveFromCodex(tail) {
  if (tail.derived) return tail.derived;
  const st = {
    status: 'idle', since: null, lastTs: 0, prompt: null, activity: null, ask: null, last: null,
    error: null, model: null, cwd: null, turnStart: null, progressTs: 0,
  };
  const set = (status, ts) => { if (st.status !== status) { st.status = status; st.since = ts; } };
  let lastMsg = null;
  for (const e of tail.entries) {
    const p = e && e.payload;
    if (!p || typeof p !== 'object') continue;
    const ts = (e.timestamp && Date.parse(e.timestamp)) || 0;
    if (ts) st.lastTs = Math.max(st.lastTs, ts);
    if (e.type === 'session_meta' || e.type === 'turn_context') {
      if (typeof p.cwd === 'string') st.cwd = p.cwd;
      if (typeof p.model === 'string') st.model = p.model;
    } else if (e.type === 'event_msg') {
      switch (p.type) {
        case 'task_started':
          st.turnStart = ts;
          st.progressTs = ts;
          st.ask = st.error = st.activity = null;
          lastMsg = null;
          set('working', ts);
          break;
        case 'user_message': // older Codex versions
          if (typeof p.message === 'string' && p.message.trim()) st.prompt = { text: codexPrompt(p.message), ts };
          break;
        case 'agent_message':
          if (typeof p.message === 'string') lastMsg = p.message;
          break;
        case 'item_completed': {
          const it = p.item || {};
          st.progressTs = ts;
          if (it.type === 'UserMessage') {
            const text = codexPrompt(codexText(it.content));
            if (text) st.prompt = { text, ts };
          } else if (it.type === 'AgentMessage') {
            const text = codexText(it.content);
            if (text) lastMsg = text;
          } else {
            const a = codexActivity(it);
            if (a) st.activity = { ...a, ts };
          }
          break;
        }
        case 'task_complete': {
          st.progressTs = ts;
          const text = typeof p.last_agent_message === 'string' && p.last_agent_message ? p.last_agent_message : lastMsg;
          if (text) st.last = { text, ts };
          st.activity = null;
          if (st.ask && st.ask.tuid) { set('question', ts); break; }
          const q = questionFromTurn(null, text);
          if (q) { st.ask = { ...q, ts }; set('question', ts); } else { st.ask = null; set('done', ts); }
          break;
        }
        case 'turn_aborted':
          st.progressTs = ts;
          st.activity = null;
          st.ask = null;
          set('interrupted', ts);
          break;
        case 'error':
          st.error = { text: clip(String(p.message || 'Unknown error'), 300), ts };
          set('error', ts);
          break;
      }
    } else if (e.type === 'response_item') {
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        st.progressTs = ts;
        if (p.name === 'request_user_input') {
          const a = parseArgs(p.arguments ?? p.input);
          st.ask = { ...askFromTool('AskUserQuestion', a && typeof a === 'object' ? a : {}), tuid: p.call_id, ts };
          set('question', ts);
        } else if (p.name !== 'wait') {
          st.activity = { tool: String(p.name || 'tool'), sum: codexCallSummary(p.arguments ?? p.input), ts };
          if (st.status !== 'question') set('working', ts);
        }
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        st.progressTs = ts;
        if (st.ask && st.ask.tuid && st.ask.tuid === p.call_id) {
          st.ask = null;
          if (st.status === 'question') set('working', ts);
        }
      }
    }
  }
  if (!st.last && lastMsg && st.status !== 'working') st.last = { text: lastMsg, ts: st.lastTs };
  tail.derived = st;
  return st;
}

// A permission prompt from Codex's hooks is open until something shows it was
// answered: a later hook, or the thread moving on in its rollout file.
const CODEX_ANSWERED = new Set(['PostToolUse', 'Stop', 'Interrupt', 'UserPromptSubmit', 'SessionStart', 'SessionEnd']);
function codexPermission(id, progressTs) {
  let perm = null;
  for (const e of codexEvents.get(id) || []) {
    if (e.ev === 'PermissionRequest') perm = { tool: e.tool || null, sum: e.sum || '', ts: e.ts };
    else if (perm && e.ts >= perm.ts && CODEX_ANSWERED.has(e.ev)) perm = null;
  }
  if (perm && (progressTs > perm.ts || Date.now() - perm.ts > KEEP_MS)) perm = null;
  return perm;
}

// ---------------------------------------------------------------- terminal tabs

// Which terminals still run Claude or Codex, read every few seconds while a
// terminal session is around. A click on a terminal session brings its tab
// forward only while it runs there, and only for the last session that tab
// named (after /clear or a new `claude` the tab is another session's).
let ttyTools = new Map(); // tty -> Set of 'claude' / 'codex'
function toolOfProcess(args) {
  const [a, b = ''] = args.split(/\s+/);
  const base = (x) => x.split('/').pop();
  let name = base(a);
  if (/^(node|bun|deno)$/.test(name)) {
    if (/@anthropic-ai\/claude-code\//.test(b)) return 'claude';
    if (/@openai\/codex\//.test(b)) return 'codex';
    name = base(b);
  }
  return name === 'claude' || name === 'codex' ? name : null;
}
function readTtys() {
  if (![...terminals.values()].some((t) => Date.now() - t.ts < KEEP_MS)) { ttyTools = new Map(); return; }
  execFile('/bin/ps', ['-U', String(process.getuid()), '-o', 'tty=,args='], { maxBuffer: 8 << 20 }, (err, out) => {
    if (err) return;
    const map = new Map();
    for (const line of String(out).split('\n')) {
      const m = line.match(/^\s*(ttys[0-9]+)\s+(\S.*)$/);
      const tool = m && toolOfProcess(m[2]);
      if (!tool) continue;
      if (!map.has(m[1])) map.set(m[1], new Set());
      map.get(m[1]).add(tool);
    }
    ttyTools = map;
  });
}
setInterval(readTtys, 4000);

// An app's name as Finder shows it ("PhpStorm", "Terminal"), looked up once
// per bundle id.
const appNames = new Map(); // bundle id -> name, or null while looking
function appName(id) {
  if (appNames.has(id)) return appNames.get(id);
  appNames.set(id, null);
  execFile('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == '${id}'`], { timeout: 5000 }, (err, out) => {
    const app = String(out || '').split('\n').find((p) => p.endsWith('.app'));
    appNames.set(id, app ? path.basename(app, '.app') : id === 'com.apple.Terminal' ? 'Terminal' : id.split('.').pop());
  });
  return null;
}

// ai-flows://focus?app=…&tty=…&cwd=… for a session that still runs in its
// tab: the AI Flows helper brings that Terminal tab or IDE project window
// forward (notifier/main.swift).
function terminalOpen(key, tool, cwd) {
  const t = terminals.get(key);
  if (!t || !notifierAvailable()) return null;
  const tools = ttyTools.get(t.tty);
  if (!tools || !tools.has(tool)) return null;
  for (const [k, o] of terminals) if (k !== key && o.tty === t.tty && o.ts > t.ts) return null;
  const cwdPart = typeof cwd === 'string' && cwd.startsWith('/') ? `&cwd=${encodeURIComponent(cwd)}` : '';
  return { url: `ai-flows://focus?app=${encodeURIComponent(t.host)}&tty=${t.tty}${cwdPart}`, name: appName(t.host) || 'Terminal' };
}

function terminalOpenFor(sid) {
  if (sid.startsWith('codex-')) {
    const t = codexThreads.get(sid.slice(6));
    return t ? terminalOpen(sid, 'codex', t.cwd) : null;
  }
  const s = eventSessions.get(sid);
  return s ? terminalOpen(sid, 'claude', s.cwd) : null;
}

function buildCodexSession(t) {
  const sid = 'codex-' + t.id;
  const tail = inCodex(t.rollout) ? readTail(t.rollout) : null;
  const st = tail ? deriveFromCodex(tail) : null;
  // Older rollouts are compressed (.zst): the database still knows the thread.
  const lastTs = Math.max((st && st.lastTs) || 0, 0) || Number(t.updatedAt) || 0;
  let status = st ? st.status : 'done';
  if (status === 'idle') status = 'done';
  let since = (st && st.since) || lastTs;
  if (status === 'working' && st.turnStart) since = st.turnStart;
  if (status === 'working' && Date.now() - lastTs > STALE_MS) status = 'stale';

  let question = null;
  const perm = codexPermission(t.id, (st && st.progressTs) || 0);
  if (perm) {
    status = 'permission';
    question = {
      kind: 'permission', text: perm.tool ? `May Codex use ${perm.tool}?` : 'Codex asks for permission',
      tool: perm.tool, detail: perm.tool ? perm.sum : null, options: [], context: null, ts: perm.ts,
    };
  } else if (status === 'question' && st.ask) {
    question = {
      kind: st.ask.kind, text: st.ask.text, options: st.ask.options || [], parts: st.ask.parts || null,
      context: st.ask.context || null, ts: st.ask.ts || since,
    };
  }

  // As for Claude: blue from a finished turn until you open it from AI Flows,
  // mark it read or send it something new (Codex records no "seen" moment).
  const mark = marks.get(sid) || {};
  const finishedAt = st && (status === 'done' || status === 'error') ? ((st.last && st.last.ts) || since || 0) : 0;
  const seen = Math.max(mark.read || 0, (st && st.prompt && st.prompt.ts) || 0);
  let unread = ((!!finishedAt && finishedAt > seen) || !!(mark.unread && mark.unread > seen))
    && !['working', 'permission', 'question'].includes(status);
  if (question && mark.read && mark.read >= (question.ts || since || 0)) {
    question = null;
    status = 'done';
    unread = false;
  }
  const freshAt = Math.max((st && st.prompt && st.prompt.ts) || 0, (question && question.ts) || 0);
  const closed = !!mark.closed && freshAt <= mark.closed;

  const cwd = (typeof t.cwd === 'string' && t.cwd) || (st && st.cwd) || null;
  const project = projectFromCwd(cwd);
  const folder = folderOf(null, cwd);
  const promptText = st && st.prompt && st.prompt.text;
  const named = (typeof t.name === 'string' && t.name.trim()) || codexPrompt(t.title || '').split('\n')[0];
  const title = named || (promptText ? clip(promptText.split('\n')[0], 70) : null) || project.name;
  const cli = t.source === 'cli' || t.source === 'exec' || /tui|cli|exec/i.test(t.originator || '');
  // `codex exec` or the Codex SDK: started by another app or a script.
  const scripted = t.source === 'exec' || /^codex_(exec|sdk)/i.test(t.originator || '');
  const term = cli && !scripted ? terminalOpen(sid, 'codex', cwd) : null;

  return {
    id: sid,
    tool: 'codex',
    toolName: 'Codex',
    localId: null,
    openUrl: term ? term.url : cli ? null : `codex://threads/${t.id}`,
    openIn: term ? term.name : null,
    resumeCmd: cli && !/[\p{Cc}\p{Cf}]/u.test(cwd || '') ? `cd ${shellQuote(cwd || HOME)} && codex resume ${shellQuote(t.id)}` : null,
    title: clip(String(title), 200),
    project: folder.own ? folder.name : project.name,
    projectDetail: project.detail,
    folder,
    cwd,
    closed,
    app: scripted ? 'Script' : cli ? 'Codex CLI' : 'Codex app',
    scripted,
    archived: !!Number(t.archived),
    unread,
    status,
    since,
    lastTs,
    prompt: st && st.prompt ? { text: clip(st.prompt.text, 600), ts: st.prompt.ts } : null,
    autoPrompt: null,
    activity: (st && st.activity) || null,
    background: false,
    last: st && st.last ? { text: clip(st.last.text, 1500), ts: st.last.ts } : null,
    recap: null,
    question: clipQuestion(question),
    error: (st && st.error) || null,
    model: (st && st.model) || null,
    subagents: [],
    source: tail ? 'rollout' : 'database',
  };
}

// When you last saw each session's answer: the app records when you focused a
// session; this adds "it finished while you were looking at it". Open in the
// app in front only counts once it has been in view for a moment after it
// finished: passing it on the way to another session is not looking at it.
const seenAt = new Map(); // sid -> ms
const viewStart = new Map(); // sid -> ms since it is open in the app in front
const SEEN_DWELL = 8 * 1000;

// Your own marks from the dashboard's right-click menu: { sid: { unread, open,
// read, closed } } (times in ms). "Unread" lasts until you open the session
// again in Claude, send it something or mark it read ("open": it was open in
// the app when you marked it, see openedSince); "read" hides an unseen answer
// that finished before it; "closed" hides the session until you send it a new
// message or it asks something new. Kept in an owner-only file so they survive
// a restart.
const MARKS_FILE = path.join(EVENTS_DIR, 'marks.json');
let marks = new Map();
try {
  const raw = JSON.parse(fs.readFileSync(MARKS_FILE, 'utf8'));
  if (raw && typeof raw === 'object') marks = new Map(Object.entries(raw));
} catch {}

function saveMarks() {
  const now = Date.now();
  for (const [sid, m] of marks) {
    if (now - Math.max(m.unread || 0, m.read || 0, m.closed || 0) > KEEP_MS) marks.delete(sid);
  }
  fs.mkdirSync(EVENTS_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${MARKS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(marks)) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, MARKS_FILE);
}

// The app notes a focus moment for a session when you click it, but also each
// time you come back to the app with that session still on screen, and for all
// of a split view at once. Moments this close together are one and the same.
const FOCUS_SAME = 1000;

// Open in the app right now: focused last, or along with the one that was.
function openInApp(desk) {
  const last = desktopByLocal.get(focusedLocalId);
  return !!desk && !!last && desk.lastFocusedAt > 0 && last.lastFocusedAt - desk.lastFocusedAt < FOCUS_SAME;
}

// Whether you opened a session again in the app after you marked it unread. If
// it was open when you marked it, coming back to the app does not count: only
// opening it again after another session does.
function openedSince(desk, mark) {
  if (!desk || desk.lastFocusedAt <= mark.unread) return false;
  if (!mark.open) return true;
  for (const other of desktopByLocal.values()) {
    if (other !== desk && other.lastFocusedAt > mark.unread && desk.lastFocusedAt - other.lastFocusedAt >= FOCUS_SAME) return true;
  }
  return false;
}

// Starred from the dashboard: such a session stays in it whatever the period,
// also after the day everything else is kept, until you take the star off.
// Keyed by the Claude app's session id where there is one (the Claude Code id
// under it changes when the app resumes it), else by the session's own id.
// { key: starred at (ms) }, in an owner-only file.
const STARS_FILE = path.join(EVENTS_DIR, 'stars.json');
const STAR_KEY = /^[A-Za-z0-9_-]{1,100}$/;
const STARS_MAX = 500;
let stars = new Map();
try {
  const raw = JSON.parse(fs.readFileSync(STARS_FILE, 'utf8'));
  if (raw && typeof raw === 'object') {
    stars = new Map(Object.entries(raw).filter(([k, v]) => STAR_KEY.test(k) && Number.isFinite(v)).slice(0, STARS_MAX));
  }
} catch {}

function saveStars() {
  fs.mkdirSync(EVENTS_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${STARS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(stars)) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, STARS_FILE);
}

const starKeyOf = (sid) => {
  const desk = desktopByCli.get(sid);
  return desk && STAR_KEY.test(desk.localId || '') ? desk.localId : sid;
};
const isStarred = (s) => stars.has(s.id) || (!!s.localId && stars.has(s.localId));

// Where a starred session is still read from once it is older than KEEP_MS:
// the transcripts of its Claude Code ids, and its Codex thread.
function starredCliIds() {
  const out = new Set();
  for (const key of stars.keys()) {
    if (key.startsWith('codex-')) continue;
    const desk = desktopByLocal.get(key);
    if (desk) for (const id of desk.cliIds) out.add(id);
    else out.add(key);
  }
  return out;
}
function starredCodexIds() {
  return [...stars.keys()].filter((k) => k.startsWith('codex-') && CODEX_ID.test(k.slice(6))).map((k) => k.slice(6));
}

// ---------------------------------------------------------------- usage limits

// The 5-hour and weekly limits of your Claude and Codex subscriptions, for the
// bars at the bottom of the page. Per tool while its "limits" setting is on
// (the default), and only fetched while a dashboard is open.
//
// Claude: the endpoint behind Claude Code's /usage, with the login Claude Code
// keeps in the macOS keychain. It is undocumented, so it may change or stop
// working. The token is read fresh each time, sent only to api.anthropic.com,
// and never stored or logged. It is never refreshed here either: that hands
// out a new refresh token and voids the old one, which could sign Claude Code
// out. When it has expired, Claude Code renews it instead (see renewal below):
// the Claude app keeps a login of its own and leaves this one to expire.
//
// Codex: every Codex turn writes its limits into the thread's rollout
// (token_count events), so the newest rollout has the latest numbers.

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_KEYCHAIN = 'Claude Code-credentials';
const CLAUDE_USAGE_EVERY = 3 * MINUTE;
const LIMITS_STALE = 30 * MINUTE;
const CODEX_LIMITS_EVERY = 10 * 1000;
// For tests only: a JSON file with an endpoint response, read in place of the
// keychain and the network ({"error": "expired"} stands for an expired login).
const CLAUDE_USAGE_FILE = process.env.AI_FLOWS_CLAUDE_USAGE || null;
// Renewing an expired login: at most this often.
const CLAUDE_RENEW_EVERY = 15 * MINUTE;
// The usage request gives up after this long, and a whole round (keychain,
// request, a renewal) after CLAUDE_ROUND_MAX: a round that has not finished
// by then is let go, so one request that never ends cannot stop the bar for
// good. What it brings in after that is dropped.
const CLAUDE_FETCH_MAX = 15 * 1000;
const CLAUDE_ROUND_MAX = 3 * MINUTE;
// Where Claude Code's own command can be (the first one there is used). The
// environment variable is for tests.
const CLAUDE_BINS = [
  process.env.AI_FLOWS_CLAUDE_BIN,
  path.join(HOME, '.local', 'bin', 'claude'),
  path.join(HOME, '.claude', 'local', 'claude'),
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
].filter(Boolean);

const limitsCache = {
  // renew: 'busy' while Claude Code renews the login, 'failed' when the login
  // is still expired after that (the sign-in itself has ended), 'nocli' when
  // Claude Code is not found.
  // backoff: how long to wait after the next "asked too often" (429).
  // round: which round is the current one; busyAt: when it started.
  claude: { windows: null, at: 0, error: null, next: 0, busy: false, busyAt: 0, round: 0, renew: null, renewAt: 0, backoff: 0 },
  codex: { windows: null, at: 0, next: 0, file: null, size: -1 },
};

// The last Claude numbers, kept on disk: after a restart of the server the bar
// shows them at once, and the server does not ask again before they are due.
// The usage endpoint answers only so many questions; until it does again, the
// bar keeps the last numbers (their age is in the tooltip).
const LIMITS_FILE = path.join(EVENTS_DIR, 'limits.json');
try {
  const saved = JSON.parse(fs.readFileSync(LIMITS_FILE, 'utf8'));
  const cl = saved && saved.claude;
  const at = cl && Number(cl.at);
  const windows = cl && Array.isArray(cl.windows) ? cl.windows.map((w) => w && limitWindow(String(w.key), w.pct, w.resetsAt)).filter(Boolean) : [];
  if (windows.length && at > 0 && at <= Date.now()) {
    limitsCache.claude.windows = windows;
    limitsCache.claude.at = at;
    limitsCache.claude.next = at + CLAUDE_USAGE_EVERY;
  }
} catch {}

function saveLimits() {
  const c = limitsCache.claude;
  try {
    fs.mkdirSync(EVENTS_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${LIMITS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ claude: { windows: c.windows, at: c.at } }) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, LIMITS_FILE);
  } catch (err) {
    logOnce('limits file', err);
  }
}

function limitWindow(key, pct, resetsAt) {
  const p = Number(pct);
  if (!Number.isFinite(p)) return null;
  const r = typeof resetsAt === 'number' ? resetsAt : Date.parse(resetsAt);
  return { key, pct: Math.max(0, Math.min(100, p)), resetsAt: Number.isFinite(r) ? r : null };
}

function claudeWindows(body) {
  if (!body || typeof body !== 'object') return null;
  const list = Array.isArray(body.limits) ? body.limits : [];
  const listed = (kind) => { const l = list.find((x) => x && x.kind === kind); return l ? [l.percent, l.resets_at] : null; };
  const pick = (o) => (o && typeof o === 'object' ? [o.utilization, o.resets_at] : null);
  const five = pick(body.five_hour) || listed('session');
  const week = pick(body.seven_day) || listed('weekly_all');
  const out = [five && limitWindow('5h', ...five), week && limitWindow('week', ...week)].filter(Boolean);
  return out.length ? out : null;
}

function claudeToken(done) {
  execFile('/usr/bin/security', ['find-generic-password', '-s', CLAUDE_KEYCHAIN, '-w'],
    { timeout: 10000, maxBuffer: 256 * 1024 }, (err, out) => {
      // No item: no Claude Code login on this Mac.
      if (err) return done(null, 'login');
      try {
        const o = JSON.parse(out).claudeAiOauth || {};
        // Signed out, or the sign-in has ended: Claude Code keeps the item,
        // without a token. Only "claude auth login" brings it back.
        if (o.loginEnded || typeof o.accessToken !== 'string' || !o.accessToken) return done(null, 'signin');
        if (Number(o.expiresAt) && Number(o.expiresAt) < Date.now()) return done(null, 'expired');
        done(o.accessToken, null);
      } catch { done(null, 'login'); }
    });
}

// An expired login is renewed by Claude Code itself: its /usage command
// renews it on the way, without a question to the model. Hooks and the
// session log are off for that run, so no session shows up for it, and its
// output (which names the account) is not read.
function claudeBin() {
  for (const p of CLAUDE_BINS) {
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

function renewClaudeLogin(done) {
  const c = limitsCache.claude;
  c.renewAt = Date.now();
  const bin = claudeBin();
  if (!bin) { c.renew = 'nocli'; return done(); }
  c.renew = 'busy';
  setImmediate(pushStreams);
  let timer = null;
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    c.renew = null;
    done();
  };
  // Done when it exits. Its output is not read, so it goes nowhere: a helper
  // it leaves running then cannot keep this waiting either. Nothing comes in
  // on stdin.
  let child;
  try {
    child = spawn(bin, ['-p', '/usage', '--no-session-persistence', '--settings', JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false })], {
      cwd: EVENTS_DIR,
      stdio: 'ignore',
      env: { HOME, USER: process.env.USER || '', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'dumb', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    });
  } catch {
    return end();
  }
  child.on('error', end);
  child.on('exit', end);
  timer = setTimeout(() => { try { child.kill(); } catch {} end(); }, 60000);
}

function refreshClaudeLimits() {
  const c = limitsCache.claude;
  const now = Date.now();
  if (c.busy && now - c.busyAt > CLAUDE_ROUND_MAX) {
    c.busy = false;
    if (c.renew === 'busy' || c.renew === 'checking') c.renew = null;
  }
  if (c.busy || now < c.next) return;
  c.busy = true;
  c.busyAt = now;
  const round = ++c.round;
  const gone = () => c.round !== round;
  const finish = (windows, error, wait) => {
    if (gone()) return;
    c.busy = false;
    c.next = Date.now() + wait;
    if (windows) { c.windows = windows; c.at = Date.now(); c.renew = null; c.backoff = 0; saveLimits(); }
    c.error = error;
    setImmediate(pushStreams);
  };
  // Expired: have Claude Code renew it and look again, at most every 15
  // minutes. Still expired right after that means the sign-in itself has
  // ended, which only "claude auth login" fixes.
  const expired = () => {
    if (gone()) return;
    c.error = 'expired';
    if (c.renew !== 'busy' && Date.now() - c.renewAt >= CLAUDE_RENEW_EVERY) {
      return renewClaudeLogin(() => {
        if (gone()) return;
        c.busy = false;
        c.next = 0;
        if (c.renew !== 'nocli') c.renew = 'checking';
        refreshClaudeLimits();
      });
    }
    if (c.renew === 'checking') c.renew = 'failed';
    finish(null, 'expired', MINUTE);
  };
  // Asked too often (429): keep the numbers we have and wait longer each
  // time, 6 minutes, then 12, up to an hour (or as long as it says). Without
  // numbers yet the bar says so instead of leaving out the tool.
  const tooOften = (afterSeconds) => {
    if (gone()) return;
    c.backoff = Math.min(HOUR, c.backoff ? c.backoff * 2 : 2 * CLAUDE_USAGE_EVERY);
    const after = Number.isFinite(afterSeconds) ? Math.min(afterSeconds * 1000, HOUR) : 0;
    finish(null, c.windows ? null : 'busy', Math.max(c.backoff, after));
  };
  if (CLAUDE_USAGE_FILE) {
    let body = null;
    try { body = JSON.parse(fs.readFileSync(CLAUDE_USAGE_FILE, 'utf8')); } catch {}
    if (body && body.error === 'expired') return expired();
    if (body && body.error === 'ratelimited') return tooOften(0);
    if (body && body.error === 'signin') return finish(null, 'signin', 2000);
    return finish(claudeWindows(body), body ? null : 'offline', 2000);
  }
  claudeToken(async (token, problem) => {
    if (problem === 'expired') return expired();
    // A missing login is cheap to check again: no network.
    if (!token) return finish(null, problem, MINUTE);
    // Our own clock: whatever happens to the request, the answer is in
    // within CLAUDE_FETCH_MAX, or the request is given up.
    const ac = new AbortController();
    let timer = null;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => { ac.abort(); reject(new Error('timeout')); }, CLAUDE_FETCH_MAX);
    });
    try {
      const r = await Promise.race([fetch(CLAUDE_USAGE_URL, {
        headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json', 'User-Agent': 'ai-flows' },
        signal: ac.signal,
      }), late]);
      if (r.status === 401 || r.status === 403) return expired();
      if (r.status === 429) return tooOften(Number(r.headers.get('retry-after')));
      if (!r.ok) return finish(null, 'offline', CLAUDE_USAGE_EVERY);
      const windows = claudeWindows(await Promise.race([r.json(), late]));
      finish(windows, windows ? null : 'unknown', CLAUDE_USAGE_EVERY);
    } catch {
      finish(null, 'offline', MINUTE);
    } finally {
      clearTimeout(timer);
    }
  });
}

// The rollout Codex wrote to last: the newest thread we know, or else the
// newest file in the newest day folder (sessions/YYYY/MM/DD).
function newestCodexRollout() {
  let best = null;
  for (const t of codexThreads.values()) {
    if (inCodex(t.rollout) && (!best || t.updatedAt > best.updatedAt)) best = t;
  }
  if (best) return best.rollout;
  const desc = (dir) => { try { return fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort((a, b) => b - a); } catch { return []; } };
  const root = path.join(CODEX_HOME, 'sessions');
  for (const y of desc(root)) for (const m of desc(path.join(root, y))) for (const d of desc(path.join(root, y, m))) {
    const dir = path.join(root, y, m, d);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => /^rollout-.*\.jsonl$/.test(n)); } catch {}
    const files = names.map((n) => ({ fp: path.join(dir, n), st: safeStat(path.join(dir, n)) }))
      .filter((f) => f.st && f.st.isFile()).sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    if (files.length) return files[0].fp;
  }
  return null;
}

function codexLimitsFrom(file, size) {
  const want = Math.min(size, 2 * 1024 * 1024);
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, want, size - want); } finally { fs.closeSync(fd); }
  const lines = buf.toString('utf8').split('\n');
  let fallback = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    const rl = e && e.payload && e.payload.rate_limits;
    if (!rl || typeof rl !== 'object') continue;
    const hit = { rl, ts: Date.parse(e.timestamp) || 0 };
    // Codex can list more than one limit; "codex" is the plan's own.
    if (!rl.limit_id || rl.limit_id === 'codex') return hit;
    if (!fallback) fallback = hit;
  }
  return fallback;
}

function codexWindow(w, ts) {
  if (!w || typeof w !== 'object') return null;
  const min = Number(w.window_minutes);
  const key = min === 300 ? '5h' : min === 10080 ? 'week' : Number.isFinite(min) && min > 0 ? `${min}m` : null;
  if (!key) return null;
  const resets = Number(w.resets_at) ? Number(w.resets_at) * 1000
    : Number.isFinite(Number(w.resets_in_seconds)) && ts ? ts + Number(w.resets_in_seconds) * 1000 : null;
  return limitWindow(key, w.used_percent, resets);
}

function refreshCodexLimits() {
  const c = limitsCache.codex;
  const now = Date.now();
  if (now < c.next) return;
  c.next = now + CODEX_LIMITS_EVERY;
  const file = newestCodexRollout();
  const st = file && safeStat(file);
  if (!st) return;
  if (file === c.file && st.size === c.size) return;
  c.file = file;
  c.size = st.size;
  const hit = codexLimitsFrom(file, st.size);
  if (!hit) return;
  const windows = [codexWindow(hit.rl.primary, hit.ts), codexWindow(hit.rl.secondary, hit.ts)].filter(Boolean);
  if (windows.length) { c.windows = windows; c.at = hit.ts || st.mtimeMs; }
}

// A window whose reset time has passed starts again at 0%.
const current = (windows, now) => windows.map((w) => (w.resetsAt && w.resetsAt <= now ? { ...w, pct: 0, resetsAt: null } : w));

function limitsState(watching) {
  const on = settings.limits;
  if (!on.claude && !on.codex) return null;
  if (watching) {
    if (on.claude) try { refreshClaudeLimits(); } catch (err) { logOnce('claude limits', err); }
    if (on.codex) try { refreshCodexLimits(); } catch (err) { logOnce('codex limits', err); }
  }
  const now = Date.now();
  const out = [];
  const cl = limitsCache.claude;
  // No Claude Code login on this Mac: no meter. A login that has expired or
  // ended: what to do instead of the last numbers, which no longer count.
  // Numbers that could not be refreshed for half an hour go out as old.
  if (on.claude && cl.error !== 'login' && (cl.windows || cl.error)) {
    const renew = cl.renew === 'checking' ? 'busy' : cl.renew;
    const problem = cl.error === 'expired' || cl.error === 'signin';
    const windows = !problem && cl.windows ? current(cl.windows, now) : [];
    out.push({
      tool: 'claude', name: 'Claude', windows, at: cl.at, error: cl.error,
      stale: windows.length > 0 && now - (cl.at || 0) > LIMITS_STALE,
      renew: cl.error === 'expired' ? renew || null : null,
    });
  }
  const cx = limitsCache.codex;
  if (on.codex && cx.windows) out.push({ tool: 'codex', name: 'Codex', windows: current(cx.windows, now), at: cx.at, error: null });
  return out;
}

// ---------------------------------------------------------------- state

const STATUS_RANK = { permission: 0, question: 1, working: 2, error: 3, interrupted: 4, stale: 5, done: 6, idle: 7, ended: 8 };

function buildSession(sid) {
  const ev = eventSessions.get(sid);
  const tr = transcriptIndex.get(sid);
  const desk = desktopByCli.get(sid) || null;
  // Only ever read transcripts where Claude Code keeps them.
  const inProjects = (p) => typeof p === 'string' && path.resolve(p).startsWith(PROJECTS_DIR + path.sep) && p.endsWith('.jsonl');
  const tpFile = [ev && ev.tp, tr && tr.file].find(inProjects) || null;
  const fromHooks = ev && ev.events.length ? deriveFromEvents(ev.events) : null;
  // Hooks that never saw the session's own turn (only, say, a background agent
  // finishing) know its subagents but not its status: read that elsewhere.
  const hookSt = fromHooks && (fromHooks.sawTurn || !tpFile) ? fromHooks : null;
  // A hook session only needs its transcript for what the hooks missed.
  const needTranscript = !hookSt || !hookSt.prompt || !hookSt.last ||
    (hookSt.status === 'working' && Date.now() - hookSt.lastTs > CHECK_INTERRUPT_MS);
  const tail = tpFile && needTranscript ? readTail(tpFile) : null;
  const fromTr = tail ? deriveFromTranscript(tail) : null;

  let st;
  let source;
  if (hookSt) {
    st = hookSt;
    source = 'hooks';
    // Hooks only started at install time: borrow what they missed.
    if (fromTr) {
      if (!st.prompt && fromTr.prompt) st.prompt = fromTr.prompt;
      if (!st.prompt && fromTr.lastPrompt && !isAutomated(fromTr.lastPrompt)) {
        st.prompt = { text: cleanPrompt(fromTr.lastPrompt.slice(0, 2000)), ts: null };
      }
      if (!st.last && fromTr.last) st.last = fromTr.last;
      if (!st.model && fromTr.model) st.model = fromTr.model;
      // Running since before the hooks: the transcript knows when it started.
      if (!st.turnStart && fromTr.status === st.status && fromTr.since) st.since = Math.min(st.since || Infinity, fromTr.since);
      // Escape in the app ends a turn without a Stop hook.
      if (st.status === 'working' && fromTr.interruptedAt && fromTr.interruptedAt >= (st.turnStart || 0)) {
        st.status = 'interrupted';
        st.since = fromTr.interruptedAt;
      }
    }
  } else if (fromTr) {
    st = { ...fromTr };
    if (!st.prompt && fromTr.lastPrompt && !isAutomated(fromTr.lastPrompt)) {
      st.prompt = { text: cleanPrompt(fromTr.lastPrompt.slice(0, 2000)), ts: null };
    }
    if (fromHooks) st.subagents = fromHooks.subagents;
    source = 'transcript';
  } else {
    return null;
  }

  // Real message times only: the app keeps touching transcript files (cost,
  // title) long after the last message, so file dates overstate activity.
  const lastTs = Math.max(st.lastTs || 0, (fromTr && fromTr.lastTs) || 0, (fromHooks && fromHooks.lastTs) || 0) ||
    (desk && desk.lastActivityAt) || (tail && tail.mtimeMs) || (tr && tr.mtimeMs) || 0;
  let status = st.status;
  let since = st.since || lastTs;
  // A permission prompt in the middle of a turn should not restart its clock.
  if (status === 'working' && st.turnStart) since = st.turnStart;
  // Turn began before what hooks or the transcript tail can see: the desktop
  // app records when your last message came in.
  if (status === 'working' && !st.turnStart && desk && desk.lastUserAt && desk.lastUserAt < since) since = desk.lastUserAt;
  if (status === 'working' && Date.now() - lastTs > STALE_MS) status = 'stale';

  // Background agents keep a session busy after its own turn ended. Ten
  // minutes without any of their tool calls and we stop counting one (a
  // killed agent never sends SubagentStop).
  const busySubs = st.subagents
    ? [...st.subagents.values()].filter((a) => Date.now() - ((a.activity && a.activity.ts) || a.ts || 0) < 10 * MINUTE)
    : [];
  let activity = st.activity;
  let background = false;
  // A finished answer you have not looked at yet stays blue until you open
  // it: in Claude (the app notes when you focus a session), from AI Flows, with
  // "Mark as read" or by sending it something new. Also once the app has
  // ended the session in the meantime. Terminal sessions have no app to say
  // you looked, so for them only the last three count.
  const mark = marks.get(sid) || {};
  const finishedAt = status === 'done' || status === 'error' ? (since || 0)
    : status === 'ended' ? ((st.last && st.last.ts) || 0) : 0;
  if (desk && claudeInFront && desk.localId === focusedLocalId) {
    if (!viewStart.has(sid)) viewStart.set(sid, Date.now());
    if (finishedAt && Date.now() - Math.max(viewStart.get(sid), finishedAt) >= SEEN_DWELL) seenAt.set(sid, Date.now());
  } else {
    viewStart.delete(sid);
  }
  const opened = Math.max((desk && desk.lastFocusedAt) || 0, seenAt.get(sid) || 0, mark.read || 0, (st.prompt && st.prompt.ts) || 0);
  let unread = !!finishedAt && finishedAt > opened;
  // Marked unread by you: having it in view does not undo that. (Which app is
  // in front is known only every few seconds, so right after you leave Claude
  // the session still seems to be in view.)
  if (mark.unread && mark.unread > Math.max(mark.read || 0, (st.prompt && st.prompt.ts) || 0)) {
    if (!openedSince(desk, mark)) unread = true;
    else {
      // Remember it: the next focus moments overwrite the ones this rests on.
      const { unread: _, open: __, ...rest } = mark;
      if (Object.keys(rest).length) marks.set(sid, rest); else marks.delete(sid);
      try { saveMarks(); } catch (err) { logOnce('marks', err); }
    }
  }

  if (busySubs.length && ['done', 'idle', 'interrupted', 'stale'].includes(status)) {
    status = 'working';
    background = true;
    since = Math.min(...busySubs.map((a) => a.ts || Date.now()));
    activity = busySubs.map((a) => a.activity).filter(Boolean).sort((a, b) => b.ts - a.ts)[0] || null;
  }
  // Busy or waiting for you has its own colour; "unread" is for the rest.
  if (status === 'working' || status === 'permission' || status === 'question') unread = false;
  if (status === 'idle' && !st.prompt && !st.last && source === 'transcript') status = 'done';

  const cwd = (ev && ev.cwd) || (fromTr && fromTr.cwd) || (desk && desk.cwd) || null;
  const project = projectFromCwd(cwd);
  const folder = folderOf(desk, cwd);
  const promptText = st.prompt && st.prompt.text;
  const title = (desk && desk.title) || (fromTr && fromTr.title) ||
    (promptText ? clip(promptText.split('\n')[0], 70) : null) ||
    (fromTr && fromTr.lastPrompt ? clip(fromTr.lastPrompt, 70) : null) || project.name;
  const entry = (ev && ev.ep) || (fromTr && fromTr.entry) || (desk ? 'claude-desktop' : null);
  const isDesktop = !!desk || /desktop/.test(entry || '');
  // A script run: `claude -p` or the Agent SDK, started by another app or a
  // script. The transcript says it best, also once you go on with such a run
  // in a terminal yourself: then it is yours, and no longer one.
  const trTail = !isDesktop && !fromTr && tpFile ? readTail(tpFile) : null;
  const trEntry = fromTr ? fromTr.entry : trTail ? deriveFromTranscript(trTail).entry : null;
  const scripted = !isDesktop && /^sdk-/.test(trEntry || entry || '');
  const term = !isDesktop && !scripted ? terminalOpen(sid, 'claude', cwd) : null;
  const host = !isDesktop && terminals.has(sid) ? appName(terminals.get(sid).host) : null;

  let question = null;
  if (status === 'question' && st.ask) {
    question = {
      kind: st.ask.kind, text: st.ask.text, options: st.ask.options || [], parts: st.ask.parts || null,
      context: st.ask.context || null, ts: st.ask.ts || st.since,
    };
  } else if (status === 'permission') {
    const p = st.perm || {};
    question = {
      kind: 'permission',
      text: p.tool ? `May Claude use ${p.tool}?` : (p.sum || 'Claude asks for permission'),
      tool: p.tool || null, detail: p.tool ? p.sum : null, options: [], context: null, ts: p.ts || st.since,
    };
  }

  // "Mark as read" on a question you do not need to answer (often a turn that
  // just ends on a question sentence): it goes grey, leaves the questions list
  // and its notification is withdrawn. A newer question shows up again.
  if (question && mark.read && mark.read >= (question.ts || since || 0)) {
    question = null;
    status = 'done';
    unread = false;
  }

  // Closed from the right-click menu: hidden until something new happens that
  // needs you (a message you send, a new question).
  const freshAt = Math.max((st.prompt && st.prompt.ts) || 0, (desk && desk.lastUserAt) || 0, (question && question.ts) || 0);
  const closed = !!mark.closed && freshAt <= mark.closed;

  const recap = st.wrap && st.wrap.recap ? st.wrap.recap : (desk && desk.summary && desk.summary.status_detail) || null;

  return {
    id: sid,
    tool: 'claude',
    toolName: 'Claude',
    localId: desk ? desk.localId : null,
    // Started from another session (a side task in the Claude app): shown
    // under that one, as in the app's sidebar.
    parentLocalId: (desk && desk.parentLocalId) || null,
    openUrl: desk ? `claude://code/continue?session=${encodeURIComponent(desk.localId)}&source=ai-flows` : term ? term.url : null,
    // The app a click brings forward when it is not the AI tool's own.
    openIn: term ? term.name : null,
    // Quoting stops the shell, not the terminal: control characters in a folder
    // name (an escape that ends a bracketed paste, say) could still act when
    // pasted. No command to copy for such a path.
    resumeCmd: !isDesktop && !/[\p{Cc}\p{Cf}]/u.test(`${cwd || ''}${sid}`)
      ? `cd ${shellQuote(cwd || HOME)} && claude --resume ${shellQuote(sid)}` : null,
    title: clip(String(title), 200),
    // A group you named is called that everywhere, also in notifications.
    project: folder.own ? folder.name : project.name,
    projectDetail: project.detail,
    folder,
    cwd,
    closed,
    app: isDesktop ? 'Claude app' : scripted ? 'Script' : host || 'Terminal',
    scripted,
    archived: desk ? desk.archived : false,
    unread,
    status,
    since,
    lastTs,
    prompt: st.prompt ? { text: clip(st.prompt.text, 600), ts: st.prompt.ts } : null,
    autoPrompt: st.autoPrompt || null,
    activity,
    background,
    last: st.last ? { text: clip(st.last.text, 1500), ts: st.last.ts } : null,
    recap: recap ? clip(String(recap), 1500) : null,
    question: clipQuestion(question),
    error: st.error,
    model: st.model || (desk && desk.model) || null,
    subagents: busySubs.map((a) => ({ type: a.type, activity: a.activity || null })),
    source,
  };
}

function computeState(windowMin, watching = false) {
  readHookLog();
  // The app's sessions first: they say which transcripts a star keeps.
  scanDesktop();
  scanTranscripts();
  scanCodex();
  const now = Date.now();
  const windowMs = Math.max(5, Math.min(windowMin, 24 * 60)) * MINUTE;

  for (const [sid, s] of eventSessions) {
    const last = s.events.length ? s.events[s.events.length - 1].ts : 0;
    if (now - last > KEEP_MS) eventSessions.delete(sid);
  }
  for (const [id, list] of codexEvents) {
    if (!list.length || now - list[list.length - 1].ts > KEEP_MS) codexEvents.delete(id);
  }
  for (const [key, t] of terminals) if (now - t.ts > KEEP_MS) terminals.delete(key);
  for (const f of tailCache.keys()) {
    if (![...transcriptIndex.values()].some((t) => t.file === f) &&
        ![...eventSessions.values()].some((s) => s.tp === f) &&
        ![...codexThreads.values()].some((t) => t.rollout === f)) tailCache.delete(f);
  }

  const ids = new Set([...eventSessions.keys(), ...transcriptIndex.keys()]);
  const builders = [
    ...[...ids].map((sid) => [sid, () => buildSession(sid)]),
    ...[...codexThreads.values()].map((t) => [`codex ${t.id}`, () => buildCodexSession(t)]),
  ];
  const sessions = [];
  for (const [name, build] of builders) {
    let s;
    try { s = build(); } catch (err) { logOnce(`session ${name}`, err); continue; }
    if (!s) continue;
    const live = s.status === 'working' || s.status === 'permission';
    // A starred one stays, whatever its age; hiding it still hides it.
    s.starred = isStarred(s);
    if (s.archived && !live && !s.starred) continue;
    if (s.closed) continue;
    if (s.scripted && !settings.scripted && !s.starred) continue;
    if (!s.starred && now - s.lastTs > (live ? KEEP_MS : windowMs)) continue;
    sessions.push(s);
  }
  // Order by when a session entered its status, not by its last event: that
  // one changes on every tool call and made busy sessions swap places.
  // Unseen answers first within "done".
  const rank = (s) => STATUS_RANK[s.status] + (s.status === 'done' && !s.unread ? 0.5 : 0);
  sessions.sort((a, b) => (rank(a) - rank(b)) || (b.since - a.since) || a.id.localeCompare(b.id));
  return {
    now,
    // Changes when the page's own files change, so open dashboards reload.
    build: Math.max(...['index.html', 'app.js', 'app.css'].map((f) => (safeStat(path.join(PUBLIC_DIR, f)) || {}).mtimeMs || 0)),
    windowMin: windowMs / MINUTE,
    hooksSeen: eventSessions.size > 0,
    notify: settings.notify,
    openVia: settings.openVia,
    toolLabels: settings.toolLabels,
    miniOnTop: settings.miniOnTop,
    scripted: settings.scripted,
    limits: limitsState(watching),
    limitsOn: settings.limits,
    notifier: notifierAvailable(),
    sessions,
  };
}

// ---------------------------------------------------------------- http

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json; charset=utf-8' };

// Errors are logged at most once per 10 minutes per kind, so a bad transcript
// cannot grow the log without end.
const logged = new Map();
function logOnce(key, err) {
  const now = Date.now();
  if (now - (logged.get(key) || 0) < 10 * MINUTE) return;
  logged.set(key, now);
  console.error(new Date().toISOString(), key, (err && err.message) || err);
}
process.on('unhandledRejection', (err) => logOnce('unhandled', err));

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// Access key. The checks further down keep websites out; this keeps out other
// programs and accounts on this Mac, which can reach 127.0.0.1 too. Only you
// can read the file, and the page learns the key once from your link.
const TOKEN_FILE = path.join(EVENTS_DIR, 'token');
function loadToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{32,}$/.test(t)) { restrict(TOKEN_FILE, 0o600); return t; }
  } catch {}
  const t = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(EVENTS_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
}
const TOKEN = Buffer.from(loadToken());

function authorized(req, url) {
  // EventSource cannot send headers, so the stream (and only the stream) may
  // pass the key as ?t=.
  const fromQuery = url.pathname === '/api/stream' ? url.searchParams.get('t') : '';
  const given = Buffer.from(String(req.headers['x-ai-flows-token'] || fromQuery || ''));
  return given.length === TOKEN.length && crypto.timingSafeEqual(given, TOKEN);
}

// The page only offers these periods; anything else is rounded to one of them,
// so odd values cannot each cost a computation per second.
const WINDOWS = [30, 120, 480, 1440];
const windowOf = (v) => WINDOWS.reduce((best, w) => (Math.abs(w - v) < Math.abs(best - v) ? w : best), 120);

const MAX_STREAMS = 16;
const streams = new Set(); // { res, windowMin, lastBody }

function pushStreams() {
  const byWindow = new Map();
  for (const c of streams) {
    // A client that stops reading would make us buffer forever: drop it.
    if (c.res.writableLength > 1024 * 1024) { c.res.destroy(); streams.delete(c); continue; }
    let body = byWindow.get(c.windowMin);
    if (body === undefined) {
      try {
        const { now, ...rest } = computeState(c.windowMin, true);
        body = JSON.stringify(rest);
      } catch (err) {
        logOnce('state', err);
        return;
      }
      byWindow.set(c.windowMin, body);
    }
    if (body !== c.lastBody) {
      c.lastBody = body;
      c.res.write(`data: ${body}\n\n`);
    }
  }
}

// ---------------------------------------------------------------- notifications

// macOS notifications come from notifier/AI Flows.app (build it with
// notifier/build.sh). A question is announced once it has been open for a few
// seconds, and its notification is withdrawn again once it is answered.
const NOTIFIER_APP = path.join(__dirname, 'notifier', 'AI Flows.app');
const SETTINGS_FILE = path.join(EVENTS_DIR, 'settings.json');
const NOTIFY_GRACE_MS = 4000;
// Clicking a notification for a terminal session opens the dashboard. Always
// 127.0.0.1, never "localhost": that name tries [::1] first, where another
// program could be listening (we take [::1] too, but only while we run).
const DASHBOARD_URL = `http://127.0.0.1:${PORT}/`;
const NOTIFY_DIR = path.join(EVENTS_DIR, 'notify');

// openVia: how "Open in Claude" works from the dashboard.
//   'server'  — the server opens the session: no question asked, but macOS
//               (14+) does not let a background program bring Claude forward.
//   'browser' — your browser or app opens the link: Claude comes forward with
//               the keyboard focus; the browser may ask for permission.
const OPEN_VIA = ['server', 'browser'];
// toolLabels: each session names its AI tool (Claude, Codex), in the list,
// the open session and the mini view. Off by default.
// limits: per AI tool, a bar with its 5-hour and weekly limit. On by default;
// Claude's reads your login from the keychain (see "usage limits").
// toolLabels stays off by default.
// miniOnTop: Mini-venster opens a window that stays above all others where
// the browser can (Chrome, Edge); off, an ordinary pop-up. On by default.
// scripted: also show script runs (`claude -p`, `codex exec` and their SDKs):
// another app or a script started them, nobody waits for them here, and they
// do not open in the Claude app. Off by default.
const LIMIT_TOOLS = ['claude', 'codex'];
const DEFAULT_SETTINGS = { notify: true, openVia: 'server', toolLabels: false, miniOnTop: true, scripted: false, limits: { claude: true, codex: true } };

// Also takes the single on/off of earlier versions.
function limitsSetting(v) {
  const out = {};
  for (const t of LIMIT_TOOLS) {
    out[t] = typeof v === 'boolean' ? v
      : v && typeof v === 'object' && typeof v[t] === 'boolean' ? v[t] : DEFAULT_SETTINGS.limits[t];
  }
  return out;
}

function loadSettings() {
  try {
    const s = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
    if (!OPEN_VIA.includes(s.openVia)) s.openVia = DEFAULT_SETTINGS.openVia;
    if (typeof s.toolLabels !== 'boolean') s.toolLabels = DEFAULT_SETTINGS.toolLabels;
    if (typeof s.miniOnTop !== 'boolean') s.miniOnTop = DEFAULT_SETTINGS.miniOnTop;
    if (typeof s.scripted !== 'boolean') s.scripted = DEFAULT_SETTINGS.scripted;
    s.limits = limitsSetting(s.limits);
    return s;
  } catch {
    return { ...DEFAULT_SETTINGS, limits: { ...DEFAULT_SETTINGS.limits } };
  }
}
let settings = loadSettings();
restrict(SETTINGS_FILE, 0o600);

function saveSettings() {
  fs.mkdirSync(EVENTS_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
}

function notifierAvailable() {
  return fs.existsSync(path.join(NOTIFIER_APP, 'Contents', 'MacOS', 'AI Flows'));
}

// payload: { id, title, subtitle, body, url, thread }, or { remove: id }.
// The text goes to the helper in an owner-only file, not as arguments: other
// accounts can read the arguments of running programs.
function runNotifier(payload) {
  const clean = {};
  for (const [k, v] of Object.entries(payload)) clean[k] = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ');
  if (process.env.AI_FLOWS_DRY_OPEN) { console.log('notify (dry run):', JSON.stringify(clean)); return; }
  try {
    let args;
    if (clean.remove) {
      args = ['--remove', clean.remove];
    } else {
      fs.mkdirSync(NOTIFY_DIR, { recursive: true, mode: 0o700 });
      const file = path.join(NOTIFY_DIR, `${crypto.randomBytes(12).toString('hex')}.json`);
      fs.writeFileSync(file, JSON.stringify(clean), { mode: 0o600 });
      args = ['--payload', file];
    }
    execFile('/usr/bin/open', ['-n', '-g', '-a', NOTIFIER_APP, '--args', ...args], () => {});
  } catch (err) {
    logOnce('notify', err);
  }
}

// The helper deletes a payload once read; sweep up any it never got to.
function sweepPayloads() {
  let names = [];
  try { names = fs.readdirSync(NOTIFY_DIR); } catch { return; }
  for (const n of names) {
    const f = path.join(NOTIFY_DIR, n);
    const st = safeStat(f);
    if (st && Date.now() - st.mtimeMs > 10 * MINUTE) { try { fs.unlinkSync(f); } catch {} }
  }
}
setInterval(sweepPayloads, 5 * MINUTE);

const questionKey = (s) => `${s.id}|${s.question.kind}|${s.question.ts || ''}`;

function announceQuestion(s, key) {
  const q = s.question;
  const id = 'q-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
  const perm = q.kind === 'permission';
  const body = perm && q.detail ? `${q.tool ? q.tool + ': ' : ''}${q.detail}` : q.text;
  runNotifier({
    id,
    title: s.title,
    subtitle: `${perm ? 'Needs permission' : 'Question'} · ${s.project}`,
    body: clip(String(body).replace(/\s+/g, ' '), 240),
    url: s.openUrl || DASHBOARD_URL,
    thread: s.id,
  });
  return id;
}

const announced = new Map(); // question key -> { firstSeen, sentId, skip }
let notifyPrimed = false;

function checkQuestions() {
  if (!notifierAvailable()) return;
  const state = computeState(120);
  const now = Date.now();
  const open = new Map();
  for (const s of state.sessions) {
    if (s.question && (s.status === 'question' || s.status === 'permission')) open.set(questionKey(s), s);
  }
  // Questions already open when the server starts were seen before: no pop-up.
  if (!notifyPrimed) {
    for (const k of open.keys()) announced.set(k, { firstSeen: now, sentId: null, skip: true });
    notifyPrimed = true;
    return;
  }
  for (const [k, s] of open) {
    let a = announced.get(k);
    if (!a) announced.set(k, (a = { firstSeen: now, sentId: null, skip: false }));
    if (!a.skip && !a.sentId && settings.notify && now - a.firstSeen >= NOTIFY_GRACE_MS) a.sentId = announceQuestion(s, k);
  }
  for (const [k, a] of announced) {
    if (open.has(k)) continue;
    if (a.sentId) runNotifier({ remove: a.sentId });
    announced.delete(k);
  }
}

setInterval(() => { try { checkQuestions(); } catch (err) { logOnce('questions', err); } }, 2000);

function readJson(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 10000) { resolve({}); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    req.on('close', () => resolve({}));
    req.on('error', () => resolve({}));
  });
}

// Actions need a POST with our own header: a cross-site page can only send it
// after a CORS preflight, which this server never grants.
const isAction = (req) => req.method === 'POST' && req.headers['x-ai-flows'] === '1';

async function handleSettings(req, res) {
  if (req.method === 'POST') {
    if (!isAction(req)) { res.writeHead(403); return res.end(); }
    const body = await readJson(req);
    if (body && OPEN_VIA.includes(body.openVia)) {
      settings.openVia = body.openVia;
      saveSettings();
    }
    if (body && typeof body.toolLabels === 'boolean') {
      settings.toolLabels = body.toolLabels;
      saveSettings();
      pushStreams();
    }
    if (body && typeof body.miniOnTop === 'boolean') {
      settings.miniOnTop = body.miniOnTop;
      saveSettings();
      pushStreams();
    }
    if (body && typeof body.scripted === 'boolean') {
      settings.scripted = body.scripted;
      saveSettings();
      pushStreams();
    }
    if (body && body.limits && typeof body.limits === 'object') {
      const next = { ...settings.limits };
      for (const t of LIMIT_TOOLS) if (typeof body.limits[t] === 'boolean') next[t] = body.limits[t];
      // Turned on: fetch right away instead of after the usual wait.
      if (next.claude && !settings.limits.claude) limitsCache.claude.next = 0;
      if (next.codex && !settings.limits.codex) { limitsCache.codex.next = 0; limitsCache.codex.size = -1; }
      settings.limits = next;
      saveSettings();
      pushStreams();
    }
    if (body && typeof body.notify === 'boolean') {
      settings.notify = body.notify;
      saveSettings();
      if (body.notify && notifierAvailable()) {
        runNotifier({ id: 'ai-flows-test', title: 'AI Flows', subtitle: 'Notifications are on',
          body: 'You get a notification here as soon as a session needs something from you.', url: DASHBOARD_URL });
      }
    }
  }
  sendJson(res, { notify: settings.notify, openVia: settings.openVia, toolLabels: settings.toolLabels, miniOnTop: settings.miniOnTop, scripted: settings.scripted, limits: settings.limits, notifier: notifierAvailable() });
}

// One-time code: open.sh writes "<code> <unix time>" to an owner-only file and
// opens the page with #c=<code>; the page trades it here for the key. So the
// key itself is never in a link (history, clipboard, process list). A code
// works once and for two minutes; wrong guesses do not use it up.
const CLAIM_FILE = path.join(EVENTS_DIR, 'claim');
const CLAIM_MAX_AGE_MS = 2 * MINUTE;

async function handleClaim(req, res) {
  if (!isAction(req)) { res.writeHead(403); return res.end(); }
  const body = await readJson(req);
  const code = body && typeof body.code === 'string' ? body.code : '';
  let stored = '';
  let created = 0;
  try {
    const st = fs.statSync(CLAIM_FILE);
    if (st.isFile() && (st.mode & 0o077) === 0) [stored, created] = fs.readFileSync(CLAIM_FILE, 'utf8').trim().split(/\s+/);
  } catch {}
  const fresh = !!stored && Date.now() - Number(created) * 1000 <= CLAIM_MAX_AGE_MS;
  const a = Buffer.from(code);
  const b = Buffer.from(stored);
  const match = fresh && b.length >= 32 && a.length === b.length && crypto.timingSafeEqual(a, b);
  if (match || (stored && !fresh)) { try { fs.unlinkSync(CLAIM_FILE); } catch {} }
  if (!match) return sendJson(res, { error: 'This code is invalid or has expired' }, 401);
  sendJson(res, { token: TOKEN.toString() });
}

// Mark a session from the right-click menu: read, unread, closed, or open
// again (the undo of closed); star or unstar it.
const MARK_KINDS = ['read', 'unread', 'closed', 'open', 'star', 'unstar'];
const MARK_MAX = 200; // sessions in one go
// Opened from the dashboard a moment ago: the app may still be on its way to
// that session, so it counts as open there.
const openedHere = new Map(); // sid -> ms
const OPENING = 10 * 1000;
async function handleMark(req, res) {
  if (!isAction(req)) { res.writeHead(403); return res.end(); }
  const body = await readJson(req);
  // One session (id), or a group of them in one go (ids).
  const ids = body && Array.isArray(body.ids) ? body.ids : [body && body.id];
  // { unread: true/false } is how pages from before "close" ask.
  const kind = body && typeof body.mark === 'string' ? body.mark
    : body && typeof body.unread === 'boolean' ? (body.unread ? 'unread' : 'read') : '';
  const valid = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(x);
  if (!ids.length || ids.length > MARK_MAX || !ids.every(valid) || !MARK_KINDS.includes(kind)) return sendJson(res, { error: 'Invalid' }, 400);
  const now = Date.now();
  if (kind === 'star' || kind === 'unstar') {
    scanDesktop();
    for (const sid of new Set(ids)) {
      const key = starKeyOf(sid);
      if (kind === 'unstar') { stars.delete(key); stars.delete(sid); }
      else if (stars.has(key) || stars.size < STARS_MAX) stars.set(key, now);
    }
    saveStars();
    pushStreams();
    return sendJson(res, { ok: true, mark: kind });
  }
  // Which session is open in the app right now, not up to 5 seconds ago.
  if (kind === 'unread') scanDesktop(true);
  for (const sid of new Set(ids)) {
    const m = { ...(marks.get(sid) || {}) };
    if (kind === 'unread') {
      m.unread = now;
      if (openInApp(desktopByCli.get(sid)) || now - (openedHere.get(sid) || 0) < OPENING) m.open = true;
      else delete m.open;
    } else if (kind === 'read') { m.read = now; delete m.unread; delete m.open; }
    else if (kind === 'closed') m.closed = now;
    else delete m.closed;
    if (Object.keys(m).length) marks.set(sid, m); else marks.delete(sid);
  }
  saveMarks();
  pushStreams();
  sendJson(res, { ok: true, mark: kind });
}

// Name a group (its folder) in the dashboard: { folder, name }. Without a name,
// or with the folder's own, it is called after its folder again.
async function handleFolder(req, res) {
  if (!isAction(req)) { res.writeHead(403); return res.end(); }
  const body = await readJson(req);
  if (!body || !isFolder(body.folder) || typeof body.name !== 'string') return sendJson(res, { error: 'Invalid' }, 400);
  const name = folderLabel(body.name);
  const own = path.basename(body.folder) || body.folder;
  folderNames.delete(body.folder);
  if (name && name !== own) {
    // Full: the one named longest ago makes room.
    if (folderNames.size >= FOLDERS_MAX) folderNames.delete(folderNames.keys().next().value);
    folderNames.set(body.folder, name);
  }
  saveFolderNames();
  pushStreams();
  sendJson(res, { ok: true, name: folderNames.get(body.folder) || own, own });
}

// "Open in Claude" when openVia is 'server': no browser question, but Claude
// stays behind your current window (see OPEN_VIA). A terminal session goes
// to the AI Flows helper, which selects its tab (the app may stay behind too).
function openSession(req, res, sid) {
  if (!isAction(req)) { res.writeHead(403); return res.end(); }
  let link;
  const codexId = typeof sid === 'string' && sid.startsWith('codex-') ? sid.slice(6) : null;
  const term = typeof sid === 'string' ? terminalOpenFor(sid) : null;
  if (term) {
    link = term.url;
    openedHere.set(sid, Date.now());
  } else if (codexId) {
    if (!CODEX_ID.test(codexId) || !codexThreads.has(codexId)) return sendJson(res, { ok: false }, 404);
    link = `codex://threads/${codexId}`;
  } else {
    scanDesktop();
    const desk = desktopByCli.get(sid);
    if (!desk || !/^local_[A-Za-z0-9-]{1,64}$/.test(desk.localId || '')) return sendJson(res, { ok: false }, 404);
    link = `claude://code/continue?session=${desk.localId}&source=ai-flows`;
    openedHere.set(sid, Date.now());
  }
  if (process.env.AI_FLOWS_DRY_OPEN) {
    console.log('open (dry run):', link);
    return sendJson(res, { ok: true, dryRun: true, link });
  }
  execFile('/usr/bin/open', term ? ['-a', NOTIFIER_APP, link] : [link], (err) => sendJson(res, { ok: !err }));
}

// An image dropped on a session in the dashboard goes onto the clipboard, to
// paste in the chat that just opened: a page cannot hand a file to another
// app itself. PNG and JPEG only (by their first bytes), at most 25 MB, and on
// disk only for as long as osascript reads it.
const CLIP_MAX = 25 * 1024 * 1024;
function readBody(req, max) {
  return new Promise((resolve) => {
    const parts = [];
    let size = 0;
    let done = false;
    const end = (v) => { if (!done) { done = true; resolve(v); } };
    req.on('data', (c) => {
      size += c.length;
      // Too large: answer at once and let the rest run off unread, so the
      // page gets that answer rather than a broken connection.
      if (size > max) { parts.length = 0; end(null); return; }
      if (!done) parts.push(c);
    });
    req.on('end', () => end(Buffer.concat(parts)));
    req.on('close', () => end(null));
    req.on('error', () => end(null));
  });
}

async function clipImage(req, res) {
  if (!isAction(req)) { res.writeHead(403); return res.end(); }
  const buf = await readBody(req, CLIP_MAX);
  if (!buf) { res.setHeader('Connection', 'close'); return sendJson(res, { ok: false, error: 'Too large' }, 413); }
  const kind = buf.length > 8 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG' ? 'png'
    : buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? 'jpeg' : null;
  if (!kind) return sendJson(res, { ok: false, error: 'Not an image' }, 415);
  if (process.env.AI_FLOWS_DRY_OPEN) {
    console.log('clipboard (dry run):', kind, buf.length, 'bytes');
    return sendJson(res, { ok: true, dryRun: true });
  }
  const dir = path.join(EVENTS_DIR, 'clip');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `drop-${crypto.randomBytes(8).toString('hex')}.${kind}`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  // The path goes in as an argument, not inside the script text.
  const cls = kind === 'png' ? '\u00abclass PNGf\u00bb' : '\u00abclass JPEG\u00bb';
  execFile('/usr/bin/osascript', ['-e', 'on run argv', '-e', `set the clipboard to (read (POSIX file (item 1 of argv)) as ${cls})`, '-e', 'end run', file],
    { timeout: 10000 }, (err) => {
      fs.unlink(file, () => {});
      if (err) logOnce('clipboard', err);
      sendJson(res, { ok: !err });
    });
}

// Every response: only our own files may load, the page may not be framed by
// another site (clickjacking), and other origins may not embed our responses.
// Only the dashboard itself may frame it: its Mini-venster that stays on top
// (a Picture-in-Picture window) holds the dashboard in a frame.
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

function handle(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  // Only answer to localhost names: keeps other websites out via DNS rebinding.
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '')) {
    res.writeHead(403);
    return res.end();
  }
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); return res.end(); }

  if (url.pathname === '/api/claim') {
    return handleClaim(req, res).catch((err) => {
      logOnce('claim', err);
      if (!res.headersSent) sendJson(res, { error: 'Error' }, 500);
    });
  }
  if (url.pathname.startsWith('/api/')) {
    if (!authorized(req, url)) return sendJson(res, { error: 'No access' }, 401);
    const windowMin = windowOf(Number(url.searchParams.get('window')) || 120);
    if (url.pathname === '/api/state') return sendJson(res, computeState(windowMin, true));
    if (url.pathname === '/api/open') return openSession(req, res, url.searchParams.get('id'));
    if (url.pathname === '/api/clip') {
      return clipImage(req, res).catch((err) => {
        logOnce('clip', err);
        if (!res.headersSent) sendJson(res, { ok: false }, 500);
      });
    }
    if (url.pathname === '/api/mark') {
      return handleMark(req, res).catch((err) => {
        logOnce('mark', err);
        if (!res.headersSent) sendJson(res, { error: 'Error' }, 500);
      });
    }
    if (url.pathname === '/api/folder') {
      return handleFolder(req, res).catch((err) => {
        logOnce('folder', err);
        if (!res.headersSent) sendJson(res, { error: 'Error' }, 500);
      });
    }
    if (url.pathname === '/api/settings') {
      return handleSettings(req, res).catch((err) => {
        logOnce('settings', err);
        if (!res.headersSent) sendJson(res, { error: 'Error' }, 500);
      });
    }
    if (url.pathname === '/api/stream') {
      if (streams.size >= MAX_STREAMS) return sendJson(res, { error: 'Too many connections' }, 429);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      const c = { res, windowMin, lastBody: null };
      streams.add(c);
      pushStreams();
      req.on('close', () => streams.delete(c));
      return;
    }
    return sendJson(res, { error: 'Unknown' }, 404);
  }

  // Pages always live on 127.0.0.1 (see DASHBOARD_URL). Old localhost links
  // land there too; the browser keeps the #fragment across the redirect.
  if (!/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host)) {
    res.writeHead(302, { Location: `http://127.0.0.1:${PORT}${url.pathname}${url.search}` });
    return res.end();
  }

  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
  const fp = path.join(PUBLIC_DIR, file);
  if (!fp.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

function onRequest(req, res) {
  try {
    handle(req, res);
  } catch (err) {
    logOnce('request', err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}

setInterval(() => { if (streams.size) pushStreams(); }, 1000);
setInterval(() => { for (const c of streams) c.res.write(': ping\n\n'); }, 20000);

// Listen on 127.0.0.1 and also take [::1], so nothing else can answer for
// "localhost" on this port while we run. If either is taken, stop: something
// else is squatting the port.
function listen(host, optional) {
  const srv = http.createServer(onRequest);
  srv.on('error', (err) => {
    if (optional && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')) return; // no IPv6 here
    console.error(`${new Date().toISOString()} Cannot listen on ${host} port ${PORT} (${err.code}). Is something else running there?`);
    process.exit(1);
  });
  srv.listen(PORT, host);
}
listen(HOST, false);
listen('::1', true);
console.log(`AI Flows runs on http://127.0.0.1:${PORT}`);
console.log(`Hook-log: ${EVENTS_DIR}`);
