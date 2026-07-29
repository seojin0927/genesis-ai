import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Find powershell path
let psPath = 'powershell.exe';

if (process.platform === 'win32') {
  const windir = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const standardPsPath = path.join(windir, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  if (fs.existsSync(standardPsPath)) {
    psPath = standardPsPath;
  }
}

const scriptPath = path.join(__dirname, 'build-genesis.ps1');

console.log(`[build-genesis-wrapper] Running powershell from: ${psPath}`);

const child = spawn(psPath, [
  '-NoProfile',
  '-ExecutionPolicy',
  'Bypass',
  '-File',
  scriptPath
], {
  stdio: 'inherit' // Use inherit to avoid deadlocks/hangs on Windows
});

child.on('close', (code) => {
  process.exit(code || 0);
});

child.on('error', (err) => {
  console.error('[build-genesis-wrapper] Failed to start powershell process:', err.message);
  process.exit(1);
});
