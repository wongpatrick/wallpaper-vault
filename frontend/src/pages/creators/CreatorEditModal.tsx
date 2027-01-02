/**
 * @file
 * Module: Creator Edit Modal
 * Description: Modal dialog for updating creator profile details with dirty-state confirmation.
 */
import { useState, useMemo } from 'react';
import { Modal, Stack, TextInput, Select, Textarea, Button, Text, TagsInput } from '@mantine/core';
import { modals } from '@mantine/modals';
import { CREATOR_TYPES } from '../../types/enums';
import { CreatorSocialsForm } from './CreatorSocialsForm';
import type { SocialLink } from '../../types/creator';

export interface CreatorEditFormData {
    canonical_name: string;
    type: string;
    notes: string;
    aliases: string[];
    socials: SocialLink[];
}

interface CreatorEditModalProps {
    opened: boolean;
    onClose: () => void;
    initialData: CreatorEditFormData;
    onSave: (data: CreatorEditFormData) => Promise<void>;
    loading?: boolean;
}

export function CreatorEditModal({
    opened,
    onClose,
    initialData,
    onSave,
    loading = false
}: CreatorEditModalProps) {
    const [form, setForm] = useState<CreatorEditFormData>(initialData);
    const [prevInitialData, setPrevInitialData] = useState<CreatorEditFormData>(initialData);
    const [prevOpened, setPrevOpened] = useState(opened);

    const hasInitialDataChanged = (
        initialData.canonical_name !== prevInitialData.canonical_name ||
        initialData.type !== prevInitialData.type ||
        initialData.notes !== prevInitialData.notes ||
        JSON.stringify(initialData.aliases) !== JSON.stringify(prevInitialData.aliases) ||
        JSON.stringify(initialData.socials) !== JSON.stringify(prevInitialData.socials)
    );

    if (hasInitialDataChanged) {
        setPrevInitialData(initialData);
        setForm(initialData);
    }

    if (opened && !prevOpened) {
        setPrevOpened(true);
        setForm(initialData);
    } else if (!opened && prevOpened) {
        setPrevOpened(false);
    }

    const isDirty = useMemo(() => {
        return (
            form.canonical_name !== initialData.canonical_name ||
            form.type !== initialData.type ||
            form.notes !== initialData.notes ||
            JSON.stringify(form.aliases) !== JSON.stringify(initialData.aliases) ||
            JSON.stringify(form.socials) !== JSON.stringify(initialData.socials)
        );
    }, [form, initialData]);

    const handleClose = () => {
        if (isDirty) {
            modals.openConfirmModal({
                title: 'Unsaved Changes',
                centered: true,
                children: (
                    <Text size="sm">
                        You have unsaved changes. Do you want to discard them?
                    </Text>
                ),
                labels: { confirm: 'Discard Changes', cancel: 'Keep Editing' },
                confirmProps: { color: 'red' },
                onConfirm: () => {
                    setForm(initialData);
                    onClose();
                }
            });
        } else {
            setForm(initialData);
            onClose();
        }
    };

    const handleSubmit = async () => {
        await onSave(form);
    };

    return (
        <Modal 
            opened={opened} 
            onClose={handleClose} 
            title="Edit Creator Profile"
            radius="md"
        >
            {opened && (
                <Stack gap="md">
                    <TextInput 
                        label="Artist Name" 
                        value={form.canonical_name} 
                        onChange={(e) => setForm({ ...form, canonical_name: e.currentTarget.value })}
                    />
                    <TagsInput
                        label="Aliases"
                        description="Press Enter to add alternate pen names, handles, or localized names."
                        placeholder="Add alias..."
                        value={form.aliases}
                        onChange={(values) => {
                            const seen = new Set<string>();
                            const normalized: string[] = [];
                            for (const raw of values) {
                                const cleaned = raw.trim();
                                const key = cleaned.toLowerCase();
                                if (cleaned && !seen.has(key)) {
                                    seen.add(key);
                                    normalized.push(cleaned);
                                }
                            }
                            setForm({ ...form, aliases: normalized });
                        }}
                        clearable
                    />
                    <Select 
                        label="Creator Type"
                        data={CREATOR_TYPES}
                        value={form.type}
                        onChange={(v) => setForm({ ...form, type: v || '' })}
                    />
                    <Textarea 
                        label="Internal Notes"
                        placeholder="Add links or artist info..."
                        value={form.notes}
                        onChange={(e) => setForm({ ...form, notes: e.currentTarget.value })}
                        minRows={3}
                    />

                    <CreatorSocialsForm
                        socials={form.socials || []}
                        onChange={(newSocials) => setForm({ ...form, socials: newSocials })}
                    />

                    <Button fullWidth onClick={handleSubmit} loading={loading} mt="md">
                        Save Changes
                    </Button>
                </Stack>
            )}
        </Modal>
    );
}
