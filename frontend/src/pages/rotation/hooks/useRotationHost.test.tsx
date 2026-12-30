/**
 * @file
 * Tests for useRotationHost hook and rotation.ts multi-vault helpers.
 */
/* eslint-disable no-magic-numbers */
import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { VaultStateContext, type VaultStateContextType } from '../../../context/VaultContext';
import {
    decodePlaylistSelectValue,
    encodePlaylistSelectValue,
    parseVaultIdsSetting,
    serializeVaultIdsSetting
} from '../../../types/rotation';
import { useRotationHost } from './useRotationHost';

describe('multi-vault rotation helpers and useRotationHost', () => {
    it('parses and serializes vault pool specifications cleanly', () => {
        expect(parseVaultIdsSetting(undefined)).toEqual({ mode: 'main', selectedVaultKeys: ['main'] });
        expect(parseVaultIdsSetting('all')).toEqual({ mode: 'all', selectedVaultKeys: [] });
        expect(parseVaultIdsSetting('["main","v-2"]')).toEqual({
            mode: 'custom',
            selectedVaultKeys: ['main', 'v-2']
        });

        expect(serializeVaultIdsSetting('all', ['main'])).toBe('all');
        expect(serializeVaultIdsSetting('main', ['v-2'])).toBe('main');
        expect(serializeVaultIdsSetting('custom', ['main'])).toBe('main');
        expect(serializeVaultIdsSetting('custom', ['main', 'v-2'])).toBe('["main","v-2"]');
    });

    it('encodes and decodes cross-vault playlist values while preserving local ID compatibility', () => {
        expect(encodePlaylistSelectValue(42, null)).toBe('42');
        expect(encodePlaylistSelectValue(42, 'main')).toBe('42');
        expect(encodePlaylistSelectValue(12, 'v-nas-1')).toBe('v-nas-1:12');

        expect(decodePlaylistSelectValue('42')).toEqual({ playlistId: '42', playlistVaultId: '' });
        expect(decodePlaylistSelectValue('v-nas-1:12')).toEqual({
            playlistId: '12',
            playlistVaultId: 'v-nas-1'
        });
    });

    it('always pins hostBaseUrl and hostRequestConfig to Main Vault even when browsing a secondary vault or Aggregated View', () => {
        const mainEntry = {
            id: 'local-vault',
            label: 'Main Vault',
            url: 'http://127.0.0.1:8000',
            apiKey: 'main-secret',
            isLocal: true,
            kind: 'main' as const,
            vaultId: 'uuid-main',
            status: 'online' as const
        };
        const secondaryEntry = {
            id: 'ext-1',
            label: 'External SSD',
            url: 'http://127.0.0.1:19400',
            apiKey: '',
            isLocal: false,
            kind: 'local' as const,
            vaultId: 'uuid-ext',
            status: 'online' as const
        };

        const mockState: VaultStateContextType = {
            vaults: [mainEntry, secondaryEntry],
            onlineVaults: [mainEntry, secondaryEntry],
            activeVault: secondaryEntry,
            isAggregated: false,
            isLoading: false,
            supportsLocalVaults: true
        };

        const wrapper = ({ children }: { children: React.ReactNode }) => (
            <VaultStateContext.Provider value={mockState}>{children}</VaultStateContext.Provider>
        );

        const { result } = renderHook(() => useRotationHost(), { wrapper });

        expect(result.current.hostBaseUrl).toBe('http://127.0.0.1:8000');
        expect(result.current.hostRequestConfig).toEqual({
            baseURL: 'http://127.0.0.1:8000',
            skipAuthInterceptor: true,
            headers: { Authorization: 'Bearer main-secret' }
        });
        expect(result.current.isNonHostActive).toBe(true);
        expect(result.current.activeContextLabel).toBe('External SSD');
        expect(result.current.availableVaults).toHaveLength(2);

        // Local image URL points directly to Main Vault /api/images/file/{id}
        const localUrl = result.current.getHostImageUrl({ id: 10, vault_id: null });
        expect(localUrl).toContain('http://127.0.0.1:8000/api/images/file/10');

        // Cross-vault image URL routes through Main Vault /api/rotation-history/vault-image/{vault_id}/{id}/file
        const crossUrl = result.current.getHostImageUrl({ id: 77, vault_id: 'uuid-ext' });
        expect(crossUrl).toContain('http://127.0.0.1:8000/api/rotation-history/vault-image/uuid-ext/77/file');
    });
});
