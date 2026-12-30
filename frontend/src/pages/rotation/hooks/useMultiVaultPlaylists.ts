/**
 * @file
 * Fetches playlists from the Main Vault rotation host and all online secondary/remote vaults
 * so users can select playlists (including Smart Playlists) from any connected vault.
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useReadPlaylistsApiPlaylistsGet } from '../../../api/generated/playlists/playlists';
import type { Playlist } from '../../../api/model';
import { fetchFromVault } from '../../../hooks/multiVault/fetchFromVault';
import type { PlaylistOption } from '../../../types/rotation';
import { useRotationHost } from './useRotationHost';

export function useMultiVaultPlaylists() {
    const { hostRequestConfig, availableVaults, mainVault } = useRotationHost();

    const mainPlaylistsQuery = useReadPlaylistsApiPlaylistsGet(undefined, {
        request: hostRequestConfig
    });

    const secondaryOnlineVaults = useMemo(
        () => availableVaults.filter((v) => !v.isMain && v.isOnline && Boolean(v.vaultId)),
        [availableVaults]
    );

    const secondaryQueryKey = useMemo(
        () => [
            'rotation-multi-vault-playlists',
            secondaryOnlineVaults.map((v) => `${v.vaultKey}:${v.url}`)
        ],
        [secondaryOnlineVaults]
    );

    const secondaryPlaylistsQuery = useQuery({
        queryKey: secondaryQueryKey,
        enabled: secondaryOnlineVaults.length > 0,
        queryFn: async ({ signal }) => {
            const results = await Promise.allSettled(
                secondaryOnlineVaults.map(async (v) => {
                    const list = await fetchFromVault<Playlist[]>(v.entry, '/api/playlists', undefined, signal);
                    return { vault: v, playlists: Array.isArray(list) ? list : [] };
                })
            );

            const options: PlaylistOption[] = [];
            for (const res of results) {
                if (res.status === 'fulfilled') {
                    const { vault, playlists } = res.value;
                    for (const p of playlists) {
                        options.push({
                            id: p.id,
                            name: p.name,
                            vaultId: vault.vaultKey,
                            vaultLabel: vault.label,
                            isSmart: p.is_smart,
                            isCrossVault: p.is_cross_vault
                        });
                    }
                }
            }
            return options;
        }
    });

    const playlists = useMemo<PlaylistOption[]>(() => {
        const mainLabel = mainVault?.label || 'Main Vault';
        const mainOptions: PlaylistOption[] = (mainPlaylistsQuery.data ?? []).map((p) => ({
            id: p.id,
            name: p.name,
            vaultId: null,
            vaultLabel: mainLabel,
            isSmart: p.is_smart,
            isCrossVault: p.is_cross_vault
        }));

        const remoteOptions = secondaryPlaylistsQuery.data ?? [];
        return [...mainOptions, ...remoteOptions];
    }, [mainPlaylistsQuery.data, secondaryPlaylistsQuery.data, mainVault?.label]);

    return {
        playlists,
        isLoading: mainPlaylistsQuery.isLoading || secondaryPlaylistsQuery.isLoading,
        error: (mainPlaylistsQuery.error || secondaryPlaylistsQuery.error) as Error | null
    };
}
