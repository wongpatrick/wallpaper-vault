/**
 * @file Active wallpaper and SSE hook for rotation management.
 * Always binds reads, SSE stream, and active-wallpaper mutations to the Main Vault rotation host,
 * routing cross-vault Favorite/Blacklist actions to the owning vault automatically.
 */
/* eslint-disable no-magic-numbers */
import { useState, useEffect, useMemo, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAppNotifications } from '../../../hooks/useAppNotifications';
import {
    useReadCurrentWallpaperApiRotationHistoryCurrentGet,
    useReadWallpaperHistoryApiRotationHistoryHistoryGet,
    useTriggerSkipApiRotationHistorySkipPost,
    useReadCurrentMonitorsWallpapersApiRotationHistoryCurrentMonitorsGet,
    useUpdateVaultWallpaperImageApiRotationHistoryVaultImageVaultIdImageIdPatch
} from '../../../api/generated/rotation-history/rotation-history';
import { getGetActiveRuleApiRotationRulesActiveGetQueryKey } from '../../../api/generated/rotation-rules/rotation-rules';
import { useUpdateImageApiImagesImageIdPatch } from '../../../api/generated/images/images';
import type { ImageDetail } from '../../../api/model';
import type { MonitorInfo } from './useMonitors';
import { useRotationHost } from './useRotationHost';

export function getWallpaperSelectionKey(img: { id: number; vault_id?: string | null }): string {
    return `${img.vault_id || 'main'}:${img.id}`;
}

export function useActiveWallpaper(monitors: MonitorInfo[], activeMonitorPreview: string) {
    const queryClient = useQueryClient();
    const { showNotification } = useAppNotifications();
    const { hostBaseUrl, hostApiKey, hostRequestConfig, mainVault } = useRotationHost();

    const { data: currentImage, isLoading: currentLoading, refetch: refetchCurrent } = 
        useReadCurrentWallpaperApiRotationHistoryCurrentGet(undefined, {
            query: { retry: false },
            request: hostRequestConfig
        });
        
    const { data: historyList, isLoading: historyLoading, refetch: refetchHistory } = 
        useReadWallpaperHistoryApiRotationHistoryHistoryGet(undefined, {
            request: hostRequestConfig
        });

    const { data: currentMonitors, refetch: refetchCurrentMonitors } = 
        useReadCurrentMonitorsWallpapersApiRotationHistoryCurrentMonitorsGet(undefined, {
            request: hostRequestConfig
        });

    const skipMutation = useTriggerSkipApiRotationHistorySkipPost({
        request: hostRequestConfig
    });
    const updateImageMutation = useUpdateImageApiImagesImageIdPatch({
        request: hostRequestConfig
    });
    const updateVaultImageMutation = useUpdateVaultWallpaperImageApiRotationHistoryVaultImageVaultIdImageIdPatch({
        request: hostRequestConfig
    });

    const [selectedImageKey, setSelectedImageKey] = useState<string | null>(null);
    const [activeWallpapers, setActiveWallpapers] = useState<Record<string, ImageDetail>>({});
    const [systemWallpapers, setSystemWallpapers] = useState<Array<{ comIndex: number; wallpaper: string }>>([]);

    const resolveImageFromPath = useCallback((pathStr: string) => {
        if (!pathStr) return null;
        
        const idMatch = pathStr.match(/-id-(\d+)\.jpg$/i);
        if (idMatch) {
            return parseInt(idMatch[1], 10);
        }
        
        const filename = pathStr.split(/[/\\]/).pop();
        if (!filename) return null;
        
        if (currentImage && !currentImage.vault_id) {
            if (currentImage.filename === filename || currentImage.local_path?.replace(/\\/g, '/').endsWith(filename)) {
                return currentImage.id;
            }
        }
        
        if (historyList) {
            const found = historyList.find(
                img => !img.vault_id && (img.filename === filename || img.local_path?.replace(/\\/g, '/').endsWith(filename))
            );
            if (found) return found.id;
        }
        
        const nameWithoutExt = filename.substring(0, filename.lastIndexOf('.'));
        if (/^\d+$/.test(nameWithoutExt)) {
            const parsedId = parseInt(nameWithoutExt, 10);
            if (currentImage && !currentImage.vault_id && currentImage.id === parsedId) return currentImage.id;
            if (historyList?.some(img => !img.vault_id && img.id === parsedId)) return parsedId;
        }
        
        return null;
    }, [currentImage, historyList]);

    const fetchSystemWallpapers = useCallback(async () => {
        if (window.electron?.getSystemWallpapers) {
            try {
                const paths = await window.electron.getSystemWallpapers();
                setSystemWallpapers(paths);
            } catch (err) {
                console.error('[Rotation Management] Failed to fetch system wallpapers:', err);
            }
        }
    }, []);

    useEffect(() => {
        let isMounted = true;
        if (window.electron?.getSystemWallpapers) {
            window.electron.getSystemWallpapers().then((paths) => {
                if (isMounted) setSystemWallpapers(paths);
            }).catch(() => {});
        }
        const interval = setInterval(() => {
            fetchSystemWallpapers();
        }, 5000);
        return () => {
            isMounted = false;
            clearInterval(interval);
        };
    }, [fetchSystemWallpapers]);

    useEffect(() => {
        const url = new URL(`${hostBaseUrl}/api/rotation-history/events`);
        if (hostApiKey) {
            url.searchParams.append('api_key', hostApiKey);
        }
        const eventSource = new EventSource(url.toString());
        
        eventSource.onerror = () => {
            console.error('SSE connection failed in rotation.tsx. Closing EventSource to prevent retry loops.');
            eventSource.close();
        };
        
        eventSource.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);
                if (data.event === 'rotation') {
                    refetchCurrent();
                    refetchHistory();
                    refetchCurrentMonitors();
                    void queryClient.invalidateQueries({ queryKey: getGetActiveRuleApiRotationRulesActiveGetQueryKey() });
                    const target = data.target_monitor || 'all';
                    if (data.image) {
                        setActiveWallpapers(prev => ({
                            ...prev,
                            [target]: data.image
                        }));
                    }
                    fetchSystemWallpapers();
                } else if (data.event === 'ping') {
                    void queryClient.invalidateQueries({ queryKey: getGetActiveRuleApiRotationRulesActiveGetQueryKey() });
                }
            } catch {
                // ignore parsing errors
            }
        };

        return () => {
            eventSource.close();
        };
    }, [hostBaseUrl, hostApiKey, refetchCurrent, refetchHistory, refetchCurrentMonitors, fetchSystemWallpapers, queryClient]);

    const activeWallpaper = useMemo(() => {
        if (activeMonitorPreview === 'all') {
            const primaryMonitor = monitors.find(m => m.bounds.x === 0 && m.bounds.y === 0) || monitors.find(m => m.winNum === 1);
            const primaryIdx = primaryMonitor ? String(primaryMonitor.index) : '0';

            const primaryActive = activeWallpapers[primaryIdx];
            if (primaryActive) return primaryActive;

            if (currentMonitors && currentMonitors[primaryIdx]) {
                return currentMonitors[primaryIdx] as unknown as ImageDetail;
            }

            const primaryIdxNum = parseInt(primaryIdx, 10);
            const sysWp = systemWallpapers.find(w => w.comIndex === primaryIdxNum);
            if (sysWp && sysWp.wallpaper) {
                const resolvedId = resolveImageFromPath(sysWp.wallpaper);
                if (resolvedId) {
                    if (currentImage && !currentImage.vault_id && currentImage.id === resolvedId) return currentImage as unknown as ImageDetail;
                    const found = historyList?.find(img => !img.vault_id && img.id === resolvedId);
                    if (found) return found;
                }
            }

            if (currentMonitors && currentMonitors['global']) return currentMonitors['global'] as unknown as ImageDetail;
            return currentImage as unknown as ImageDetail | undefined;
        }

        const active = activeWallpapers[activeMonitorPreview];
        if (active) return active;

        if (currentMonitors && currentMonitors[activeMonitorPreview]) {
            return currentMonitors[activeMonitorPreview] as unknown as ImageDetail;
        }

        const monitorIdxNum = parseInt(activeMonitorPreview, 10);
        const sysWallpaper = systemWallpapers.find(w => w.comIndex === monitorIdxNum);
        if (sysWallpaper && sysWallpaper.wallpaper) {
            const resolvedId = resolveImageFromPath(sysWallpaper.wallpaper);
            if (resolvedId) {
                if (currentImage && !currentImage.vault_id && currentImage.id === resolvedId) return currentImage as unknown as ImageDetail;
                const found = historyList?.find(img => !img.vault_id && img.id === resolvedId);
                if (found) return found;
            }
        }

        if (currentMonitors && currentMonitors['global']) {
            return currentMonitors['global'] as unknown as ImageDetail;
        }

        return currentImage as unknown as ImageDetail | undefined;
    }, [activeMonitorPreview, activeWallpapers, currentImage, historyList, currentMonitors, systemWallpapers, resolveImageFromPath, monitors]);

    const focusedImage = useMemo(() => {
        if (selectedImageKey === null) return activeWallpaper;
        if (activeWallpaper && getWallpaperSelectionKey(activeWallpaper) === selectedImageKey) {
            return activeWallpaper;
        }
        return historyList?.find(img => getWallpaperSelectionKey(img) === selectedImageKey) || activeWallpaper;
    }, [selectedImageKey, activeWallpaper, historyList]);

    const handleSkip = async () => {
        try {
            await skipMutation.mutateAsync({
                params: { target_monitor: activeMonitorPreview }
            });
            showNotification({ title: 'Success', message: 'Skip command sent successfully', color: 'green' });
        } catch {
            showNotification({ title: 'Error', message: 'Failed to send skip command', color: 'red' });
        }
    };

    const isCrossVaultImage = useCallback((img: { vault_id?: string | null }) => {
        return Boolean(
            img.vault_id &&
            img.vault_id !== 'main' &&
            img.vault_id !== 'local-vault' &&
            img.vault_id !== mainVault?.vaultId
        );
    }, [mainVault?.vaultId]);

    const handleToggleFavorite = async () => {
        if (!focusedImage) return;
        try {
            const nextFav = !focusedImage.is_favorite;
            if (isCrossVaultImage(focusedImage)) {
                await updateVaultImageMutation.mutateAsync({
                    vaultId: focusedImage.vault_id!,
                    imageId: focusedImage.id,
                    data: { is_favorite: nextFav }
                });
            } else {
                await updateImageMutation.mutateAsync({
                    imageId: focusedImage.id,
                    data: { is_favorite: nextFav }
                });
            }
            showNotification({ 
                title: 'Success', 
                message: nextFav ? 'Marked as Favorite' : 'Removed from Favorites', 
                color: 'green' 
            });
            refetchCurrent();
            refetchHistory();
            refetchCurrentMonitors();
        } catch {
            showNotification({ title: 'Error', message: 'Failed to update image details', color: 'red' });
        }
    };

    const handleBlacklist = async () => {
        if (!focusedImage) return;
        try {
            if (isCrossVaultImage(focusedImage)) {
                await updateVaultImageMutation.mutateAsync({
                    vaultId: focusedImage.vault_id!,
                    imageId: focusedImage.id,
                    data: { is_blacklisted: true }
                });
            } else {
                await updateImageMutation.mutateAsync({
                    imageId: focusedImage.id,
                    data: { is_blacklisted: true }
                });
            }
            showNotification({ 
                title: 'Success', 
                message: 'Wallpaper blacklisted (excluded from future rotations)', 
                color: 'orange' 
            });
            setSelectedImageKey(null);
            refetchCurrent();
            refetchHistory();
            refetchCurrentMonitors();
        } catch {
            showNotification({ title: 'Error', message: 'Failed to blacklist image', color: 'red' });
        }
    };

    return {
        currentImage: currentImage as unknown as ImageDetail | undefined,
        currentLoading,
        historyList,
        historyLoading,
        currentMonitors: currentMonitors as unknown as Record<string, ImageDetail> | undefined,
        activeWallpapers,
        systemWallpapers,
        selectedImageKey,
        setSelectedImageKey,
        activeWallpaper,
        focusedImage,
        handleSkip,
        handleToggleFavorite,
        handleBlacklist,
        refetchCurrent,
        refetchHistory,
        refetchCurrentMonitors,
        resolveImageFromPath
    };
}
