import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = join(rootDir, 'dist');
const releaseDir = join(rootDir, 'release');

const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version ?? '1.0.0';
const zipName = `star-cineplex-autobooker-v${version}.zip`;
const zipPath = join(releaseDir, zipName);

const requiredFiles = [
  'manifest.json',
  'background.js',
  'content.js',
  'sidepanel.html',
  'icons/icon-16.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
];

for (const rel of requiredFiles) {
  const full = join(distDir, rel);
  if (!existsSync(full)) {
    throw new Error(`Missing required build artifact in dist/: ${rel}. Run "npm run build" first.`);
  }
}

mkdirSync(releaseDir, { recursive: true });
if (existsSync(zipPath)) {
  rmSync(zipPath, { force: true });
}

if (process.platform === 'win32') {
  const psScript = `Compress-Archive -Path "${join(distDir, '*')}" -DestinationPath "${zipPath}" -Force`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    stdio: 'inherit',
  });
} else {
  execFileSync('zip', ['-r', zipPath, '.'], { cwd: distDir, stdio: 'inherit' });
}

const sizeKb = Math.round(statSync(zipPath).size / 1024);
console.log(`\nCreated shareable extension archive: ${zipPath} (${sizeKb} KB)`);
console.log('To install in Chrome:');
console.log('  1. Open chrome://extensions and enable "Developer mode" (top-right).');
console.log('  2. Drag & drop the .zip onto chrome://extensions, OR extract it and click "Load unpacked".');
