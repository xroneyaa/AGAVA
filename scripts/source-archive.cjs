'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ENTRIES = ['src', 'test', 'scripts', 'docs', '.github', 'package.json', 'package-lock.json', 'LICENSE', 'README.md', 'CHANGELOG.md', 'NOTICE.md', '.gitignore'];
const FORBIDDEN = /^(?:\.env(?:\..*)?|config\.json|runtime\.json|presets\.json|manager-preferences\.json|responses-adapter(?:-runtime)?\.json|local-hotfix\.cjs|.*\.(?:asar|pem|key|backup|bak|exe|msi|log))$/i;
const EXTENSIONS = new Set(['.cjs', '.js', '.html', '.css', '.md', '.json', '.yaml', '.yml', '.png', '.ico']);
const ROOT_FILES = new Set(ENTRIES.filter(name => !['src', 'test', 'scripts', 'docs', '.github'].includes(name)));

function allowedFile(file) {
  return !FORBIDDEN.test(path.basename(file)) && (EXTENSIONS.has(path.extname(file).toLowerCase()) || ROOT_FILES.has(path.basename(file)));
}

function stageSource(root, stage, version) {
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw new Error('Invalid source archive version.');
  // Only delete our own dedicated version folder, never an arbitrary user path.
  const directory = path.join(stage, `source-${version}`);
  fs.rmSync(directory, { recursive: true, force: true });
  const source = path.join(directory, `AGAVA-${version}`);
  fs.mkdirSync(source, { recursive: true });
  const filter = file => {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error('Source archive does not accept symbolic links.');
    return stat.isDirectory() || allowedFile(file);
  };
  // Explicit root allowlist: no user profiles, old machine-specific launchers,
  // installed Google ASAR, downloaded toolchains, build output or Git metadata.
  for (const entry of ENTRIES) {
    const from = path.join(root, entry);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(source, entry), { recursive: true, filter });
  }
  return source;
}

function createSourceArchive(root = path.resolve(__dirname, '..')) {
  if (process.platform !== 'win32') throw new Error('The source ZIP helper currently requires Windows Compress-Archive.');
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const source = stageSource(root, path.join(root, '.stage'), version);
  const output = path.join(root, 'release', `AGAVA-${version}-source.zip`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  if (fs.existsSync(output)) fs.unlinkSync(output);
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; Compress-Archive -LiteralPath ${quote(source)} -DestinationPath ${quote(output)} -CompressionLevel Optimal`],
  { windowsHide: true, stdio: 'inherit' });
  return output;
}

if (require.main === module) console.log(createSourceArchive());
module.exports = { stageSource, createSourceArchive, allowedFile };
