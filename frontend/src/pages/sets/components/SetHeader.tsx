/**
 * @file Header banner component for SetDetail page.
 */
import { Title, Text, Group, Badge, Button, Menu, ActionIcon, Stack, Tooltip } from '@mantine/core';
import {
    IconArrowLeft, IconCheck, IconRefresh, IconFolder, IconSettings,
    IconDotsVertical, IconSparkles, IconExternalLink, IconTrash, IconLock, IconArrowsExchange
} from '@tabler/icons-react';
import { useNavigate, useLocation } from 'react-router-dom';
import type { Set as SetModel } from '../../../api/model';

const MENU_WIDTH = 200;
const ICON_SIZE_SM = 14;
const ICON_SIZE_MD = 16;
const ICON_SIZE_LG = 18;
const LOCK_ICON_SIZE = 12;

export type SetWithDetails = SetModel & {
    is_locked?: boolean;
    franchises?: Array<{ id: number; name: string }>;
};

interface SetHeaderProps {
    set: SetWithDetails;
    selectionMode: boolean;
    enterSelectionMode: () => void;
    selectedImageIds: Set<number>;
    clearSelection: () => void;
    handleSelectAll: () => void;
    handleResync: () => void;
    handleOpenFolder: () => void;
    onOpenEditModal: () => void;
    onOpenTransferModal?: () => void;
    handleAutoTag: () => void;
    handleDelete: () => void;
    resyncPending: boolean;
    autoTagPending: boolean;
    isLocalTaggingActive: boolean;
    isAnyTaggingActive: boolean;
}

export function SetHeader({
    set,
    selectionMode,
    enterSelectionMode,
    selectedImageIds,
    clearSelection,
    handleSelectAll,
    handleResync,
    handleOpenFolder,
    onOpenEditModal,
    onOpenTransferModal,
    handleAutoTag,
    handleDelete,
    resyncPending,
    autoTagPending,
    isLocalTaggingActive,
    isAnyTaggingActive,
}: SetHeaderProps) {
    const navigate = useNavigate();
    const location = useLocation();

    return (
        <Stack gap="md" mb="xl">
            {/* Header Navigation */}
            <Group justify="space-between">
                <Button 
                    variant="subtle" 
                    leftSection={<IconArrowLeft size={ICON_SIZE_MD} />} 
                    onClick={() => {
                        if (location.state?.from) {
                            navigate(-1);
                        } else {
                            navigate('/sets');
                        }
                    }} 
                    color="gray"
                >
                    Back to {location.state?.fromLabel || "Library"}
                </Button>

                <Group gap="xs">
                    {selectionMode && (
                        <Button 
                            variant="subtle" 
                            size="sm" 
                            onClick={handleSelectAll}
                            disabled={selectedImageIds.size === (set.images?.length || 0)}
                        >
                            Select All
                        </Button>
                    )}
                    <Tooltip
                        label="Shift+Click range · Ctrl/Cmd+Click toggle · Ctrl/Cmd+A all · Arrows/Space · Esc clear"
                        position="bottom-end"
                        withArrow
                    >
                        <Button 
                            variant={selectionMode ? "filled" : "light"} 
                            color={selectionMode ? "blue" : "gray"}
                            leftSection={selectionMode ? <IconCheck size={ICON_SIZE_MD} /> : null}
                            onClick={() => selectionMode ? clearSelection() : enterSelectionMode()}
                        >
                            {selectionMode ? "Finish Selecting" : "Select Items"}
                        </Button>
                    </Tooltip>
                </Group>
            </Group>

            {/* Title & Actions Row */}
            <Group justify="space-between" align="center">
                <Title order={1}>{set.title || 'Untitled Set'}</Title>
                <Group>
                    <Button 
                        leftSection={<IconRefresh size={ICON_SIZE_LG} />} 
                        variant="light"
                        color="blue"
                        onClick={handleResync}
                        loading={resyncPending}
                        disabled={autoTagPending || isLocalTaggingActive}
                    >
                        Resync Folder
                    </Button>
                    <Button 
                        leftSection={<IconFolder size={ICON_SIZE_LG} />} 
                        variant="light"
                        onClick={handleOpenFolder}
                    >
                        Open Folder
                    </Button>
                    <Button 
                        leftSection={<IconSettings size={ICON_SIZE_LG} />} 
                        variant="outline"
                        onClick={onOpenEditModal}
                        disabled={autoTagPending || isLocalTaggingActive}
                    >
                        Edit Set Details
                    </Button>
                    <Menu shadow="md" width={MENU_WIDTH} position="bottom-end">
                        <Menu.Target>
                            <ActionIcon variant="outline" size="lg" radius="md" aria-label="Set Management">
                                <IconDotsVertical size={ICON_SIZE_LG} />
                            </ActionIcon>
                        </Menu.Target>
                        <Menu.Dropdown>
                            <Menu.Label>Management</Menu.Label>
                            <Menu.Item 
                                leftSection={<IconSparkles size={ICON_SIZE_SM} />} 
                                onClick={handleAutoTag}
                                disabled={autoTagPending || isAnyTaggingActive}
                            >
                                Run AI Auto-Tagging
                            </Menu.Item>
                            {onOpenTransferModal && (
                                <Menu.Item
                                    leftSection={<IconArrowsExchange size={ICON_SIZE_SM} />}
                                    onClick={onOpenTransferModal}
                                    disabled={autoTagPending || isLocalTaggingActive}
                                >
                                    Transfer Set to Vault...
                                </Menu.Item>
                            )}
                            {set.source_url && (
                                <Menu.Item 
                                    component="a" 
                                    href={set.source_url} 
                                    target="_blank" 
                                    leftSection={<IconExternalLink size={ICON_SIZE_SM} />}
                                >
                                    Source URL
                                </Menu.Item>
                            )}
                            <Menu.Item 
                                leftSection={<IconTrash size={ICON_SIZE_SM} />} 
                                color="red" 
                                onClick={handleDelete}
                                disabled={autoTagPending || isLocalTaggingActive}
                            >
                                Delete Set
                            </Menu.Item>
                        </Menu.Dropdown>
                    </Menu>
                </Group>
            </Group>

            {/* Subtitle Details */}
            <Group gap="xs">
                {set.creators && set.creators.length > 0 ? (
                    set.creators.map(c => (
                        <Badge 
                            key={c.id} 
                            size="lg" 
                            variant="light" 
                            color="indigo" 
                            style={{ cursor: 'pointer', textTransform: 'none' }}
                            onClick={() => navigate(`/creators/${c.id}`, {
                                state: {
                                    from: location.pathname,
                                    fromLabel: 'Sets'
                                }
                            })}
                        >
                            {c.canonical_name}
                        </Badge>
                    ))
                ) : (
                    <Text size="lg" c="dimmed">Unknown Creator</Text>
                )}
                <Text c="dimmed" size="lg">•</Text>
                <Badge size="lg" color="blue" variant="filled">
                    {set.images?.length || 0} Wallpapers
                </Badge>
                {set.is_locked && (
                    <Badge size="lg" color="orange" variant="light" leftSection={<IconLock size={LOCK_ICON_SIZE} />}>
                        Locked
                    </Badge>
                )}
            </Group>

            {/* Notes */}
            {set.notes && (
                <Text size="sm" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
                    {set.notes}
                </Text>
            )}

            {/* Tags & Characters */}
            <Group gap="xs" wrap="wrap">
                {set.franchises?.map((f: { id: number; name: string }) => (
                    <Badge key={f.id} color="teal" variant="light" size="sm">
                        Franchise: {f.name}
                    </Badge>
                ))}
                {set.characters?.map((charName, i) => (
                    <Badge key={i} color="cyan" variant="outline" size="sm">
                        Char: {charName}
                    </Badge>
                ))}
                {set.tags?.map((tag, i) => (
                    <Badge key={i} color="gray" variant="dot" size="sm">
                        #{tag}
                    </Badge>
                ))}
            </Group>
        </Stack>
    );
}
