/**
 * @file
 * Resolves the unified Main Vault rotation host connection config and registered vault pool.
 * Ensures /rotation queries, mutations, SSE streams, and proxied previews always target the
 * system rotation host regardless of which vault is selected in the header VaultSwitcher.
 */
import { useContext, useMemo } from 'react';
import type { AxiosRequestConfig } from 'axios';
import { AXIOS_INSTANCE } from '../../../api/axios-instance';
import { API_BASE_URL } from '../../../config';
import { VaultStateContext } from '../../../context/VaultContext';
import { getImageUrl, getThumbnailUrl } from '../../../utils/imageUrl';
import type { VaultEntry } from '../../../types/electron';

export interface RotationVaultOption {
    /** Canonical vault identifier ('main' for Main Vault unless vaultId is needed, or remote vault UUID) */
    vaultKey: string;
    /** Registry entry ID */
    entryId: string;
    /** Backend-reported vault_id UUID if known */
    vaultId?: string;
    label: string;
    isMain: boolean;
    isOnline: boolean;
    url: string;
    apiKey?: string;
    entry: VaultEntry;
}

export interface RotationHostInfo {
    mainVault: VaultEntry | null;
    hostBaseUrl: string;
    hostApiKey: string;
    hostRequestConfig: AxiosRequestConfig;
    isNonHostActive: boolean;
    activeContextLabel: string;
    availableVaults: RotationVaultOption[];
    getHostImageUrl: (
        image: { id: number; vault_id?: string | null; phash?: string | null; file_size?: number | null } | null | undefined
    ) => string;
    getHostThumbUrl: (
        image: { id: number; vault_id?: string | null; phash?: string | null; file_size?: number | null } | null | undefined,
        size?: 'sm' | 'md' | 'lg'
    ) => string;
}

export function useRotationHost(): RotationHostInfo {
    const vaultState = useContext(VaultStateContext);

    const mainVault = useMemo<VaultEntry | null>(() => {
        if (!vaultState || vaultState.vaults.length === 0) return null;
        return vaultState.vaults.find((v) => v.kind === 'main' || v.isLocal) || vaultState.vaults[0];
    }, [vaultState]);

    const hostBaseUrl = useMemo(() => {
        const raw =
            mainVault?.url ||
            localStorage.getItem('backend_url') ||
            AXIOS_INSTANCE.defaults.baseURL ||
            API_BASE_URL;
        return raw.replace(/\/+$/, '');
    }, [mainVault]);

    const hostApiKey = useMemo(() => {
        if (mainVault) {
            return mainVault.apiKey || '';
        }
        return localStorage.getItem('api_key') || '';
    }, [mainVault]);

    const hostRequestConfig = useMemo<AxiosRequestConfig>(() => {
        const headers: Record<string, string> = {};
        if (hostApiKey) {
            headers['Authorization'] = `Bearer ${hostApiKey}`;
        }
        return {
            baseURL: hostBaseUrl,
            skipAuthInterceptor: true,
            ...(hostApiKey ? { headers } : {})
        };
    }, [hostBaseUrl, hostApiKey]);

    const isNonHostActive = useMemo(() => {
        if (!vaultState) return false;
        if (vaultState.isAggregated) return true;
        if (mainVault && vaultState.activeVault.id !== mainVault.id) return true;
        return false;
    }, [vaultState, mainVault]);

    const activeContextLabel = useMemo(() => {
        if (!vaultState) return 'Local';
        if (vaultState.isAggregated) return 'All Vaults (Aggregated View)';
        return vaultState.activeVault.label;
    }, [vaultState]);

    const availableVaults = useMemo<RotationVaultOption[]>(() => {
        if (!vaultState) return [];
        return vaultState.vaults
            .filter((v) => Boolean(v.kind === 'main' || v.isLocal || v.vaultId))
            .map((v) => {
                const isMain = Boolean(v.kind === 'main' || v.isLocal);
                return {
                    vaultKey: isMain ? 'main' : (v.vaultId || v.id),
                    entryId: v.id,
                    vaultId: v.vaultId,
                    label: v.label || v.vaultName || (isMain ? 'Main Vault' : v.id),
                    isMain,
                    isOnline: Boolean(v.isLocal || v.status === 'online'),
                    url: v.url,
                    apiKey: v.apiKey,
                    entry: v
                };
            });
    }, [vaultState]);

    const getHostImageUrl = useMemo(() => {
        return (
            image: { id: number; vault_id?: string | null; phash?: string | null; file_size?: number | null } | null | undefined
        ): string => {
            if (!image) return 'https://placehold.co/600x350?text=No+Wallpaper+Active';
            const cacheBuster = image.phash || image.file_size || undefined;
            const isRemote = Boolean(
                image.vault_id &&
                image.vault_id !== 'main' &&
                image.vault_id !== 'local-vault' &&
                image.vault_id !== mainVault?.vaultId
            );
            if (!isRemote) {
                return getImageUrl(image.id, cacheBuster, hostBaseUrl, hostApiKey);
            }
            const params: string[] = [];
            if (cacheBuster) params.push(`cb=${encodeURIComponent(String(cacheBuster))}`);
            if (hostApiKey) params.push(`token=${encodeURIComponent(hostApiKey)}`);
            const qs = params.length > 0 ? `?${params.join('&')}` : '';
            return `${hostBaseUrl}/api/rotation-history/vault-image/${encodeURIComponent(image.vault_id!)}/${image.id}/file${qs}`;
        };
    }, [hostBaseUrl, hostApiKey, mainVault?.vaultId]);

    const getHostThumbUrl = useMemo(() => {
        return (
            image: { id: number; vault_id?: string | null; phash?: string | null; file_size?: number | null } | null | undefined,
            size: 'sm' | 'md' | 'lg' = 'md'
        ): string => {
            if (!image) return 'https://placehold.co/80x50?text=Hist';
            const cacheBuster = image.phash || image.file_size || undefined;
            const isRemote = Boolean(
                image.vault_id &&
                image.vault_id !== 'main' &&
                image.vault_id !== 'local-vault' &&
                image.vault_id !== mainVault?.vaultId
            );
            if (!isRemote) {
                return getThumbnailUrl(image.id, size, cacheBuster, hostBaseUrl, hostApiKey);
            }
            const params: string[] = [`size=${size}`];
            if (cacheBuster) params.push(`cb=${encodeURIComponent(String(cacheBuster))}`);
            if (hostApiKey) params.push(`token=${encodeURIComponent(hostApiKey)}`);
            return `${hostBaseUrl}/api/rotation-history/vault-image/${encodeURIComponent(image.vault_id!)}/${image.id}/thumb?${params.join('&')}`;
        };
    }, [hostBaseUrl, hostApiKey, mainVault?.vaultId]);

    return {
        mainVault,
        hostBaseUrl,
        hostApiKey,
        hostRequestConfig,
        isNonHostActive,
        activeContextLabel,
        availableVaults,
        getHostImageUrl,
        getHostThumbUrl
    };
}
