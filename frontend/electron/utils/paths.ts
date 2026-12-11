/**
 * @file
 * Shared Electron path resolution helpers.
 */
import fs from 'node:fs';
import path from 'node:path';
import { app, nativeImage } from 'electron';

/**
 * Resolves the `public` assets directory for both dev/unpackaged and packaged Electron builds.
 * Checks `../public` first (bundled `dist-electron/main.js`) and falls back to
 * `../../public` when imported unbundled (e.g., from `electron/services/` in unit tests).
 */
export function resolvePublicDir(dirname: string): string {
    if (process.env.VITE_DEV_SERVER_URL || app?.isPackaged === false) {
        const bundledPublicDir = path.resolve(dirname, '..', 'public');
        if (fs.existsSync(bundledPublicDir)) {
            return bundledPublicDir;
        }

        const unbundledPublicDir = path.resolve(dirname, '../../public');
        if (fs.existsSync(unbundledPublicDir)) {
            return unbundledPublicDir;
        }

        return bundledPublicDir;
    }

    return path.join(process.resourcesPath, 'public');
}

/**
 * Resolves the application window/taskbar icon file path.
 * Prefers `vault-icon.ico` on Windows (`win32`) so Electron/Windows loads all
 * multi-resolution icon frames natively from disk, falling back to `vault-icon.png`.
 */
export function resolveWindowIconPath(
    publicDir: string,
    platform: NodeJS.Platform = process.platform
): string | undefined {
    const iconNames = platform === 'win32'
        ? ['vault-icon.ico', 'vault-icon.png']
        : ['vault-icon.png', 'vault-icon.ico'];

    for (const name of iconNames) {
        const iconPath = path.join(publicDir, name);
        if (!fs.existsSync(iconPath)) {
            continue;
        }
        const img = nativeImage.createFromPath(iconPath);
        if (!img.isEmpty()) {
            return iconPath;
        }
    }

    return undefined;
}
