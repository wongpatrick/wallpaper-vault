/**
 * @file
 * Module: Rotation Rule Types and Constants
 * Description: Type definitions and constants for wallpaper rotation rules and scheduling.
 */
import type { RotationRule } from '../api/model/rotationRule';
export type { RotationRule };

export type RuleSource = 'entire_library' | 'playlist';
export type WallpaperStyle = 'fill' | 'fit' | 'stretch' | 'center' | 'span';

export const DAYS = [
    { label: 'Monday', value: '1' },
    { label: 'Tuesday', value: '2' },
    { label: 'Wednesday', value: '3' },
    { label: 'Thursday', value: '4' },
    { label: 'Friday', value: '5' },
    { label: 'Saturday', value: '6' },
    { label: 'Sunday', value: '7' }
];

export const MONTHS = [
    { label: 'Jan', value: '01' }, { label: 'Feb', value: '02' },
    { label: 'Mar', value: '03' }, { label: 'Apr', value: '04' },
    { label: 'May', value: '05' }, { label: 'Jun', value: '06' },
    { label: 'Jul', value: '07' }, { label: 'Aug', value: '08' },
    { label: 'Sep', value: '09' }, { label: 'Oct', value: '10' },
    { label: 'Nov', value: '11' }, { label: 'Dec', value: '12' }
];

export function formatDays(daysCsv?: string | null): string {
    if (!daysCsv) return 'Every Day';
    const indices = daysCsv.split(',');
    const labels = indices.map(idx => DAYS.find(d => d.value === idx)?.label.slice(0, 3));
    return labels.join(', ');
}

export interface PlaylistOption {
    id: number;
    name: string;
    vaultId?: string | null;
    vaultLabel?: string;
    isSmart?: boolean;
    isCrossVault?: boolean;
}

export type VaultPoolMode = 'main' | 'all' | 'custom';

export function parseVaultIdsSetting(raw?: string | null): { mode: VaultPoolMode; selectedVaultKeys: string[] } {
    const cleaned = (raw ?? '').trim();
    if (!cleaned || cleaned.toLowerCase() === 'main') {
        return { mode: 'main', selectedVaultKeys: ['main'] };
    }
    if (cleaned.toLowerCase() === 'all') {
        return { mode: 'all', selectedVaultKeys: [] };
    }
    if (cleaned.startsWith('[')) {
        try {
            const parsed = JSON.parse(cleaned);
            if (Array.isArray(parsed)) {
                const keys = parsed.map((v) => String(v).trim()).filter(Boolean);
                return keys.length > 0
                    ? { mode: 'custom', selectedVaultKeys: keys }
                    : { mode: 'main', selectedVaultKeys: ['main'] };
            }
        } catch {
            // fall through to CSV parse
        }
    }
    const keys = cleaned.split(',').map((v) => v.trim()).filter(Boolean);
    return keys.length > 0
        ? { mode: 'custom', selectedVaultKeys: keys }
        : { mode: 'main', selectedVaultKeys: ['main'] };
}

export function serializeVaultIdsSetting(mode: VaultPoolMode, selectedVaultKeys: string[]): string {
    if (mode === 'all') return 'all';
    if (mode === 'main') return 'main';
    const clean = Array.from(new Set(selectedVaultKeys.map((k) => k.trim()).filter(Boolean)));
    if (clean.length === 0) return 'main';
    if (clean.length === 1 && clean[0] === 'main') return 'main';
    return JSON.stringify(clean);
}

export function encodePlaylistSelectValue(playlistId?: string | number | null, playlistVaultId?: string | null): string {
    if (playlistId === null || playlistId === undefined || playlistId === '') return '';
    const vId = (playlistVaultId ?? '').trim();
    if (!vId || vId === 'main' || vId === 'local-vault') {
        return String(playlistId);
    }
    return `${vId}:${playlistId}`;
}

export function decodePlaylistSelectValue(encoded?: string | null): { playlistId: string; playlistVaultId: string } {
    const clean = (encoded ?? '').trim();
    if (!clean) return { playlistId: '', playlistVaultId: '' };
    const sepIdx = clean.lastIndexOf(':');
    if (sepIdx === -1) {
        return { playlistId: clean, playlistVaultId: '' };
    }
    const vaultPart = clean.slice(0, sepIdx);
    const idPart = clean.slice(sepIdx + 1);
    if (vaultPart === 'main' || vaultPart === 'local-vault') {
        return { playlistId: idPart, playlistVaultId: '' };
    }
    return { playlistId: idPart, playlistVaultId: vaultPart };
}

export type RuleFormData = {
    name: string;
    enabled: number;
    source: RuleSource;
    vault_ids?: string | null;
    playlist_id?: number | null;
    playlist_vault_id?: string | null;
    style?: WallpaperStyle | null;
    start_date?: string | null;
    end_date?: string | null;
    days_of_week?: string | null;
    start_time?: string | null;
    end_time?: string | null;
};
