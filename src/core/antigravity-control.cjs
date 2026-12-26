'use strict';
// Clean Antigravity process control used by the thin service launcher.
// Strictly scopes discovery and shutdown to ExecutablePath inside the target installDir.
// Uses archive-fs (original-fs inside Electron) so app.asar is treated as a real file,
// never as a virtual asar directory.
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('./archive-fs.cjs');

const ANTIGRAVITY_PROCESSES = ['Antigravity.exe', 'language_server.exe', 'language_server_windows_x64.exe'];

function normalizeInstallRoot(installDir) {
  if (typeof installDir !== 'string' || !installDir.trim()) return '';
  let resolved = path.resolve(installDir.trim());
  if (path.basename(resolved).toLowerCase() === 'resources') resolved = path.dirname(resolved);
  return resolved.replace(/[\\/]+$/, '');
}

function installRootPrefixes(installDir) {
  const root = normalizeInstallRoot(installDir);
  if (!root) return [];
  const candidates = [root];
  try {
    if (typeof fs.realpathSync?.native === 'function') candidates.push(fs.realpathSync.native(root));
    else candidates.push(fs.realpathSync(root));
  } catch { /* Best effort canonical path. */ }
  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    const norm = path.resolve(c).replace(/\//g, '\\').replace(/\\+$/, '') + '\\';
    const key = norm.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(norm); }
  }
  return out;
}

function isInsidePrefixes(candidatePath, prefixes) {
  if (typeof candidatePath !== 'string' || !candidatePath) return false;
  const norm = candidatePath.replace(/\//g, '\\').toLowerCase();
  return prefixes.some(p => norm.startsWith(String(p).toLowerCase()));
}

function findAntigravityExecutable(installDir) {
  const root = normalizeInstallRoot(installDir);
  if (!root) return null;
  const candidates = [path.join(root, 'Antigravity.exe'), path.join(root, 'antigravity.exe')];
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return null;
}

function escapePsSingle(value) {
  return String(value || '').replace(/'/g, "''");
}

function findRunningAntigravityPids(installDir, {
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  const root = normalizeInstallRoot(installDir);
  if (!root) return [];
  if (platform !== 'win32') return [];
  const prefixes = installRootPrefixes(root);
  if (!prefixes.length) return [];
  const psPrefixes = prefixes.map(p => `'${escapePsSingle(p)}'`).join(', ');
  const lines = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    `$prefixes = @(${psPrefixes})`,
    '$items = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '  $ep = [string]$_.ExecutablePath',
    '  $cl = [string]$_.CommandLine',
    '  $hit = $false',
    '  foreach ($pfx in $prefixes) {',
    '    if ($ep -and $ep.StartsWith($pfx, [System.StringComparison]::OrdinalIgnoreCase)) { $hit = $true; break }',
    '    if (-not $ep -and $cl -and $cl.IndexOf($pfx, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $hit = $true; break }',
    '  }',
    '  $hit',
    '} | Select-Object @{N="pid";E={[int]$_.ProcessId}},@{N="name";E={[string]$_.Name}},@{N="executablePath";E={[string]$_.ExecutablePath}})',
    'if ($items.Count -gt 0) { ConvertTo-Json -InputObject $items -Compress }',
  ];
  const script = lines.join('\n');
  try {
    const raw = execFileSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 12000,
    });
    const text = String(raw || '').trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter(item => {
        if (!item || !Number.isInteger(Number(item.pid)) || Number(item.pid) <= 0) return false;
        if (Number(item.pid) === process.pid) return false;
        return isInsidePrefixes(item.executablePath, prefixes);
      })
      .map(item => ({ pid: Number(item.pid), name: String(item.name || ''), executablePath: String(item.executablePath) }));
  } catch {
    return [];
  }
}

function isAntigravityRunningForDir(installDir, options = {}) {
  return findRunningAntigravityPids(installDir, options).length > 0;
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

function defaultGracefulClose(pids, { platform = process.platform, execFileSyncImpl = execFileSync } = {}) {
  const valid = [...new Set((Array.isArray(pids) ? pids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!valid.length || platform !== 'win32') return { requested: 0 };
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `foreach ($id in @(${valid.join(',')})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() } }`,
  ].join('\n');
  try {
    execFileSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, stdio: 'ignore', timeout: 8000,
    });
  } catch { /* Graceful close is best effort before force PID fallback. */ }
  return { requested: valid.length };
}

function defaultKillPid(pid, { platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0 || num === process.pid) return { status: 1 };
  if (platform === 'win32') {
    return spawnSyncImpl('taskkill', ['/PID', String(num), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
  }
  try { process.kill(num, 'SIGKILL'); return { status: 0 }; } catch { return { status: 1 }; }
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function clearReadOnlyAttribute(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    if (!fs.existsSync(filePath)) return false;
    fs.chmodSync(filePath, 0o666);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks that app.asar can BOTH be opened for write AND renamed in place.
 * Rename-in-place probe is essential on Windows: an Electron handle without
 * FILE_SHARE_DELETE permits open('r+') while MoveFileExW/renameSync still fails with EPERM.
 */
function isAsarUnlocked(asarPath) {
  if (!asarPath || typeof asarPath !== 'string') return true;
  try {
    if (!fs.existsSync(asarPath)) return true;
  } catch { return false; }

  clearReadOnlyAttribute(asarPath);

  let fd = null;
  try {
    fd = fs.openSync(asarPath, 'r+');
  } catch (error) {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
    if (error && error.code === 'ENOENT') return false;
    return false;
  }
  try { fs.closeSync(fd); } catch { return false; }

  const probe = `${asarPath}.agava-lock-probe-${process.pid}`;
  let moved = false;
  try {
    fs.renameSync(asarPath, probe);
    moved = true;
  } catch (error) {
    if (moved) {
      try { fs.renameSync(probe, asarPath); } catch { /* ignore */ }
    }
    return false;
  } finally {
    if (moved) {
      try { fs.renameSync(probe, asarPath); } catch { return false; }
    }
  }
  return fs.existsSync(asarPath);
}

async function waitForAsarUnlocked(asarPath, {
  timeoutMs = 7500,
  pollMs = 150,
  isUnlockedImpl = isAsarUnlocked,
  waitImpl = sleep,
} = {}) {
  if (!asarPath) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    if (isUnlockedImpl(asarPath)) return true;
    if (Date.now() >= deadline) return false;
    await waitImpl(Math.max(0, pollMs));
  }
}

/**
 * Finds processes holding a lock on asarPath using Windows Restart Manager (rstrtmgr.dll).
 * Falls back to running Antigravity PIDs in installDir. Best-effort and concise.
 */
function findLockingProcesses(asarPath, {
  installDir = '',
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (!asarPath || platform !== 'win32') return [];
  const fullAsar = path.resolve(asarPath);
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$ErrorActionPreference = "Stop"',
    'try {',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class AgavaRm {',
    '  [StructLayout(LayoutKind.Sequential)] public struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct RM_PROCESS_INFO {',
    '    public RM_UNIQUE_PROCESS Process; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;',
    '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName; public int ApplicationType; public uint AppStatus; public uint TSSessionId; [MarshalAs(UnmanagedType.Bool)] public bool bRestartable; }',
    '  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] public static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);',
    '  [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint pSessionHandle);',
    '  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] public static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames, uint nApplications, RM_UNIQUE_PROCESS[] rgApplications, uint nServices, string[] rgsServiceNames);',
    '  [DllImport("rstrtmgr.dll")] public static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);',
    '}',
    '"@',
    '$sess = 0',
    '$key = [Guid]::NewGuid().ToString("N")',
    'if ([AgavaRm]::RmStartSession([ref]$sess, 0, $key) -ne 0) { throw "RmStartSession failed" }',
    'try {',
    '  $files = @(' + `'${escapePsSingle(fullAsar)}'` + ') ',
    '  $rc = [AgavaRm]::RmRegisterResources($sess, 1, $files, 0, $null, 0, $null)',
    '  if ($rc -ne 0) { throw "RmRegisterResources failed" }',
    '  $needed = 0; $count = 0; $reasons = 0',
    '  [void][AgavaRm]::RmGetList($sess, [ref]$needed, [ref]$count, $null, [ref]$reasons)',
    '  if ($needed -gt 0) {',
    '    $arr = New-Object "AgavaRm+RM_PROCESS_INFO[]" $needed',
    '    $count = $needed',
    '    $rc = [AgavaRm]::RmGetList($sess, [ref]$needed, [ref]$count, $arr, [ref]$reasons)',
    '    if ($rc -eq 0) { $arr | Select-Object @{N="pid";E={[int]$_.Process.dwProcessId}},@{N="name";E={[string]$_.strAppName}} | ConvertTo-Json -Compress }',
    '  }',
    '} finally { [void][AgavaRm]::RmEndSession($sess) }',
    '} catch {}',
  ].join('\n');
  try {
    const raw = String(execFileSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 7000,
    }) || '').trim();
    const parsed = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      const pid = Number(item?.pid);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || seen.has(pid)) continue;
      seen.add(pid);
      out.push({ pid, name: String(item?.name || '').slice(0, 80) });
    }
    if (out.length) return out;
  } catch { /* Fall back to directory PIDs below. */ }
  if (installDir) {
    return findRunningAntigravityPids(installDir, { platform, execFileSyncImpl }).map(p => ({ pid: p.pid, name: p.name }));
  }
  return [];
}

function formatLockHolderSuffix(holders) {
  const list = Array.isArray(holders) ? holders.filter(h => h && h.pid) : [];
  if (!list.length) return '';
  const parts = list.slice(0, 3).map(h => `${h.name || 'process'} (PID ${h.pid})`);
  return ` Locked by: ${parts.join(', ')}.`;
}

async function stopAntigravity({
  installDir = '',
  platform = process.platform,
  killImpl,
  findPidsImpl,
  gracefulCloseImpl,
  killPidImpl,
  isRunningImpl,
  isUnlockedImpl = isAsarUnlocked,
  findLockersImpl,
  asarPath = '',
  waitImpl = sleep,
  pollMs = 200,
  gracefulMs = 2500,
  timeoutMs = 14000,
  processes = ANTIGRAVITY_PROCESSES,
} = {}) {
  const effectiveAsar = asarPath || (installDir ? path.join(normalizeInstallRoot(installDir), 'resources', 'app.asar') : '');
  if (effectiveAsar) clearReadOnlyAttribute(effectiveAsar);
  const killed = [];
  const hasScopedDir = Boolean(installDir && normalizeInstallRoot(installDir));
  const useScopedPids = typeof killImpl !== 'function' && (typeof findPidsImpl === 'function' || (hasScopedDir && platform === 'win32'));

  const onLockedTimeout = () => {
    let holders = [];
    try {
      holders = (typeof findLockersImpl === 'function' ? findLockersImpl(effectiveAsar) : findLockingProcesses(effectiveAsar, { installDir, platform })) || [];
    } catch { holders = []; }
    const suffix = formatLockHolderSuffix(holders);
    return new Error(`app.asar is locked (EPERM). Close Antigravity completely and try again.${suffix}`);
  };

  if (useScopedPids) {
    const discover = typeof findPidsImpl === 'function'
      ? () => findPidsImpl(installDir)
      : () => findRunningAntigravityPids(installDir, { platform });
    const graceful = typeof gracefulCloseImpl === 'function'
      ? gracefulCloseImpl
      : (pids => defaultGracefulClose(pids, { platform }));
    const killPid = typeof killPidImpl === 'function'
      ? killPidImpl
      : (pid => defaultKillPid(pid, { platform }));

    const runningNow = () => {
      const pids = discover();
      if (Array.isArray(pids) && pids.length > 0) return pids;
      if (typeof isRunningImpl === 'function') {
        try { return isRunningImpl() ? [{ pid: 0, name: 'Antigravity.exe' }] : []; } catch { return []; }
      }
      return [];
    };

    const initial = discover();
    if (initial.length > 0) {
      try { graceful(initial.map(p => p.pid)); } catch { /* Proceed to polling and force fallback. */ }
      const gracefulDeadline = Date.now() + Math.max(0, gracefulMs);
      while (pollMs > 0 && Date.now() < gracefulDeadline) {
        const left = discover();
        if (left.length === 0) break;
        await waitImpl(pollMs);
      }
      const remaining = discover();
      for (const proc of remaining) {
        if (!proc || !Number.isInteger(Number(proc.pid)) || Number(proc.pid) <= 0) continue;
        try {
          const result = killPid(Number(proc.pid), proc);
          if (result && (result.status === 0 || result.status === undefined)) killed.push(String(proc.pid));
        } catch { /* Individual PID may have already exited. */ }
      }
    }

    const deadline = Date.now() + Math.max(0, timeoutMs);
    let attempts = 0;
    for (;;) {
      attempts++;
      const stillRunning = runningNow();
      const running = stillRunning.length > 0;
      if (effectiveAsar && !running) clearReadOnlyAttribute(effectiveAsar);
      const unlocked = effectiveAsar ? Boolean(isUnlockedImpl(effectiveAsar)) : true;
      if (!running && unlocked) return { stopped: true, killed, attempts };
      if (pollMs <= 0 || Date.now() >= deadline) {
        throw running
          ? new Error('app.asar is locked (EPERM): could not close Antigravity processes in time. Close Antigravity manually and try again.' + formatLockHolderSuffix(stillRunning))
          : onLockedTimeout();
      }
      // Retry killing any straggler PIDs that respawned or lingered strictly in installDir.
      if (running && attempts > 3 && attempts % 3 === 0) {
        for (const proc of stillRunning) {
          if (proc && Number.isInteger(Number(proc.pid)) && Number(proc.pid) > 0) {
            try {
              const result = killPid(Number(proc.pid), proc);
              if (result && (result.status === 0 || result.status === undefined)) {
                const idStr = String(proc.pid);
                if (!killed.includes(idStr)) killed.push(idStr);
              }
            } catch { /* ignore */ }
          }
        }
      }
      await waitImpl(pollMs);
    }
  }

  // Backward-compatible path when callers explicitly inject killImpl or omit installDir.
  const kill = typeof killImpl === 'function' ? killImpl : (image => defaultKill(platform, image));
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
    const unlocked = effectiveAsar ? Boolean(isUnlockedImpl(effectiveAsar)) : true;
    if (!running && unlocked) return { stopped: true, killed, attempts };
    if (pollMs <= 0 || Date.now() >= deadline) {
      throw running
        ? new Error('Could not close Antigravity processes in time. Close Antigravity manually and try again.')
        : onLockedTimeout();
    }
    await waitImpl(pollMs);
  }
}

function launchAntigravity(installDir, { spawnImpl } = {}) {
  const executable = findAntigravityExecutable(installDir);
  if (!executable) throw new Error('Antigravity.exe was not found in the install directory. Choose the Antigravity installation folder first.');
  const spawnFn = typeof spawnImpl === 'function' ? spawnImpl : spawn;
  const child = spawnFn(executable, [], { detached: true, stdio: 'ignore', cwd: path.dirname(executable), windowsHide: false });
  if (child && typeof child.unref === 'function') child.unref();
  return { launched: true, executable, pid: child?.pid ?? null };
}

async function restartAntigravity(installDir, {
  platform = process.platform,
  killImpl,
  findPidsImpl,
  gracefulCloseImpl,
  killPidImpl,
  spawnImpl,
  delayMs = 350,
  waitImpl = sleep,
  processes = ANTIGRAVITY_PROCESSES,
} = {}) {
  const executable = findAntigravityExecutable(installDir);
  if (!executable) throw new Error('Antigravity.exe was not found in the install directory. Choose the Antigravity installation folder first.');
  const stopResult = await stopAntigravity({
    installDir,
    platform,
    killImpl,
    findPidsImpl,
    gracefulCloseImpl,
    killPidImpl,
    waitImpl,
    processes,
    gracefulMs: 1500,
    timeoutMs: 12000,
  });
  if (delayMs > 0) await waitImpl(delayMs);
  const launched = launchAntigravity(installDir, { spawnImpl });
  return { restarted: true, executable: launched.executable, killed: stopResult.killed || [], pid: launched.pid };
}

module.exports = {
  ANTIGRAVITY_PROCESSES,
  normalizeInstallRoot,
  installRootPrefixes,
  findAntigravityExecutable,
  findRunningAntigravityPids,
  isAntigravityRunningForDir,
  isAsarUnlocked,
  clearReadOnlyAttribute,
  waitForAsarUnlocked,
  findLockingProcesses,
  stopAntigravity,
  launchAntigravity,
  restartAntigravity,
};
