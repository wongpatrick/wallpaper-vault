/**
 * @file
 * Unit tests for Electron public directory and window icon resolution helpers.
 */
// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockApp, createFromPathSpy } = vi.hoisted(() => ({
    mockApp: { isPackaged: true },
    createFromPathSpy: vi.fn(),
}));

vi.mock('electron', () => ({
    app: mockApp,
    nativeImage: {
        createFromPath: createFromPathSpy,
    },
}));

import { resolvePublicDir, resolveWindowIconPath } from './paths';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '../..');
const expectedPublicDir = path.join(frontendRoot, 'public');

describe('resolvePublicDir', () => {
    const originalViteDevUrl = process.env.VITE_DEV_SERVER_URL;
    const originalResourcesPath = process.resourcesPath;

    beforeEach(() => {
        mockApp.isPackaged = true;
    });

    afterEach(() => {
        if (originalViteDevUrl === undefined) {
            delete process.env.VITE_DEV_SERVER_URL;
        } else {
            process.env.VITE_DEV_SERVER_URL = originalViteDevUrl;
        }
        Object.defineProperty(process, 'resourcesPath', {
            value: originalResourcesPath,
            configurable: true,
        });
        vi.restoreAllMocks();
    });

    it('resolves frontend/public when VITE_DEV_SERVER_URL is set', () => {
        process.env.VITE_DEV_SERVER_URL = 'http://localhost:5173';
        const distElectronDir = path.join(frontendRoot, 'dist-electron');

        expect(resolvePublicDir(distElectronDir)).toBe(expectedPublicDir);
    });

    it('resolves frontend/public in unpackaged runs when VITE_DEV_SERVER_URL is unset', () => {
        delete process.env.VITE_DEV_SERVER_URL;
        mockApp.isPackaged = false;
        const distElectronDir = path.join(frontendRoot, 'dist-electron');

        expect(resolvePublicDir(distElectronDir)).toBe(expectedPublicDir);
    });

    it('resolves process.resourcesPath/public in packaged builds', () => {
        delete process.env.VITE_DEV_SERVER_URL;
        mockApp.isPackaged = true;
        const fakeResourcesPath = path.join(frontendRoot, 'fake-resources');
        Object.defineProperty(process, 'resourcesPath', {
            value: fakeResourcesPath,
            configurable: true,
        });

        expect(resolvePublicDir(__dirname)).toBe(path.join(fakeResourcesPath, 'public'));
    });
});

describe('resolveWindowIconPath', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('prefers vault-icon.ico on win32 when both icons exist', () => {
        const icoImage = { isEmpty: () => false };
        createFromPathSpy.mockReturnValue(icoImage);

        const iconPath = resolveWindowIconPath(expectedPublicDir, 'win32');

        expect(createFromPathSpy).toHaveBeenCalledTimes(1);
        expect(createFromPathSpy).toHaveBeenCalledWith(path.join(expectedPublicDir, 'vault-icon.ico'));
        expect(iconPath).toBe(path.join(expectedPublicDir, 'vault-icon.ico'));
    });

    it('prefers vault-icon.png on non-Windows platforms', () => {
        const pngImage = { isEmpty: () => false };
        createFromPathSpy.mockReturnValue(pngImage);

        const iconPath = resolveWindowIconPath(expectedPublicDir, 'linux');

        expect(createFromPathSpy).toHaveBeenCalledTimes(1);
        expect(createFromPathSpy).toHaveBeenCalledWith(path.join(expectedPublicDir, 'vault-icon.png'));
        expect(iconPath).toBe(path.join(expectedPublicDir, 'vault-icon.png'));
    });

    it('falls back to vault-icon.png on win32 if vault-icon.ico decodes empty', () => {
        const emptyImage = { isEmpty: () => true };
        const pngImage = { isEmpty: () => false };
        createFromPathSpy
            .mockReturnValueOnce(emptyImage)
            .mockReturnValueOnce(pngImage);

        const iconPath = resolveWindowIconPath(expectedPublicDir, 'win32');

        expect(createFromPathSpy).toHaveBeenNthCalledWith(1, path.join(expectedPublicDir, 'vault-icon.ico'));
        expect(createFromPathSpy).toHaveBeenNthCalledWith(2, path.join(expectedPublicDir, 'vault-icon.png'));
        expect(iconPath).toBe(path.join(expectedPublicDir, 'vault-icon.png'));
    });

    it('returns undefined when no icon files exist in publicDir', () => {
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);

        const iconPath = resolveWindowIconPath(path.join(frontendRoot, 'non-existent-public'), 'win32');

        expect(createFromPathSpy).not.toHaveBeenCalled();
        expect(iconPath).toBeUndefined();
    });
});
