/**
 * @file
 * Module: GlobalHotkeysSection Component
 * Description: Electron-only Settings section for configuring system-wide global keyboard shortcuts.
 */
import { useEffect, useState, useCallback, type KeyboardEvent } from 'react';
import {
    Stack,
    Switch,
    Group,
    Text,
    Button,
    Badge,
    Paper,
    Tooltip,
    Alert,
    ActionIcon,
} from '@mantine/core';
import { IconKeyboard, IconRotate, IconX, IconAlertTriangle } from '@tabler/icons-react';
import { SettingsSection } from './SettingsSection';
import type { HotkeyAction, HotkeyBindings, HotkeyState } from '../../../types/electron';

interface HotkeyMeta {
    action: HotkeyAction;
    label: string;
    description: string;
}

const HOTKEY_METADATA: readonly HotkeyMeta[] = [
    {
        action: 'nextWallpaper',
        label: 'Next Wallpaper',
        description: 'Skip immediately to the next wallpaper.',
    },
    {
        action: 'previousWallpaper',
        label: 'Previous Wallpaper',
        description: 'Restore the previous unique wallpaper from rotation history.',
    },
    {
        action: 'togglePause',
        label: 'Pause / Resume Rotation',
        description: 'Toggle automatic wallpaper rotation on or off.',
    },
    {
        action: 'favoriteCurrent',
        label: 'Favorite Current Wallpaper',
        description: 'Toggle the favorite flag on the currently active wallpaper.',
    },
    {
        action: 'blacklistCurrent',
        label: 'Blacklist Current Wallpaper',
        description: 'Blacklist the active wallpaper from rotation and skip to the next.',
    },
] as const;

const DEFAULT_HOTKEY_BINDINGS: HotkeyBindings = {
    nextWallpaper: 'CommandOrControl+Alt+Right',
    previousWallpaper: 'CommandOrControl+Alt+Left',
    togglePause: 'CommandOrControl+Alt+P',
    favoriteCurrent: 'CommandOrControl+Alt+F',
    blacklistCurrent: 'CommandOrControl+Alt+B',
};

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta']);
const FUNCTION_KEY_REGEX = /^F([1-9]|1[0-9]|2[0-4])$/i;

function normalizeKeyForAccelerator(key: string): string | null {
    if (MODIFIER_KEYS.has(key)) return null;
    if (key === ' ') return 'Space';
    if (key.startsWith('Arrow')) return key.slice('Arrow'.length);
    if (key.length === 1) return key.toUpperCase();
    if (FUNCTION_KEY_REGEX.test(key)) return key.toUpperCase();
    return key;
}

function eventToAccelerator(event: KeyboardEvent<HTMLButtonElement>): string | null {
    const key = normalizeKeyForAccelerator(event.key);
    if (!key) return null;

    const parts: string[] = [];
    if (event.ctrlKey || event.metaKey) parts.push('CommandOrControl');
    if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');

    if (parts.length === 0 && !FUNCTION_KEY_REGEX.test(key)) {
        return null;
    }

    parts.push(key);
    return parts.join('+');
}

function formatAcceleratorForDisplay(accelerator: string): string {
    if (!accelerator) return 'Not set';
    return accelerator.replace(/CommandOrControl/g, 'Ctrl/Cmd');
}

export function GlobalHotkeysSection() {
    const [hotkeyState, setHotkeyState] = useState<HotkeyState | null>(null);
    const [recordingAction, setRecordingAction] = useState<HotkeyAction | null>(null);
    const [isSaving, setIsSaving] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    const hasHotkeyApi =
        typeof window.electron?.getHotkeys === 'function' &&
        typeof window.electron?.setHotkeys === 'function';

    useEffect(() => {
        if (!hasHotkeyApi) return;
        let cancelled = false;
        void window.electron
            .getHotkeys()
            .then((state) => {
                if (!cancelled) {
                    setHotkeyState(state);
                }
            })
            .catch((err) => {
                if (!cancelled) {
                    setErrorMessage(err instanceof Error ? err.message : 'Failed to load global hotkeys.');
                }
            });
        return () => {
            cancelled = true;
        };
    }, [hasHotkeyApi]);

    const applyUpdate = useCallback(async (patch: Partial<Pick<HotkeyState, 'enabled' | 'bindings'>>) => {
        if (!hasHotkeyApi) return;
        setIsSaving(true);
        setErrorMessage(null);
        try {
            const nextState = await window.electron.setHotkeys(patch);
            setHotkeyState(nextState);
        } catch (err) {
            setErrorMessage(err instanceof Error ? err.message : 'Failed to update global hotkeys.');
        } finally {
            setIsSaving(false);
        }
    }, [hasHotkeyApi]);

    const handleToggleEnabled = (checked: boolean) => {
        void applyUpdate({ enabled: checked });
    };

    const handleClearBinding = (action: HotkeyAction) => {
        if (!hotkeyState) return;
        void applyUpdate({
            bindings: {
                ...hotkeyState.bindings,
                [action]: '',
            },
        });
    };

    const handleResetDefaults = () => {
        setRecordingAction(null);
        void applyUpdate({
            enabled: true,
            bindings: { ...DEFAULT_HOTKEY_BINDINGS },
        });
    };

    const handleKeyDown = (action: HotkeyAction, event: KeyboardEvent<HTMLButtonElement>) => {
        if (recordingAction !== action) return;
        event.preventDefault();
        event.stopPropagation();

        if (event.key === 'Escape') {
            setRecordingAction(null);
            return;
        }

        if (
            (event.key === 'Backspace' || event.key === 'Delete') &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey
        ) {
            setRecordingAction(null);
            handleClearBinding(action);
            return;
        }

        const accelerator = eventToAccelerator(event);
        if (!accelerator || !hotkeyState) return;

        setRecordingAction(null);
        void applyUpdate({
            bindings: {
                ...hotkeyState.bindings,
                [action]: accelerator,
            },
        });
    };

    if (!hasHotkeyApi || !hotkeyState) {
        return null;
    }

    const hasConflicts =
        hotkeyState.enabled &&
        HOTKEY_METADATA.some(
            ({ action }) => hotkeyState.bindings[action] && !hotkeyState.status[action]?.registered
        );

    return (
        <SettingsSection
            title="Global Hotkeys"
            description="Control wallpaper rotation from any application using system-wide keyboard shortcuts. Changes apply immediately."
        >
            <Stack gap="md">
                {errorMessage && (
                    <Alert color="red" icon={<IconAlertTriangle size={16} />} title="Hotkey Error">
                        {errorMessage}
                    </Alert>
                )}

                <Group justify="space-between" align="center" wrap="wrap">
                    <Switch
                        label="Enable global hotkeys"
                        description="Register these shortcuts system-wide while Wallpaper Vault is running."
                        checked={hotkeyState.enabled}
                        disabled={isSaving}
                        onChange={(e) => handleToggleEnabled(e.currentTarget.checked)}
                    />
                    <Button
                        variant="light"
                        size="xs"
                        leftSection={<IconRotate size={14} />}
                        disabled={isSaving}
                        onClick={handleResetDefaults}
                    >
                        Reset to Defaults
                    </Button>
                </Group>

                {hasConflicts && (
                    <Alert color="orange" icon={<IconAlertTriangle size={16} />} title="Shortcut Conflict Detected">
                        One or more shortcuts could not be registered because they are duplicated or already used by the OS or another app.
                    </Alert>
                )}

                <Stack gap="xs">
                    {HOTKEY_METADATA.map(({ action, label, description }) => {
                        const binding = hotkeyState.bindings[action] || '';
                        const regStatus = hotkeyState.status[action];
                        const isRecording = recordingAction === action;
                        const isConflict = hotkeyState.enabled && Boolean(binding) && !regStatus?.registered;

                        let badgeColor: string = 'gray';
                        let badgeLabel = 'Disabled';
                        if (hotkeyState.enabled) {
                            if (!binding) {
                                badgeColor = 'gray';
                                badgeLabel = 'Unbound';
                            } else if (regStatus?.registered) {
                                badgeColor = 'green';
                                badgeLabel = 'Registered';
                            } else {
                                badgeColor = 'red';
                                badgeLabel = 'Conflict';
                            }
                        }

                        return (
                            <Paper key={action} withBorder p="sm" radius="md">
                                <Group justify="space-between" align="center" wrap="wrap" gap="sm">
                                    <div style={{ flex: '1 1 220px' }}>
                                        <Group gap="xs" align="center">
                                            <Text fw={500} size="sm">
                                                {label}
                                            </Text>
                                            {isConflict && regStatus?.error ? (
                                                <Tooltip label={regStatus.error} multiline w={280}>
                                                    <Badge color={badgeColor} size="sm" variant="light">
                                                        {badgeLabel}
                                                    </Badge>
                                                </Tooltip>
                                            ) : (
                                                <Badge color={badgeColor} size="sm" variant="light">
                                                    {badgeLabel}
                                                </Badge>
                                            )}
                                        </Group>
                                        <Text size="xs" c="dimmed">
                                            {description}
                                        </Text>
                                        {isConflict && regStatus?.error && (
                                            <Text size="xs" c="red" mt={2}>
                                                {regStatus.error}
                                            </Text>
                                        )}
                                    </div>

                                    <Group gap="xs">
                                        <Button
                                            type="button"
                                            size="xs"
                                            variant={isRecording ? 'filled' : 'default'}
                                            color={isRecording ? 'blue' : undefined}
                                            leftSection={<IconKeyboard size={14} />}
                                            disabled={isSaving}
                                            aria-label={`Set shortcut for ${label}`}
                                            onClick={() => setRecordingAction(isRecording ? null : action)}
                                            onKeyDown={(e) => handleKeyDown(action, e)}
                                            onBlur={() => {
                                                if (isRecording) setRecordingAction(null);
                                            }}
                                            styles={{
                                                root: {
                                                    minWidth: 185,
                                                    fontFamily: 'monospace',
                                                },
                                            }}
                                        >
                                            {isRecording
                                                ? 'Press shortcut...'
                                                : formatAcceleratorForDisplay(binding)}
                                        </Button>
                                        {binding && (
                                            <Tooltip label="Clear shortcut">
                                                <ActionIcon
                                                    variant="subtle"
                                                    color="gray"
                                                    size="sm"
                                                    disabled={isSaving}
                                                    aria-label={`Clear shortcut for ${label}`}
                                                    onClick={() => handleClearBinding(action)}
                                                >
                                                    <IconX size={14} />
                                                </ActionIcon>
                                            </Tooltip>
                                        )}
                                    </Group>
                                </Group>
                            </Paper>
                        );
                    })}
                </Stack>
            </Stack>
        </SettingsSection>
    );
}
