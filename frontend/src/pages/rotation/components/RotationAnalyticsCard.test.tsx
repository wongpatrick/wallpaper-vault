/**
 * @file
 * Module: RotationAnalyticsCard tests
 * Description: Unit tests for coverage stats, never-shown shortcut, daily chart, top thumbnails, and time window switching.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, fireEvent } from '../../../test/test-utils';
import { RotationAnalyticsCard } from './RotationAnalyticsCard';

const mockUseAnalytics = vi.fn();

vi.mock('../../../api/generated/rotation-history/rotation-history', () => ({
    useReadRotationAnalyticsApiRotationHistoryAnalyticsGet: (...args: unknown[]) =>
        mockUseAnalytics(...args),
}));

vi.mock('../hooks/useRotationHost', () => ({
    useRotationHost: () => ({
        hostRequestConfig: { baseURL: 'http://localhost:8000' },
        getHostThumbUrl: (img: { id: number }) => `http://localhost:8000/thumb/${img.id}`,
    }),
}));

const sampleAnalytics = {
    days: 30,
    total_rotations: 42,
    unique_images_shown: 18,
    total_library_images: 100,
    never_shown_count: 60,
    library_coverage_pct: 40.0,
    top_images: [
        {
            image: {
                id: 1,
                set_id: 10,
                filename: 'favorite_wall.jpg',
                local_path: '/walls/favorite_wall.jpg',
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
            },
            play_count: 9,
            last_shown: '2026-01-02T00:00:00Z',
        },
    ],
    daily_counts: [
        { date: '2026-12-01', count: 2 },
        { date: '2026-12-02', count: 5 },
    ],
};

describe('RotationAnalyticsCard', () => {
    beforeEach(() => {
        mockUseAnalytics.mockReset();
        mockUseAnalytics.mockReturnValue({
            data: sampleAnalytics,
            isLoading: false,
            error: null,
        });
    });

    it('renders coverage metrics, never-shown link, daily chart, and top shown thumbnails', () => {
        render(
            <MemoryRouter>
                <RotationAnalyticsCard />
            </MemoryRouter>
        );

        expect(screen.getByText('Rotation Analytics')).toBeInTheDocument();
        expect(screen.getByText('40.0%')).toBeInTheDocument();
        expect(screen.getByText('40/100')).toBeInTheDocument();
        expect(screen.getByText('42')).toBeInTheDocument();
        expect(screen.getByText('18')).toBeInTheDocument();
        expect(screen.getByText('60')).toBeInTheDocument();
        expect(screen.getByText('9×')).toBeInTheDocument();

        const viewLink = screen.getByRole('link', { name: /view/i });
        expect(viewLink).toHaveAttribute('href', '/images?rotation_status=never_shown');
        expect(screen.getByRole('img', { name: 'Daily rotation counts bar chart' })).toBeInTheDocument();
        expect(screen.getByAltText('favorite_wall.jpg')).toBeInTheDocument();
    });

    it('switches analytics time window between 7d, 30d, and All', () => {
        render(
            <MemoryRouter>
                <RotationAnalyticsCard />
            </MemoryRouter>
        );

        expect(mockUseAnalytics).toHaveBeenCalledWith(
            { days: 30 },
            expect.any(Object)
        );

        fireEvent.click(screen.getByText('7d'));
        expect(mockUseAnalytics).toHaveBeenLastCalledWith(
            { days: 7 },
            expect.any(Object)
        );

        fireEvent.click(screen.getByText('All'));
        expect(mockUseAnalytics).toHaveBeenLastCalledWith(
            { days: 0 },
            expect.any(Object)
        );
    });

    it('renders error state when request fails', () => {
        mockUseAnalytics.mockReturnValue({
            data: undefined,
            isLoading: false,
            error: new Error('boom'),
        });

        render(
            <MemoryRouter>
                <RotationAnalyticsCard />
            </MemoryRouter>
        );

        expect(screen.getByText('Unable to load rotation analytics right now.')).toBeInTheDocument();
    });
});
