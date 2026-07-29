import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.join(__dirname, '../dist');

function cleanDirRecursive(dir) {
  if (!fs.existsSync(dir)) return;
  
  const items = fs.readdirSync(dir);
  for (const item of items) {
    const itemPath = path.join(dir, item);
    const stat = fs.statSync(itemPath);
    if (stat.isDirectory()) {
      cleanDirRecursive(itemPath);
      fs.rmdirSync(itemPath);
    } else {
      fs.unlinkSync(itemPath);
    }
  }
}

if (fs.existsSync(distPath)) {
  console.log('[clean-dist] Removing dist directory content...');
  try {
    cleanDirRecursive(distPath);
    fs.rmdirSync(distPath);
    console.log('[clean-dist] Dist directory cleaned successfully.');
  } catch (err) {
    console.error('[clean-dist] Failed to clean dist directory:', err.message);
    process.exit(1);
  }
}
