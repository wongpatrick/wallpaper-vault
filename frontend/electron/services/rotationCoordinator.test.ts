/**
 * @file
 * Tests for RotationCoordinator service.
 */
/* eslint-disable no-magic-numbers, @typescript-eslint/no-explicit-any */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('electron', () => ({
    app: {
        getPath: vi.fn(() => process.cwd())
    },
    Notification: vi.fn(),
    screen: {
        getAllDisplays: vi.fn(() => [])
    }
}));

import { RotationCoordinator } from './rotationCoordinator';
import * as monitorLayout from './monitorLayout';

describe('RotationCoordinator', () => {
    let mockContext: any;
    let mockDisplays: any[];

    beforeEach(() => {
        vi.useFakeTimers();

        mockDisplays = [
            {
                index: 0,
                winNum: 1,
                id: 1,
                label: 'Monitor 1',
                bounds: { x: 0, y: 0, width: 1920, height: 1080 }
            },
            {
                index: 1,
                winNum: 2,
                id: 2,
                label: 'Monitor 2',
                bounds: { x: 1920, y: 0, width: 1920, height: 1080 }
            }
        ];

        vi.spyOn(monitorLayout, 'getOrderedDisplays').mockResolvedValue(mockDisplays);
        vi.spyOn(monitorLayout, 'getPowerStateSuspended').mockReturnValue(false);

        mockContext = {
            getMainWindow: vi.fn(),
            getBackendPort: vi.fn().mockReturnValue(8000),
            isQuitting: vi.fn().mockReturnValue(false),
            setQuitting: vi.fn(),
            logToCombined: vi.fn().mockResolvedValue(undefined)
        };
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('multi-monitor timer inheritance: spawns timer for non-overridden monitors inheriting global native mode', async () => {
        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);

        // Configure global mode as native, 15 min interval
        (coordinator as any).globalRotationConfig = {
            mode: 'native',
            interval: 15,
            source: 'entire_library',
            playlistId: '',
            favoriteProbability: 0.4,
            style: 'fill',
            paused: false
        };

        // Monitor 0 has an override: mode is displayfusion (not native)
        // Monitor 1 has NO override (enabled: false) -> should inherit global native mode!
        (coordinator as any).monitorConfigs = new Map([
            [
                0,
                {
                    enabled: true,
                    mode: 'displayfusion',
                    interval: 10,
                    source: 'entire_library',
                    playlistId: '',
                    favoriteProbability: 0.4,
                    style: 'fill'
                }
            ],
            [
                1,
                {
                    enabled: false,
                    mode: 'displayfusion', // overridden value ignored when enabled is false
                    interval: 10,
                    source: 'entire_library',
                    playlistId: '',
                    favoriteProbability: 0.4,
                    style: 'fill'
                }
            ]
        ]);

        const triggerSpy = vi.spyOn(coordinator, 'triggerNativeRotation').mockResolvedValue(undefined);

        const setupPromise = coordinator.setupNativeTimers(8000);
        // Fast-forward debounce timer (300ms)
        vi.advanceTimersByTime(350);
        await setupPromise;

        const timers = (coordinator as any).nativeRotationTimers as Map<number, any>;
        // Monitor 0 should NOT have a native timer (it uses displayfusion)
        expect(timers.has(0)).toBe(false);
        // Monitor 1 MUST have a native timer (inherited global native mode)
        expect(timers.has(1)).toBe(true);

        // Advance 15 minutes
        vi.advanceTimersByTime(15 * 60 * 1000);
        expect(triggerSpy).toHaveBeenCalledWith(8000, 1);
        expect(triggerSpy).not.toHaveBeenCalledWith(8000, 0);

        coordinator.stop();
    });

    it('spawns dedicated timers for all displays when no overrides exist and global mode is native', async () => {
        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);

        (coordinator as any).globalRotationConfig = {
            mode: 'native',
            interval: 20,
            source: 'entire_library',
            playlistId: '',
            favoriteProbability: 0.4,
            style: 'fill',
            paused: false
        };

        (coordinator as any).monitorConfigs = new Map();

        const triggerSpy = vi.spyOn(coordinator, 'triggerNativeRotation').mockResolvedValue(undefined);

        const setupPromise = coordinator.setupNativeTimers(8000);
        vi.advanceTimersByTime(350);
        await setupPromise;

        const timers = (coordinator as any).nativeRotationTimers as Map<number, any>;
        expect(timers.has(0)).toBe(true);
        expect(timers.has(1)).toBe(true);

        vi.advanceTimersByTime(20 * 60 * 1000);
        expect(triggerSpy).toHaveBeenCalledWith(8000, 0);
        expect(triggerSpy).toHaveBeenCalledWith(8000, 1);

        coordinator.stop();
    });

    it('flushes pending triggers and active timers on stop()', async () => {
        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        (coordinator as any).pendingTriggerMonitors.add(0);
        (coordinator as any).pendingTriggerMonitors.add(1);

        coordinator.stop();

        expect((coordinator as any).pendingTriggerMonitors.size).toBe(0);
        expect((coordinator as any).nativeRotationTimers.size).toBe(0);
    });

    it('debounces rapid-fire setupNativeTimers calls into a single execution', async () => {
        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        const executeSpy = vi.spyOn(coordinator as any, 'executeSetupNativeTimers').mockResolvedValue(undefined);

        void coordinator.setupNativeTimers(8000);
        void coordinator.setupNativeTimers(8000);
        void coordinator.setupNativeTimers(8000);

        expect(executeSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(350);
        expect(executeSpy).toHaveBeenCalledTimes(1);

        coordinator.stop();
    });

    it('start with force reconnects even if activeSsePort matches', async () => {
        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        vi.spyOn(coordinator, 'fetchRotationSettings').mockResolvedValue(true);

        // Pre-set active port as 8000
        (coordinator as any).activeSsePort = 8000;
        (coordinator as any).activeSseRequest = {
            destroyed: false,
            destroy: vi.fn()
        };

        const http = await import('node:http');
        const mockReq = new EventEmitter() as any;
        mockReq.destroy = vi.fn();
        const getSpy = vi.spyOn(http.default, 'get').mockReturnValue(mockReq);

        // Calling start without force when active should early-return
        coordinator.start(8000, false);
        expect(getSpy).not.toHaveBeenCalled();

        // Calling start with force should reconnect
        coordinator.start(8000, true);
        await vi.runAllTimersAsync();
        expect(getSpy).toHaveBeenCalled();

        coordinator.stop();
    });

    it('triggerNativeRotation passes target dimensions and format=jpeg and writes matching temp extension', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const http = await import('node:http');
        const { PassThrough } = await import('node:stream');
        const { app } = await import('electron');
        const { psDaemon } = await import('./powerShellDaemon');

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-rot-test-'));
        vi.spyOn(app, 'getPath').mockReturnValue(tempDir);
        vi.spyOn(psDaemon, 'run').mockResolvedValue('false');
        const setWallpaperSpy = vi.spyOn(monitorLayout, 'setWallpaperNatively').mockResolvedValue(undefined);

        let requestedUrl = '';
        vi.spyOn(http.default, 'get').mockImplementation(((url: any, cb: any) => {
            requestedUrl = String(url);
            const res = new PassThrough() as any;
            res.statusCode = 200;
            res.headers = { 'content-type': 'image/bmp' };
            process.nextTick(() => {
                cb(res);
                res.end(Buffer.from('BM-fake-bmp-data'));
            });
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        vi.useRealTimers();

        await coordinator.triggerNativeRotation(8000, 0);

        const parsed = new URL(requestedUrl);
        expect(parsed.searchParams.get('target_width')).toBe('1920');
        expect(parsed.searchParams.get('target_height')).toBe('1080');
        expect(parsed.searchParams.get('format')).toBe('jpeg');

        expect(setWallpaperSpy).toHaveBeenCalledTimes(1);
        const [appliedPath, appliedMonitor, appliedStyle] = setWallpaperSpy.mock.calls[0];
        expect(appliedPath.endsWith('.bmp')).toBe(true);
        expect(appliedMonitor).toBe(0);
        expect(appliedStyle).toBe('fill');
        expect((coordinator as any).pendingTriggerMonitors.has(0)).toBe(false);

        coordinator.stop();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('triggerNativeRotation(port, -1) serializes per-monitor setWallpaperNatively calls', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const http = await import('node:http');
        const { PassThrough } = await import('node:stream');
        const { app } = await import('electron');
        const { psDaemon } = await import('./powerShellDaemon');

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-rot-serial-'));
        vi.spyOn(app, 'getPath').mockReturnValue(tempDir);
        vi.spyOn(psDaemon, 'run').mockResolvedValue('false');

        const events: string[] = [];
        let activeNativeCalls = 0;
        let maxConcurrentNativeCalls = 0;

        vi.spyOn(monitorLayout, 'setWallpaperNatively').mockImplementation(async (_path, monIdx) => {
            events.push(`start-${monIdx}`);
            activeNativeCalls += 1;
            maxConcurrentNativeCalls = Math.max(maxConcurrentNativeCalls, activeNativeCalls);
            await new Promise((r) => setTimeout(r, 25));
            activeNativeCalls -= 1;
            events.push(`end-${monIdx}`);
        });

        vi.spyOn(http.default, 'get').mockImplementation(((url: any, cb: any) => {
            const parsed = new URL(String(url));
            const mon = parsed.searchParams.get('target_monitor');
            events.push(`http-${mon}`);
            const res = new PassThrough() as any;
            res.statusCode = 200;
            res.headers = { 'content-type': 'image/jpeg' };
            process.nextTick(() => {
                cb(res);
                res.end(Buffer.from('fake-jpg'));
            });
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        vi.useRealTimers();

        await coordinator.triggerNativeRotation(8000, -1);

        expect(maxConcurrentNativeCalls).toBe(1);
        expect(events).toEqual([
            'http-0', 'start-0', 'end-0',
            'http-1', 'start-1', 'end-1'
        ]);

        coordinator.stop();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('clears pendingTriggerMonitors and timeout on HTTP failure', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const http = await import('node:http');
        const { app } = await import('electron');
        const { psDaemon } = await import('./powerShellDaemon');

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-rot-err-'));
        vi.spyOn(app, 'getPath').mockReturnValue(tempDir);
        vi.spyOn(psDaemon, 'run').mockResolvedValue('false');

        vi.spyOn(http.default, 'get').mockImplementation((() => {
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            process.nextTick(() => {
                req.emit('error', new Error('ECONNREFUSED'));
            });
            return req;
        }) as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        vi.useRealTimers();

        await coordinator.triggerNativeRotation(8000, 0);

        expect((coordinator as any).pendingTriggerMonitors.size).toBe(0);
        expect((coordinator as any).pendingMonitorTimeouts.size).toBe(0);

        coordinator.stop();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
});
