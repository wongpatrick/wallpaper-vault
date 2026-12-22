/**
 * @file
 * Unit tests for LocalVaultSupervisor PARENT_PID propagation,
 * idempotent stopAll(), and graceful-first termination.
 */
/* eslint-disable no-magic-numbers */
// @vitest-environment node
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock, spawnSyncMock } = vi.hoisted(() => ({
    spawnMock: vi.fn(),
    spawnSyncMock: vi.fn(),
}));

vi.mock('electron', () => ({
    app: {
        getAppPath: () => process.cwd(),
    },
}));

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return {
        ...actual,
        spawn: spawnMock,
        spawnSync: spawnSyncMock,
    };
});

import { LocalVaultSupervisor } from './localVaultSupervisor';

function createFakeChild(pid = 4321) {
    const child = new EventEmitter() as EventEmitter & {
        pid: number;
        exitCode: number | null;
        killed: boolean;
        stdout: EventEmitter & { pipe: ReturnType<typeof vi.fn> };
        stderr: EventEmitter & { pipe: ReturnType<typeof vi.fn> };
        kill: ReturnType<typeof vi.fn>;
    };
    child.pid = pid;
    child.exitCode = null;
    child.killed = false;
    child.stdout = Object.assign(new EventEmitter(), { pipe: vi.fn() });
    child.stderr = Object.assign(new EventEmitter(), { pipe: vi.fn() });
    child.kill = vi.fn(() => {
        child.killed = true;
        return true;
    });
    return child;
}

describe('LocalVaultSupervisor', () => {
    let tempDir: string;
    const originalPlatform = process.platform;

    beforeEach(() => {
        spawnMock.mockReset();
        spawnSyncMock.mockReset();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-supervisor-test-'));
    });

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('passes PARENT_PID to the spawned backend process', async () => {
        const fakeChild = createFakeChild(5555);
        spawnMock.mockReturnValue(fakeChild);
        spawnSyncMock.mockReturnValue({ status: 0 });

        const supervisor = new LocalVaultSupervisor();
        vi.spyOn(supervisor, 'waitForHealthy').mockResolvedValue(true);

        const result = await supervisor.start('vault-1', tempDir, 'My Vault');
        expect(result.healthy).toBe(true);
        expect(spawnMock).toHaveBeenCalledTimes(1);

        const spawnOptions = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
        expect(spawnOptions.env.PARENT_PID).toBe(String(process.pid));
        expect(spawnOptions.env.VAULT_DIR).toBe(path.resolve(tempDir));
        expect(spawnOptions.env.API_KEY).toBe('');

        supervisor.stopAll();
    });

    it('attempts graceful taskkill before forcing /F on Windows', async () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const fakeChild = createFakeChild(6666);
        spawnMock.mockReturnValue(fakeChild);
        spawnSyncMock
            .mockReturnValueOnce({ status: 1 })
            .mockReturnValueOnce({ status: 0 });

        const supervisor = new LocalVaultSupervisor();
        vi.spyOn(supervisor, 'waitForHealthy').mockResolvedValue(true);

        await supervisor.start('vault-win', tempDir);
        supervisor.stop('vault-win');

        expect(spawnSyncMock).toHaveBeenCalledTimes(2);
        expect(spawnSyncMock.mock.calls[0][0]).toBe('taskkill');
        expect(spawnSyncMock.mock.calls[0][1]).toEqual(['/PID', '6666', '/T']);
        expect(spawnSyncMock.mock.calls[1][0]).toBe('taskkill');
        expect(spawnSyncMock.mock.calls[1][1]).toEqual(['/PID', '6666', '/T', '/F']);
    });

    it('skips forced /F when graceful taskkill succeeds on Windows', async () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const fakeChild = createFakeChild(7777);
        spawnMock.mockReturnValue(fakeChild);
        spawnSyncMock.mockReturnValueOnce({ status: 0 });

        const supervisor = new LocalVaultSupervisor();
        vi.spyOn(supervisor, 'waitForHealthy').mockResolvedValue(true);

        await supervisor.start('vault-win-graceful', tempDir);
        supervisor.stop('vault-win-graceful');

        expect(spawnSyncMock).toHaveBeenCalledTimes(1);
        expect(spawnSyncMock.mock.calls[0][1]).toEqual(['/PID', '7777', '/T']);
    });

    it('stopAll() is idempotent and clears all managed processes', async () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const fakeChild = createFakeChild(8888);
        spawnMock.mockReturnValue(fakeChild);
        spawnSyncMock.mockReturnValue({ status: 0 });

        const supervisor = new LocalVaultSupervisor();
        vi.spyOn(supervisor, 'waitForHealthy').mockResolvedValue(true);

        await supervisor.start('vault-idem', tempDir);
        expect(supervisor.isRunning('vault-idem')).toBe(true);

        supervisor.stopAll();
        supervisor.stopAll();

        expect(supervisor.isRunning('vault-idem')).toBe(false);
        expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    });
});
