/**
 * @file
 * Electron preload script.
 * Exposes securely selected IPC mechanisms and desktop-native 
 * functionalities to the frontend renderer process.
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron';

let mockImportPath: string | null = null;

contextBridge.exposeInMainWorld('electron', {
    onWindowMaximizedChange: (callback: (isMaximized: boolean) => void) => {
        const subscription = (_event: unknown, isMaximized: boolean) => callback(isMaximized);
        ipcRenderer.on('window-maximized-change', subscription);
        return () => {
            ipcRenderer.removeListener('window-maximized-change', subscription);
        };
    },
    onBackendStatusChange: (callback: (status: unknown) => void) => {
        const subscription = (_event: unknown, status: unknown) => callback(status);
        ipcRenderer.on('backend-status-change', subscription);
        return () => {
            ipcRenderer.removeListener('backend-status-change', subscription);
        };
    },
    onVaultRegistryUpdated: (callback: (data: unknown) => void) => {
        const subscription = (_event: unknown, data: unknown) => callback(data);
        ipcRenderer.on('vault-registry-updated', subscription);
        return () => {
            ipcRenderer.removeListener('vault-registry-updated', subscription);
        };
    },
    onDisplaysChanged: (callback: () => void) => {
        const subscription = () => callback();
        ipcRenderer.on('displays-changed', subscription);
        return () => {
            ipcRenderer.removeListener('displays-changed', subscription);
        };
    },
    openDirectory: () => ipcRenderer.invoke('open-directory'),
    openFile: (options?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }) => ipcRenderer.invoke('open-file', options),
    getDisplayFusionStatus: () => ipcRenderer.invoke('get-displayfusion-status'),
    setDisplayFusionPath: (customPath: string) => ipcRenderer.invoke('set-displayfusion-path', customPath),
    openPath: (path: string) => ipcRenderer.invoke('open-path', path),
    getLoginSettings: () => ipcRenderer.invoke('get-login-item-settings'),
    setLoginSettings: (openAtLogin: boolean) => ipcRenderer.invoke('set-login-item-settings', openAtLogin),
    setMockImportPath: (path: string) => { mockImportPath = path; },
    getPathForFile: (file: File) => mockImportPath || (file as File & { path?: string }).path || webUtils.getPathForFile(file),
    minimize: () => ipcRenderer.invoke('window-minimize'),
    maximize: () => ipcRenderer.invoke('window-maximize'),
    close: () => ipcRenderer.invoke('window-close'),
    isMaximized: () => ipcRenderer.invoke('is-maximized'),
    getCloseBehavior: () => ipcRenderer.invoke('get-close-behavior'),
    setCloseBehavior: (behavior: 'minimize' | 'exit') => ipcRenderer.invoke('set-close-behavior', behavior),
    getDevMode: () => ipcRenderer.invoke('get-dev-mode'),
    setDevMode: (enabled: boolean) => ipcRenderer.invoke('set-dev-mode', enabled),
    getHotkeys: () => ipcRenderer.invoke('get-hotkeys'),
    setHotkeys: (config: unknown) => ipcRenderer.invoke('set-hotkeys', config),
    getBackendStatus: () => ipcRenderer.invoke('get-backend-status'),
    restartBackend: () => ipcRenderer.invoke('restart-backend'),
    setBackendPort: (port: number) => ipcRenderer.invoke('set-backend-port', port),
    openBackendLogs: () => ipcRenderer.invoke('open-backend-logs'),
    openLogsDirectory: () => ipcRenderer.invoke('open-logs-directory'),
    getMonitors: (forceRefresh?: boolean) => ipcRenderer.invoke('get-monitors', forceRefresh),
    getSystemWallpapers: () => ipcRenderer.invoke('get-system-wallpapers'),
    setWallpaper: (imageId: number, monitorIndex: number, style: string, vaultId?: string) => ipcRenderer.invoke('set-wallpaper', { imageId, monitorIndex, style, vaultId }),
    getVaultRegistry: () => ipcRenderer.invoke('get-vault-registry'),
    getActiveVault: () => ipcRenderer.invoke('get-active-vault'),
    setActiveVault: (vaultId: string) => ipcRenderer.invoke('set-active-vault', vaultId),
    addVault: (payload: { label: string; url: string; apiKey?: string }) => ipcRenderer.invoke('add-vault', payload),
    updateVault: (id: string, updates: Record<string, unknown>) => ipcRenderer.invoke('update-vault', id, updates),
    removeVault: (id: string) => ipcRenderer.invoke('remove-vault', id),
    testVaultConnection: (url: string, apiKey?: string) => ipcRenderer.invoke('test-vault-connection', url, apiKey),
    pickVaultFolder: () => ipcRenderer.invoke('dialog:pick-vault-folder'),
    createLocalVault: (payload: { label: string; dir: string }) => ipcRenderer.invoke('vault:create-local', payload),
    openLocalVault: (payload: { dir: string }) => ipcRenderer.invoke('vault:open-local', payload),
    retryLocalVault: (id: string) => ipcRenderer.invoke('vault:retry-local', id),
    platform: process.platform,
})