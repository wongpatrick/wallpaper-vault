/**
 * @file
 * Tests for GlobalConfigForm active scheduled rule and precedence status indicators.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '../../../test/test-utils';
import { GlobalConfigForm } from './GlobalConfigForm';
import { RotationFormProvider } from '../context/RotationFormProvider';
import type { RotationFormContextValue } from '../context/RotationFormContext';
import type { RotationRule } from '../../../api/model/rotationRule';

const { useGetActiveRuleMock } = vi.hoisted(() => ({
    useGetActiveRuleMock: vi.fn()
}));

vi.mock('../../../api/generated/rotation-rules/rotation-rules', () => ({
    useGetActiveRuleApiRotationRulesActiveGet: useGetActiveRuleMock
}));

vi.mock('./ProfileManagerCard', () => ({
    ProfileManagerCard: () => <div data-testid="profile-manager-card" />
}));

vi.mock('./DisplayFusionStatus', () => ({
    DisplayFusionStatus: () => <div data-testid="df-status" />
}));

vi.mock('../../../components/RotationRulesManager', () => ({
    RotationRulesManager: () => <div data-testid="rotation-rules-manager" />
}));

const PLAYLIST_ID_CHILL = 42;

function buildContextValue(overrides: Partial<RotationFormContextValue> = {}): RotationFormContextValue {
    return {
        monitors: [
            {
                id: 1,
                index: 0,
                winNum: 1,
                label: 'Monitor 1',
                bounds: { x: 0, y: 0, width: 1920, height: 1080 }
            }
        ],
        activeConfigTab: 'global',
        setActiveConfigTab: vi.fn(),
        profiles: [],
        selectedProfileId: null,
        setSelectedProfileId: vi.fn(),
        saveModalOpen: false,
        setSaveModalOpen: vi.fn(),
        newProfileName: '',
        setNewProfileName: vi.fn(),
        savingProfile: false,
        applyingProfile: false,
        deletingProfile: false,
        handleSaveProfile: vi.fn(),
        handleApplyProfile: vi.fn(),
        handleDeleteProfile: vi.fn(),
        globalConfig: {
            mode: 'native',
            interval: 15,
            favProb: 40,
            source: 'entire_library',
            playlistId: '',
            style: 'fill',
            paused: false
        },
        setGlobalConfig: vi.fn(),
        monitorConfigs: {
            '0': {
                mode: 'native',
                interval: 15,
                favProb: 40,
                source: 'entire_library',
                playlistId: '',
                style: 'fill',
                overrideEnabled: false
            }
        },
        setMonitorConfigs: vi.fn(),
        playlists: [{ id: PLAYLIST_ID_CHILL, name: 'Evening Chill' }],
        saving: false,
        handleSaveSettings: vi.fn(),
        ...overrides
    };
}

describe('GlobalConfigForm scheduled rule status indicators', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders "Using Global Settings" banner and no Active tab badge when no rule is active', () => {
        useGetActiveRuleMock.mockReturnValue({
            data: null,
            refetch: vi.fn()
        });

        render(
            <RotationFormProvider value={buildContextValue()}>
                <GlobalConfigForm />
            </RotationFormProvider>
        );

        expect(screen.getByText('Using Global Settings')).toBeInTheDocument();
        expect(screen.queryByText('Active')).not.toBeInTheDocument();
    });

    it('renders active scheduled rule banner with playlist/style summary and Active badge on Scheduled Rules tab', () => {
        const activeRule: RotationRule = {
            id: 4,
            name: 'Night Mode',
            source: 'playlist',
            playlist_id: PLAYLIST_ID_CHILL,
            style: 'fit'
        };
        useGetActiveRuleMock.mockReturnValue({
            data: activeRule,
            refetch: vi.fn()
        });

        render(
            <RotationFormProvider value={buildContextValue()}>
                <GlobalConfigForm />
            </RotationFormProvider>
        );

        expect(screen.getByText('Scheduled Rule Active: Night Mode')).toBeInTheDocument();
        expect(screen.getByText(/Playlist: Evening Chill, Style: fit/)).toBeInTheDocument();
        expect(screen.getByText('Active')).toBeInTheDocument();
    });

    it('shows "Inheriting Scheduled Rule" on non-overridden monitor tab and "Per-Monitor Override Active" when overridden', () => {
        const activeRule: RotationRule = {
            id: 4,
            name: 'Night Mode',
            source: 'entire_library'
        };
        useGetActiveRuleMock.mockReturnValue({
            data: activeRule,
            refetch: vi.fn()
        });

        const { rerender } = render(
            <RotationFormProvider value={buildContextValue({ activeConfigTab: '0' })}>
                <GlobalConfigForm />
            </RotationFormProvider>
        );

        expect(screen.getByText('Inheriting Scheduled Rule: Night Mode')).toBeInTheDocument();

        rerender(
            <RotationFormProvider
                value={buildContextValue({
                    activeConfigTab: '0',
                    monitorConfigs: {
                        '0': {
                            mode: 'native',
                            interval: 10,
                            favProb: 60,
                            source: 'playlist',
                            playlistId: String(PLAYLIST_ID_CHILL),
                            style: 'center',
                            overrideEnabled: true
                        }
                    }
                })}
            >
                <GlobalConfigForm />
            </RotationFormProvider>
        );

        expect(screen.getByText('Per-Monitor Override Active')).toBeInTheDocument();
        expect(screen.queryByText('Inheriting Scheduled Rule: Night Mode')).not.toBeInTheDocument();
    });

    it('renders Vault Pool selector when multiple vaults are connected and updates vaultIds / cross-vault playlists', async () => {
        useGetActiveRuleMock.mockReturnValue({
            data: {
                id: 9,
                name: 'Multi-Vault Rule',
                source: 'entire_library',
                vault_ids: 'all'
            },
            refetch: vi.fn()
        });

        const setGlobalConfig = vi.fn();
        const availableVaults = [
            {
                vaultKey: 'main',
                entryId: 'local-vault',
                label: 'Main Vault',
                isMain: true,
                isOnline: true,
                url: 'http://127.0.0.1:8000',
                entry: { id: 'local-vault', label: 'Main Vault', url: 'http://127.0.0.1:8000', isLocal: true, kind: 'main' as const }
            },
            {
                vaultKey: 'v-nas',
                entryId: 'remote-1',
                vaultId: 'v-nas',
                label: 'NAS Vault',
                isMain: false,
                isOnline: true,
                url: 'http://192.168.1.50:8000',
                entry: { id: 'remote-1', label: 'NAS Vault', url: 'http://192.168.1.50:8000', isLocal: false, kind: 'remote' as const, vaultId: 'v-nas' }
            }
        ];

        const { rerender } = render(
            <RotationFormProvider
                value={buildContextValue({
                    availableVaults,
                    setGlobalConfig,
                    globalConfig: {
                        mode: 'native',
                        interval: 15,
                        favProb: 40,
                        source: 'entire_library',
                        vaultIds: '["main","v-nas"]',
                        playlistId: '',
                        playlistVaultId: '',
                        style: 'fill',
                        paused: false
                    }
                })}
            >
                <GlobalConfigForm />
            </RotationFormProvider>
        );

        expect(screen.getByText(/Entire Library \(All Online Vaults\)/)).toBeInTheDocument();
        expect(screen.getByText('Vault Pool')).toBeInTheDocument();
        expect(screen.getByText('Included Vaults')).toBeInTheDocument();

        rerender(
            <RotationFormProvider
                value={buildContextValue({
                    availableVaults,
                    playlists: [
                        { id: 1, name: 'Local Chill', vaultId: null, vaultLabel: 'Main Vault' },
                        { id: 7, name: 'NAS Smart Scenery', vaultId: 'v-nas', vaultLabel: 'NAS Vault', isSmart: true }
                    ],
                    globalConfig: {
                        mode: 'displayfusion',
                        interval: 15,
                        favProb: 40,
                        source: 'playlist',
                        vaultIds: 'main',
                        playlistId: '7',
                        playlistVaultId: 'v-nas',
                        style: 'fill',
                        paused: false
                    }
                })}
            >
                <GlobalConfigForm />
            </RotationFormProvider>
        );

        expect(screen.getByText('Playlist Source')).toBeInTheDocument();
        expect(screen.getByText('Multi-Vault Proxy URL:')).toBeInTheDocument();
    });
});
