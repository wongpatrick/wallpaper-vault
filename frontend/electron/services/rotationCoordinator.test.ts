/**
 * @file
 * Tests for RotationCoordinator service.
 */
/* eslint-disable no-magic-numbers, @typescript-eslint/no-explicit-any */
// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

const { notificationConstructorSpy, notificationShowSpy } = vi.hoisted(() => ({
    notificationConstructorSpy: vi.fn(),
    notificationShowSpy: vi.fn()
}));

vi.mock('electron', () => {
    class MockNotification {
        static isSupported = vi.fn(() => true);
        constructor(options: unknown) {
            notificationConstructorSpy(options);
        }
        on = vi.fn();
        show = notificationShowSpy;
    }

    return {
        app: {
            getPath: vi.fn(() => process.cwd())
        },
        Notification: MockNotification,
        screen: {
            getAllDisplays: vi.fn(() => [])
        }
    };
});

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
        await vi.advanceTimersByTimeAsync(500);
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
            if (parsed.pathname === '/api/rotation-rules/active') {
                const res = new PassThrough() as any;
                res.statusCode = 200;
                res.headers = { 'content-type': 'application/json' };
                process.nextTick(() => {
                    cb(res);
                    res.end(Buffer.from('null'));
                });
                const req = new EventEmitter() as any;
                req.destroy = vi.fn();
                return req;
            }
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

    it('preserves Per-Monitor Override > Active Scheduled Rule > Base Global Settings precedence and restores base global on expiration', async () => {
        const http = await import('node:http');
        const { PassThrough } = await import('node:stream');

        let currentActiveRule: any = null;
        const settingsPayload = [
            { key: 'wallpaper_rotation_mode', value: 'native' },
            { key: 'wallpaper_rotation_interval', value: '20' },
            { key: 'wallpaper_rotation_source', value: 'playlist' },
            { key: 'wallpaper_rotation_playlist_id', value: '20' },
            { key: 'wallpaper_rotation_style', value: 'fit' },
            { key: 'favorite_rotation_probability', value: '0.35' },
            { key: 'monitor_0_override_enabled', value: 'true' },
            { key: 'monitor_0_wallpaper_rotation_mode', value: 'native' },
            { key: 'monitor_0_wallpaper_rotation_interval', value: '10' },
            { key: 'monitor_0_wallpaper_rotation_source', value: 'playlist' },
            { key: 'monitor_0_wallpaper_rotation_playlist_id', value: '10' },
            { key: 'monitor_0_wallpaper_rotation_style', value: 'center' },
            { key: 'monitor_1_override_enabled', value: 'false' }
        ];

        vi.spyOn(http.default, 'get').mockImplementation(((url: any, cb: any) => {
            const parsed = new URL(String(url));
            const res = new PassThrough() as any;
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/json' };
            process.nextTick(() => {
                cb(res);
                if (parsed.pathname === '/api/settings/') {
                    res.end(JSON.stringify(settingsPayload));
                } else if (parsed.pathname === '/api/rotation-rules/active') {
                    res.end(JSON.stringify(currentActiveRule));
                } else if (parsed.pathname === '/api/rotation-history/current-monitors') {
                    res.end(JSON.stringify({}));
                } else {
                    res.end('null');
                }
            });
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const onMenuUpdate = vi.fn();
        const coordinator = new RotationCoordinator(mockContext, onMenuUpdate, undefined, true);
        vi.useRealTimers();

        // 1. Initial load: no active rule -> Global applies to non-overridden Monitor 1, Monitor 0 keeps override
        const ok = await coordinator.fetchRotationSettings(8000);
        expect(ok).toBe(true);
        expect(coordinator.getActiveRuleName()).toBeNull();
        expect(coordinator.getGlobalConfig()).toMatchObject({
            source: 'playlist',
            playlistId: '20',
            style: 'fit'
        });
        const initialMonitors = (coordinator as any).monitorConfigs as Map<number, any>;
        expect(initialMonitors.get(0)).toMatchObject({
            enabled: true,
            source: 'playlist',
            playlistId: '10',
            style: 'center'
        });
        expect(initialMonitors.get(1)).toMatchObject({
            enabled: false,
            source: 'playlist',
            playlistId: '20',
            style: 'fit'
        });

        // 2. Scheduled rule activates (null -> rule 5)
        onMenuUpdate.mockClear();
        currentActiveRule = {
            id: 5,
            name: 'Night Mode',
            source: 'playlist',
            playlist_id: 99,
            style: 'fill'
        };
        const activated = await coordinator.refreshActiveRotationRule(8000);
        expect(activated.idChanged).toBe(true);
        expect(coordinator.getActiveRuleName()).toBe('Night Mode');
        expect(onMenuUpdate).toHaveBeenCalledTimes(1);

        // Base global config remains intact while effective global & Monitor 1 reflect rule 5; Monitor 0 untouched
        expect(coordinator.getBaseGlobalConfig()).toMatchObject({
            source: 'playlist',
            playlistId: '20',
            style: 'fit'
        });
        expect(coordinator.getGlobalConfig()).toMatchObject({
            source: 'playlist',
            playlistId: '99',
            style: 'fill'
        });
        const ruleMonitors = (coordinator as any).monitorConfigs as Map<number, any>;
        expect(ruleMonitors.get(0)).toMatchObject({
            enabled: true,
            source: 'playlist',
            playlistId: '10',
            style: 'center'
        });
        expect(ruleMonitors.get(1)).toMatchObject({
            enabled: false,
            source: 'playlist',
            playlistId: '99',
            style: 'fill'
        });

        // 3. Rule-to-rule transition (rule 5 with style 'fill' -> rule 8 with null style) restores base style 'fit'
        onMenuUpdate.mockClear();
        currentActiveRule = {
            id: 8,
            name: 'Late Night Library',
            source: 'entire_library',
            playlist_id: null,
            style: null
        };
        const switched = await coordinator.refreshActiveRotationRule(8000);
        expect(switched.idChanged).toBe(true);
        expect(coordinator.getActiveRuleName()).toBe('Late Night Library');
        expect(coordinator.getGlobalConfig()).toMatchObject({
            source: 'entire_library',
            playlistId: '',
            style: 'fit'
        });

        // 4. Scheduled rule expires (rule 8 -> null): restores base global defaults
        onMenuUpdate.mockClear();
        currentActiveRule = null;
        const expired = await coordinator.refreshActiveRotationRule(8000);
        expect(expired.idChanged).toBe(true);
        expect(coordinator.getActiveRuleName()).toBeNull();
        expect(onMenuUpdate).toHaveBeenCalledTimes(1);
        expect(coordinator.getGlobalConfig()).toMatchObject({
            source: 'playlist',
            playlistId: '20',
            style: 'fit'
        });
        const restoredMonitors = (coordinator as any).monitorConfigs as Map<number, any>;
        expect(restoredMonitors.get(0)).toMatchObject({
            enabled: true,
            playlistId: '10',
            style: 'center'
        });
        expect(restoredMonitors.get(1)).toMatchObject({
            enabled: false,
            source: 'playlist',
            playlistId: '20',
            style: 'fit'
        });

        coordinator.stop();
    });

    it('re-evaluates active rule during triggerNativeRotation before choosing random endpoint and style', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const http = await import('node:http');
        const { PassThrough } = await import('node:stream');
        const { app } = await import('electron');
        const { psDaemon } = await import('./powerShellDaemon');

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-rot-rule-live-'));
        vi.spyOn(app, 'getPath').mockReturnValue(tempDir);
        vi.spyOn(psDaemon, 'run').mockResolvedValue('false');
        const setWallpaperSpy = vi.spyOn(monitorLayout, 'setWallpaperNatively').mockResolvedValue(undefined);

        let randomEndpointPath = '';
        vi.spyOn(http.default, 'get').mockImplementation(((url: any, cb: any) => {
            const parsed = new URL(String(url));
            const res = new PassThrough() as any;
            res.statusCode = 200;
            process.nextTick(() => {
                if (parsed.pathname === '/api/rotation-rules/active') {
                    res.headers = { 'content-type': 'application/json' };
                    cb(res);
                    res.end(
                        JSON.stringify({
                            id: 7,
                            name: 'Focus Hours',
                            source: 'playlist',
                            playlist_id: 42,
                            style: 'stretch'
                        })
                    );
                } else {
                    randomEndpointPath = parsed.pathname;
                    res.headers = { 'content-type': 'image/jpeg' };
                    cb(res);
                    res.end(Buffer.from('fake-jpg'));
                }
            });
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        (coordinator as any).globalRotationConfig = {
            mode: 'native',
            interval: 15,
            source: 'entire_library',
            playlistId: '',
            favoriteProbability: 0.4,
            style: 'fill',
            paused: false
        };
        vi.useRealTimers();

        await coordinator.triggerNativeRotation(8000, 1);

        expect(coordinator.getActiveRuleName()).toBe('Focus Hours');
        expect(randomEndpointPath).toBe('/api/playlists/42/random/file');
        expect(setWallpaperSpy).toHaveBeenCalledWith(expect.any(String), 1, 'stretch');

        coordinator.stop();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('runs minute-aligned periodic schedule boundary check, rotates only non-overridden native monitors on transition, and cleans up timers in stop()', async () => {
        const http = await import('node:http');

        vi.setSystemTime(new Date('2026-12-12T17:59:45.000Z'));

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        (coordinator as any).baseGlobalConfig = {
            mode: 'native',
            interval: 30,
            source: 'entire_library',
            playlistId: '',
            favoriteProbability: 0.4,
            style: 'fill',
            paused: false
        };
        (coordinator as any).baseMonitorConfigs = new Map([
            [
                0,
                {
                    enabled: true,
                    mode: 'native',
                    interval: 10,
                    source: 'playlist',
                    playlistId: '5',
                    favoriteProbability: 0.4,
                    style: 'center'
                }
            ],
            [
                1,
                {
                    enabled: false,
                    mode: 'native',
                    interval: 30,
                    source: 'entire_library',
                    playlistId: '',
                    favoriteProbability: 0.4,
                    style: 'fill'
                }
            ]
        ]);
        (coordinator as any).hasLoadedBaseSettings = true;
        (coordinator as any).recomputeEffectiveConfigs();

        vi.spyOn(coordinator, 'fetchRotationSettings').mockResolvedValue(true);
        const mockReq = new EventEmitter() as any;
        mockReq.destroy = vi.fn();
        vi.spyOn(http.default, 'get').mockReturnValue(mockReq);

        let mockedActiveRule: any = {
            id: 12,
            name: 'Evening Chill',
            source: 'playlist',
            playlist_id: 88,
            style: 'fit'
        };
        const fetchRuleSpy = vi
            .spyOn(coordinator as any, 'fetchActiveRotationRule')
            .mockImplementation(async () => ({ ok: true, rule: mockedActiveRule }));
        const triggerSpy = vi.spyOn(coordinator, 'triggerNativeRotation').mockResolvedValue(undefined);

        coordinator.start(8000, true);
        await vi.advanceTimersByTimeAsync(500);

        expect((coordinator as any).scheduleAlignTimeout).not.toBeNull();
        expect(fetchRuleSpy).not.toHaveBeenCalled();

        // Advance past 18:00:00.250 minute boundary (15.25s remaining from 17:59:45)
        await vi.advanceTimersByTimeAsync(15_500);

        expect(fetchRuleSpy).toHaveBeenCalledTimes(1);
        expect(coordinator.getActiveRuleName()).toBe('Evening Chill');
        // Monitor 1 (non-overridden) rotated immediately; Monitor 0 (overridden) untouched
        expect(triggerSpy).toHaveBeenCalledTimes(1);
        expect(triggerSpy).toHaveBeenCalledWith(8000, 1, true);
        expect((coordinator as any).scheduleCheckInterval).not.toBeNull();

        // Next 60s tick with same rule ID does NOT trigger redundant boundary rotation
        triggerSpy.mockClear();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchRuleSpy).toHaveBeenCalledTimes(2);
        expect(triggerSpy).not.toHaveBeenCalled();

        // When paused, periodic boundary check skips querying
        (coordinator as any).globalRotationConfig.paused = true;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchRuleSpy).toHaveBeenCalledTimes(2);

        // Resume and expire rule (12 -> null) on next minute tick
        (coordinator as any).globalRotationConfig.paused = false;
        mockedActiveRule = null;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchRuleSpy).toHaveBeenCalledTimes(3);
        expect(coordinator.getActiveRuleName()).toBeNull();
        expect(triggerSpy).toHaveBeenCalledTimes(1);
        expect(triggerSpy).toHaveBeenCalledWith(8000, 1, true);

        // stop() clears both alignment timeout and periodic interval
        coordinator.stop();
        expect((coordinator as any).scheduleAlignTimeout).toBeNull();
        expect((coordinator as any).scheduleCheckInterval).toBeNull();
    });

    it('preserves currently active rule without spurious fallback rotation when /api/rotation-rules/active fails transiently', async () => {
        const http = await import('node:http');
        const { PassThrough } = await import('node:stream');

        let failRequest = false;
        vi.spyOn(http.default, 'get').mockImplementation(((url: any, cb: any) => {
            const parsed = new URL(String(url));
            const res = new PassThrough() as any;
            if (parsed.pathname === '/api/rotation-rules/active' && failRequest) {
                res.statusCode = 503;
                process.nextTick(() => {
                    cb(res);
                    res.end('Service Unavailable');
                });
            } else {
                res.statusCode = 200;
                res.headers = { 'content-type': 'application/json' };
                process.nextTick(() => {
                    cb(res);
                    res.end(
                        JSON.stringify({
                            id: 5,
                            name: 'Night Mode',
                            source: 'playlist',
                            playlist_id: 99,
                            style: 'stretch'
                        })
                    );
                });
            }
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        (coordinator as any).baseGlobalConfig = {
            mode: 'native',
            interval: 15,
            source: 'entire_library',
            playlistId: '',
            favoriteProbability: 0.4,
            style: 'fill',
            paused: false
        };
        (coordinator as any).hasLoadedBaseSettings = true;
        vi.useRealTimers();

        await coordinator.refreshActiveRotationRule(8000);
        expect(coordinator.getActiveRuleName()).toBe('Night Mode');

        failRequest = true;
        const triggerSpy = vi.spyOn(coordinator, 'triggerNativeRotation').mockResolvedValue(undefined);
        await coordinator.checkScheduleBoundary(8000);

        expect(coordinator.getActiveRuleName()).toBe('Night Mode');
        expect(coordinator.getGlobalConfig().playlistId).toBe('99');
        expect(triggerSpy).not.toHaveBeenCalled();

        coordinator.stop();
    });

    it('includes active scheduled rule name in desktop wallpaper notifications when active', async () => {
        notificationConstructorSpy.mockClear();
        notificationShowSpy.mockClear();

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, false);
        await coordinator.syncConnectedMonitors();
        (coordinator as any).activeRule = {
            id: 3,
            name: 'Weekend Vibes',
            source: 'entire_library'
        };

        coordinator.handleRotationEvent(
            8000,
            { id: 101, set_title: 'Cyberpunk Skyline', creator_names: ['ArtistA'] },
            '0'
        );

        expect(notificationConstructorSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                title: 'Wallpaper Changed (Weekend Vibes)',
                body: 'M1: Cyberpunk Skyline by ArtistA'
            })
        );
        expect(notificationShowSpy).toHaveBeenCalledTimes(1);
    });

    it('filters stale monitor keys from /api/rotation-history/current-monitors when only 1 monitor is connected', async () => {
        const http = await import('node:http');
        const { PassThrough } = await import('node:stream');

        vi.spyOn(monitorLayout, 'getOrderedDisplays').mockResolvedValue([
            {
                index: 0,
                winNum: 1,
                id: 1,
                label: 'Monitor 1',
                bounds: { x: 0, y: 0, width: 1920, height: 1080 }
            }
        ] as any);

        vi.spyOn(http.default, 'get').mockImplementation(((url: any, cb: any) => {
            const res = new PassThrough() as any;
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/json' };
            process.nextTick(() => {
                cb(res);
                res.end(
                    JSON.stringify({
                        '0': { set_title: 'Alpine Lake', creator_names: ['Artist1'] },
                        '1': { set_title: 'Old Monitor 2', creator_names: ['Artist2'] },
                        '2': { set_title: 'Old Monitor 3', creator_names: ['Artist3'] }
                    })
                );
            });
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const onMenuUpdate = vi.fn();
        const coordinator = new RotationCoordinator(mockContext, onMenuUpdate, undefined, false);
        vi.useRealTimers();

        coordinator.fetchCurrentWallpaperInfo(8000);
        await new Promise((r) => setTimeout(r, 25));

        const wallpapers = coordinator.getActiveMonitorWallpapers();
        expect(Array.from(wallpapers.keys())).toEqual(['0']);
        expect(onMenuUpdate).toHaveBeenCalledTimes(1);

        notificationConstructorSpy.mockClear();
        notificationShowSpy.mockClear();
        (coordinator as any).showWallpaperNotification();

        expect(notificationConstructorSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                body: 'M1: Alpine Lake by Artist1'
            })
        );
    });

    it('does not emit disconnected monitors on "all" rotation event when only 1 monitor is connected', async () => {
        notificationConstructorSpy.mockClear();
        notificationShowSpy.mockClear();

        vi.spyOn(monitorLayout, 'getOrderedDisplays').mockResolvedValue([
            {
                index: 0,
                winNum: 1,
                id: 1,
                label: 'Monitor 1',
                bounds: { x: 0, y: 0, width: 1920, height: 1080 }
            }
        ] as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, false);
        (coordinator as any).activeMonitorWallpapers.set('0', { title: 'Old 0', author: 'A' });
        (coordinator as any).activeMonitorWallpapers.set('1', { title: 'Old 1', author: 'B' });
        (coordinator as any).activeMonitorWallpapers.set('2', { title: 'Old 2', author: 'C' });

        await coordinator.syncConnectedMonitors();

        coordinator.handleRotationEvent(
            8000,
            { id: 202, set_title: 'Sunset Ridge', creator_names: ['ArtistZ'] },
            'all'
        );

        expect(Array.from(coordinator.getActiveMonitorWallpapers().keys()).sort()).toEqual(['0', 'global']);
        expect(notificationConstructorSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                body: 'M1: Sunset Ridge by ArtistZ'
            })
        );
        expect(notificationShowSpy).toHaveBeenCalledTimes(1);
    });

    it('prunes disconnected monitors from activeMonitorWallpapers and triggers menu update in syncConnectedMonitors()', async () => {
        const onMenuUpdate = vi.fn();
        const coordinator = new RotationCoordinator(mockContext, onMenuUpdate, undefined, false);

        (coordinator as any).activeMonitorWallpapers.set('0', { title: 'M1 Wall', author: 'A' });
        (coordinator as any).activeMonitorWallpapers.set('1', { title: 'M2 Wall', author: 'B' });
        (coordinator as any).activeMonitorWallpapers.set('2', { title: 'M3 Wall', author: 'C' });

        vi.spyOn(monitorLayout, 'getOrderedDisplays').mockResolvedValue([
            {
                index: 0,
                winNum: 1,
                id: 1,
                label: 'Monitor 1',
                bounds: { x: 0, y: 0, width: 1920, height: 1080 }
            }
        ] as any);

        const pruned = await coordinator.syncConnectedMonitors();

        expect(pruned).toBe(true);
        expect(Array.from(coordinator.getActiveMonitorWallpapers().keys())).toEqual(['0']);
        expect(onMenuUpdate).toHaveBeenCalledTimes(1);

        // Calling again with same connected set returns false and does not spam menu updates
        onMenuUpdate.mockClear();
        const prunedAgain = await coordinator.syncConnectedMonitors();
        expect(prunedAgain).toBe(false);
        expect(onMenuUpdate).not.toHaveBeenCalled();
    });

    it('ignores non-"all" rotation events for disconnected monitor indices so they do not leak into tray menu', async () => {
        notificationConstructorSpy.mockClear();
        notificationShowSpy.mockClear();

        vi.spyOn(monitorLayout, 'getOrderedDisplays').mockResolvedValue([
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
        ] as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, false);
        await coordinator.syncConnectedMonitors();

        coordinator.handleRotationEvent(
            8000,
            { id: 301, set_title: 'Monitor 1 Wall', creator_names: ['Artist1'] },
            '0'
        );
        coordinator.handleRotationEvent(
            8000,
            { id: 302, set_title: 'Monitor 2 Wall', creator_names: ['Artist2'] },
            '1'
        );

        notificationConstructorSpy.mockClear();
        notificationShowSpy.mockClear();

        // Disconnected monitor 2 (M3) should be ignored
        coordinator.handleRotationEvent(
            8000,
            { id: 303, set_title: 'Ghost Monitor 3', creator_names: ['Artist3'] },
            '2'
        );

        expect(Array.from(coordinator.getActiveMonitorWallpapers().keys()).sort()).toEqual(['0', '1']);
        expect(notificationConstructorSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                body: 'M1: Monitor 1 Wall by Artist1 | M2: Monitor 2 Wall by Artist2'
            })
        );
    });

    it('syncs connected monitors before notifying when handleRotationEvent fires before initial display enumeration', async () => {
        notificationConstructorSpy.mockClear();
        notificationShowSpy.mockClear();
        vi.useRealTimers();

        const getOrderedSpy = vi.spyOn(monitorLayout, 'getOrderedDisplays').mockResolvedValue([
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
        ] as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, false);
        (coordinator as any).activeMonitorWallpapers.set('0', { title: 'Old 0', author: 'A' });
        (coordinator as any).activeMonitorWallpapers.set('1', { title: 'Old 1', author: 'B' });
        (coordinator as any).activeMonitorWallpapers.set('2', { title: 'Old 2', author: 'C' });

        // connectedMonitorIndices is still null here
        coordinator.handleRotationEvent(
            8000,
            { id: 401, set_title: 'Fresh All Wall', creator_names: ['ArtistX'] },
            'all'
        );

        // Notification should wait until connected monitors are synced
        expect(notificationShowSpy).not.toHaveBeenCalled();

        await new Promise((r) => setTimeout(r, 25));

        expect(getOrderedSpy).toHaveBeenCalledTimes(1);
        expect(Array.from(coordinator.getActiveMonitorWallpapers().keys()).sort()).toEqual(['0', '1', 'global']);
        expect(notificationConstructorSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                body: 'M1: Fresh All Wall by ArtistX | M2: Fresh All Wall by ArtistX'
            })
        );
        expect(notificationShowSpy).toHaveBeenCalledTimes(1);
    });

    it('executeSetupNativeTimers aborts spawning timers if paused while enumerating displays', async () => {
        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        (coordinator as any).globalRotationConfig = {
            mode: 'native',
            interval: 15,
            source: 'entire_library',
            playlistId: '',
            favoriteProbability: 0.4,
            style: 'fill',
            paused: false
        };

        let resolveDisplays!: (val: any[]) => void;
        vi.spyOn(monitorLayout, 'getOrderedDisplays').mockReturnValueOnce(
            new Promise((resolve) => {
                resolveDisplays = resolve;
            })
        );

        const setupPromise = coordinator.setupNativeTimers(8000);
        await vi.advanceTimersByTimeAsync(300);

        // User pauses while getOrderedDisplays() is pending
        (coordinator as any).globalRotationConfig.paused = true;
        resolveDisplays(mockDisplays);
        await setupPromise;

        expect((coordinator as any).nativeRotationTimers.size).toBe(0);
    });

    it('triggerNativeRotation skips automatic rotation when paused but allows explicit manual skip', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const httpModule = await import('node:http');
        const { PassThrough } = await import('node:stream');
        const { app } = await import('electron');
        const { psDaemon } = await import('./powerShellDaemon');

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-pause-test-'));
        vi.spyOn(app, 'getPath').mockReturnValue(tempDir);
        vi.spyOn(psDaemon, 'run').mockResolvedValue('false');
        vi.spyOn(monitorLayout, 'setWallpaperNatively').mockResolvedValue(undefined);

        const getSpy = vi.spyOn(httpModule.default, 'get').mockImplementation(((_url: any, cb: any) => {
            const res = new PassThrough() as any;
            res.statusCode = 200;
            res.headers = { 'content-type': 'image/jpeg' };
            process.nextTick(() => {
                cb(res);
                res.end(Buffer.from('fake-jpeg'));
            });
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        (coordinator as any).globalRotationConfig = {
            mode: 'native',
            interval: 15,
            source: 'entire_library',
            playlistId: '',
            favoriteProbability: 0.4,
            style: 'fill',
            paused: true
        };

        vi.useRealTimers();

        await coordinator.triggerNativeRotation(8000, 0, true);
        expect(getSpy).not.toHaveBeenCalled();

        // Explicit manual skip (allowWhenPaused = true) still proceeds
        await coordinator.triggerNativeRotation(8000, 0, true, true);
        expect(getSpy).toHaveBeenCalledTimes(1);

        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('fetchRotationSettings queues one follow-up fetch when called concurrently', async () => {
        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);

        let resolveFirst!: (val: boolean) => void;
        const doFetchSpy = vi.spyOn(coordinator as any, 'doFetchRotationSettings')
            .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveFirst = resolve; }))
            .mockResolvedValueOnce(true);

        const p1 = coordinator.fetchRotationSettings(8000);
        const p2 = coordinator.fetchRotationSettings(8000);

        expect(doFetchSpy).toHaveBeenCalledTimes(1);

        resolveFirst(true);
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(r1).toBe(true);
        expect(r2).toBe(true);
        expect(doFetchSpy).toHaveBeenCalledTimes(2);
    });

    it('routes triggerNativeRotation to /api/rotation/random/file when multi-vault pool or remote vault playlist is configured', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const httpModule = await import('node:http');
        const { PassThrough } = await import('node:stream');
        const { app } = await import('electron');
        const { psDaemon } = await import('./powerShellDaemon');

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-multivault-rot-'));
        vi.spyOn(app, 'getPath').mockReturnValue(tempDir);
        vi.spyOn(psDaemon, 'run').mockResolvedValue('false');
        vi.spyOn(monitorLayout, 'setWallpaperNatively').mockResolvedValue(undefined);

        const requestedUrls: string[] = [];
        vi.spyOn(httpModule.default, 'get').mockImplementation(((url: any, cb: any) => {
            requestedUrls.push(String(url));
            const res = new PassThrough() as any;
            res.statusCode = 200;
            res.headers = { 'content-type': 'image/jpeg' };
            process.nextTick(() => {
                cb(res);
                res.end(Buffer.from('fake-jpeg'));
            });
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, true);
        (coordinator as any).globalRotationConfig = {
            mode: 'native',
            interval: 15,
            source: 'entire_library',
            vaultIds: 'all',
            playlistId: '',
            playlistVaultId: '',
            favoriteProbability: 0.4,
            style: 'fill',
            paused: false
        };
        (coordinator as any).monitorConfigs = new Map([
            [
                1,
                {
                    enabled: true,
                    mode: 'native',
                    interval: 10,
                    source: 'playlist',
                    vaultIds: 'main',
                    playlistId: '99',
                    playlistVaultId: 'v-nas-uuid',
                    favoriteProbability: 0.5,
                    style: 'fit'
                }
            ]
        ]);

        vi.useRealTimers();

        await coordinator.triggerNativeRotation(8000, 0, true);
        await coordinator.triggerNativeRotation(8000, 1, true);

        const url0 = new URL(requestedUrls[0]);
        expect(url0.pathname).toBe('/api/rotation/random/file');
        expect(url0.searchParams.get('source')).toBe('entire_library');
        expect(url0.searchParams.get('vault_ids')).toBe('all');

        const url1 = new URL(requestedUrls[1]);
        expect(url1.pathname).toBe('/api/rotation/random/file');
        expect(url1.searchParams.get('source')).toBe('playlist');
        expect(url1.searchParams.get('playlist_id')).toBe('99');
        expect(url1.searchParams.get('playlist_vault_id')).toBe('v-nas-uuid');

        coordinator.stop();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('routes favorite, blacklist, and previous hotkeys across vaults using vault-image proxy endpoints', async () => {
        const httpModule = await import('node:http');
        const { PassThrough } = await import('node:stream');

        const coordinator = new RotationCoordinator(mockContext, undefined, undefined, false);
        (coordinator as any).connectedMonitorIndices = new Set([0]);
        coordinator.handleRotationEvent(
            8000,
            {
                id: 777,
                vault_id: 'v-ext',
                vault_label: 'External Drive',
                set_title: 'Neon City',
                creator_names: ['Nova']
            },
            '0'
        );

        expect(coordinator.getActiveMonitorWallpapers().get('0')).toEqual({
            title: 'Neon City',
            author: 'Nova (External Drive)'
        });

        vi.spyOn(httpModule.default, 'get').mockImplementation(((url: any, cb: any) => {
            const parsed = new URL(String(url));
            const res = new PassThrough() as any;
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/json' };
            const body = parsed.pathname === '/api/rotation-history/history'
                ? JSON.stringify([
                    { id: 777, vault_id: 'v-ext', filename: 'current.jpg' },
                    { id: 777, vault_id: null, filename: 'same_id_on_main.jpg' }
                ])
                : JSON.stringify({ id: 777, vault_id: 'v-ext', is_favorite: false });
            process.nextTick(() => {
                cb(res);
                res.end(Buffer.from(body));
            });
            const req = new EventEmitter() as any;
            req.destroy = vi.fn();
            return req;
        }) as any);

        const sentRequests: Array<{ method?: string; path?: string; body: string }> = [];
        vi.spyOn(httpModule.default, 'request').mockImplementation(((opts: any, cb: any) => {
            const record = { method: opts.method, path: opts.path, body: '' };
            sentRequests.push(record);
            const req = new EventEmitter() as any;
            req.write = (chunk: any) => { record.body += String(chunk); };
            req.end = () => {
                const res = new PassThrough() as any;
                res.statusCode = 200;
                process.nextTick(() => {
                    cb(res);
                    res.end(Buffer.from(JSON.stringify({ is_favorite: true })));
                });
            };
            return req;
        }) as any);

        vi.useRealTimers();

        const favRes = await coordinator.favoriteCurrentWallpaper(8000);
        expect(favRes).toEqual({ success: true, isFavorite: true });
        expect(sentRequests[0]).toMatchObject({
            method: 'PATCH',
            path: '/api/rotation-history/vault-image/v-ext/777'
        });

        const blRes = await coordinator.blacklistCurrentWallpaper(8000);
        expect(blRes).toEqual({ success: true });
        expect(sentRequests[1]).toMatchObject({
            method: 'PATCH',
            path: '/api/rotation-history/vault-image/v-ext/777'
        });

        // Previous wallpaper distinguishes id 777 on v-ext from id 777 on Main Vault!
        const prevRes = await coordinator.previousWallpaper(8000);
        expect(prevRes).toEqual({ success: true });
        const setWpCall = sentRequests.find((r) => r.path === '/api/rotation-history/set-wallpaper');
        expect(setWpCall).toBeDefined();
        expect(JSON.parse(setWpCall!.body)).toEqual({
            image_id: 777,
            target_monitor: 'all',
            style: 'fill'
        });
    });
});
