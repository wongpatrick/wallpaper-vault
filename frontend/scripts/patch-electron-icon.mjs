/**
 * @file
 * Patches the local Electron development binary (`electron.exe`) on Windows with
 * `public/vault-icon.ico` so the Windows 11 taskbar displays the app icon
 * instead of the default Electron atom icon during `npm run dev`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

function main() {
    if (process.platform !== 'win32') {
        return;
    }

    const electronExe = path.join(frontendRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
    const iconPath = path.join(frontendRoot, 'public', 'vault-icon.ico');
    const rceditExe = path.join(
        frontendRoot,
        'node_modules',
        'electron-winstaller',
        'vendor',
        'rcedit.exe'
    );

    if (!fs.existsSync(electronExe) || !fs.existsSync(iconPath) || !fs.existsSync(rceditExe)) {
        return;
    }

    try {
        execFileSync(rceditExe, [electronExe, '--set-icon', iconPath], {
            stdio: 'pipe',
        });
        console.log('[patch-electron-icon] Updated electron.exe icon to public/vault-icon.ico');
    } catch (error) {
        const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
            `[patch-electron-icon] Could not patch electron.exe (it may currently be running): ${stderr || message}`.trim()
        );
    }
}

main();
