/**
 * @file useGridKeyboardSelection hook
 * Module: Grid Keyboard Selection Hook
 * Description: Provides keyboard navigation, range selection, and modifier-click handling for image grids.
 */
import { useState, useCallback, useEffect, useMemo } from 'react';
import type React from 'react';

export interface GridKeyboardSelectionItem {
    id: number;
}

export interface UseGridKeyboardSelectionOptions {
    items: GridKeyboardSelectionItem[];
    columnCount: number;
    selectionMode: boolean;
    onToggle: (id: number) => void;
    onSelectRange: (allIds: number[], targetId: number) => void;
    onSelectAll: (allIds: number[]) => void;
    onClear: () => void;
    onOpenItem: (index: number) => void;
    enabled?: boolean;
}

const EDITABLE_TAG_NAMES = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) {
        return false;
    }
    if (EDITABLE_TAG_NAMES.has(target.tagName)) {
        return true;
    }
    return target.isContentEditable || target.closest('[contenteditable="true"]') !== null;
}

export function useGridKeyboardSelection({
    items,
    columnCount,
    selectionMode,
    onToggle,
    onSelectRange,
    onSelectAll,
    onClear,
    onOpenItem,
    enabled = true,
}: UseGridKeyboardSelectionOptions) {
    const [focusedIndex, setFocusedIndex] = useState<number | null>(null);

    const allIds = useMemo(() => items.map((item) => item.id), [items]);

    // Clamp or reset focus if the loaded item list shrinks.
    const effectiveFocusedIndex = useMemo(() => {
        if (focusedIndex === null || items.length === 0) {
            return null;
        }
        return focusedIndex >= items.length ? items.length - 1 : focusedIndex;
    }, [focusedIndex, items.length]);

    const focusedId = effectiveFocusedIndex !== null ? items[effectiveFocusedIndex]?.id ?? null : null;

    const handleItemClick = useCallback(
        (id: number, originalIndex: number, e: React.MouseEvent | React.TouchEvent) => {
            setFocusedIndex(originalIndex);
            const hasShift = 'shiftKey' in e && e.shiftKey;
            const hasMod = 'ctrlKey' in e && (e.ctrlKey || e.metaKey);

            if (hasShift) {
                e.preventDefault();
                e.stopPropagation();
                onSelectRange(allIds, id);
                return;
            }
            if (hasMod) {
                e.preventDefault();
                e.stopPropagation();
                onToggle(id);
                return;
            }
            if (selectionMode) {
                e.stopPropagation();
                onToggle(id);
                return;
            }
            onOpenItem(originalIndex);
        },
        [allIds, onOpenItem, onSelectRange, onToggle, selectionMode]
    );

    useEffect(() => {
        if (!enabled || items.length === 0) {
            return;
        }

        const handleKeyDown = (e: KeyboardEvent) => {
            if (isEditableTarget(e.target)) {
                return;
            }

            const isMod = e.ctrlKey || e.metaKey;

            // Ctrl/Cmd + A: select all loaded images
            if (isMod && (e.key === 'a' || e.key === 'A')) {
                e.preventDefault();
                onSelectAll(allIds);
                return;
            }

            // Escape: clear selection if active, otherwise clear focus ring
            if (e.key === 'Escape') {
                if (selectionMode) {
                    e.preventDefault();
                    onClear();
                } else if (effectiveFocusedIndex !== null) {
                    setFocusedIndex(null);
                }
                return;
            }

            // Arrow navigation (with optional Shift range extension)
            const safeCols = Math.max(1, columnCount);
            let delta: number | null = null;
            if (e.key === 'ArrowRight') delta = 1;
            else if (e.key === 'ArrowLeft') delta = -1;
            else if (e.key === 'ArrowDown') delta = safeCols;
            else if (e.key === 'ArrowUp') delta = -safeCols;

            if (delta !== null && !isMod && !e.altKey) {
                e.preventDefault();
                const current = effectiveFocusedIndex;
                const next =
                    current === null
                        ? 0
                        : Math.max(0, Math.min(items.length - 1, current + delta));
                setFocusedIndex(next);

                if (e.shiftKey) {
                    // Seed anchor with the current item if we just started a range from focus
                    if (current !== null && current !== next && !selectionMode) {
                        onToggle(items[current].id);
                    }
                    onSelectRange(allIds, items[next].id);
                }
                return;
            }

            // Space: toggle selection on focused image
            if (e.key === ' ' && effectiveFocusedIndex !== null && !isMod && !e.altKey) {
                e.preventDefault();
                onToggle(items[effectiveFocusedIndex].id);
                return;
            }

            // Enter: toggle in selection mode, or open lightbox otherwise
            if (e.key === 'Enter' && effectiveFocusedIndex !== null && !isMod && !e.altKey) {
                e.preventDefault();
                if (selectionMode) {
                    onToggle(items[effectiveFocusedIndex].id);
                } else {
                    onOpenItem(effectiveFocusedIndex);
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [
        allIds,
        columnCount,
        effectiveFocusedIndex,
        enabled,
        items,
        onClear,
        onOpenItem,
        onSelectAll,
        onSelectRange,
        onToggle,
        selectionMode,
    ]);

    return {
        focusedIndex: effectiveFocusedIndex,
        focusedId,
        setFocusedIndex,
        handleItemClick,
    };
}
