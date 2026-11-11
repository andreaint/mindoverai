// Recent projects (~/.mindover/recent.json), the native folder picker the
// canvas uses to choose a project, and launching Claude Code in it (DESIGN §2).

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// MINDOVER_HOME moves it (tests).
const RECENT_FILE = path.join(process.env.MINDOVER_HOME || path.join(os.homedir(), '.mindover'), 'recent.json');
const RECENT_MAX = 10;

export function readRecent() {
  try {
    const list = JSON.parse(fs.readFileSync(RECENT_FILE, 'utf8'));
    return Array.isArray(list) ? list.filter((p) => typeof p?.path === 'string') : [];
  } catch {
    return [];
  }
}

export function addRecent(root) {
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const list = [
    { path: root, name: path.basename(root), opened: new Date().toISOString() },
    ...readRecent().filter((p) => key(p.path) !== key(root)),
  ].slice(0, RECENT_MAX);
  try {
    fs.mkdirSync(path.dirname(RECENT_FILE), { recursive: true });
    fs.writeFileSync(RECENT_FILE, `${JSON.stringify(list, null, 2)}\n`);
  } catch {
    // not fatal: the list just isn't remembered
  }
  return list;
}

// The platform's folder dialog. Resolves the chosen path, or null when it was
// cancelled or there is no dialog to show.
export function pickFolder() {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-STA', '-Command', [
          'Add-Type -AssemblyName System.Windows.Forms;',
          // A hidden TopMost owner keeps the dialog in front of the browser.
          '$owner = New-Object System.Windows.Forms.Form -Property @{TopMost=$true; ShowInTaskbar=$false};',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
          '$d.Description = "Open a project in Mindover";',
          'if ($d.ShowDialog($owner) -eq "OK") { [Console]::Out.Write($d.SelectedPath) }',
        ].join(' ')]]
      : process.platform === 'darwin'
        ? ['osascript', ['-e', 'POSIX path of (choose folder with prompt "Open a project in Mindover")']]
        : ['zenity', ['--file-selection', '--directory', '--title=Open a project in Mindover']];
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: false, timeout: 10 * 60 * 1000 }, (err, stdout) => {
      const chosen = String(stdout ?? '').trim();
      resolve(err || !chosen ? null : chosen.replace(/[\\/]$/, '') || chosen);
    });
  });
}

// Claude Code's config folder for a project: a sibling `<folder>.claude`, so
// each project keeps its own sessions and memory.
export function claudeConfigDir(root) {
  return `${root.replace(/[\\/]$/, '')}.claude`;
}

// Opens a terminal window running `claude` in the project folder. Resolves
// null once it started, or an error message.
export function launchClaude(root) {
  const configDir = claudeConfigDir(root);
  try {
    fs.mkdirSync(configDir, { recursive: true });
  } catch (err) {
    return Promise.resolve(`Can't create ${configDir}: ${err.message}`);
  }
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
  const sh = (s) => `'${s.replace(/'/g, `'\\''`)}'`; // POSIX single quotes
  const script = `cd ${sh(root)} && CLAUDE_CONFIG_DIR=${sh(configDir)} claude`;
  const [cmd, args] =
    process.platform === 'win32'
      ? // `start` takes the first quoted argument as the window title (Node
        // quotes it for the space); `cmd /k` keeps the window if claude exits.
        ['cmd.exe', ['/c', 'start', 'Claude Code', 'cmd', '/k', 'claude']]
      : process.platform === 'darwin'
        ? ['osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(script)}`, '-e', 'tell application "Terminal" to activate']]
        : ['x-terminal-emulator', ['-e', 'sh', '-c', script]];
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: root, env, detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', (err) => resolve(`Couldn't start a terminal (${cmd}): ${err.message}`));
    child.once('spawn', () => {
      child.unref();
      resolve(null);
    });
  });
}
