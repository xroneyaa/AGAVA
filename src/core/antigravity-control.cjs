'use strict';
// Clean Antigravity process control used by the thin service launcher.
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const ANTIGRAVITY_PROCESSES = ['Antigravity.exe', 'language_server.exe', 'language_server_windows_x64.exe'];

function findAntigravityExecutable(installDir) {
  if (typeof installDir !== 'string' || !installDir.trim()) return null;
  const root = path.resolve(installDir.trim());
  const candidates = [path.join(root, 'Antigravity.exe'), path.join(root, 'antigravity.exe')];
  if (path.basename(root).toLowerCase() === 'resources') candidates.push(path.join(path.dirname(root), 'Antigravity.exe'));
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return null;
}

function defaultKill(platform, imageName) {
  if (platform === 'win32') {
    return spawnSync('taskkill', ['/IM', imageName, '/F', '/T'], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
  }
  if (platform === 'darwin' || platform === 'linux') {
    const name = imageName.replace(/\.exe$/i, '');
    return spawnSync('pkill', ['-f', name], { stdio: 'ignore', timeout: 15000 });
  }
  return { status: 0 };
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function isAsarUnlocked(asarPath) {
  if (!asarPath || typeof asarPath !== 'string') return true;
  try {
    if (!fs.existsSync(asarPath)) return true;
    const fd = fs.openSync(asarPath, 'r+');
    fs.closeSync(fd);
    return true;
  } catch (error) {
    if (error && (error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES')) return false;
    return true;
  }
}

async function stopAntigravity({
  platform = process.platform,
  killImpl,
  isRunningImpl,
  isUnlockedImpl = isAsarUnlocked,
  asarPath = '',
  waitImpl = sleep,
  pollMs = 200,
  timeoutMs = 10000,
  processes = ANTIGRAVITY_PROCESSES,
} = {}) {
  const kill = typeof killImpl === 'function' ? killImpl : (image => defaultKill(platform, image));
  const killed = [];
  for (const image of processes) {
    try {
      const result = kill(image);
      if (result && (result.status === 0 || result.status === undefined)) killed.push(image);
    } catch { /* A process that is not running or access denied should not block other process names. */ }
  }
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let attempts = 0;
  for (;;) {
    attempts++;
    let running = false;
    if (typeof isRunningImpl === 'function') {
      try { running = Boolean(isRunningImpl()); } catch { running = false; }
    }
    const unlocked = asarPath ? Boolean(isUnlockedImpl(asarPath)) : true;
    if (!running && unlocked) return { stopped: true, killed, attempts };
    if (pollMs <= 0 || Date.now() >= deadline) {
      throw new Error(running
        ? 'Timed out waiting for Antigravity processes to close. Close Antigravity manually and try again.'
        : 'Timed out waiting for app.asar to be unlocked. Close Antigravity manually and try again.');
    }
    await waitImpl(pollMs);
  }
}

async function restartAntigravity(installDir, {
  platform = process.platform,
  killImpl,
  spawnImpl,
  delayMs = 350,
  waitImpl = sleep,
  processes = ANTIGRAVITY_PROCESSES,
} = {}) {
  const executable = findAntigravityExecutable(installDir);
  if (!executable) throw new Error('Antigravity.exe was not found in the install directory. Choose the Antigravity installation folder first.');
  const kill = typeof killImpl === 'function' ? killImpl : (image => defaultKill(platform, image));
  const killed = [];
  for (const image of processes) {
    try { const result = kill(image); if (result && (result.status === 0 || result.status === undefined)) killed.push(image); }
    catch { /* A process that is not running or access denied should not block other process names. */ }
  }
  if (delayMs > 0) await waitImpl(delayMs);
  const spawnFn = typeof spawnImpl === 'function' ? spawnImpl : spawn;
  const child = spawnFn(executable, [], { detached: true, stdio: 'ignore', cwd: path.dirname(executable), windowsHide: false });
  if (child && typeof child.unref === 'function') child.unref();
  return { restarted: true, executable, killed, pid: child?.pid ?? null };
}

module.exports = { ANTIGRAVITY_PROCESSES, findAntigravityExecutable, isAsarUnlocked, stopAntigravity, restartAntigravity };
