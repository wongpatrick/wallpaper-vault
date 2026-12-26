/**
 * @file
 * Global keyboard shortcut manager for Electron main process.
 * Encapsulates globalShortcut registration, persistence in window-settings.json,
 * duplicate/OS conflict detection, and clean unregistration on exit.
 */
import { globalShortcut } from 'electron';
import { readWindowSettings, writeWindowSettings } from './appContext';

export type HotkeyAction =
    | 'nextWallpaper'
    | 'previousWallpaper'
    | 'togglePause'
    | 'favoriteCurrent'
    | 'blacklistCurrent';

export type HotkeyBindings = Record<HotkeyAction, string>;

export interface HotkeyRegistrationStatus {
    registered: boolean;
    error?: string;
}

export type HotkeyStatusMap = Record<HotkeyAction, HotkeyRegistrationStatus>;

export interface HotkeyConfig {
    enabled: boolean;
    bindings: HotkeyBindings;
}

export interface HotkeyState extends HotkeyConfig {
    status: HotkeyStatusMap;
}

export type HotkeyActionHandlers = Record<HotkeyAction, () => void | Promise<void>>;

export const HOTKEY_ACTIONS: readonly HotkeyAction[] = [
    'nextWallpaper',
    'previousWallpaper',
    'togglePause',
    'favoriteCurrent',
    'blacklistCurrent',
] as const;

export const DEFAULT_HOTKEY_BINDINGS: HotkeyBindings = {
    nextWallpaper: 'CommandOrControl+Alt+Right',
    previousWallpaper: 'CommandOrControl+Alt+Left',
    togglePause: 'CommandOrControl+Alt+P',
    favoriteCurrent: 'CommandOrControl+Alt+F',
    blacklistCurrent: 'CommandOrControl+Alt+B',
};

const SETTINGS_KEY = 'globalHotkeys';

function createEmptyStatus(): HotkeyStatusMap {
    return {
        nextWallpaper: { registered: false },
        previousWallpaper: { registered: false },
        togglePause: { registered: false },
        favoriteCurrent: { registered: false },
        blacklistCurrent: { registered: false },
    };
}

function normalizeAccelerator(value: unknown): string {
    if (typeof value !== 'string') return '';
    return value.trim();
}

function sanitizeBindings(raw: unknown): HotkeyBindings {
    const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const result: HotkeyBindings = { ...DEFAULT_HOTKEY_BINDINGS };
    for (const action of HOTKEY_ACTIONS) {
        if (Object.prototype.hasOwnProperty.call(source, action)) {
            result[action] = normalizeAccelerator(source[action]);
        }
    }
    return result;
}

export class HotkeyManager {
    private handlers: HotkeyActionHandlers;
    private enabled = true;
    private bindings: HotkeyBindings = { ...DEFAULT_HOTKEY_BINDINGS };
    private status: HotkeyStatusMap = createEmptyStatus();
    private registeredAccelerators: Set<string> = new Set();

    constructor(handlers: HotkeyActionHandlers) {
        this.handlers = handlers;
    }

    public async init(): Promise<HotkeyState> {
        try {
            const settings = await readWindowSettings();
            const stored = settings[SETTINGS_KEY];
            if (stored && typeof stored === 'object') {
                const record = stored as Record<string, unknown>;
                this.enabled = record.enabled !== false;
                this.bindings = sanitizeBindings(record.bindings);
            } else {
                this.enabled = true;
                this.bindings = { ...DEFAULT_HOTKEY_BINDINGS };
            }
        } catch (err) {
            console.error('[HotkeyManager] Failed to load hotkey settings:', err);
            this.enabled = true;
            this.bindings = { ...DEFAULT_HOTKEY_BINDINGS };
        }

        this.applyRegistrations();
        return this.getState();
    }

    public getState(): HotkeyState {
        const statusCopy = {} as HotkeyStatusMap;
        for (const action of HOTKEY_ACTIONS) {
            statusCopy[action] = { ...this.status[action] };
        }
        return {
            enabled: this.enabled,
            bindings: { ...this.bindings },
            status: statusCopy,
        };
    }

    public async updateConfig(config: Partial<HotkeyConfig>): Promise<HotkeyState> {
        if (typeof config.enabled === 'boolean') {
            this.enabled = config.enabled;
        }
        if (config.bindings && typeof config.bindings === 'object') {
            this.bindings = sanitizeBindings({
                ...this.bindings,
                ...config.bindings,
            });
        }

        this.applyRegistrations();

        try {
            const settings = await readWindowSettings();
            settings[SETTINGS_KEY] = {
                enabled: this.enabled,
                bindings: { ...this.bindings },
            };
            await writeWindowSettings(settings);
        } catch (err) {
            console.error('[HotkeyManager] Failed to persist hotkey settings:', err);
        }

        return this.getState();
    }

    public unregisterAll(): void {
        for (const accelerator of this.registeredAccelerators) {
            try {
                globalShortcut.unregister(accelerator);
            } catch {
                // ignore unregister errors during cleanup
            }
        }
        this.registeredAccelerators.clear();
        try {
            globalShortcut.unregisterAll();
        } catch {
            // ignore unregisterAll errors during cleanup
        }
        this.status = createEmptyStatus();
    }

    private unregisterTracked(): void {
        for (const accelerator of this.registeredAccelerators) {
            try {
                globalShortcut.unregister(accelerator);
            } catch (err) {
                console.warn(`[HotkeyManager] Failed to unregister "${accelerator}":`, err);
            }
        }
        this.registeredAccelerators.clear();
    }

    private applyRegistrations(): void {
        this.unregisterTracked();
        const nextStatus = createEmptyStatus();

        if (!this.enabled) {
            this.status = nextStatus;
            return;
        }

        const seenNormalized = new Set<string>();

        for (const action of HOTKEY_ACTIONS) {
            const accelerator = normalizeAccelerator(this.bindings[action]);
            if (!accelerator) {
                nextStatus[action] = { registered: false };
                continue;
            }

            const dedupeKey = accelerator.toLowerCase();
            if (seenNormalized.has(dedupeKey)) {
                nextStatus[action] = {
                    registered: false,
                    error: `Duplicate shortcut "${accelerator}" is already assigned to another action.`,
                };
                continue;
            }

            seenNormalized.add(dedupeKey);

            try {
                const ok = globalShortcut.register(accelerator, () => {
                    try {
                        const result = this.handlers[action]();
                        if (result && typeof (result as Promise<void>).catch === 'function') {
                            void (result as Promise<void>).catch((err) => {
                                console.error(`[HotkeyManager] Handler error for "${action}":`, err);
                            });
                        }
                    } catch (err) {
                        console.error(`[HotkeyManager] Handler error for "${action}":`, err);
                    }
                });

                if (ok) {
                    this.registeredAccelerators.add(accelerator);
                    nextStatus[action] = { registered: true };
                } else {
                    nextStatus[action] = {
                        registered: false,
                        error: `Could not register "${accelerator}". It may be in use by another application or invalid.`,
                    };
                }
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                nextStatus[action] = {
                    registered: false,
                    error: `Invalid shortcut "${accelerator}": ${message}`,
                };
            }
        }

        this.status = nextStatus;
    }
}
