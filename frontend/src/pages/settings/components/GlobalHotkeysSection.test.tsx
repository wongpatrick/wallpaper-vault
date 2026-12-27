/**
 * @file
 * Unit tests for GlobalHotkeysSection component.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '../../../test/test-utils';
import { GlobalHotkeysSection } from './GlobalHotkeysSection';
import type { HotkeyBindings, HotkeyState } from '../../../types/electron';

const HOTKEY_COUNT = 5;
const DEFAULT_HOTKEY_BINDINGS: HotkeyBindings = {
    nextWallpaper: 'CommandOrControl+Alt+Right',
    previousWallpaper: 'CommandOrControl+Alt+Left',
    togglePause: 'CommandOrControl+Alt+P',
    favoriteCurrent: 'CommandOrControl+Alt+F',
    blacklistCurrent: 'CommandOrControl+Alt+B',
};

function createHotkeyState(overrides?: Partial<HotkeyState>): HotkeyState {
    return {
        enabled: true,
        bindings: { ...DEFAULT_HOTKEY_BINDINGS },
        status: {
            nextWallpaper: { registered: true },
            previousWallpaper: { registered: true },
            togglePause: { registered: true },
            favoriteCurrent: { registered: true },
            blacklistCurrent: { registered: true },
        },
        ...overrides,
    };
}

describe('GlobalHotkeysSection Component', () => {
    const originalElectron = (window as unknown as { electron?: unknown }).electron;

    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        (window as unknown as { electron?: unknown }).electron = originalElectron;
    });

    it('renders nothing when electron hotkey API is unavailable', () => {
        (window as unknown as { electron?: unknown }).electron = undefined;
        render(<GlobalHotkeysSection />);
        expect(screen.queryByText('Global Hotkeys')).not.toBeInTheDocument();
    });

    it('renders all actions and conflict badges', async () => {
        const getHotkeys = vi.fn().mockResolvedValue(
            createHotkeyState({
                status: {
                    nextWallpaper: { registered: true },
                    previousWallpaper: { registered: true },
                    togglePause: { registered: true },
                    favoriteCurrent: {
                        registered: false,
                        error: 'Could not register "CommandOrControl+Alt+F". It may be in use by another application or invalid.',
                    },
                    blacklistCurrent: { registered: true },
                },
            })
        );
        const setHotkeys = vi.fn();

        (window as unknown as { electron?: unknown }).electron = {
            getHotkeys,
            setHotkeys,
        };

        render(<GlobalHotkeysSection />);

        expect(await screen.findByText('Global Hotkeys')).toBeInTheDocument();
        expect(screen.getByText('Next Wallpaper')).toBeInTheDocument();
        expect(screen.getByText('Previous Wallpaper')).toBeInTheDocument();
        expect(screen.getByText('Pause / Resume Rotation')).toBeInTheDocument();
        expect(screen.getByText('Favorite Current Wallpaper')).toBeInTheDocument();
        expect(screen.getByText('Blacklist Current Wallpaper')).toBeInTheDocument();
        expect(screen.getByText('Shortcut Conflict Detected')).toBeInTheDocument();
        expect(screen.getByText('Conflict')).toBeInTheDocument();
        expect(screen.getAllByText('Registered')).toHaveLength(4);
    });

    it('toggles master enable switch via setHotkeys', async () => {
        const initialState = createHotkeyState({ enabled: true });
        const disabledState = createHotkeyState({
            enabled: false,
            status: {
                nextWallpaper: { registered: false },
                previousWallpaper: { registered: false },
                togglePause: { registered: false },
                favoriteCurrent: { registered: false },
                blacklistCurrent: { registered: false },
            },
        });
        const getHotkeys = vi.fn().mockResolvedValue(initialState);
        const setHotkeys = vi.fn().mockResolvedValue(disabledState);

        (window as unknown as { electron?: unknown }).electron = {
            getHotkeys,
            setHotkeys,
        };

        render(<GlobalHotkeysSection />);

        const toggle = await screen.findByRole('switch', { name: /Enable global hotkeys/i });
        fireEvent.click(toggle);

        await waitFor(() => {
            expect(setHotkeys).toHaveBeenCalledWith({ enabled: false });
        });
        expect(await screen.findAllByText('Disabled')).toHaveLength(HOTKEY_COUNT);
    });

    it('records a new shortcut via key-capture button', async () => {
        const initialState = createHotkeyState();
        const updatedState = createHotkeyState({
            bindings: {
                ...DEFAULT_HOTKEY_BINDINGS,
                nextWallpaper: 'CommandOrControl+Shift+N',
            },
        });
        const getHotkeys = vi.fn().mockResolvedValue(initialState);
        const setHotkeys = vi.fn().mockResolvedValue(updatedState);

        (window as unknown as { electron?: unknown }).electron = {
            getHotkeys,
            setHotkeys,
        };

        render(<GlobalHotkeysSection />);

        const captureBtn = await screen.findByRole('button', {
            name: 'Set shortcut for Next Wallpaper',
        });
        fireEvent.click(captureBtn);
        expect(captureBtn).toHaveTextContent('Press shortcut...');

        fireEvent.keyDown(captureBtn, {
            key: 'n',
            ctrlKey: true,
            shiftKey: true,
        });

        await waitFor(() => {
            expect(setHotkeys).toHaveBeenCalledWith({
                bindings: {
                    ...DEFAULT_HOTKEY_BINDINGS,
                    nextWallpaper: 'CommandOrControl+Shift+N',
                },
            });
        });
    });

    it('resets hotkeys to defaults when Reset to Defaults is clicked', async () => {
        const customState = createHotkeyState({
            enabled: false,
            bindings: {
                ...DEFAULT_HOTKEY_BINDINGS,
                nextWallpaper: 'CommandOrControl+Shift+Right',
            },
        });
        const getHotkeys = vi.fn().mockResolvedValue(customState);
        const setHotkeys = vi.fn().mockResolvedValue(createHotkeyState());

        (window as unknown as { electron?: unknown }).electron = {
            getHotkeys,
            setHotkeys,
        };

        render(<GlobalHotkeysSection />);

        const resetBtn = await screen.findByRole('button', { name: 'Reset to Defaults' });
        fireEvent.click(resetBtn);

        await waitFor(() => {
            expect(setHotkeys).toHaveBeenCalledWith({
                enabled: true,
                bindings: DEFAULT_HOTKEY_BINDINGS,
            });
        });
    });
});
