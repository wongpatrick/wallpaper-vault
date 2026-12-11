/**
 * @file
 * Unit tests for useDashboardData taxonomy cloud queries and filtering.
 */
/* eslint-disable no-magic-numbers */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useDashboardData } from './useDashboardData';
import * as MultiVaultHooks from '../../../hooks/useMultiVaultQuery';

vi.mock('../../../hooks/useMultiVaultQuery', () => ({
    useMultiVaultDashboard: vi.fn(),
    useMultiVaultSets: vi.fn(),
    useMultiVaultRandomImage: vi.fn(),
    useMultiVaultTagCloud: vi.fn(),
    useMultiVaultCharacters: vi.fn(),
    useMultiVaultFranchises: vi.fn(),
}));

const baseResult = {
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
    isAggregated: false,
    onlineCount: 1,
    totalVaultsCount: 1,
    offlineVaults: [],
    partialErrors: [],
};

describe('useDashboardData', () => {
    beforeEach(() => {
        vi.clearAllMocks();

        vi.mocked(MultiVaultHooks.useMultiVaultDashboard).mockReturnValue({
            ...baseResult,
            data: {
                stats: {
                    total_images: 100,
                    total_sets: 10,
                    total_creators: 5,
                    total_size_bytes: 1024,
                    database_size_bytes: 512,
                    aspect_ratio_distribution: {},
                },
                health_alerts: [],
            },
        });

        vi.mocked(MultiVaultHooks.useMultiVaultSets).mockReturnValue({
            ...baseResult,
            data: { items: [], total: 0, skip: 0, limit: 5 },
        });

        vi.mocked(MultiVaultHooks.useMultiVaultRandomImage).mockReturnValue({
            ...baseResult,
            data: undefined,
        });
    });

    it('requests taxonomy clouds with a high limit (1000) and returns > 50 tags', () => {
        const sixtyTags = Array.from({ length: 60 }, (_, idx) => ({
            tag: `Tag${idx + 1}`,
            type: 'tag',
            count: 60 - idx,
        }));

        vi.mocked(MultiVaultHooks.useMultiVaultTagCloud).mockImplementation((params) => ({
            ...baseResult,
            data: params?.scope === 'sets' ? sixtyTags : sixtyTags.slice(0, 55),
        }));

        vi.mocked(MultiVaultHooks.useMultiVaultCharacters).mockImplementation((params) => ({
            ...baseResult,
            data: {
                items: [
                    { id: 1, name: 'Active Char', set_count: params?.scope === 'sets' ? 4 : 0, image_count: params?.scope === 'images' ? 7 : 0 },
                    { id: 2, name: 'Zero Scope Char', set_count: 0, image_count: 0 },
                ],
                total: 2,
            },
        }));

        vi.mocked(MultiVaultHooks.useMultiVaultFranchises).mockImplementation((params) => ({
            ...baseResult,
            data: {
                items: [
                    { id: 1, name: 'Active Fran', set_count: params?.scope === 'sets' ? 3 : 0, image_count: params?.scope === 'images' ? 6 : 0 },
                    { id: 2, name: 'Zero Scope Fran', set_count: 0, image_count: 0 },
                ],
                total: 2,
            },
        }));

        const { result } = renderHook(() => useDashboardData());

        expect(MultiVaultHooks.useMultiVaultTagCloud).toHaveBeenCalledWith({ limit: 1000, scope: 'sets' });
        expect(MultiVaultHooks.useMultiVaultTagCloud).toHaveBeenCalledWith({ limit: 1000, scope: 'images' });
        expect(MultiVaultHooks.useMultiVaultCharacters).toHaveBeenCalledWith({ limit: 1000, scope: 'sets' });
        expect(MultiVaultHooks.useMultiVaultCharacters).toHaveBeenCalledWith({ limit: 1000, scope: 'images' });
        expect(MultiVaultHooks.useMultiVaultFranchises).toHaveBeenCalledWith({ limit: 1000, scope: 'sets' });
        expect(MultiVaultHooks.useMultiVaultFranchises).toHaveBeenCalledWith({ limit: 1000, scope: 'images' });

        expect(result.current.setTagsOnly).toHaveLength(60);
        expect(result.current.imageTagsOnly).toHaveLength(55);

        // Zero-count items in a given scope are excluded so tab counts match actual usage
        expect(result.current.characterSetCloud).toEqual([
            {
                tag: 'Active Char',
                count: 4,
                type: 'character',
                link: '/sets?character=Active%20Char',
            },
        ]);
        expect(result.current.characterImageCloud).toEqual([
            {
                tag: 'Active Char',
                count: 7,
                type: 'character',
                link: '/images?character=Active%20Char',
            },
        ]);
        expect(result.current.franchiseSetCloud).toEqual([
            {
                tag: 'Active Fran',
                count: 3,
                type: 'franchise',
                link: '/sets?franchise=Active%20Fran',
            },
        ]);
        expect(result.current.franchiseImageCloud).toEqual([
            {
                tag: 'Active Fran',
                count: 6,
                type: 'franchise',
                link: '/images?franchise=Active%20Fran',
            },
        ]);
    });
});
