/**
 * @file useSelection hook
 */
import { useState, useCallback } from 'react';

interface SelectionState<T> {
    selectionMode: boolean;
    selectedIds: Set<T>;
    anchorId: T | null;
}

export interface SelectRangeOptions {
    /**
     * When true (default), adds the computed range to the existing selection.
     * When false, replaces the existing selection with only the computed range.
     */
    additive?: boolean;
}

export function useSelection<T = number>() {
    const [state, setState] = useState<SelectionState<T>>({
        selectionMode: false,
        selectedIds: new Set(),
        anchorId: null,
    });

    const enterSelectionMode = useCallback(() => {
        setState(prev => (prev.selectionMode ? prev : { ...prev, selectionMode: true }));
    }, []);

    const exitSelectionMode = useCallback(() => {
        setState({
            selectionMode: false,
            selectedIds: new Set(),
            anchorId: null,
        });
    }, []);

    const toggle = useCallback((id: T) => {
        setState(prev => {
            const next = new Set(prev.selectedIds);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return {
                selectionMode: next.size > 0,
                selectedIds: next,
                anchorId: next.size > 0 ? id : null,
            };
        });
    }, []);

    const selectRange = useCallback((allIds: T[], targetId: T, options?: SelectRangeOptions) => {
        const additive = options?.additive ?? true;
        setState(prev => {
            const targetIdx = allIds.indexOf(targetId);
            if (targetIdx === -1) {
                return prev;
            }
            const anchor = prev.anchorId;
            const anchorIdx = anchor !== null ? allIds.indexOf(anchor) : -1;
            const startIdx = anchorIdx === -1 ? targetIdx : Math.min(anchorIdx, targetIdx);
            const endIdx = anchorIdx === -1 ? targetIdx : Math.max(anchorIdx, targetIdx);

            const next = additive ? new Set(prev.selectedIds) : new Set<T>();
            for (let i = startIdx; i <= endIdx; i++) {
                next.add(allIds[i]);
            }

            return {
                selectionMode: next.size > 0,
                selectedIds: next,
                anchorId: anchorIdx === -1 ? targetId : anchor,
            };
        });
    }, []);

    const selectAll = useCallback((allIds: T[]) => {
        setState(prev => {
            const next = new Set(prev.selectedIds);
            allIds.forEach(id => next.add(id));
            return {
                selectionMode: next.size > 0 ? true : prev.selectionMode,
                selectedIds: next,
                anchorId: prev.anchorId ?? (allIds.length > 0 ? allIds[0] : null),
            };
        });
    }, []);

    const clear = useCallback(() => {
        setState({
            selectionMode: false,
            selectedIds: new Set(),
            anchorId: null,
        });
    }, []);

    const startSelectionWith = useCallback((id: T) => {
        setState({
            selectionMode: true,
            selectedIds: new Set([id]),
            anchorId: id,
        });
    }, []);

    return {
        selectionMode: state.selectionMode,
        enterSelectionMode,
        exitSelectionMode,
        selectedIds: state.selectedIds,
        anchorId: state.anchorId,
        toggle,
        selectRange,
        selectAll,
        clear,
        startSelectionWith
    };
}
