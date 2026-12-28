/**
 * @file
 * Unit tests for WatchedFoldersSection component.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '../../../test/test-utils';
import { WatchedFoldersSection } from './WatchedFoldersSection';
import type { WatcherConfigResponse, ScanNowResponse } from '../../../api/model';

const mockUpdateMutateAsync = vi.fn();
const mockScanNowMutateAsync = vi.fn();
const mockShowSuccess = vi.fn();
const mockShowError = vi.fn();
const mockShowWarning = vi.fn();
const mockShowInfo = vi.fn();

const mockWatcherData: WatcherConfigResponse = {
    watcher_enabled: true,
    watcher_skip_duplicates: true,
    watcher_folders: [
        {
            path: 'C:\\Inbox',
            target_library_path_id: 1,
            auto_tag: true,
            delete_source: false,
            debounce_seconds: 5,
        },
    ],
    status: {
        running: true,
        demo_mode_disabled: false,
        active_folders: ['C:\\Inbox'],
        pending_entries: 2,
        last_scan_at: '2026-12-28T03:00:00Z',
        last_error: null,
        last_summary: {
            scanned_folders: 1,
            imported_count: 3,
            skipped_duplicates: 1,
            skipped_invalid: 0,
            error_count: 0,
            errors: [],
        },
    },
};

let currentQueryData: WatcherConfigResponse = mockWatcherData;

vi.mock('../../../api/generated/watcher/watcher', () => ({
    useGetWatcherConfigApiWatcherConfigGet: () => ({
        data: currentQueryData,
        isLoading: false,
        isError: false,
        error: null,
    }),
    useUpdateWatcherConfigApiWatcherConfigPut: () => ({
        mutateAsync: mockUpdateMutateAsync,
        isPending: false,
    }),
    useScanWatcherNowApiWatcherScanNowPost: () => ({
        mutateAsync: mockScanNowMutateAsync,
        isPending: false,
    }),
    getGetWatcherConfigApiWatcherConfigGetQueryKey: () => ['/api/watcher/config'],
}));

vi.mock('../../../api/generated/library-paths/library-paths', () => ({
    useListLibraryPathsApiLibraryPathsGet: () => ({
        data: {
            items: [
                {
                    id: 1,
                    path: 'C:\\Wallpapers',
                    label: 'Main Library',
                    is_default: true,
                    set_count: 10,
                },
            ],
        },
    }),
}));

vi.mock('../../../hooks/useAppNotifications', () => ({
    useAppNotifications: () => ({
        showSuccess: mockShowSuccess,
        showError: mockShowError,
        showWarning: mockShowWarning,
        showInfo: mockShowInfo,
        showNotification: vi.fn(),
        clearHistory: vi.fn(),
        markAllAsRead: vi.fn(),
    }),
}));

describe('WatchedFoldersSection Component', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        currentQueryData = structuredClone(mockWatcherData);
    });

    it('renders watcher configuration and live runtime status', async () => {
        render(<WatchedFoldersSection />);

        expect(
            await screen.findByText('Automatic Folder Watcher (Drop-to-Import)')
        ).toBeInTheDocument();
        expect(screen.getByText('Running')).toBeInTheDocument();
        expect(screen.getByText('2 pending')).toBeInTheDocument();
        expect(
            screen.getByText(/Last result: 3 imported, 1 duplicates skipped/i)
        ).toBeInTheDocument();
        expect(screen.getByDisplayValue('C:\\Inbox')).toBeInTheDocument();
        expect(screen.getByRole('switch', { name: /Enable automatic folder watcher/i })).toBeChecked();
        expect(screen.getByRole('switch', { name: /Skip duplicate images/i })).toBeChecked();
    });

    it('shows demo mode disabled alert and disables controls when demo_mode_disabled is true', async () => {
        currentQueryData = {
            ...structuredClone(mockWatcherData),
            status: {
                ...mockWatcherData.status,
                running: false,
                demo_mode_disabled: true,
            },
        };

        render(<WatchedFoldersSection />);

        expect(await screen.findByText('Disabled in Demo Mode')).toBeInTheDocument();
        expect(screen.getByText('Demo Disabled')).toBeInTheDocument();
        expect(screen.getByRole('switch', { name: /Enable automatic folder watcher/i })).toBeDisabled();
        expect(screen.getByRole('button', { name: /Add Watched Folder/i })).toBeDisabled();
        expect(screen.getByRole('button', { name: /Scan Now/i })).toBeDisabled();
        expect(screen.getByRole('button', { name: /Save Changes/i })).toBeDisabled();
    });

    it('allows adding a watched folder, toggling options, removing a folder, and saving config', async () => {
        const savedResponse: WatcherConfigResponse = {
            watcher_enabled: true,
            watcher_skip_duplicates: false,
            watcher_folders: [
                {
                    path: 'D:\\DropBox',
                    target_library_path_id: null,
                    auto_tag: false,
                    delete_source: true,
                    debounce_seconds: 5,
                },
            ],
            status: mockWatcherData.status,
        };
        mockUpdateMutateAsync.mockResolvedValueOnce(savedResponse);

        render(<WatchedFoldersSection />);

        // Toggle skip duplicates off
        fireEvent.click(await screen.findByRole('switch', { name: /Skip duplicate images/i }));

        // Add a second folder
        fireEvent.click(screen.getByRole('button', { name: /Add Watched Folder/i }));
        const folder2Input = screen.getByLabelText('Inbox Folder #2');
        fireEvent.change(folder2Input, { target: { value: 'D:\\DropBox' } });

        // Toggle options on folder 2
        const autoTagSwitches = screen.getAllByRole('switch', { name: /Auto-tag imported images/i });
        const deleteSourceSwitches = screen.getAllByRole('switch', {
            name: /Delete source files after import/i,
        });
        fireEvent.click(autoTagSwitches[1]);
        fireEvent.click(deleteSourceSwitches[1]);

        // Remove folder 1
        fireEvent.click(screen.getByRole('button', { name: /Remove watched folder 1/i }));

        // Save changes
        const saveBtn = screen.getByRole('button', { name: /Save Changes/i });
        expect(saveBtn).toBeEnabled();
        fireEvent.click(saveBtn);

        await waitFor(() => {
            expect(mockUpdateMutateAsync).toHaveBeenCalledWith({
                data: {
                    watcher_enabled: true,
                    watcher_skip_duplicates: false,
                    watcher_folders: [
                        {
                            path: 'D:\\DropBox',
                            target_library_path_id: null,
                            auto_tag: false,
                            delete_source: true,
                            debounce_seconds: 5,
                        },
                    ],
                },
            });
        });

        expect(mockShowSuccess).toHaveBeenCalledWith(
            'Watched folder settings saved.',
            'Folder Watcher Updated'
        );
    });

    it('displays validation errors returned from PUT /api/watcher/config', async () => {
        mockUpdateMutateAsync.mockRejectedValueOnce({
            response: {
                data: {
                    detail: 'Watched folder overlaps with configured library root: C:\\Wallpapers',
                },
            },
        });

        render(<WatchedFoldersSection />);

        const pathInput = await screen.findByDisplayValue('C:\\Inbox');
        fireEvent.change(pathInput, { target: { value: 'C:\\Wallpapers\\Sub' } });
        fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

        expect(
            await screen.findByText(
                'Watched folder overlaps with configured library root: C:\\Wallpapers'
            )
        ).toBeInTheDocument();
        expect(mockShowError).toHaveBeenCalled();
    });

    it('triggers immediate scan via POST /api/watcher/scan-now', async () => {
        const scanResult: ScanNowResponse = {
            status: 'completed',
            message: 'Imported 2 sets, skipped 1 duplicate.',
            summary: {
                scanned_folders: 1,
                imported_count: 2,
                skipped_duplicates: 1,
                skipped_invalid: 0,
                error_count: 0,
                errors: [],
            },
        };
        mockScanNowMutateAsync.mockResolvedValueOnce(scanResult);

        render(<WatchedFoldersSection />);

        const scanBtn = await screen.findByRole('button', { name: /Scan Now/i });
        fireEvent.click(scanBtn);

        await waitFor(() => {
            expect(mockScanNowMutateAsync).toHaveBeenCalledTimes(1);
        });

        expect(mockShowSuccess).toHaveBeenCalledWith(
            'Imported 2 sets, skipped 1 duplicate.',
            'Folder Watcher Scan Complete'
        );
    });
});
