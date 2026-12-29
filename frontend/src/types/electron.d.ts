/**
 * @file
 * TypeScript definitions for Electron inter-process communication API.
 * Declares the global Window interface for Electron bindings.
 */
export interface BackendStatusInfo {
    status: 'starting' | 'running' | 'stopped' | 'port-collision' | 'error';
    autoRestartCount: number;
    maxRestarts: number;
    port: number;
    errorDetails?: string;
}

export interface MonitorInfo {
    index: number;
    winNum?: number;
    id: number;
    label: string;
    bounds: { width: number; height: number; x: number; y: number; };
}

export type VaultKind = 'main' | 'local' | 'remote';
export type VaultStatus = 'online' | 'offline' | 'unauthorized' | 'folder-missing' | 'starting' | 'error';

export interface VaultEntry {
    id: string;
    label: string;
    url: string;
    apiKey?: string;
    isLocal: boolean;
    kind?: VaultKind;
    vaultDir?: string;
    status?: VaultStatus;
    statusDetail?: string;
    lastSeen?: string;
    vaultId?: string;
    vaultName?: string;
    version?: string;
}

export interface VaultRegistryData {
    activeVaultId: string;
    vaults: VaultEntry[];
}

export interface TestConnectionResult {
    success: boolean;
    status: 'online' | 'offline' | 'unauthorized';
    vaultId?: string;
    vaultName?: string;
    version?: string;
    error?: string;
}

export type PlatformOS = 'win32' | 'darwin' | 'linux';
export type WallpaperStyle = 'fill' | 'fit' | 'stretch' | 'center' | 'span' | 'tile';

export interface ElectronWindowAPI {
    minimize: () => Promise<void>;
    maximize: () => Promise<void>;
    close: () => Promise<void>;
    isMaximized: () => Promise<boolean>;
    getCloseBehavior: () => Promise<'minimize' | 'exit'>;
    setCloseBehavior: (behavior: 'minimize' | 'exit') => Promise<boolean>;
    getDevMode: () => Promise<boolean>;
    setDevMode: (enabled: boolean) => Promise<boolean>;
    getLoginSettings: () => Promise<boolean>;
    setLoginSettings: (openAtLogin: boolean) => Promise<boolean>;
    onWindowMaximizedChange: (callback: (isMaximized: boolean) => void) => () => void;
}

export interface ElectronProcessAPI {
    platform: PlatformOS;
    getBackendStatus: () => Promise<BackendStatusInfo>;
    restartBackend: () => Promise<boolean>;
    setBackendPort: (port: number) => Promise<boolean>;
    openBackendLogs: () => Promise<boolean>;
    openLogsDirectory: () => Promise<boolean>;
    onBackendStatusChange: (callback: (status: BackendStatusInfo) => void) => () => void;
}

export interface ElectronWallpaperAPI {
    getMonitors: (forceRefresh?: boolean) => Promise<MonitorInfo[]>;
    getSystemWallpapers: () => Promise<Array<{ comIndex: number; wallpaper: string }>>;
    setWallpaper: (imageId: number, monitorIndex: number, style: WallpaperStyle, vaultId?: string) => Promise<{ success: boolean; error?: string }>;
    onDisplaysChanged: (callback: () => void) => () => void;
}

export interface ElectronFileAPI {
    openDirectory: () => Promise<string | null>;
    openPath: (path: string) => Promise<{ success: boolean; error?: string }>;
    getPathForFile: (file: File) => string;
}

export interface ElectronVaultAPI {
    getVaultRegistry: () => Promise<VaultRegistryData>;
    getActiveVault: () => Promise<VaultEntry>;
    setActiveVault: (vaultId: string) => Promise<VaultEntry>;
    addVault: (payload: { label: string; url: string; apiKey?: string }) => Promise<VaultEntry>;
    updateVault: (id: string, updates: Partial<{ label: string; url: string; apiKey: string }>) => Promise<VaultEntry>;
    removeVault: (id: string) => Promise<VaultRegistryData>;
    testVaultConnection: (url: string, apiKey?: string) => Promise<TestConnectionResult>;
    pickVaultFolder: () => Promise<string | null>;
    createLocalVault: (payload: { label: string; dir: string }) => Promise<VaultEntry>;
    openLocalVault: (payload: { dir: string }) => Promise<VaultEntry>;
    retryLocalVault: (id: string) => Promise<VaultEntry>;
    onVaultRegistryUpdated: (callback: (data: VaultRegistryData) => void) => () => void;
}

export type DisplayFusionSource = 'custom' | 'registry' | 'default' | null;

export interface DisplayFusionStatus {
    supported: boolean;
    installed: boolean;
    running: boolean;
    exePath: string | null;
    source: DisplayFusionSource;
}

export interface ElectronDisplayFusionAPI {
    getDisplayFusionStatus: () => Promise<DisplayFusionStatus>;
    setDisplayFusionPath: (customPath: string) => Promise<DisplayFusionStatus>;
    openFile: (options?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }) => Promise<string | null>;
}

export type HotkeyAction =
    | 'nextWallpaper'
    | 'previousWallpaper'
    | 'togglePause'
    | 'favoriteCurrent'
    | 'blacklistCurrent';

export type HotkeyBindings = Record<HotkeyAction, string>;

export interface HotkeyRegistrationStatus {
    registered: boolean;
    error?: string;
}

export type HotkeyStatusMap = Record<HotkeyAction, HotkeyRegistrationStatus>;

export interface HotkeyConfig {
    enabled: boolean;
    bindings: HotkeyBindings;
}

export interface HotkeyState extends HotkeyConfig {
    status: HotkeyStatusMap;
}

export interface ElectronHotkeysAPI {
    getHotkeys: () => Promise<HotkeyState>;
    setHotkeys: (config: Partial<HotkeyConfig>) => Promise<HotkeyState>;
}

export interface ElectronAPI
    extends ElectronWindowAPI,
        ElectronProcessAPI,
        ElectronWallpaperAPI,
        ElectronFileAPI,
        ElectronVaultAPI,
        ElectronDisplayFusionAPI,
        ElectronHotkeysAPI {}

declare global {
    interface Window {
        electron: ElectronAPI;
    }
}
