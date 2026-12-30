/**
 * @file
 * Module: Rule Edit Modal
 * Description: Modal dialog to configure and save a rotation override rule (including multi-vault pools and cross-vault playlists).
 */
import { useEffect, useMemo } from 'react';
import {
    Modal, Stack, TextInput, Switch, Divider, MultiSelect, Group, Text, Select, Button
} from '@mantine/core';
import { useForm } from '@mantine/form';
import {
    DAYS,
    MONTHS,
    decodePlaylistSelectValue,
    encodePlaylistSelectValue,
    parseVaultIdsSetting,
    serializeVaultIdsSetting,
    type PlaylistOption,
    type RuleFormData,
    type RuleSource,
    type VaultPoolMode,
    type WallpaperStyle
} from '../types/rotation';
import type { RotationRule } from '../api/model/rotationRule';
import type { RotationVaultOption } from '../pages/rotation/hooks/useRotationHost';

interface RuleEditModalProps {
    opened: boolean;
    onClose: () => void;
    rule: RotationRule | null;
    initialDatePreset?: string | null;
    playlists: PlaylistOption[];
    availableVaults?: RotationVaultOption[];
    onSave: (data: RuleFormData) => Promise<void>;
}

interface FormValues {
    ruleName: string;
    ruleEnabled: boolean;
    ruleSource: RuleSource;
    vaultPoolMode: VaultPoolMode;
    selectedVaultKeys: string[];
    rulePlaylistEncoded: string | null;
    ruleStyle: WallpaperStyle | null;
    selectedDays: string[];
    startMonth: string | null;
    startDay: string;
    endMonth: string | null;
    endDay: string;
    startTime: string;
    endTime: string;
}

const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

function getInitialFormValues(rule: RotationRule | null, initialDatePreset?: string | null): FormValues {
    if (rule) {
        let sm: string | null = null;
        let sd = '';
        if (rule.start_date) {
            const [m, d] = rule.start_date.split('-');
            sm = m ?? null;
            sd = d ?? '';
        }

        let em: string | null = null;
        let ed = '';
        if (rule.end_date) {
            const [m, d] = rule.end_date.split('-');
            em = m ?? null;
            ed = d ?? '';
        }

        const parsedVaults = parseVaultIdsSetting(rule.vault_ids);

        return {
            ruleName: rule.name,
            ruleEnabled: rule.enabled === 1,
            ruleSource: (rule.source as RuleSource) || 'entire_library',
            vaultPoolMode: parsedVaults.mode,
            selectedVaultKeys: parsedVaults.selectedVaultKeys,
            rulePlaylistEncoded: rule.playlist_id
                ? encodePlaylistSelectValue(rule.playlist_id, rule.playlist_vault_id)
                : null,
            ruleStyle: (rule.style as WallpaperStyle) || 'fill',
            selectedDays: rule.days_of_week ? rule.days_of_week.split(',').map(s => s.trim()).filter(Boolean) : [],
            startMonth: sm,
            startDay: sd,
            endMonth: em,
            endDay: ed,
            startTime: rule.start_time || '',
            endTime: rule.end_time || ''
        };
    }

    let sm: string | null = null;
    let sd = '';
    let em: string | null = null;
    let ed = '';
    if (initialDatePreset) {
        const [m, d] = initialDatePreset.split('-');
        sm = m ?? null;
        sd = d ?? '';
        em = m ?? null;
        ed = d ?? '';
    }

    return {
        ruleName: initialDatePreset ? `Rule for ${initialDatePreset}` : '',
        ruleEnabled: true,
        ruleSource: 'entire_library',
        vaultPoolMode: 'main',
        selectedVaultKeys: ['main'],
        rulePlaylistEncoded: null,
        ruleStyle: 'fill',
        selectedDays: [],
        startMonth: sm,
        startDay: sd,
        endMonth: em,
        endDay: ed,
        startTime: '',
        endTime: ''
    };
}

export function RuleEditModal({
    opened,
    onClose,
    rule,
    initialDatePreset,
    playlists,
    availableVaults = [],
    onSave
}: RuleEditModalProps) {
    const hasMultipleVaults = availableVaults.length > 1;

    const form = useForm<FormValues>({
        initialValues: getInitialFormValues(null, null),
        validate: {
            ruleName: (val) => (!val.trim() ? 'Rule name is required' : null),
            startTime: (val) => (val.trim() && !TIME_REGEX.test(val.trim()) ? 'Must be HH:MM format' : null),
            endTime: (val) => (val.trim() && !TIME_REGEX.test(val.trim()) ? 'Must be HH:MM format' : null)
        }
    });

    useEffect(() => {
        if (opened) {
            form.setValues(getInitialFormValues(rule, initialDatePreset));
            form.resetDirty();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [opened, rule?.id, initialDatePreset]);

    const playlistSelectData = useMemo(() => {
        if (!hasMultipleVaults) {
            return playlists.map((p) => ({
                label: p.isSmart ? `${p.name} (Smart)` : p.isCrossVault ? `${p.name} (Cross-Vault)` : p.name,
                value: encodePlaylistSelectValue(p.id, p.vaultId)
            }));
        }
        const grouped = new Map<string, Array<{ value: string; label: string }>>();
        for (const p of playlists) {
            const group = p.vaultLabel || 'Main Vault';
            const suffix = p.isSmart ? ' (Smart)' : p.isCrossVault ? ' (Cross-Vault)' : '';
            const item = {
                value: encodePlaylistSelectValue(p.id, p.vaultId),
                label: `${p.name}${suffix}`
            };
            const existing = grouped.get(group);
            if (existing) {
                existing.push(item);
            } else {
                grouped.set(group, [item]);
            }
        }
        return Array.from(grouped.entries()).map(([group, items]) => ({ group, items }));
    }, [playlists, hasMultipleVaults]);

    const vaultMultiSelectData = useMemo(() => {
        return availableVaults.map((v) => ({
            value: v.vaultKey,
            label: v.isOnline ? v.label : `${v.label} (Offline)`
        }));
    }, [availableVaults]);

    const handleSubmit = async (values: FormValues) => {
        const startDate = values.startMonth && values.startDay
            ? `${values.startMonth}-${values.startDay.padStart(2, '0')}`
            : null;
        const endDate = values.endMonth && values.endDay
            ? `${values.endMonth}-${values.endDay.padStart(2, '0')}`
            : null;

        const decodedPlaylist = decodePlaylistSelectValue(values.rulePlaylistEncoded);
        const serializedVaultIds = values.ruleSource === 'entire_library'
            ? serializeVaultIdsSetting(values.vaultPoolMode, values.selectedVaultKeys)
            : null;

        const payload: RuleFormData = {
            name: values.ruleName.trim(),
            enabled: values.ruleEnabled ? 1 : 0,
            source: values.ruleSource,
            vault_ids: serializedVaultIds,
            playlist_id: values.ruleSource === 'playlist' && decodedPlaylist.playlistId
                ? parseInt(decodedPlaylist.playlistId, 10)
                : null,
            playlist_vault_id: values.ruleSource === 'playlist' && decodedPlaylist.playlistVaultId
                ? decodedPlaylist.playlistVaultId
                : null,
            style: values.ruleStyle || null,
            days_of_week: values.selectedDays.length > 0 ? values.selectedDays.join(',') : null,
            start_date: startDate,
            end_date: endDate,
            start_time: values.startTime.trim() || null,
            end_time: values.endTime.trim() || null
        };

        await onSave(payload);
    };

    return (
        <Modal
            opened={opened}
            onClose={onClose}
            title={rule ? 'Edit Scheduled Rule' : 'Add Scheduled Rule'}
            size="md"
        >
            <form onSubmit={form.onSubmit(handleSubmit)}>
                <Stack gap="md">
                    <TextInput
                        label="Rule Name"
                        placeholder="e.g. Work Hours, Holiday Mode"
                        required
                        {...form.getInputProps('ruleName')}
                    />

                    <Switch
                        label="Enabled"
                        {...form.getInputProps('ruleEnabled', { type: 'checkbox' })}
                    />

                    <Divider label="Conditions (Matches when ALL defined match)" labelPosition="center" />

                    <MultiSelect
                        label="Days of the Week"
                        placeholder="Select days"
                        data={DAYS}
                        {...form.getInputProps('selectedDays')}
                    />

                    <Group grow gap="xs">
                        <Stack gap={2}>
                            <Text size="xs" fw={500}>Start Month & Day</Text>
                            <Group gap="xs" wrap="nowrap">
                                <Select
                                    placeholder="Month"
                                    data={MONTHS}
                                    clearable
                                    style={{ width: 100 }}
                                    {...form.getInputProps('startMonth')}
                                />
                                <TextInput
                                    placeholder="Day"
                                    value={form.values.startDay}
                                    onChange={(e) => form.setFieldValue('startDay', e.currentTarget.value.replace(/\D/g, '').slice(0, 2))}
                                    style={{ width: 65 }}
                                />
                            </Group>
                        </Stack>
                        <Stack gap={2}>
                            <Text size="xs" fw={500}>End Month & Day</Text>
                            <Group gap="xs" wrap="nowrap">
                                <Select
                                    placeholder="Month"
                                    data={MONTHS}
                                    clearable
                                    style={{ width: 100 }}
                                    {...form.getInputProps('endMonth')}
                                />
                                <TextInput
                                    placeholder="Day"
                                    value={form.values.endDay}
                                    onChange={(e) => form.setFieldValue('endDay', e.currentTarget.value.replace(/\D/g, '').slice(0, 2))}
                                    style={{ width: 65 }}
                                />
                            </Group>
                        </Stack>
                    </Group>

                    <Group grow gap="xs">
                        <TextInput
                            label="Start Time"
                            placeholder="18:00"
                            description="HH:MM format"
                            {...form.getInputProps('startTime')}
                        />
                        <TextInput
                            label="End Time"
                            placeholder="06:00"
                            description="HH:MM format"
                            {...form.getInputProps('endTime')}
                        />
                    </Group>

                    <Divider label="Overrides" labelPosition="center" />

                    <Select
                        label="Wallpaper Source"
                        data={[
                            { label: 'Entire Library', value: 'entire_library' },
                            { label: 'Playlist', value: 'playlist' }
                        ]}
                        {...form.getInputProps('ruleSource')}
                    />

                    {form.values.ruleSource === 'entire_library' && hasMultipleVaults && (
                        <>
                            <Select
                                label="Vault Pool Override"
                                data={[
                                    { value: 'main', label: `${availableVaults.find(v => v.isMain)?.label || 'Main Vault'} Only` },
                                    { value: 'all', label: 'All Connected Online Vaults' },
                                    { value: 'custom', label: 'Selected Vaults...' }
                                ]}
                                value={form.values.vaultPoolMode}
                                onChange={(val) => {
                                    const nextMode = (val as VaultPoolMode) || 'main';
                                    form.setFieldValue('vaultPoolMode', nextMode);
                                    if (nextMode === 'custom' && form.values.selectedVaultKeys.length === 0) {
                                        form.setFieldValue(
                                            'selectedVaultKeys',
                                            availableVaults.map((v) => v.vaultKey)
                                        );
                                    }
                                }}
                            />
                            {form.values.vaultPoolMode === 'custom' && (
                                <MultiSelect
                                    label="Included Vaults"
                                    placeholder="Select vaults"
                                    data={vaultMultiSelectData}
                                    searchable
                                    {...form.getInputProps('selectedVaultKeys')}
                                />
                            )}
                        </>
                    )}

                    {form.values.ruleSource === 'playlist' && (
                        <Select
                            label="Playlist Source"
                            placeholder="Select playlist"
                            searchable
                            data={playlistSelectData}
                            required
                            {...form.getInputProps('rulePlaylistEncoded')}
                        />
                    )}

                    <Select
                        label="Wallpaper Style Override"
                        data={[
                            { label: 'Fill', value: 'fill' },
                            { label: 'Fit', value: 'fit' },
                            { label: 'Stretch', value: 'stretch' },
                            { label: 'Center', value: 'center' },
                            { label: 'Span', value: 'span' }
                        ]}
                        {...form.getInputProps('ruleStyle')}
                    />

                    <Button mt="md" color="blue" type="submit" disabled={!form.values.ruleName.trim()}>
                        Save Rule
                    </Button>
                </Stack>
            </form>
        </Modal>
    );
}
