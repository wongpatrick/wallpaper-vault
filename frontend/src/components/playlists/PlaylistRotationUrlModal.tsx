/**
 * @file
 * Module: Playlist Rotation URL Modal
 * Description: Modal displaying DisplayFusion-compatible rotation URLs with aspect ratio and tag filters.
 */
import { useState, useEffect, useContext } from 'react';
import { Modal, Stack, Text, Group, Select, TextInput, Paper, CopyButton, Tooltip, ActionIcon, Badge, Divider } from '@mantine/core';
import { IconCopy, IconCheck, IconExternalLink, IconSettings } from '@tabler/icons-react';

import { API_BASE_URL } from '../../config';
import { VaultStateContext } from '../../context/VaultContext';

interface PlaylistRotationUrlModalProps {
    opened: boolean;
    onClose: () => void;
    playlistId: number;
    playlistName: string;
}

interface MonitorInfo {
    index: number;
    winNum?: number;
    bounds: {
        width: number;
        height: number;
    };
}

export function PlaylistRotationUrlModal({ opened, onClose, playlistId, playlistName }: PlaylistRotationUrlModalProps) {
    const [ratio, setRatio] = useState<string | null>('16x9');
    const [tags, setTags] = useState('');
    const [targetMonitor, setTargetMonitor] = useState<string>('all');
    const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
    const vaultState = useContext(VaultStateContext);

    const mainVault = vaultState?.vaults.find(v => v.kind === 'main' || v.isLocal);
    const activeVault = vaultState?.activeVault;
    const isRemotePlaylistVault = Boolean(
        activeVault &&
        mainVault &&
        activeVault.id !== mainVault.id &&
        activeVault.vaultId
    );
    const hostBaseUrl = (mainVault?.url || API_BASE_URL).replace(/\/+$/, '');

    useEffect(() => {
        if (opened && window.electron?.getMonitors) {
            window.electron.getMonitors().then((res) => {
                if (Array.isArray(res)) {
                    setMonitors(res);
                }
            });
        }
    }, [opened]);

    const monitorOptions = [
        { value: 'all', label: 'All Monitors (Global)' },
        ...monitors.map(m => ({
            value: String(m.index),
            label: `Monitor ${m.winNum || m.index + 1} (${m.bounds.width}x${m.bounds.height})`
        }))
    ];

    // Clean up tags: split by comma, trim, filter empty, then join with slashes
    const cleanTagsPath = tags
        .split(',')
        .map(t => t.trim())
        .filter(t => t.length > 0)
        .join('/');

    // Generate Path-based URL (routed through Main Vault proxy when viewing a secondary vault's playlist)
    let pathUrl = isRemotePlaylistVault
        ? `${hostBaseUrl}/api/rotation/random/file`
        : `${hostBaseUrl}/api/playlists/${playlistId}/random/file`;
    if (ratio) {
        if (cleanTagsPath) {
            pathUrl = isRemotePlaylistVault
                ? `${hostBaseUrl}/api/rotation/random/file/${ratio}/tags/${cleanTagsPath}/image.jpg`
                : `${hostBaseUrl}/api/playlists/${playlistId}/random/file/${ratio}/tags/${cleanTagsPath}/image.jpg`;
        } else {
            pathUrl = isRemotePlaylistVault
                ? `${hostBaseUrl}/api/rotation/random/file/${ratio}/image.jpg`
                : `${hostBaseUrl}/api/playlists/${playlistId}/random/file/${ratio}/image.jpg`;
        }
    } else if (cleanTagsPath && !isRemotePlaylistVault) {
        // Fallback to query param if no ratio but tags are specified
        pathUrl = `${hostBaseUrl}/api/playlists/${playlistId}/random/file?tags=${cleanTagsPath}`;
    }

    // Generate Query-based URL
    const queryParams: string[] = [];
    if (isRemotePlaylistVault && activeVault?.vaultId) {
        queryParams.push('source=playlist');
        queryParams.push(`playlist_id=${playlistId}`);
        queryParams.push(`playlist_vault_id=${encodeURIComponent(activeVault.vaultId)}`);
    }
    if (ratio) {
        queryParams.push(`aspect_ratio_label=${ratio}`);
    }
    if (tags) {
        const cleanTags = tags.split(',').map(t => t.trim()).filter(t => t.length > 0).join(',');
        if (cleanTags) {
            queryParams.push(`tags=${cleanTags}`);
        }
    }
    const queryBase = isRemotePlaylistVault
        ? `${hostBaseUrl}/api/rotation/random/file`
        : `${hostBaseUrl}/api/playlists/${playlistId}/random/file`;
    const queryUrl = `${queryBase}${queryParams.length > 0 ? `?${queryParams.join('&')}` : ''}`;

    const appendQueryParam = (url: string, param: string, value: string) => {
        if (!value) return url;
        const separator = url.includes('?') ? '&' : '?';
        return `${url}${separator}${param}=${encodeURIComponent(value)}`;
    };

    let finalPathUrl = pathUrl;
    if (isRemotePlaylistVault && activeVault?.vaultId) {
        finalPathUrl = appendQueryParam(finalPathUrl, 'source', 'playlist');
        finalPathUrl = appendQueryParam(finalPathUrl, 'playlist_id', String(playlistId));
        finalPathUrl = appendQueryParam(finalPathUrl, 'playlist_vault_id', activeVault.vaultId);
        if (!ratio && cleanTagsPath) {
            finalPathUrl = appendQueryParam(finalPathUrl, 'tags', cleanTagsPath);
        }
    }
    finalPathUrl = appendQueryParam(finalPathUrl, 'log_rotation', 'true');
    if (targetMonitor !== 'all') {
        finalPathUrl = appendQueryParam(finalPathUrl, 'target_monitor', targetMonitor);
    }

    let finalQueryUrl = appendQueryParam(queryUrl, 'log_rotation', 'true');
    if (targetMonitor !== 'all') {
        finalQueryUrl = appendQueryParam(finalQueryUrl, 'target_monitor', targetMonitor);
    }

    return (
        <Modal
            opened={opened}
            onClose={onClose}
            title={
                <Group gap="xs">
                    <IconSettings size={20} style={{ color: 'var(--mantine-color-blue-filled)' }} />
                    <Text fw={700}>Rotation URL: {playlistName}</Text>
                </Group>
            }
            radius="md"
            size="lg"
        >
            <Stack gap="md">
                <Text size="sm" c="dimmed">
                    Configure filters to generate a random wallpaper URL. These URLs are designed for use with wallpaper rotators like DisplayFusion.
                </Text>

                <Group grow align="flex-end">
                    <Select
                        label="Aspect Ratio Filter"
                        placeholder="All aspect ratios"
                        data={[
                            { value: '', label: 'All Ratios (No Filter)' },
                            { value: '16x9', label: '16:9 (Horizontal)' },
                            { value: '9x16', label: '9:16 (Vertical)' },
                            { value: '16x10', label: '16:10' },
                            { value: '21x9', label: '21:9 (Ultrawide)' },
                            { value: '4x3', label: '4:3' },
                        ]}
                        value={ratio}
                        onChange={setRatio}
                        radius="md"
                    />
                    <TextInput
                        label="Tag Filter (Optional)"
                        placeholder="comma, separated, tags"
                        value={tags}
                        onChange={(e) => setTags(e.currentTarget.value)}
                        radius="md"
                    />
                </Group>

                <Select
                    label="Target Monitor (Optional)"
                    description="Specify which monitor updates when DisplayFusion calls this URL"
                    placeholder="All Monitors (Global)"
                    data={monitorOptions}
                    value={targetMonitor}
                    onChange={(val) => setTargetMonitor(val || 'all')}
                    radius="md"
                />

                <Divider my="xs" />

                <Stack gap="xs">
                    <Group justify="space-between">
                        <Text fw={600} size="sm">DisplayFusion Compatible (Path-based)</Text>
                        {ratio && (
                            <Badge color="blue" variant="light" size="xs">
                                Recommended
                            </Badge>
                        )}
                    </Group>
                    <Paper
                        withBorder
                        p="xs"
                        radius="md"
                        style={{
                            backgroundColor: 'var(--mantine-color-default)',
                        }}
                    >
                        <Group justify="space-between" wrap="nowrap">
                            <Text
                                size="xs"
                                truncate
                                style={{
                                    fontFamily: 'monospace',
                                    color: 'var(--mantine-color-blue-filled)',
                                    flex: 1,
                                    marginRight: '8px'
                                }}
                            >
                                {finalPathUrl}
                            </Text>
                            <Group gap={5} wrap="nowrap">
                                <CopyButton value={finalPathUrl} timeout={2000}>
                                    {({ copied, copy }) => (
                                        <Tooltip label={copied ? 'Copied' : 'Copy'} withArrow position="top">
                                            <ActionIcon color={copied ? 'teal' : 'gray'} variant="subtle" onClick={copy}>
                                                {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
                                            </ActionIcon>
                                        </Tooltip>
                                    )}
                                </CopyButton>
                                <Tooltip label="Open in browser" withArrow position="top">
                                    <ActionIcon variant="subtle" color="gray" component="a" href={finalPathUrl} target="_blank">
                                        <IconExternalLink size={16} />
                                    </ActionIcon>
                                </Tooltip>
                            </Group>
                        </Group>
                    </Paper>
                </Stack>

                <Stack gap="xs" mt="sm">
                    <Text fw={600} size="sm">Standard Query URL (Optional)</Text>
                    <Paper
                        withBorder
                        p="xs"
                        radius="md"
                        style={{
                            backgroundColor: 'var(--mantine-color-default)',
                        }}
                    >
                        <Group justify="space-between" wrap="nowrap">
                            <Text
                                size="xs"
                                truncate
                                style={{
                                    fontFamily: 'monospace',
                                    color: 'var(--mantine-color-blue-filled)',
                                    flex: 1,
                                    marginRight: '8px'
                                }}
                            >
                                {finalQueryUrl}
                            </Text>
                            <Group gap={5} wrap="nowrap">
                                <CopyButton value={finalQueryUrl} timeout={2000}>
                                    {({ copied, copy }) => (
                                        <Tooltip label={copied ? 'Copied' : 'Copy'} withArrow position="top">
                                            <ActionIcon color={copied ? 'teal' : 'gray'} variant="subtle" onClick={copy}>
                                                {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
                                            </ActionIcon>
                                        </Tooltip>
                                    )}
                                </CopyButton>
                                <Tooltip label="Open in browser" withArrow position="top">
                                    <ActionIcon variant="subtle" color="gray" component="a" href={finalQueryUrl} target="_blank">
                                        <IconExternalLink size={16} />
                                    </ActionIcon>
                                </Tooltip>
                            </Group>
                        </Group>
                    </Paper>
                </Stack>
            </Stack>
        </Modal>
    );
}
