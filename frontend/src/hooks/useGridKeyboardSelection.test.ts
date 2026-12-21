/**
 * @file
 * Unit tests for useGridKeyboardSelection hook.
 */
/* eslint-disable no-magic-numbers */
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useGridKeyboardSelection } from './useGridKeyboardSelection';

const SAMPLE_ITEMS = [
    { id: 10 },
    { id: 20 },
    { id: 30 },
    { id: 40 },
    { id: 50 },
    { id: 60 },
];

function createOptions(overrides: Partial<Parameters<typeof useGridKeyboardSelection>[0]> = {}) {
    return {
        items: SAMPLE_ITEMS,
        columnCount: 3,
        selectionMode: false,
        onToggle: vi.fn(),
        onSelectRange: vi.fn(),
        onSelectAll: vi.fn(),
        onClear: vi.fn(),
        onOpenItem: vi.fn(),
        enabled: true,
        ...overrides,
    };
}

function dispatchKey(key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    window.dispatchEvent(event);
    return event;
}

describe('useGridKeyboardSelection', () => {
    it('moves focus across the grid with arrow keys and clamps bounds', () => {
        const options = createOptions();
        const { result } = renderHook(() => useGridKeyboardSelection(options));

        expect(result.current.focusedId).toBeNull();

        act(() => {
            dispatchKey('ArrowRight');
        });
        expect(result.current.focusedIndex).toBe(0);
        expect(result.current.focusedId).toBe(10);

        act(() => {
            dispatchKey('ArrowRight');
        });
        expect(result.current.focusedIndex).toBe(1);

        act(() => {
            dispatchKey('ArrowDown');
        });
        expect(result.current.focusedIndex).toBe(4);
        expect(result.current.focusedId).toBe(50);

        act(() => {
            dispatchKey('ArrowDown');
        });
        expect(result.current.focusedIndex).toBe(5);

        act(() => {
            dispatchKey('ArrowLeft');
        });
        expect(result.current.focusedIndex).toBe(4);

        act(() => {
            dispatchKey('ArrowUp');
        });
        expect(result.current.focusedIndex).toBe(1);
    });

    it('toggles focused item on Space and opens or toggles on Enter', () => {
        const options = createOptions({ selectionMode: false });
        const { result, rerender } = renderHook(
            (props) => useGridKeyboardSelection(props),
            { initialProps: options }
        );

        act(() => {
            dispatchKey('ArrowRight'); // focuses index 0 (id 10)
        });
        expect(result.current.focusedIndex).toBe(0);

        act(() => {
            dispatchKey(' ');
        });
        expect(options.onToggle).toHaveBeenCalledWith(10);

        act(() => {
            dispatchKey('Enter');
        });
        expect(options.onOpenItem).toHaveBeenCalledWith(0);

        rerender({ ...options, selectionMode: true });
        act(() => {
            dispatchKey('Enter');
        });
        expect(options.onToggle).toHaveBeenCalledTimes(2);
    });

    it('extends selection range on Shift + Arrow', () => {
        const options = createOptions({ selectionMode: false });
        const { result } = renderHook(() => useGridKeyboardSelection(options));

        act(() => {
            dispatchKey('ArrowRight'); // focus 0
        });
        act(() => {
            dispatchKey('ArrowRight', { shiftKey: true }); // move to 1 and range select
        });

        expect(result.current.focusedIndex).toBe(1);
        expect(options.onToggle).toHaveBeenCalledWith(10);
        expect(options.onSelectRange).toHaveBeenCalledWith([10, 20, 30, 40, 50, 60], 20);
    });

    it('selects all on Ctrl+A and clears selection on Escape', () => {
        const options = createOptions({ selectionMode: true });
        renderHook(() => useGridKeyboardSelection(options));

        act(() => {
            dispatchKey('a', { ctrlKey: true });
        });
        expect(options.onSelectAll).toHaveBeenCalledWith([10, 20, 30, 40, 50, 60]);

        act(() => {
            dispatchKey('Escape');
        });
        expect(options.onClear).toHaveBeenCalledTimes(1);
    });

    it('ignores shortcuts when typing in editable elements or disabled', () => {
        const options = createOptions();
        renderHook(() => useGridKeyboardSelection(options));

        const input = document.createElement('input');
        document.body.appendChild(input);
        act(() => {
            const event = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true });
            input.dispatchEvent(event);
        });
        input.remove();

        expect(options.onSelectAll).not.toHaveBeenCalled();

        const disabledOptions = createOptions({ enabled: false });
        renderHook(() => useGridKeyboardSelection(disabledOptions));
        act(() => {
            dispatchKey('a', { ctrlKey: true });
        });
        expect(disabledOptions.onSelectAll).not.toHaveBeenCalled();
    });

    it('handles Shift+Click, Ctrl+Click, selection-mode click, and normal click', () => {
        const options = createOptions({ selectionMode: false });
        const { result, rerender } = renderHook(
            (props) => useGridKeyboardSelection(props),
            { initialProps: options }
        );

        const makeEvent = (init: Partial<React.MouseEvent> = {}) =>
            ({
                shiftKey: false,
                ctrlKey: false,
                metaKey: false,
                preventDefault: vi.fn(),
                stopPropagation: vi.fn(),
                ...init,
            }) as unknown as React.MouseEvent;

        act(() => {
            result.current.handleItemClick(20, 1, makeEvent({ shiftKey: true }));
        });
        expect(options.onSelectRange).toHaveBeenCalledWith([10, 20, 30, 40, 50, 60], 20);

        act(() => {
            result.current.handleItemClick(30, 2, makeEvent({ ctrlKey: true }));
        });
        expect(options.onToggle).toHaveBeenCalledWith(30);

        act(() => {
            result.current.handleItemClick(40, 3, makeEvent());
        });
        expect(options.onOpenItem).toHaveBeenCalledWith(3);

        rerender({ ...options, selectionMode: true });
        act(() => {
            result.current.handleItemClick(50, 4, makeEvent());
        });
        expect(options.onToggle).toHaveBeenCalledWith(50);
    });
});
