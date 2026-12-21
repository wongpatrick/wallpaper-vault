/**
 * @file
 * ConnectedVaultsSection Component for Settings page.
 * Manages list of connected local and remote vaults, connection testing, switching, editing, and deletion.
 */
import { useState } from 'react';
import {
    Paper,
    Title,
    Text,
    Stack,
    Group,
    Button,
    Badge,
    ActionIcon,
    Table,
    Modal,
    Tooltip,
    Box
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { useAppNotifications } from '../../../hooks/useAppNotifications';
import {
    IconPlus,
    IconTrash,
    IconRefresh,
    IconEdit,
    IconCheck,
    IconServer,
    IconPlug,
    IconFolderPlus,
    IconFolderOpen,
    IconRotateClockwise,
} from '@tabler/icons-react';
import { useVault } from '../../../hooks/useVault';
import { AddVaultModal } from '../../../components/vault/AddVaultModal';
import { CreateLocalVaultModal } from '../../../components/vault/CreateLocalVaultModal';
import type { VaultEntry } from '../../../types/electron';

export function ConnectedVaultsSection() {
    const { showNotification } = useAppNotifications();
    const {
        vaults,
        activeVault,
        supportsLocalVaults,
        switchVault,
        removeVault,
        testConnection,
        refreshHealth,
        retryLocalVault,
    } = useVault();

    const [addModalOpened, { open: openAddModal, close: closeAddModal }] = useDisclosure(false);
    const [localModalMode, setLocalModalMode] = useState<'create' | 'open'>('create');
    const [localModalOpened, { open: openLocalModal, close: closeLocalModal }] = useDisclosure(false);
    const [deleteModalOpened, { open: openDeleteModal, close: closeDeleteModal }] = useDisclosure(false);
    const [editingVault, setEditingVault] = useState<VaultEntry | null>(null);
    const [vaultToDelete, setVaultToDelete] = useState<VaultEntry | null>(null);
    const [testingId, setTestingId] = useState<string | null>(null);
    const [retryingId, setRetryingId] = useState<string | null>(null);

    const getStatusColor = (status?: string) => {
        switch (status) {
            case 'online':
                return '#40c057';
            case 'starting':
                return '#fab005';
            case 'unauthorized':
            case 'error':
                return '#fa5252';
            case 'folder-missing':
                return '#fd7e14';
            case 'offline':
            default:
                return '#868e96';
        }
    };

    const getStatusLabel = (status?: string) => {
        switch (status) {
            case 'online':
                return 'Online';
            case 'starting':
                return 'Starting';
            case 'unauthorized':
                return 'Unauthorized';
            case 'folder-missing':
                return 'Offline – folder not found';
            case 'error':
                return 'Error';
            case 'offline':
            default:
                return 'Offline';
        }
    };

    const handleRetryLocal = async (vault: VaultEntry) => {
        setRetryingId(vault.id);
        try {
            const updated = await retryLocalVault(vault.id);
            if (updated.status === 'online') {
                showNotification({
                    title: 'Local Vault Online',
                    message: `"${vault.label}" started successfully.`,
                    color: 'teal',
                });
            } else {
                showNotification({
                    title: 'Vault Unavailable',
                    message: updated.statusDetail || getStatusLabel(updated.status),
                    color: 'orange',
                });
            }
        } catch (err: unknown) {
            showNotification({
                title: 'Retry Failed',
                message: err instanceof Error ? err.message : 'Failed to restart local vault',
                color: 'red',
            });
        } finally {
            setRetryingId(null);
        }
    };

    const handleTestSingle = async (vault: VaultEntry) => {
        setTestingId(vault.id);
        try {
            const res = await testConnection(vault.url, vault.apiKey);
            if (res.success) {
                showNotification({
                    title: 'Connection Successful',
                    message: `Connected to ${res.vaultName || vault.label} (v${res.version || '0.1.0'})`,
                    color: 'teal',
                    icon: <IconCheck size={16} />
                });
            } else {
                showNotification({
                    title: res.status === 'unauthorized' ? 'Authentication Failed' : 'Connection Failed',
                    message: res.error || 'Server did not respond',
                    color: res.status === 'unauthorized' ? 'yellow' : 'red'
                });
            }
            await refreshHealth();
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : 'Test failed';
            showNotification({
                title: 'Test Failed',
                message: msg,
                color: 'red'
            });
        } finally {
            setTestingId(null);
        }
    };

    const confirmDelete = (vault: VaultEntry) => {
        setVaultToDelete(vault);
        openDeleteModal();
    };

    const handleDelete = async () => {
        if (!vaultToDelete) return;
        try {
            await removeVault(vaultToDelete.id);
            showNotification({
                title: 'Vault Removed',
                message: `Removed connection to "${vaultToDelete.label}".`,
                color: 'gray'
            });
            closeDeleteModal();
            setVaultToDelete(null);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : 'Failed to remove vault';
            showNotification({
                title: 'Error',
                message: msg,
                color: 'red'
            });
        }
    };

    return (
        <Paper p="xl" radius="md" withBorder>
            <Stack gap="lg">
                <Group justify="space-between" align="flex-start">
                    <Stack gap={4}>
                        <Group gap="xs">
                            <IconServer size={22} color="var(--mantine-color-blue-6)" />
                            <Title order={3}>Connected Vaults</Title>
                        </Group>
                        <Text size="sm" c="dimmed">
                            Manage connections to your local and remote Wallpaper Vault instances.
                        </Text>
                    </Stack>

                    <Group gap="xs" wrap="wrap">
                        <Button
                            variant="light"
                            color="gray"
                            size="sm"
                            leftSection={<IconRefresh size={16} />}
                            onClick={() => refreshHealth()}
                        >
                            Refresh Status
                        </Button>
                        {supportsLocalVaults && (
                            <>
                                <Button
                                    variant="light"
                                    size="sm"
                                    leftSection={<IconFolderPlus size={16} />}
                                    onClick={() => {
                                        setLocalModalMode('create');
                                        openLocalModal();
                                    }}
                                >
                                    Create Local Vault
                                </Button>
                                <Button
                                    variant="light"
                                    size="sm"
                                    leftSection={<IconFolderOpen size={16} />}
                                    onClick={() => {
                                        setLocalModalMode('open');
                                        openLocalModal();
                                    }}
                                >
                                    Open Local Vault
                                </Button>
                            </>
                        )}
                        <Button
                            leftSection={<IconPlus size={16} />}
                            size="sm"
                            onClick={() => {
                                setEditingVault(null);
                                openAddModal();
                            }}
                        >
                            Connect Remote Vault
                        </Button>
                    </Group>
                </Group>

                <Table.ScrollContainer minWidth={650}>
                    <Table verticalSpacing="sm" highlightOnHover>
                        <Table.Thead>
                            <Table.Tr>
                                <Table.Th>Status</Table.Th>
                                <Table.Th>Label</Table.Th>
                                <Table.Th>Server URL</Table.Th>
                                <Table.Th>Last Seen</Table.Th>
                                <Table.Th style={{ textAlign: 'right' }}>Actions</Table.Th>
                            </Table.Tr>
                        </Table.Thead>
                        <Table.Tbody>
                            {vaults.map((vault) => {
                                const isActive = vault.id === activeVault.id;
                                const isTesting = testingId === vault.id;
                                return (
                                    <Table.Tr key={vault.id} style={isActive ? { backgroundColor: 'light-dark(rgba(33, 150, 243, 0.05), rgba(33, 150, 243, 0.1))' } : undefined}>
                                        <Table.Td>
                                            <Group gap={6} wrap="nowrap">
                                                <Box
                                                    style={{
                                                        width: 9,
                                                        height: 9,
                                                        borderRadius: '50%',
                                                        backgroundColor: getStatusColor(vault.status),
                                                        boxShadow: `0 0 6px ${getStatusColor(vault.status)}`
                                                    }}
                                                />
                                                <Tooltip
                                                    label={vault.statusDetail || getStatusLabel(vault.status)}
                                                    disabled={!vault.statusDetail}
                                                >
                                                    <Text size="xs" c="dimmed">
                                                        {getStatusLabel(vault.status)}
                                                    </Text>
                                                </Tooltip>
                                            </Group>
                                        </Table.Td>

                                        <Table.Td>
                                            <Group gap="xs" wrap="nowrap">
                                                <Text fw={600} size="sm">
                                                    {vault.label}
                                                </Text>
                                                {(vault.kind === 'main' || vault.isLocal) && (
                                                    <Badge size="xs" variant="light" color="blue">
                                                        Main Vault
                                                    </Badge>
                                                )}
                                                {vault.kind === 'local' && (
                                                    <Badge size="xs" variant="light" color="teal">
                                                        Local Folder
                                                    </Badge>
                                                )}
                                                {isActive && (
                                                    <Badge size="xs" variant="filled" color="green">
                                                        Active Context
                                                    </Badge>
                                                )}
                                            </Group>
                                        </Table.Td>

                                        <Table.Td>
                                            <Stack gap={2}>
                                                <Text size="xs" c="dimmed" style={{ fontFamily: 'monospace' }}>
                                                    {vault.url}
                                                </Text>
                                                {vault.vaultDir && (
                                                    <Text size="xs" c="dimmed" truncate maw={280} title={vault.vaultDir}>
                                                        {vault.vaultDir}
                                                    </Text>
                                                )}
                                            </Stack>
                                        </Table.Td>

                                        <Table.Td>
                                            <Text size="xs" c="dimmed">
                                                {vault.lastSeen ? new Date(vault.lastSeen).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Never'}
                                            </Text>
                                        </Table.Td>

                                        <Table.Td>
                                            <Group gap="xs" justify="flex-end" wrap="nowrap">
                                                {!isActive ? (
                                                    <Button
                                                        size="xs"
                                                        variant="light"
                                                        color="blue"
                                                        onClick={() => switchVault(vault.id)}
                                                    >
                                                        Switch
                                                    </Button>
                                                ) : (
                                                    <Badge size="sm" variant="outline" color="blue">
                                                        Selected
                                                    </Badge>
                                                )}

                                                {vault.kind === 'local' && vault.status !== 'online' && (
                                                    <Tooltip label="Retry starting local vault">
                                                        <ActionIcon
                                                            variant="subtle"
                                                            color="orange"
                                                            size="sm"
                                                            loading={retryingId === vault.id}
                                                            onClick={() => handleRetryLocal(vault)}
                                                        >
                                                            <IconRotateClockwise size={16} />
                                                        </ActionIcon>
                                                    </Tooltip>
                                                )}

                                                <Tooltip label="Test Connection">
                                                    <ActionIcon
                                                        variant="subtle"
                                                        color="gray"
                                                        size="sm"
                                                        loading={isTesting}
                                                        onClick={() => handleTestSingle(vault)}
                                                    >
                                                        <IconPlug size={16} />
                                                    </ActionIcon>
                                                </Tooltip>

                                                <Tooltip label="Edit Vault">
                                                    <ActionIcon
                                                        variant="subtle"
                                                        color="gray"
                                                        size="sm"
                                                        onClick={() => {
                                                            setEditingVault(vault);
                                                            openAddModal();
                                                        }}
                                                    >
                                                        <IconEdit size={16} />
                                                    </ActionIcon>
                                                </Tooltip>

                                                {vault.kind !== 'main' && !vault.isLocal ? (
                                                    <Tooltip label="Remove Vault">
                                                        <ActionIcon
                                                            variant="subtle"
                                                            color="red"
                                                            size="sm"
                                                            onClick={() => confirmDelete(vault)}
                                                        >
                                                            <IconTrash size={16} />
                                                        </ActionIcon>
                                                    </Tooltip>
                                                ) : (
                                                    <Tooltip label="Main vault cannot be removed">
                                                        <ActionIcon
                                                            variant="subtle"
                                                            color="gray"
                                                            size="sm"
                                                            disabled
                                                        >
                                                            <IconTrash size={16} />
                                                        </ActionIcon>
                                                    </Tooltip>
                                                )}
                                            </Group>
                                        </Table.Td>
                                    </Table.Tr>
                                );
                            })}
                        </Table.Tbody>
                    </Table>
                </Table.ScrollContainer>
            </Stack>

            {/* Add / Edit Modal */}
            <AddVaultModal
                opened={addModalOpened}
                onClose={() => {
                    closeAddModal();
                    setEditingVault(null);
                }}
                editingVault={editingVault}
            />

            {/* Create / Open Local Vault Modal */}
            <CreateLocalVaultModal
                opened={localModalOpened}
                mode={localModalMode}
                onClose={closeLocalModal}
            />

            {/* Delete Confirmation Modal */}
            <Modal
                opened={deleteModalOpened}
                onClose={closeDeleteModal}
                title={<Text fw={600}>{vaultToDelete?.kind === 'local' ? 'Unregister Local Vault' : 'Remove Remote Vault'}</Text>}
                centered
                radius="md"
            >
                <Stack gap="md">
                    <Text size="sm">
                        Are you sure you want to remove <strong>{vaultToDelete?.label}</strong> ({vaultToDelete?.vaultDir || vaultToDelete?.url})?
                    </Text>
                    <Text size="xs" c="dimmed">
                        {vaultToDelete?.kind === 'local'
                            ? 'This stops the vault backend and unregisters it from the app. No files, thumbnails, or database records on disk will be deleted.'
                            : 'This only disconnects the vault from your client app. No library files, tags, or database records on the remote server will be deleted.'}
                    </Text>
                    <Group justify="flex-end" mt="md">
                        <Button variant="subtle" color="gray" onClick={closeDeleteModal}>
                            Cancel
                        </Button>
                        <Button color="red" onClick={handleDelete}>
                            Remove Vault
                        </Button>
                    </Group>
                </Stack>
            </Modal>
        </Paper>
    );
}
