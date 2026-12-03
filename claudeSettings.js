'use strict';
// Claude Code's auto-compact window, read from its own settings files, so the context gauge measures
// against the point where Claude Code compacts instead of a number kept in CC Pulse.
const fs = require('fs');
const os = require('os');
const path = require('path');

const cache = new Map(); // file -> { mtimeMs, json, error }

/** Parsed JSON of a settings file, re-read only when its mtime changes; null when the file does not exist. */
function readSettings(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    cache.delete(file);
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const entry = { mtimeMs: st.mtimeMs, json: null, error: null };
  try {
    entry.json = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!entry.json || typeof entry.json !== 'object') throw new Error('not a JSON object');
  } catch (e) {
    // A half-saved or hand-broken file: report it rather than guess at its contents.
    entry.error = e.message;
  }
  cache.set(file, entry);
  return entry;
}

/** 'auto', a token count, or null when the value is absent or not one of those. */
function parseWindow(v) {
  if (v === 'auto') return 'auto';
  return Number.isInteger(v) && v > 0 ? v : null;
}

/**
 * The modelSettings entry for a transcript's model id. Claude Code matches the canonical name against
 * dated, `[1m]`, Bedrock and Vertex spellings too, so an id containing the key counts.
 */
function modelEntry(modelSettings, model) {
  if (!modelSettings || typeof modelSettings !== 'object' || !model) return null;
  const id = model.replace(/\[1m\]$/i, '');
  if (modelSettings[id]) return modelSettings[id];
  let best = '';
  for (const k of Object.keys(modelSettings)) if (id.includes(k) && k.length > best.length) best = k;
  return best ? modelSettings[best] : null;
}

/**
 * Auto-compact window for a session: { value: number|'auto'|null, file, errors }.
 * Files from most to least specific, as Claude Code layers them; within one file a per-model value
 * replaces the top-level one. The first file that sets either decides.
 */
function compactWindow(model, cwd, home = os.homedir()) {
  const files = [];
  if (cwd) files.push(path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json'));
  files.push(path.join(home, '.claude', 'settings.json'));
  const errors = [];
  for (const file of files) {
    const s = readSettings(file);
    if (!s) continue;
    if (s.error) {
      errors.push(file);
      continue;
    }
    const m = modelEntry(s.json.modelSettings, model);
    const value = parseWindow(m && m.autoCompactWindow) || parseWindow(s.json.autoCompactWindow);
    if (value) return { value, file, errors };
  }
  return { value: null, file: null, errors };
}

module.exports = { compactWindow };
