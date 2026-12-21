/**
 * @file
 * Unit tests for VaultRegistryManager self-contained local vault operations.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAIN_VAULT_PORT = 8000;
const LOCAL_VAULT_PORT = 43210;
const RETRY_VAULT_PORT = 43211;

let mockUserDataDir = '';

vi.mock('electron', () => ({
    app: {
        getPath: () => mockUserDataDir,
        getAppPath: () => process.cwd(),
    },
}));

import { VaultRegistryManager } from './vaultRegistry';
import type { LocalVaultSupervisor } from './services/localVaultSupervisor';

describe('VaultRegistryManager (self-contained local vaults)', () => {
    let tmpDir: string;
    let mockSupervisor: LocalVaultSupervisor;

    beforeEach(async () => {
        tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wv-registry-test-'));
        mockUserDataDir = path.join(tmpDir, 'userData');
        await fs.promises.mkdir(mockUserDataDir, { recursive: true });

        mockSupervisor = {
            setStatusChangeHandler: vi.fn(),
            getPort: vi.fn().mockReturnValue(undefined),
            isRunning: vi.fn().mockReturnValue(false),
            allocateFreePort: vi.fn().mockResolvedValue(LOCAL_VAULT_PORT),
            checkFolderExists: vi.fn().mockImplementation(async (dir: string) => fs.existsSync(dir)),
            waitForHealthy: vi.fn().mockResolvedValue(true),
            start: vi.fn().mockResolvedValue({ port: LOCAL_VAULT_PORT, healthy: true }),
            stop: vi.fn(),
            retry: vi.fn().mockResolvedValue({ port: RETRY_VAULT_PORT, healthy: true }),
            stopAll: vi.fn(),
        } as unknown as LocalVaultSupervisor;
    });

    afterEach(async () => {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
    });

    it('migrates legacy entries missing kind field', async () => {
        const legacy = {
            activeVaultId: 'local-vault',
            vaults: [
                { id: 'local-vault', label: 'Local', url: 'http://localhost:8000', isLocal: true, status: 'online' },
                { id: 'rem-1', label: 'NAS', url: 'http://nas:8000', isLocal: false, status: 'offline' },
            ],
        };
        await fs.promises.writeFile(
            path.join(mockUserDataDir, 'vault-registry.json'),
            JSON.stringify(legacy),
            'utf-8'
        );

        const manager = new VaultRegistryManager(() => MAIN_VAULT_PORT, mockSupervisor);
        const loaded = await manager.loadRegistry();

        expect(loaded.vaults[0].kind).toBe('main');
        expect(loaded.vaults[0].isLocal).toBe(true);
        expect(loaded.vaults[1].kind).toBe('remote');
        expect(loaded.vaults[1].isLocal).toBe(false);
    });

    it('rejects createLocalVault on non-empty folder (visible file)', async () => {
        const nonEmptyDir = path.join(tmpDir, 'non-empty');
        await fs.promises.mkdir(nonEmptyDir, { recursive: true });
        await fs.promises.writeFile(path.join(nonEmptyDir, 'photo.jpg'), 'data');

        const manager = new VaultRegistryManager(() => MAIN_VAULT_PORT, mockSupervisor);
        await manager.loadRegistry();

        await expect(manager.createLocalVault({ label: 'Test', dir: nonEmptyDir })).rejects.toThrow(
            /must be empty/i
        );
    });

    it('allows createLocalVault on folder with only hidden files and scaffolds layout', async () => {
        const hiddenOnlyDir = path.join(tmpDir, 'hidden-only');
        await fs.promises.mkdir(hiddenOnlyDir, { recursive: true });
        await fs.promises.writeFile(path.join(hiddenOnlyDir, '.keep'), '');

        const manager = new VaultRegistryManager(() => MAIN_VAULT_PORT, mockSupervisor);
        await manager.loadRegistry();
        vi.spyOn(manager, 'testConnection').mockResolvedValue({
            success: true,
            status: 'online',
            vaultId: 'uuid-local-1',
            vaultName: 'Archive',
            version: '0.1.0',
        });

        const entry = await manager.createLocalVault({ label: 'Archive', dir: hiddenOnlyDir });
        expect(entry.kind).toBe('local');
        expect(entry.isLocal).toBe(false);
        expect(entry.vaultDir).toBe(path.resolve(hiddenOnlyDir));
        expect(entry.status).toBe('online');
        expect(fs.existsSync(path.join(hiddenOnlyDir, '.wallpaper-vault', 'thumbs'))).toBe(true);
        expect(fs.existsSync(path.join(hiddenOnlyDir, '.wallpaper-vault', 'temp_imports'))).toBe(true);
        expect(fs.existsSync(path.join(hiddenOnlyDir, '.wallpaper-vault', 'logs'))).toBe(true);

        // Removing local vault stops supervisor and keeps folder intact
        await manager.removeVault(entry.id);
        expect(mockSupervisor.stop).toHaveBeenCalledWith(entry.id);
        expect(fs.existsSync(hiddenOnlyDir)).toBe(true);
    });

    it('rejects openLocalVault when vault.db is missing', async () => {
        const emptyDir = path.join(tmpDir, 'empty-open');
        await fs.promises.mkdir(emptyDir, { recursive: true });

        const manager = new VaultRegistryManager(() => MAIN_VAULT_PORT, mockSupervisor);
        await manager.loadRegistry();

        await expect(manager.openLocalVault({ dir: emptyDir })).rejects.toThrow(/vault\.db not found/i);
    });

    it('blocks removing the main vault', async () => {
        const manager = new VaultRegistryManager(() => MAIN_VAULT_PORT, mockSupervisor);
        await manager.loadRegistry();

        await expect(manager.removeVault('local-vault')).rejects.toThrow(/cannot be removed/i);
    });
});
