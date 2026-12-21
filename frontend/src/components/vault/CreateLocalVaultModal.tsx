/**
 * @file
 * Modal for creating a new self-contained local vault in an empty folder
 * or opening an existing local vault folder containing `.wallpaper-vault/vault.db`.
 */
import { useState, useEffect } from 'react';
import {
    Modal,
    Stack,
    TextInput,
    Button,
    Group,
    Text,
    Alert,
    Checkbox,
} from '@mantine/core';
import { IconAlertCircle, IconFolder, IconFolderPlus } from '@tabler/icons-react';
import { useVault } from '../../hooks/useVault';
import { useAppNotifications } from '../../hooks/useAppNotifications';

interface CreateLocalVaultModalProps {
    opened: boolean;
    mode: 'create' | 'open';
    onClose: () => void;
}

export function CreateLocalVaultModal({ opened, mode, onClose }: CreateLocalVaultModalProps) {
    const { pickVaultFolder, createLocalVault, openLocalVault, switchVault } = useVault();
    const { showNotification } = useAppNotifications();

    const [label, setLabel] = useState('');
    const [dir, setDir] = useState('');
    const [switchAfter, setSwitchAfter] = useState(true);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (opened) {
            setLabel('');
            setDir('');
            setSwitchAfter(true);
            setError(null);
            setSubmitting(false);
        }
    }, [opened, mode]);

    const handleBrowse = async () => {
        setError(null);
        try {
            const picked = await pickVaultFolder();
            if (picked) {
                setDir(picked);
            }
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Failed to open folder picker.');
        }
    };

    const handleSubmit = async () => {
        setError(null);
        if (mode === 'create' && !label.trim()) {
            setError('Please enter a name for the new vault.');
            return;
        }
        if (!dir.trim()) {
            setError('Please select a folder.');
            return;
        }

        setSubmitting(true);
        try {
            const vault = mode === 'create'
                ? await createLocalVault({ label: label.trim(), dir: dir.trim() })
                : await openLocalVault({ dir: dir.trim() });

            showNotification({
                title: mode === 'create' ? 'Local Vault Created' : 'Local Vault Opened',
                message: `"${vault.label}" is ready and running.`,
                color: 'teal',
            });

            if (switchAfter) {
                await switchVault(vault.id);
            }
            onClose();
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : 'Operation failed.');
        } finally {
            setSubmitting(false);
        }
    };

    const isCreate = mode === 'create';

    return (
        <Modal
            opened={opened}
            onClose={() => {
                if (!submitting) onClose();
            }}
            closeOnClickOutside={!submitting}
            closeOnEscape={!submitting}
            withCloseButton={!submitting}
            title={
                <Group gap="xs">
                    {isCreate ? <IconFolderPlus size={18} /> : <IconFolder size={18} />}
                    <Text fw={600}>{isCreate ? 'Create Local Vault' : 'Open Local Vault'}</Text>
                </Group>
            }
            centered
            radius="md"
            size="md"
        >
            <Stack gap="md">
                <Text size="sm" c="dimmed">
                    {isCreate
                        ? 'Choose an empty folder anywhere on your computer or an external drive. A self-contained .wallpaper-vault directory will hold its database and thumbnails.'
                        : 'Select an existing vault folder containing .wallpaper-vault/vault.db to register and launch it alongside your main vault.'}
                </Text>

                {error && (
                    <Alert icon={<IconAlertCircle size={16} />} color="red" variant="light">
                        {error}
                    </Alert>
                )}

                {isCreate && (
                    <TextInput
                        label="Vault Name"
                        placeholder="e.g., External Archive"
                        value={label}
                        onChange={(e) => setLabel(e.currentTarget.value)}
                        required
                        disabled={submitting}
                    />
                )}

                <Group align="flex-end" gap="xs" wrap="nowrap">
                    <TextInput
                        style={{ flex: 1 }}
                        label="Vault Folder"
                        placeholder={isCreate ? 'Select an empty folder...' : 'Select existing vault folder...'}
                        value={dir}
                        onChange={(e) => setDir(e.currentTarget.value)}
                        required
                        disabled={submitting}
                    />
                    <Button variant="light" onClick={handleBrowse} disabled={submitting}>
                        Browse
                    </Button>
                </Group>

                <Checkbox
                    label="Switch to this vault after adding"
                    checked={switchAfter}
                    onChange={(e) => setSwitchAfter(e.currentTarget.checked)}
                    disabled={submitting}
                />

                <Group justify="flex-end" mt="sm">
                    <Button variant="subtle" color="gray" onClick={onClose} disabled={submitting}>
                        Cancel
                    </Button>
                    <Button onClick={handleSubmit} loading={submitting}>
                        {isCreate ? 'Create Vault' : 'Open Vault'}
                    </Button>
                </Group>
            </Stack>
        </Modal>
    );
}
