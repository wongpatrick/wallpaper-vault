/**
 * @file
 * Module: WatchedFoldersSection Component
 * Description: Settings section for configuring automatic drop-to-import watched inbox folders,
 * viewing live watcher status, saving configuration, and triggering immediate scans.
 */
import { useEffect, useMemo, useState } from 'react';
import {
    Alert,
    Badge,
    Button,
    Group,
    Loader,
    NumberInput,
    Paper,
    Select,
    Stack,
    Switch,
    Text,
    Tooltip,
    ActionIcon,
} from '@mantine/core';
import {
    IconAlertCircle,
    IconAlertTriangle,
    IconFolderPlus,
    IconRefresh,
    IconTrash,
    IconDeviceFloppy,
} from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import {
    useGetWatcherConfigApiWatcherConfigGet,
    useUpdateWatcherConfigApiWatcherConfigPut,
    useScanWatcherNowApiWatcherScanNowPost,
    getGetWatcherConfigApiWatcherConfigGetQueryKey,
} from '../../../api/generated/watcher/watcher';
import { useListLibraryPathsApiLibraryPathsGet } from '../../../api/generated/library-paths/library-paths';
import type { WatchedFolderConfig } from '../../../api/model';
import { PathInput } from '../../../components/ui/PathInput';
import { useAppNotifications } from '../../../hooks/useAppNotifications';
import { SettingsSection } from './SettingsSection';

const DEFAULT_DEBOUNCE_SECONDS = 5;
const MIN_DEBOUNCE_SECONDS = 0;
const MAX_DEBOUNCE_SECONDS = 300;
const WATCHER_STATUS_POLL_MS = 10000;

interface EditableWatchedFolder {
    path: string;
    target_library_path_id: number | null;
    auto_tag: boolean;
    delete_source: boolean;
    debounce_seconds: number;
}

interface WatcherDraftState {
    watcher_enabled: boolean;
    watcher_skip_duplicates: boolean;
    watcher_folders: EditableWatchedFolder[];
}

function normalizeFolders(folders?: WatchedFolderConfig[]): EditableWatchedFolder[] {
    return (folders ?? []).map((folder) => ({
        path: folder.path ?? '',
        target_library_path_id:
            typeof folder.target_library_path_id === 'number' ? folder.target_library_path_id : null,
        auto_tag: folder.auto_tag ?? true,
        delete_source: folder.delete_source ?? false,
        debounce_seconds:
            typeof folder.debounce_seconds === 'number'
                ? folder.debounce_seconds
                : DEFAULT_DEBOUNCE_SECONDS,
    }));
}

function extractApiErrorMessage(err: unknown, fallback: string): string {
    if (err && typeof err === 'object') {
        const responseData = (err as { response?: { data?: { detail?: unknown } } }).response?.data;
        const detail = responseData?.detail;
        if (typeof detail === 'string' && detail.trim()) {
            return detail;
        }
        if (Array.isArray(detail) && detail.length > 0) {
            const messages = detail
                .map((item) => {
                    if (typeof item === 'string') return item;
                    if (item && typeof item === 'object' && 'msg' in item) {
                        return String((item as { msg: unknown }).msg);
                    }
                    return '';
                })
                .filter(Boolean);
            if (messages.length > 0) {
                return messages.join(' ');
            }
        }
        if (err instanceof Error && err.message) {
            return err.message;
        }
    }
    return fallback;
}

function formatLastScanTime(timestamp?: string | null): string {
    if (!timestamp) return 'Never';
    const parsed = new Date(timestamp);
    if (Number.isNaN(parsed.getTime())) return timestamp;
    return parsed.toLocaleString();
}

export function WatchedFoldersSection() {
    const queryClient = useQueryClient();
    const { showSuccess, showError, showWarning, showInfo } = useAppNotifications();

    const {
        data: watcherData,
        isLoading,
        isError: isLoadError,
        error: loadError,
    } = useGetWatcherConfigApiWatcherConfigGet(undefined, {
        query: {
            refetchInterval: WATCHER_STATUS_POLL_MS,
        },
    });

    const { data: libraryPathsData } = useListLibraryPathsApiLibraryPathsGet();
    const updateMutation = useUpdateWatcherConfigApiWatcherConfigPut();
    const scanNowMutation = useScanWatcherNowApiWatcherScanNowPost();

    const [draft, setDraft] = useState<WatcherDraftState | null>(null);
    const [savedSnapshot, setSavedSnapshot] = useState<string>('');
    const [saveError, setSaveError] = useState<string | null>(null);

    const isDirty = useMemo(() => {
        if (!draft) return false;
        return JSON.stringify(draft) !== savedSnapshot;
    }, [draft, savedSnapshot]);

    useEffect(() => {
        if (!watcherData) return;
        const serverDraft: WatcherDraftState = {
            watcher_enabled: Boolean(watcherData.watcher_enabled),
            watcher_skip_duplicates: watcherData.watcher_skip_duplicates ?? true,
            watcher_folders: normalizeFolders(watcherData.watcher_folders),
        };
        const serverSnapshot = JSON.stringify(serverDraft);
        if (!draft || !isDirty) {
            setDraft(serverDraft);
            setSavedSnapshot(serverSnapshot);
        }
        // Only sync from server when server data changes or draft is clean.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [watcherData]);

    const libraryPathOptions = useMemo(() => {
        const defaultOption = { value: '', label: 'Default Library Path' };
        const dynamicOptions = (libraryPathsData?.items ?? []).map((item) => ({
            value: String(item.id),
            label: item.label ? `${item.label} (${item.path})` : item.path,
        }));
        return [defaultOption, ...dynamicOptions];
    }, [libraryPathsData]);

    const status = watcherData?.status;
    const isDemoDisabled = Boolean(status?.demo_mode_disabled);
    const isRunning = Boolean(status?.running);
    const isDisabled = isDemoDisabled || updateMutation.isPending;

    const handleAddFolder = () => {
        setSaveError(null);
        setDraft((prev) => {
            if (!prev) return prev;
            return {
                ...prev,
                watcher_folders: [
                    ...prev.watcher_folders,
                    {
                        path: '',
                        target_library_path_id: null,
                        auto_tag: true,
                        delete_source: false,
                        debounce_seconds: DEFAULT_DEBOUNCE_SECONDS,
                    },
                ],
            };
        });
    };

    const handleRemoveFolder = (index: number) => {
        setSaveError(null);
        setDraft((prev) => {
            if (!prev) return prev;
            return {
                ...prev,
                watcher_folders: prev.watcher_folders.filter((_, i) => i !== index),
            };
        });
    };

    const handleFolderChange = (
        index: number,
        patch: Partial<EditableWatchedFolder>
    ) => {
        setSaveError(null);
        setDraft((prev) => {
            if (!prev) return prev;
            return {
                ...prev,
                watcher_folders: prev.watcher_folders.map((folder, i) =>
                    i === index ? { ...folder, ...patch } : folder
                ),
            };
        });
    };

    const handleSave = async () => {
        if (!draft) return;
        setSaveError(null);

        const trimmedFolders = draft.watcher_folders.map((folder) => ({
            ...folder,
            path: folder.path.trim(),
        }));

        if (trimmedFolders.some((folder) => !folder.path)) {
            setSaveError('Every watched folder must have a non-empty directory path.');
            return;
        }

        try {
            const response = await updateMutation.mutateAsync({
                data: {
                    watcher_enabled: draft.watcher_enabled,
                    watcher_skip_duplicates: draft.watcher_skip_duplicates,
                    watcher_folders: trimmedFolders,
                },
            });

            const nextDraft: WatcherDraftState = {
                watcher_enabled: Boolean(response.watcher_enabled),
                watcher_skip_duplicates: response.watcher_skip_duplicates ?? true,
                watcher_folders: normalizeFolders(response.watcher_folders),
            };
            setDraft(nextDraft);
            setSavedSnapshot(JSON.stringify(nextDraft));
            queryClient.setQueryData(getGetWatcherConfigApiWatcherConfigGetQueryKey(), response);
            showSuccess('Watched folder settings saved.', 'Folder Watcher Updated');
        } catch (err) {
            const message = extractApiErrorMessage(err, 'Failed to save watched folder configuration.');
            setSaveError(message);
            showError(message, 'Folder Watcher Error');
        }
    };

    const handleScanNow = async () => {
        try {
            const result = await scanNowMutation.mutateAsync({});
            await queryClient.invalidateQueries({
                queryKey: getGetWatcherConfigApiWatcherConfigGetQueryKey(),
            });

            if (result.status === 'demo_mode_disabled') {
                showWarning(result.message, 'Demo Mode');
                return;
            }
            if (result.status === 'disabled') {
                showInfo(result.message, 'Folder Watcher Disabled');
                return;
            }
            if (result.status === 'error') {
                showError(result.message, 'Folder Watcher Scan Error');
                return;
            }

            const { imported_count, skipped_duplicates, error_count } = result.summary;
            if ((error_count ?? 0) > 0) {
                showWarning(
                    result.message ||
                        `Imported ${imported_count ?? 0}, skipped ${skipped_duplicates ?? 0} duplicates, ${error_count} errors.`,
                    'Folder Watcher Scan Completed with Warnings'
                );
            } else {
                showSuccess(
                    result.message ||
                        `Imported ${imported_count ?? 0}, skipped ${skipped_duplicates ?? 0} duplicates.`,
                    'Folder Watcher Scan Complete'
                );
            }
        } catch (err) {
            const message = extractApiErrorMessage(err, 'Failed to trigger folder watcher scan.');
            showError(message, 'Folder Watcher Scan Error');
        }
    };

    return (
        <SettingsSection
            title="Automatic Folder Watcher (Drop-to-Import)"
            description="Monitor inbox folders for newly dropped images or subfolders, wait for copies to stabilize, and import them automatically."
            isDirty={isDirty}
            footer={
                !isLoading && draft ? (
                    <>
                        <Button
                            type="button"
                            variant="light"
                            leftSection={<IconRefresh size={16} />}
                            onClick={handleScanNow}
                            loading={scanNowMutation.isPending}
                            disabled={isDemoDisabled || isDirty}
                            title={isDirty ? 'Save changes before scanning' : undefined}
                        >
                            Scan Now
                        </Button>
                        <Button
                            type="button"
                            leftSection={<IconDeviceFloppy size={16} />}
                            onClick={handleSave}
                            loading={updateMutation.isPending}
                            disabled={isDemoDisabled || !isDirty}
                        >
                            Save Changes
                        </Button>
                    </>
                ) : undefined
            }
        >
            <Stack gap="md">
                {isDemoDisabled && (
                    <Alert
                        color="orange"
                        icon={<IconAlertTriangle size={16} />}
                        title="Disabled in Demo Mode"
                    >
                        Automatic folder watching is disabled in demo mode to protect the sandbox environment.
                    </Alert>
                )}

                {isLoadError && (
                    <Alert
                        color="red"
                        icon={<IconAlertCircle size={16} />}
                        title="Failed to Load Watcher Configuration"
                    >
                        {extractApiErrorMessage(loadError, 'Could not fetch watcher configuration from the backend.')}
                    </Alert>
                )}

                {saveError && (
                    <Alert
                        color="red"
                        icon={<IconAlertCircle size={16} />}
                        title="Watcher Configuration Error"
                        withCloseButton
                        onClose={() => setSaveError(null)}
                    >
                        {saveError}
                    </Alert>
                )}

                {status?.last_error && (
                    <Alert
                        color="red"
                        icon={<IconAlertTriangle size={16} />}
                        title="Last Watcher Error"
                    >
                        {status.last_error}
                    </Alert>
                )}

                {isLoading || !draft ? (
                    <Group justify="center" py="md">
                        <Loader size="sm" />
                        <Text size="sm" c="dimmed">
                            Loading folder watcher settings...
                        </Text>
                    </Group>
                ) : (
                    <>
                        <Paper withBorder p="sm" radius="md">
                            <Group justify="space-between" align="center" wrap="wrap" gap="sm">
                                <Group gap="sm">
                                    <Badge
                                        color={isDemoDisabled ? 'gray' : isRunning ? 'teal' : 'gray'}
                                        variant={isRunning ? 'filled' : 'light'}
                                    >
                                        {isDemoDisabled ? 'Demo Disabled' : isRunning ? 'Running' : 'Stopped'}
                                    </Badge>
                                    <Text size="xs" c="dimmed">
                                        Last scan: {formatLastScanTime(status?.last_scan_at)}
                                    </Text>
                                    {(status?.pending_entries ?? 0) > 0 && (
                                        <Badge color="blue" variant="light" size="sm">
                                            {status?.pending_entries} pending
                                        </Badge>
                                    )}
                                </Group>
                                {status?.last_summary && (
                                    <Text size="xs" c="dimmed">
                                        Last result: {status.last_summary.imported_count ?? 0} imported,{' '}
                                        {status.last_summary.skipped_duplicates ?? 0} duplicates skipped
                                        {(status.last_summary.error_count ?? 0) > 0
                                            ? `, ${status.last_summary.error_count} errors`
                                            : ''}
                                    </Text>
                                )}
                            </Group>
                        </Paper>

                        <Switch
                            label="Enable automatic folder watcher"
                            description="Automatically detect and import stable files or folders dropped into the inbox directories below."
                            checked={draft.watcher_enabled}
                            disabled={isDisabled}
                            onChange={(e) => {
                                setSaveError(null);
                                const checked = e.currentTarget.checked;
                                setDraft((prev) => (prev ? { ...prev, watcher_enabled: checked } : prev));
                            }}
                        />

                        <Switch
                            label="Skip duplicate images"
                            description="Check perceptual hashes before importing and skip images that already exist in your library."
                            checked={draft.watcher_skip_duplicates}
                            disabled={isDisabled}
                            onChange={(e) => {
                                setSaveError(null);
                                const checked = e.currentTarget.checked;
                                setDraft((prev) =>
                                    prev ? { ...prev, watcher_skip_duplicates: checked } : prev
                                );
                            }}
                        />

                        <Group justify="space-between" align="center" mt="xs">
                            <div>
                                <Text fw={500} size="sm">
                                    Watched Inbox Folders
                                </Text>
                                <Text size="xs" c="dimmed">
                                    Inbox folders must exist on disk and must not overlap any library root path.
                                </Text>
                            </div>
                            <Button
                                type="button"
                                size="xs"
                                variant="light"
                                leftSection={<IconFolderPlus size={14} />}
                                onClick={handleAddFolder}
                                disabled={isDisabled}
                            >
                                Add Watched Folder
                            </Button>
                        </Group>

                        {draft.watcher_folders.length === 0 ? (
                            <Alert color="blue" icon={<IconAlertCircle size={16} />}>
                                No watched inbox folders configured yet. Click &quot;Add Watched Folder&quot; to begin.
                            </Alert>
                        ) : (
                            <Stack gap="sm">
                                {draft.watcher_folders.map((folder, index) => (
                                    <Paper key={index} withBorder p="md" radius="md">
                                        <Stack gap="sm">
                                            <Group justify="space-between" align="flex-start" wrap="nowrap">
                                                <div style={{ flex: 1 }}>
                                                    <PathInput
                                                        label={`Inbox Folder #${index + 1}`}
                                                        description="Select a drop folder using the picker (desktop app) or enter a directory path."
                                                        placeholder="C:/Inbox or /path/to/inbox"
                                                        value={folder.path}
                                                        disabled={isDisabled}
                                                        onChange={(val) =>
                                                            handleFolderChange(index, { path: val })
                                                        }
                                                    />
                                                </div>
                                                <Tooltip label="Remove watched folder">
                                                    <ActionIcon
                                                        variant="subtle"
                                                        color="red"
                                                        mt={28}
                                                        disabled={isDisabled}
                                                        aria-label={`Remove watched folder ${index + 1}`}
                                                        onClick={() => handleRemoveFolder(index)}
                                                    >
                                                        <IconTrash size={16} />
                                                    </ActionIcon>
                                                </Tooltip>
                                            </Group>

                                            <Group grow align="flex-start" wrap="wrap">
                                                <Select
                                                    label="Target Library Path"
                                                    description="Where imported sets will be moved."
                                                    data={libraryPathOptions}
                                                    value={
                                                        folder.target_library_path_id !== null
                                                            ? String(folder.target_library_path_id)
                                                            : ''
                                                    }
                                                    allowDeselect={false}
                                                    disabled={isDisabled}
                                                    onChange={(val) =>
                                                        handleFolderChange(index, {
                                                            target_library_path_id: val
                                                                ? Number(val)
                                                                : null,
                                                        })
                                                    }
                                                />
                                                <NumberInput
                                                    label="Debounce (seconds)"
                                                    description="Wait time after the last file change before importing."
                                                    min={MIN_DEBOUNCE_SECONDS}
                                                    max={MAX_DEBOUNCE_SECONDS}
                                                    value={folder.debounce_seconds}
                                                    disabled={isDisabled}
                                                    onChange={(val) =>
                                                        handleFolderChange(index, {
                                                            debounce_seconds:
                                                                typeof val === 'number' && !Number.isNaN(val)
                                                                    ? val
                                                                    : DEFAULT_DEBOUNCE_SECONDS,
                                                        })
                                                    }
                                                />
                                            </Group>

                                            <Group gap="xl" wrap="wrap">
                                                <Switch
                                                    label="Auto-tag imported images"
                                                    description="Run AI auto-tagging when configured."
                                                    checked={folder.auto_tag}
                                                    disabled={isDisabled}
                                                    onChange={(e) =>
                                                        handleFolderChange(index, {
                                                            auto_tag: e.currentTarget.checked,
                                                        })
                                                    }
                                                />
                                                <Switch
                                                    label="Delete source files after import"
                                                    description="Warning: permanently deletes imported files/subfolders (never deletes the inbox root itself)."
                                                    color="red"
                                                    checked={folder.delete_source}
                                                    disabled={isDisabled}
                                                    onChange={(e) =>
                                                        handleFolderChange(index, {
                                                            delete_source: e.currentTarget.checked,
                                                        })
                                                    }
                                                />
                                            </Group>
                                        </Stack>
                                    </Paper>
                                ))}
                            </Stack>
                        )}
                    </>
                )}
            </Stack>
        </SettingsSection>
    );
}
