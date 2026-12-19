import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'src');
const distDir = path.join(rootDir, 'dist');

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

if (!existsSync(srcDir)) {
  console.error(`Build failed: source directory not found: ${srcDir}`);
  process.exit(1);
}

// Keep dist/ directory inode intact so active Docker bind mounts see updates immediately.
mkdirSync(distDir, { recursive: true, mode: 0o755 });
chmodSync(distDir, 0o755);

for (const entry of readdirSync(distDir)) {
  rmSync(path.join(distDir, entry), { recursive: true, force: true });
}

let dirCount = 1;
let fileCount = 0;

function copyDirRecursive(fromDir, toDir) {
  const entries = readdirSync(fromDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;

    const srcPath = path.join(fromDir, entry.name);
    const destPath = path.join(toDir, entry.name);

    if (entry.isDirectory()) {
      mkdirSync(destPath, { recursive: true, mode: 0o755 });
      chmodSync(destPath, 0o755);
      dirCount += 1;
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      copyFileSync(srcPath, destPath);
      chmodSync(destPath, 0o644);
      fileCount += 1;
    } else {
      throw new Error(`Unsupported filesystem entry in src/: ${srcPath}`);
    }
  }
}

copyDirRecursive(srcDir, distDir);
console.log(`Built dist/ from src/: ${fileCount} file(s), ${dirCount} director(y/ies) (0755/0644).`);
