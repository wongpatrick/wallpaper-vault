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
});
