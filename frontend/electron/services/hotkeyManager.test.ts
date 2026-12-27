/**
 * @file
 * Unit tests for HotkeyManager service.
 */
/* eslint-disable no-magic-numbers */
// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    registerSpy,
    unregisterSpy,
    unregisterAllSpy,
    readWindowSettingsSpy,
    writeWindowSettingsSpy,
} = vi.hoisted(() => ({
    registerSpy: vi.fn(),
    unregisterSpy: vi.fn(),
    unregisterAllSpy: vi.fn(),
    readWindowSettingsSpy: vi.fn(),
    writeWindowSettingsSpy: vi.fn(),
}));

vi.mock('electron', () => ({
    globalShortcut: {
        register: registerSpy,
        unregister: unregisterSpy,
        unregisterAll: unregisterAllSpy,
    },
}));

vi.mock('./appContext', () => ({
    readWindowSettings: readWindowSettingsSpy,
    writeWindowSettings: writeWindowSettingsSpy,
}));

import {
    DEFAULT_HOTKEY_BINDINGS,
    HotkeyManager,
    type HotkeyActionHandlers,
} from './hotkeyManager';

function createMockHandlers(): HotkeyActionHandlers {
    return {
        nextWallpaper: vi.fn(),
        previousWallpaper: vi.fn(),
        togglePause: vi.fn(),
        favoriteCurrent: vi.fn(),
        blacklistCurrent: vi.fn(),
    };
}

describe('HotkeyManager', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        registerSpy.mockReturnValue(true);
        readWindowSettingsSpy.mockResolvedValue({});
        writeWindowSettingsSpy.mockResolvedValue(true);
    });

    it('registers default bindings on init when no settings exist', async () => {
        const handlers = createMockHandlers();
        const manager = new HotkeyManager(handlers);

        const state = await manager.init();

        expect(state.enabled).toBe(true);
        expect(state.bindings).toEqual(DEFAULT_HOTKEY_BINDINGS);
        expect(registerSpy).toHaveBeenCalledTimes(5);
        expect(state.status.nextWallpaper).toEqual({ registered: true });
        expect(state.status.previousWallpaper).toEqual({ registered: true });
        expect(state.status.togglePause).toEqual({ registered: true });
        expect(state.status.favoriteCurrent).toEqual({ registered: true });
        expect(state.status.blacklistCurrent).toEqual({ registered: true });
    });

    it('loads persisted bindings and enabled flag from window settings', async () => {
        readWindowSettingsSpy.mockResolvedValue({
            globalHotkeys: {
                enabled: false,
                bindings: {
                    nextWallpaper: 'CommandOrControl+Shift+N',
                },
            },
        });

        const manager = new HotkeyManager(createMockHandlers());
        const state = await manager.init();

        expect(state.enabled).toBe(false);
        expect(state.bindings.nextWallpaper).toBe('CommandOrControl+Shift+N');
        expect(state.bindings.previousWallpaper).toBe(DEFAULT_HOTKEY_BINDINGS.previousWallpaper);
        expect(registerSpy).not.toHaveBeenCalled();
        expect(state.status.nextWallpaper.registered).toBe(false);
    });

    it('invokes the registered handler callback when a shortcut fires', async () => {
        const handlers = createMockHandlers();
        const callbacks = new Map<string, () => void>();
        registerSpy.mockImplementation((accelerator: string, cb: () => void) => {
            callbacks.set(accelerator, cb);
            return true;
        });

        const manager = new HotkeyManager(handlers);
        await manager.init();

        callbacks.get(DEFAULT_HOTKEY_BINDINGS.nextWallpaper)?.();
        callbacks.get(DEFAULT_HOTKEY_BINDINGS.favoriteCurrent)?.();

        expect(handlers.nextWallpaper).toHaveBeenCalledTimes(1);
        expect(handlers.favoriteCurrent).toHaveBeenCalledTimes(1);
    });

    it('surfaces OS conflict status when globalShortcut.register returns false', async () => {
        registerSpy.mockImplementation((accelerator: string) => {
            return accelerator !== DEFAULT_HOTKEY_BINDINGS.blacklistCurrent;
        });

        const manager = new HotkeyManager(createMockHandlers());
        const state = await manager.init();

        expect(state.status.nextWallpaper.registered).toBe(true);
        expect(state.status.blacklistCurrent.registered).toBe(false);
        expect(state.status.blacklistCurrent.error).toContain('in use');
    });

    it('handles thrown errors from globalShortcut.register without crashing', async () => {
        registerSpy.mockImplementation((accelerator: string) => {
            if (accelerator === DEFAULT_HOTKEY_BINDINGS.togglePause) {
                throw new Error('Bad accelerator');
            }
            return true;
        });

        const manager = new HotkeyManager(createMockHandlers());
        const state = await manager.init();

        expect(state.status.togglePause.registered).toBe(false);
        expect(state.status.togglePause.error).toContain('Bad accelerator');
    });

    it('detects duplicate bindings across actions and reports conflict', async () => {
        const manager = new HotkeyManager(createMockHandlers());
        await manager.init();

        const nextState = await manager.updateConfig({
            bindings: {
                ...DEFAULT_HOTKEY_BINDINGS,
                previousWallpaper: DEFAULT_HOTKEY_BINDINGS.nextWallpaper,
            },
        });

        expect(nextState.status.nextWallpaper.registered).toBe(true);
        expect(nextState.status.previousWallpaper.registered).toBe(false);
        expect(nextState.status.previousWallpaper.error).toContain('Duplicate shortcut');
    });

    it('persists updated config and re-registers shortcuts', async () => {
        readWindowSettingsSpy.mockResolvedValue({ closeBehavior: 'minimize' });
        const manager = new HotkeyManager(createMockHandlers());
        await manager.init();

        vi.clearAllMocks();
        registerSpy.mockReturnValue(true);

        const nextState = await manager.updateConfig({
            enabled: true,
            bindings: {
                ...DEFAULT_HOTKEY_BINDINGS,
                nextWallpaper: 'CommandOrControl+Shift+Right',
            },
        });

        expect(unregisterSpy).toHaveBeenCalledTimes(5);
        expect(registerSpy).toHaveBeenCalledWith(
            'CommandOrControl+Shift+Right',
            expect.any(Function)
        );
        expect(writeWindowSettingsSpy).toHaveBeenCalledWith({
            closeBehavior: 'minimize',
            globalHotkeys: {
                enabled: true,
                bindings: {
                    ...DEFAULT_HOTKEY_BINDINGS,
                    nextWallpaper: 'CommandOrControl+Shift+Right',
                },
            },
        });
        expect(nextState.bindings.nextWallpaper).toBe('CommandOrControl+Shift+Right');
    });

    it('unregisters all shortcuts cleanly on exit', async () => {
        const manager = new HotkeyManager(createMockHandlers());
        await manager.init();

        manager.unregisterAll();

        expect(unregisterSpy).toHaveBeenCalledTimes(5);
        expect(unregisterAllSpy).toHaveBeenCalledTimes(1);
        expect(manager.getState().status.nextWallpaper.registered).toBe(false);
    });
});
