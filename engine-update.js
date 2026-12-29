// Updates the installed app's Electron/Chromium straight from Electron's official releases
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { execFile, spawn } = require('child_process');
const execFileAsync = promisify(execFile);

// Waits for the app to close, swaps in the new engine, and puts the old one back if it will not start
const SWAP_SCRIPT = `
param($AppPid, $NewDir, $AppDir, $Exe, $Marker, $Backup)
$ErrorActionPreference = 'Stop'
function Stop-App {
  Get-Process | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}
$swapped = @()
try {
  Wait-Process -Id $AppPid -Timeout 30 -ErrorAction SilentlyContinue
  Stop-App
  New-Item -ItemType Directory -Force -Path $Backup | Out-Null
  foreach ($item in Get-ChildItem -LiteralPath $NewDir) {
    $target = Join-Path $AppDir $item.Name
    if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $Backup }
    $swapped += $item.Name
    Copy-Item -LiteralPath $item.FullName -Destination $target -Recurse
  }
  Remove-Item -LiteralPath $Marker -ErrorAction SilentlyContinue
  Start-Process -FilePath $Exe
  for ($i = 0; $i -lt 90 -and -not (Test-Path -LiteralPath $Marker); $i++) { Start-Sleep -Seconds 1 }
  if (-not (Test-Path -LiteralPath $Marker)) { throw 'The new version did not start' }
} catch {
  Stop-App
  foreach ($name in $swapped) {
    $target = Join-Path $AppDir $name
    Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
    $old = Join-Path $Backup $name
    if (Test-Path -LiteralPath $old) { Move-Item -LiteralPath $old -Destination $target }
  }
  Start-Process -FilePath $Exe
}
`;

async function download(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'multi-site-workspace' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

let running = false;

// Returns a message for the Settings page. "Installing..." means the app is about to restart.
module.exports = async function updateEngine({ app, compareVersions, beforeQuit }) {
  if (running) return 'Installing update, please wait...';
  running = true;
  try {
    // "latest" is Electron's newest stable release, never a beta
    const release = JSON.parse(await download('https://api.github.com/repos/electron/electron/releases/latest'));
    const version = String(release.tag_name).replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Unexpected version ' + version);
    if (compareVersions(version, process.versions.electron) <= 0) {
      running = false;
      return 'You have the newest version';
    }

    const base = `https://github.com/electron/electron/releases/download/v${version}/`;
    const zipName = `electron-v${version}-win32-${process.arch}.zip`;
    const sums = (await download(base + 'SHASUMS256.txt')).toString('utf8');
    const line = sums.split('\n').map(l => l.trim()).find(l => l.endsWith('*' + zipName));
    if (!line) throw new Error('No checksum for ' + zipName);
    const zip = await download(base + zipName);
    if (crypto.createHash('sha256').update(zip).digest('hex') !== line.split(' ')[0]) {
      throw new Error('Download did not match its checksum');
    }

    const work = fs.mkdtempSync(path.join(app.getPath('temp'), 'workspace-engine-'));
    const zipPath = path.join(work, zipName);
    const newDir = path.join(work, 'new');
    fs.writeFileSync(zipPath, zip);
    await execFileAsync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Expand-Archive -LiteralPath $env:ENGINE_ZIP -DestinationPath $env:ENGINE_DIR -Force'
    ], { env: { ...process.env, ENGINE_ZIP: zipPath, ENGINE_DIR: newDir } });

    const exe = process.execPath;
    fs.renameSync(path.join(newDir, 'electron.exe'), path.join(newDir, path.basename(exe)));
    // Your app's own files live in "resources", so that folder is never replaced
    fs.rmSync(path.join(newDir, 'resources'), { recursive: true, force: true });

    const script = path.join(work, 'swap.ps1');
    fs.writeFileSync(script, SWAP_SCRIPT);
    const quote = (value) => `"${value}"`;
    const args = [
      '-AppPid', process.pid,
      '-NewDir', quote(newDir),
      '-AppDir', quote(path.dirname(exe)),
      '-Exe', quote(exe),
      '-Marker', quote(path.join(app.getPath('userData'), 'engine-ok')),
      '-Backup', quote(path.join(work, 'old'))
    ].join(' ');

    await beforeQuit();
    // "start" lets the script keep running after the app has closed
    spawn('cmd.exe', ['/d', '/s', '/c',
      `"start "" /min powershell -NoProfile -ExecutionPolicy Bypass -File ${quote(script)} ${args}"`
    ], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();

    setTimeout(() => app.quit(), 1500);
    return 'Installing update, the app will reopen...';
  } catch (e) {
    running = false;
    console.error('Update failed:', e.message);
    return 'Update failed. Check your internet and try again.';
  }
};
