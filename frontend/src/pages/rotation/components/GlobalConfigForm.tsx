/**
 * @file Global rotation configuration form component.
 * Module: Global Config Form
 * Description: Renders rotation mode, style, source, multi-vault pool, playlist, probability, and interval settings using RotationFormContext.
 */
import { useEffect, useMemo } from 'react';
import {
    Paper, Select, MultiSelect, Button, Stack, Tabs, Switch,
    Box, Text, Badge, Slider, NumberInput, Alert, Group, CopyButton, ActionIcon, Tooltip, Code
} from '@mantine/core';
import {
    IconSettings, IconClock, IconDeviceDesktop, IconInfoCircle, IconCopy, IconCheck
} from '@tabler/icons-react';
import { useGetActiveRuleApiRotationRulesActiveGet } from '../../../api/generated/rotation-rules/rotation-rules';
import type { RotationRule } from '../../../api/model/rotationRule';
import { RotationRulesManager } from '../../../components/RotationRulesManager';
import {
    decodePlaylistSelectValue,
    encodePlaylistSelectValue,
    parseVaultIdsSetting,
    serializeVaultIdsSetting,
    type PlaylistOption,
    type VaultPoolMode
} from '../../../types/rotation';
import type { MonitorInfo } from '../hooks/useMonitors';
import type { ConfigState } from '../hooks/useRotationConfig';
import { useRotationHost, type RotationVaultOption } from '../hooks/useRotationHost';
import { useRotationFormContext } from '../context/RotationFormContext';
import { ProfileManagerCard } from './ProfileManagerCard';
import { DisplayFusionStatus } from './DisplayFusionStatus';

const DEFAULT_CONFIG_STATE: ConfigState = {
    mode: 'displayfusion',
    interval: 15,
    favProb: 40,
    source: 'entire_library',
    vaultIds: 'main',
    playlistId: '',
    playlistVaultId: '',
    style: 'fill',
    overrideEnabled: false
};

const DEFAULT_FAV_PROB_DEF = 40;
const SLIDER_MAX = 100;
const SLIDER_STEP = 5;
const INTERVAL_MIN = 1;
const INTERVAL_MAX = 1440;
const DEFAULT_INTERVAL = 15;
const DISABLED_OPACITY = 0.5;
const MINUTE_MS = 60_000;
const MINUTE_BOUNDARY_BUFFER_MS = 250;

function getMonitorDisplayName(monitors: MonitorInfo[], tabKey: string): string | number {
    const activeMon = monitors.find(mon => String(mon.index) === tabKey);
    return activeMon?.winNum || (Number(tabKey) + 1);
}

function formatRuleTargetSummary(
    rule: RotationRule,
    playlists: PlaylistOption[] | undefined,
    availableVaults: RotationVaultOption[]
): string {
    if (rule.source === 'playlist') {
        const ruleVault = rule.playlist_vault_id || null;
        const match = playlists?.find(
            (p) =>
                p.id === rule.playlist_id &&
                ((p.vaultId || null) === ruleVault || (!ruleVault && !p.vaultId))
        );
        const vaultName = ruleVault
            ? availableVaults.find((v) => v.vaultKey === ruleVault || v.vaultId === ruleVault)?.label
            : undefined;
        const baseName = match?.name ?? `#${rule.playlist_id ?? ''}`;
        const sourceLabel = vaultName ? `Playlist: ${baseName} (${vaultName})` : `Playlist: ${baseName}`;
        return rule.style ? `${sourceLabel}, Style: ${rule.style}` : sourceLabel;
    }

    const parsedPool = parseVaultIdsSetting(rule.vault_ids);
    let sourceLabel = 'Source: Entire Library';
    if (parsedPool.mode === 'all') {
        sourceLabel = 'Source: Entire Library (All Online Vaults)';
    } else if (parsedPool.mode === 'custom') {
        sourceLabel = `Source: Entire Library (${parsedPool.selectedVaultKeys.length} Vaults)`;
    }
    return rule.style ? `${sourceLabel}, Style: ${rule.style}` : sourceLabel;
}

export function GlobalConfigForm() {
    const {
        monitors,
        activeConfigTab,
        setActiveConfigTab,
        globalConfig,
        setGlobalConfig,
        monitorConfigs,
        setMonitorConfigs,
        playlists,
        availableVaults: contextVaults,
        hostBaseUrl: contextHostBaseUrl,
        saving,
        handleSaveSettings
    } = useRotationFormContext();

    const { hostRequestConfig, availableVaults: hookVaults, hostBaseUrl: hookHostBaseUrl } = useRotationHost();
    const availableVaults = contextVaults ?? hookVaults;
    const hostBaseUrl = contextHostBaseUrl ?? hookHostBaseUrl;
    const hasMultipleVaults = availableVaults.length > 1;

    const { data: activeRuleData, refetch: refetchActiveRule } = useGetActiveRuleApiRotationRulesActiveGet(undefined, {
        request: hostRequestConfig
    });
    const activeRule = activeRuleData ?? null;

    useEffect(() => {
        let intervalId: ReturnType<typeof setInterval> | null = null;
        const msUntilNextMinute = MINUTE_MS - (Date.now() % MINUTE_MS) + MINUTE_BOUNDARY_BUFFER_MS;
        const alignTimeoutId = setTimeout(() => {
            void refetchActiveRule();
            intervalId = setInterval(() => {
                void refetchActiveRule();
            }, MINUTE_MS);
        }, msUntilNextMinute);

        return () => {
            clearTimeout(alignTimeoutId);
            if (intervalId) {
                clearInterval(intervalId);
            }
        };
    }, [refetchActiveRule]);

    const playlistSelectData = useMemo(() => {
        const list = playlists ?? [];
        if (!hasMultipleVaults) {
            return list.map((p) => ({
                value: encodePlaylistSelectValue(p.id, p.vaultId),
                label: p.isSmart ? `${p.name} (Smart)` : p.isCrossVault ? `${p.name} (Cross-Vault)` : p.name
            }));
        }

        const grouped = new Map<string, Array<{ value: string; label: string }>>();
        for (const p of list) {
            const groupName = p.vaultLabel || 'Main Vault';
            const suffix = p.isSmart ? ' (Smart)' : p.isCrossVault ? ' (Cross-Vault)' : '';
            const item = {
                value: encodePlaylistSelectValue(p.id, p.vaultId),
                label: `${p.name}${suffix}`
            };
            const existing = grouped.get(groupName);
            if (existing) {
                existing.push(item);
            } else {
                grouped.set(groupName, [item]);
            }
        }
        return Array.from(grouped.entries()).map(([group, items]) => ({ group, items }));
    }, [playlists, hasMultipleVaults]);

    const vaultMultiSelectData = useMemo(() => {
        return availableVaults.map((v) => ({
            value: v.vaultKey,
            label: v.isOnline ? v.label : `${v.label} (Offline — skipped until online)`
        }));
    }, [availableVaults]);

    const activeTabConfig = useMemo((): ConfigState => {
        if (activeConfigTab === 'global') return globalConfig;
        return monitorConfigs[activeConfigTab] || DEFAULT_CONFIG_STATE;
    }, [activeConfigTab, globalConfig, monitorConfigs]);

    const updateActiveTabConfig = (updates: Partial<ConfigState>) => {
        if (activeConfigTab === 'global') {
            setGlobalConfig(prev => ({ ...prev, ...updates }));
        } else {
            setMonitorConfigs(prev => ({
                ...prev,
                [activeConfigTab]: {
                    ...(prev[activeConfigTab] || DEFAULT_CONFIG_STATE),
                    ...updates
                }
            }));
        }
    };

    const parsedVaultPool = useMemo(
        () => parseVaultIdsSetting(activeTabConfig.vaultIds),
        [activeTabConfig.vaultIds]
    );

    const handleVaultPoolModeChange = (nextMode: VaultPoolMode) => {
        if (nextMode === 'all') {
            updateActiveTabConfig({ vaultIds: 'all' });
        } else if (nextMode === 'main') {
            updateActiveTabConfig({ vaultIds: 'main' });
        } else {
            const defaultKeys = availableVaults.map((v) => v.vaultKey);
            updateActiveTabConfig({
                vaultIds: serializeVaultIdsSetting('custom', defaultKeys.length > 0 ? defaultKeys : ['main'])
            });
        }
    };

    const handleCustomVaultKeysChange = (keys: string[]) => {
        updateActiveTabConfig({
            vaultIds: JSON.stringify(keys.length > 0 ? keys : ['main'])
        });
    };

    const selectedPlaylistEncoded = useMemo(
        () => encodePlaylistSelectValue(activeTabConfig.playlistId, activeTabConfig.playlistVaultId),
        [activeTabConfig.playlistId, activeTabConfig.playlistVaultId]
    );

    const displayFusionProxyUrl = useMemo(() => {
        const monitorParam = activeConfigTab !== 'global' && activeConfigTab !== 'rules'
            ? `&target_monitor=${encodeURIComponent(activeConfigTab)}`
            : '';
        return `${hostBaseUrl}/api/rotation/random/file/16x9/image.jpg?log_rotation=true${monitorParam}`;
    }, [hostBaseUrl, activeConfigTab]);

    const isFormEnabled = activeConfigTab === 'global' || !!activeTabConfig.overrideEnabled;

    return (
        <Stack gap="md">
            <ProfileManagerCard />

            <Paper withBorder p="md" radius="md">
                <Tabs value={activeConfigTab} onChange={(val) => setActiveConfigTab(val || 'global')}>
                    <Tabs.List mb="md">
                        <Tabs.Tab value="global" leftSection={<IconSettings size="0.8rem" />}>Global</Tabs.Tab>
                        <Tabs.Tab
                            value="rules"
                            leftSection={<IconClock size="0.8rem" />}
                            rightSection={activeRule ? (
                                <Badge size="xs" color="green" variant="filled">
                                    Active
                                </Badge>
                            ) : undefined}
                        >
                            Scheduled Rules
                        </Tabs.Tab>
                        {monitors.map(m => (
                            <Tabs.Tab key={m.index} value={String(m.index)} leftSection={<IconDeviceDesktop size="0.8rem" />}>
                                Monitor {m.winNum || (m.index + 1)}
                            </Tabs.Tab>
                        ))}
                    </Tabs.List>

                    {activeConfigTab === 'global' && (
                        activeRule ? (
                            <Alert
                                icon={<IconClock size="1rem" />}
                                color="green"
                                variant="light"
                                title={`Scheduled Rule Active: ${activeRule.name}`}
                                mb="md"
                            >
                                <Text size="sm">
                                    Global rotation source and style are currently overridden by <strong>{activeRule.name}</strong> ({formatRuleTargetSummary(activeRule, playlists, availableVaults)}). Underlying global defaults remain saved below and will resume when this schedule ends.
                                </Text>
                            </Alert>
                        ) : (
                            <Alert
                                icon={<IconSettings size="1rem" />}
                                color="gray"
                                variant="light"
                                title="Using Global Settings"
                                mb="md"
                            >
                                <Text size="sm">
                                    No scheduled override rule is currently active. Non-overridden monitors follow the global defaults below.
                                </Text>
                            </Alert>
                        )
                    )}

                    {activeConfigTab !== 'global' && activeConfigTab !== 'rules' && (
                        <Stack gap="sm" mb="md">
                            <Switch
                                label={`Override global rotation rules for Monitor ${getMonitorDisplayName(monitors, activeConfigTab)}`}
                                checked={!!activeTabConfig.overrideEnabled}
                                onChange={(event) => updateActiveTabConfig({ overrideEnabled: event.currentTarget.checked })}
                            />
                            {activeTabConfig.overrideEnabled ? (
                                <Alert
                                    icon={<IconDeviceDesktop size="1rem" />}
                                    color="blue"
                                    variant="light"
                                    title="Per-Monitor Override Active"
                                >
                                    <Text size="sm">
                                        Custom settings for Monitor {getMonitorDisplayName(monitors, activeConfigTab)} take precedence over active scheduled rules and global settings.
                                    </Text>
                                </Alert>
                            ) : activeRule ? (
                                <Alert
                                    icon={<IconClock size="1rem" />}
                                    color="green"
                                    variant="light"
                                    title={`Inheriting Scheduled Rule: ${activeRule.name}`}
                                >
                                    <Text size="sm">
                                        Monitor {getMonitorDisplayName(monitors, activeConfigTab)} is currently inheriting <strong>{activeRule.name}</strong> ({formatRuleTargetSummary(activeRule, playlists, availableVaults)}). Enable override above to customize this monitor independently.
                                    </Text>
                                </Alert>
                            ) : (
                                <Alert
                                    icon={<IconSettings size="1rem" />}
                                    color="gray"
                                    variant="light"
                                    title="Inheriting Global Settings"
                                >
                                    <Text size="sm">
                                        Monitor {getMonitorDisplayName(monitors, activeConfigTab)} is currently inheriting your base global rotation settings.
                                    </Text>
                                </Alert>
                            )}
                        </Stack>
                    )}

                    {activeConfigTab === 'rules' ? (
                        <RotationRulesManager />
                    ) : (
                        <fieldset
                            disabled={!isFormEnabled}
                            style={{
                                border: 'none',
                                padding: 0,
                                margin: 0,
                                opacity: isFormEnabled ? 1 : DISABLED_OPACITY
                            }}
                        >
                            <Stack gap="md">
                                <Select 
                                    label="Rotation Mode"
                                    description="Coordinate with DisplayFusion or update Windows backgrounds natively."
                                    data={[
                                        { value: 'displayfusion', label: 'DisplayFusion CLI Integration' },
                                        { value: 'native', label: 'Native Windows Changer' }
                                    ]}
                                    value={activeTabConfig.mode}
                                    onChange={(val) => { if (val) updateActiveTabConfig({ mode: val as 'displayfusion' | 'native' }); }}
                                />

                                {activeTabConfig.mode === 'native' && (
                                    <Select 
                                        label="Wallpaper Sizing & Style"
                                        description={activeConfigTab === 'global' 
                                            ? "How native rotation sizes the wallpapers on the screen."
                                            : "Windows natively forces a global wallpaper style. Change this on the Global tab."}
                                        disabled={activeConfigTab !== 'global'}
                                        data={[
                                            { value: 'fill', label: 'Fill / Crop to aspect ratio' },
                                            { value: 'fit', label: 'Fit / Show entire image with borders' },
                                            { value: 'stretch', label: 'Stretch / Distortion fill' },
                                            { value: 'center', label: 'Center / Absolute centering' },
                                            { value: 'span', label: 'Span / Stretch wallpaper across all displays' }
                                        ]}
                                        value={activeTabConfig.style}
                                        onChange={(val) => { if (val) updateActiveTabConfig({ style: val as ConfigState['style'] }); }}
                                    />
                                )}

                                <Select 
                                    label="Selection Target Source"
                                    description="Choose whether to rotate random images from entire library or restrict to a playlist."
                                    data={[
                                        { value: 'entire_library', label: 'Entire Library' },
                                        { value: 'playlist', label: 'Restricted Playlist' }
                                    ]}
                                    value={activeTabConfig.source}
                                    onChange={(val) => { if (val) updateActiveTabConfig({ source: val as 'entire_library' | 'playlist' }); }}
                                />

                                {activeTabConfig.source === 'entire_library' && hasMultipleVaults && (
                                    <>
                                        <Select
                                            label="Vault Pool"
                                            description="Weight selection proportionally by eligible wallpaper count across connected online vaults."
                                            data={[
                                                { value: 'main', label: `${availableVaults.find(v => v.isMain)?.label || 'Main Vault'} Only` },
                                                { value: 'all', label: 'All Connected Online Vaults' },
                                                { value: 'custom', label: 'Selected Vaults...' }
                                            ]}
                                            value={parsedVaultPool.mode}
                                            onChange={(val) => {
                                                if (val) handleVaultPoolModeChange(val as VaultPoolMode);
                                            }}
                                        />
                                        {parsedVaultPool.mode === 'custom' && (
                                            <MultiSelect
                                                label="Included Vaults"
                                                description="Offline vaults are automatically skipped until they reconnect."
                                                placeholder="Select vaults to include in rotation"
                                                data={vaultMultiSelectData}
                                                value={parsedVaultPool.selectedVaultKeys}
                                                onChange={handleCustomVaultKeysChange}
                                                searchable
                                            />
                                        )}
                                    </>
                                )}

                                {activeTabConfig.source === 'playlist' && (
                                    <Select 
                                        label="Playlist Source"
                                        description={hasMultipleVaults
                                            ? "Target playlist (including Smart Playlists) from any connected online vault."
                                            : "Target playlist to rotate wallpapers from."}
                                        placeholder="Select playlist"
                                        searchable
                                        data={playlistSelectData}
                                        value={selectedPlaylistEncoded || null}
                                        onChange={(val) => {
                                            const decoded = decodePlaylistSelectValue(val);
                                            updateActiveTabConfig({
                                                playlistId: decoded.playlistId,
                                                playlistVaultId: decoded.playlistVaultId
                                            });
                                        }}
                                    />
                                )}

                                <Box mt="xs">
                                    <Group justify="space-between" mb="xs">
                                        <Text size="sm" fw={500}>Favorite Wallpaper Probability Chance</Text>
                                        <Badge color="yellow">{activeTabConfig.favProb}%</Badge>
                                    </Group>
                                    <Slider 
                                        min={0}
                                        max={SLIDER_MAX}
                                        step={SLIDER_STEP}
                                        value={activeTabConfig.favProb}
                                        onChange={(val) => updateActiveTabConfig({ favProb: val })}
                                        marks={[
                                            { value: 0, label: '0%' },
                                            { value: DEFAULT_FAV_PROB_DEF, label: '40% (Def)' },
                                            { value: SLIDER_MAX, label: '100%' }
                                        ]}
                                        mb="lg"
                                    />
                                </Box>

                                <NumberInput 
                                    label="Native Rotation Interval"
                                    description="Interval in minutes for background rotations (only active in Native mode)."
                                    min={INTERVAL_MIN}
                                    max={INTERVAL_MAX}
                                    value={activeTabConfig.interval}
                                    onChange={(val) => updateActiveTabConfig({ interval: Number(val) || DEFAULT_INTERVAL })}
                                    disabled={activeTabConfig.mode !== 'native'}
                                />

                                {activeTabConfig.mode === 'displayfusion' && (
                                    <Alert 
                                        icon={<IconInfoCircle size="1rem" />} 
                                        color="blue" 
                                        variant="light"
                                        styles={{ title: { fontWeight: 600 } }}
                                        title="DisplayFusion CLI Configuration"
                                    >
                                        <Text size="sm">
                                            DisplayFusion is currently driving the interval schedule. To change rotation intervals, please adjust your DisplayFusion monitor settings.
                                        </Text>
                                        <Group gap={6} mt="xs" wrap="nowrap">
                                            <Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
                                                Multi-Vault Proxy URL:
                                            </Text>
                                            <Code style={{ fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                                                {displayFusionProxyUrl}
                                            </Code>
                                            <CopyButton value={displayFusionProxyUrl} timeout={2000}>
                                                {({ copied, copy }) => (
                                                    <Tooltip label={copied ? 'Copied' : 'Copy DisplayFusion URL'} withArrow>
                                                        <ActionIcon size="sm" variant="subtle" color={copied ? 'teal' : 'blue'} onClick={copy}>
                                                            {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                                                        </ActionIcon>
                                                    </Tooltip>
                                                )}
                                            </CopyButton>
                                        </Group>
                                        {activeConfigTab !== 'global' && (
                                            <Text size="xs" mt={4} c="dimmed">
                                                Note: DisplayFusion CLI advances all monitors it manages simultaneously on skip.
                                            </Text>
                                        )}
                                        <DisplayFusionStatus />
                                    </Alert>
                                )}

                                {activeTabConfig.mode === 'native' && (
                                    <Alert 
                                        icon={<IconInfoCircle size="1rem" />} 
                                        color="blue" 
                                        variant="light"
                                        styles={{ title: { fontWeight: 600 } }}
                                        title="Auto-Detect Monitor Orientation"
                                    >
                                        Rotations automatically request wallpapers matching your monitor's orientation (Landscape screens fetch landscape images like 16:9 or 16:10, and Portrait screens fetch portrait images).
                                    </Alert>
                                )}
                            </Stack>
                        </fieldset>
                    )}
                </Tabs>

                {activeConfigTab !== 'rules' && (
                    <Button 
                        color="blue" 
                        onClick={handleSaveSettings}
                        loading={saving}
                        leftSection={<IconSettings size="1rem" />}
                        mt="xl"
                        fullWidth
                    >
                        Save All Configurations
                    </Button>
                )}
            </Paper>
        </Stack>
    );
}
