/**
 * @file
 * Tests for the useSetFilters hook, including ?filter=untagged URL state handling.
 */
import { renderHook, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';
import type { ReactNode } from 'react';
import { useSetFilters } from './useSetFilters';

function createWrapper(initialEntry = '/sets') {
    return function Wrapper({ children }: { children: ReactNode }) {
        return <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>;
    };
}

describe('useSetFilters', () => {
    it('reads untaggedOnly as true when ?filter=untagged is present', () => {
        const clearSelection = vi.fn();
        const { result } = renderHook(() => useSetFilters(clearSelection), {
            wrapper: createWrapper('/sets?filter=untagged'),
        });

        expect(result.current.untaggedOnly).toBe(true);
    });

    it('reads untaggedOnly as false by default', () => {
        const clearSelection = vi.fn();
        const { result } = renderHook(() => useSetFilters(clearSelection), {
            wrapper: createWrapper('/sets'),
        });

        expect(result.current.untaggedOnly).toBe(false);
    });

    it('toggles untagged filter on and off and clears selection', () => {
        const clearSelection = vi.fn();
        const { result } = renderHook(() => useSetFilters(clearSelection), {
            wrapper: createWrapper('/sets?page=2'),
        });

        act(() => {
            result.current.handleUntaggedChange(true);
        });
        expect(result.current.untaggedOnly).toBe(true);
        expect(clearSelection).toHaveBeenCalledTimes(1);

        act(() => {
            result.current.handleUntaggedChange(false);
        });
        expect(result.current.untaggedOnly).toBe(false);
        expect(clearSelection).toHaveBeenCalledTimes(2);
    });
});
