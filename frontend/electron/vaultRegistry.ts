/**
 * @file
 * Vault Registry Manager for Electron main process.
 * Manages persistence, active context, connection testing, and background health monitoring for multiple vaults.
 */
import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import type { LocalVaultSupervisor, LocalVaultStatusEvent } from './services/localVaultSupervisor';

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

const HEALTH_CHECK_INTERVAL_MS = 30000;
const HTTP_TIMEOUT_MS = 3500;
const HTTP_STATUS_OK = 200;
const HTTP_STATUS_UNAUTHORIZED = 401;
const HTTP_DEFAULT_PORT = 80;
const HTTPS_DEFAULT_PORT = 443;

export class VaultRegistryManager {
    private registryPath: string;
    private data: VaultRegistryData;
    private healthTimer: NodeJS.Timeout | null = null;
    private onUpdateCallback: ((data: VaultRegistryData) => void) | null = null;
    private getLocalPort: () => number;
    private supervisor: LocalVaultSupervisor | null = null;

    constructor(getLocalPort: () => number, supervisor?: LocalVaultSupervisor) {
        this.getLocalPort = getLocalPort;
        this.supervisor = supervisor ?? null;
        if (this.supervisor) {
            this.supervisor.setStatusChangeHandler((event) => this.handleSupervisorStatus(event));
        }
        this.registryPath = path.join(app.getPath('userData'), 'vault-registry.json');
        const localPort = this.getLocalPort();
        const localUrl = `http://localhost:${localPort}`;
        this.data = {
            activeVaultId: 'local-vault',
            vaults: [
                {
                    id: 'local-vault',
                    label: 'Local',
                    url: localUrl,
                    apiKey: '',
                    isLocal: true,
                    kind: 'main',
                    status: 'online'
                }
            ]
        };
    }

    public setSupervisor(supervisor: LocalVaultSupervisor): void {
        this.supervisor = supervisor;
        this.supervisor.setStatusChangeHandler((event) => this.handleSupervisorStatus(event));
    }

    private handleSupervisorStatus(event: LocalVaultStatusEvent): void {
        const vault = this.data.vaults.find((v) => v.id === event.vaultEntryId);
        if (!vault) return;

        const changed =
            vault.status !== event.status ||
            vault.statusDetail !== event.statusDetail ||
            (event.port && event.port > 0 && vault.url !== `http://127.0.0.1:${event.port}`);

        vault.status = event.status;
        vault.statusDetail = event.statusDetail;
        if (event.port && event.port > 0) {
            vault.url = `http://127.0.0.1:${event.port}`;
        }
        if (event.status === 'online') {
            vault.lastSeen = new Date().toISOString();
        }
        if (changed) {
            this.notifyUpdate();
            this.pushHealthToBackend();
        }
    }

    private normalizePath(p: string): string {
        const resolved = path.resolve(p);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }

    private isPathNested(a: string, b: string): boolean {
        const normA = this.normalizePath(a);
        const normB = this.normalizePath(b);
        if (normA === normB) return true;
        const sep = path.sep;
        return normA.startsWith(normB.endsWith(sep) ? normB : normB + sep)
            || normB.startsWith(normA.endsWith(sep) ? normA : normA + sep);
    }

    private migrateEntry(v: VaultEntry): VaultEntry {
        const kind: VaultKind = v.kind ?? (v.isLocal ? 'main' : 'remote');
        return {
            ...v,
            kind,
            isLocal: kind === 'main',
        };
    }

    private getCleanUrl(rawUrl: string): string {
        return rawUrl.trim().replace(/\/+$/, '');
    }

    public async loadRegistry(): Promise<VaultRegistryData> {
        const localPort = this.getLocalPort();
        const localUrl = `http://localhost:${localPort}`;

        const defaultData: VaultRegistryData = {
            activeVaultId: 'local-vault',
            vaults: [
                {
                    id: 'local-vault',
                    label: 'Local',
                    url: localUrl,
                    apiKey: '',
                    isLocal: true,
                    kind: 'main',
                    status: 'online'
                }
            ]
        };

        try {
            const raw = await fs.promises.readFile(this.registryPath, 'utf-8');
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.vaults) && parsed.vaults.length > 0) {
                parsed.vaults = parsed.vaults.map((v: VaultEntry) => this.migrateEntry(v));
                // Ensure main vault exists and is pinned
                let localVault = parsed.vaults.find((v: VaultEntry) => v.kind === 'main' || v.isLocal);
                if (!localVault) {
                    localVault = {
                        id: 'local-vault',
                        label: 'Local',
                        url: localUrl,
                        apiKey: '',
                        isLocal: true,
                        kind: 'main',
                        status: 'online'
                    };
                    parsed.vaults.unshift(localVault);
                } else {
                    // Update main vault URL with current port
                    localVault.url = localUrl;
                }

                // Sync runtime URLs for any already-running managed local vaults
                if (this.supervisor) {
                    for (const v of parsed.vaults) {
                        if (v.kind === 'local') {
                            const port = this.supervisor.getPort(v.id);
                            if (port) v.url = `http://127.0.0.1:${port}`;
                        }
                    }
                }

                const activeExists = parsed.vaults.some((v: VaultEntry) => v.id === parsed.activeVaultId);
                if (!activeExists) {
                    parsed.activeVaultId = localVault.id;
                }

                this.data = parsed;
                return parsed;
            }
        } catch {
            // File does not exist yet or failed to parse, use default
        }

        this.data = defaultData;
        await this.saveRegistry(defaultData);
        return defaultData;
    }

    private async saveRegistry(data?: VaultRegistryData): Promise<void> {
        const toSave = data || this.data;
        try {
            await fs.promises.writeFile(this.registryPath, JSON.stringify(toSave, null, 2), 'utf-8');
        } catch (err) {
            console.error('[VaultRegistry] Failed to save registry file:', err);
        }
    }

    public getRegistry(): VaultRegistryData {
        // Sync main vault URL with current port
        const localPort = this.getLocalPort();
        const localUrl = `http://localhost:${localPort}`;
        const mainVault = this.data.vaults.find(v => v.kind === 'main' || v.isLocal);
        if (mainVault && mainVault.url !== localUrl) {
            mainVault.url = localUrl;
            void this.saveRegistry();
        }
        // Sync managed local vault URLs from supervisor (runtime source of truth)
        if (this.supervisor) {
            for (const v of this.data.vaults) {
                if (v.kind === 'local') {
                    const port = this.supervisor.getPort(v.id);
                    if (port) v.url = `http://127.0.0.1:${port}`;
                }
            }
        }
        return this.data;
    }

    public getMainVault(): VaultEntry {
        const reg = this.getRegistry();
        return reg.vaults.find(v => v.kind === 'main' || v.isLocal) || reg.vaults[0];
    }

    public getActiveVault(): VaultEntry {
        const reg = this.getRegistry();
        const active = reg.vaults.find(v => v.id === reg.activeVaultId);
        return active || reg.vaults[0];
    }

    public async setActiveVault(vaultId: string): Promise<VaultEntry> {
        const vault = this.data.vaults.find(v => v.id === vaultId);
        if (!vault) {
            throw new Error(`Vault with id ${vaultId} not found`);
        }
        this.data.activeVaultId = vault.id;
        await this.saveRegistry();
        this.notifyUpdate();
        return vault;
    }

    public async addVault(payload: { label: string; url: string; apiKey?: string }): Promise<VaultEntry> {
        const cleanUrl = this.getCleanUrl(payload.url);
        const apiKey = payload.apiKey?.trim() || '';
        const id = crypto.randomUUID();

        const newEntry: VaultEntry = {
            id,
            label: payload.label.trim() || 'Remote Vault',
            url: cleanUrl,
            apiKey,
            isLocal: false,
            kind: 'remote',
            status: 'offline'
        };

        // Test connection immediately to populate identity
        const testResult = await this.testConnection(cleanUrl, apiKey);
        newEntry.status = testResult.status;
        if (testResult.success) {
            newEntry.vaultId = testResult.vaultId;
            newEntry.vaultName = testResult.vaultName;
            newEntry.version = testResult.version;
            newEntry.lastSeen = new Date().toISOString();
        }

        this.data.vaults.push(newEntry);
        await this.saveRegistry();
        this.notifyUpdate();
        if (newEntry.vaultId) {
            this.pushHealthToBackend();
        }
        return newEntry;
    }

    public async updateVault(id: string, updates: Partial<{ label: string; url: string; apiKey: string }>): Promise<VaultEntry> {
        const vault = this.data.vaults.find(v => v.id === id);
        if (!vault) {
            throw new Error(`Vault with id ${id} not found`);
        }

        if (updates.label !== undefined) {
            vault.label = updates.label.trim();
        }

        if (vault.kind !== 'main' && vault.kind !== 'local' && !vault.isLocal) {
            if (updates.url !== undefined) {
                vault.url = this.getCleanUrl(updates.url);
            }
            if (updates.apiKey !== undefined) {
                vault.apiKey = updates.apiKey.trim();
            }
        }

        // Test updated connection
        const testResult = await this.testConnection(vault.url, vault.apiKey);
        vault.status = testResult.status;
        if (testResult.success) {
            vault.vaultId = testResult.vaultId;
            vault.vaultName = testResult.vaultName;
            vault.version = testResult.version;
            vault.lastSeen = new Date().toISOString();
        }

        await this.saveRegistry();
        this.notifyUpdate();
        if (vault.vaultId) {
            this.pushHealthToBackend();
        }
        return vault;
    }

    public async removeVault(id: string): Promise<VaultRegistryData> {
        const vault = this.data.vaults.find(v => v.id === id);
        if (!vault) {
            throw new Error(`Vault with id ${id} not found`);
        }
        if (vault.kind === 'main' || vault.isLocal) {
            throw new Error('Main vault is pinned and cannot be removed');
        }

        if (vault.kind === 'local' && this.supervisor) {
            this.supervisor.stop(vault.id);
        }

        this.data.vaults = this.data.vaults.filter(v => v.id !== id);
        if (this.data.activeVaultId === id) {
            const mainVault = this.data.vaults.find(v => v.kind === 'main' || v.isLocal) || this.data.vaults[0];
            this.data.activeVaultId = mainVault.id;
        }

        await this.saveRegistry();
        this.notifyUpdate();
        this.pushHealthToBackend(vault);
        return this.data;
    }

    public async startRegisteredLocalVaults(): Promise<void> {
        if (!this.supervisor) return;
        const localVaults = this.data.vaults.filter((v) => v.kind === 'local' && v.vaultDir);
        if (localVaults.length === 0) return;

        let anyUpdated = false;
        await Promise.allSettled(
            localVaults.map(async (v) => {
                const res = await this.supervisor!.start(v.id, v.vaultDir!, v.label);
                if (res.healthy && res.port > 0) {
                    const testRes = await this.testConnection(`http://127.0.0.1:${res.port}`);
                    if (testRes.success) {
                        v.vaultId = testRes.vaultId;
                        v.vaultName = testRes.vaultName;
                        v.version = testRes.version;
                        v.lastSeen = new Date().toISOString();
                        anyUpdated = true;
                    }
                }
            })
        );
        if (anyUpdated) {
            await this.saveRegistry();
        }
        this.notifyUpdate();
        this.pushHealthToBackend();
    }

    public async createLocalVault(payload: { label: string; dir: string }): Promise<VaultEntry> {
        if (!this.supervisor) {
            throw new Error('Local vault supervisor is not available');
        }
        const label = payload.label.trim();
        if (!label) {
            throw new Error('Vault name is required.');
        }
        const resolvedDir = path.resolve(payload.dir.trim());

        let stat: fs.Stats;
        try {
            stat = await fs.promises.stat(resolvedDir);
        } catch {
            throw new Error(`Selected folder does not exist: ${resolvedDir}`);
        }
        if (!stat.isDirectory()) {
            throw new Error('Selected path is not a folder.');
        }

        const entries = await fs.promises.readdir(resolvedDir);
        const visibleEntries = entries.filter((name) => !name.startsWith('.'));
        if (visibleEntries.length > 0) {
            throw new Error('Selected folder must be empty (hidden files starting with "." are allowed).');
        }

        for (const existing of this.data.vaults) {
            if (existing.kind === 'local' && existing.vaultDir) {
                if (this.normalizePath(existing.vaultDir) === this.normalizePath(resolvedDir)) {
                    throw new Error(`This folder is already registered as "${existing.label}".`);
                }
                if (this.isPathNested(existing.vaultDir, resolvedDir)) {
                    throw new Error(`Selected folder cannot be inside (or contain) existing vault "${existing.label}".`);
                }
            }
        }

        const dataDir = path.join(resolvedDir, '.wallpaper-vault');
        await fs.promises.mkdir(path.join(dataDir, 'thumbs'), { recursive: true });
        await fs.promises.mkdir(path.join(dataDir, 'temp_imports'), { recursive: true });
        await fs.promises.mkdir(path.join(dataDir, 'logs'), { recursive: true });

        const id = crypto.randomUUID();
        const startRes = await this.supervisor.start(id, resolvedDir, label);
        if (!startRes.healthy || !startRes.port) {
            throw new Error(startRes.error || 'Failed to start backend for the new local vault.');
        }

        const url = `http://127.0.0.1:${startRes.port}`;
        const identity = await this.testConnection(url);
        if (!identity.success) {
            this.supervisor.stop(id);
            throw new Error(identity.error || 'Failed to verify new local vault identity.');
        }

        const newEntry: VaultEntry = {
            id,
            label,
            url,
            apiKey: '',
            isLocal: false,
            kind: 'local',
            vaultDir: resolvedDir,
            status: 'online',
            vaultId: identity.vaultId,
            vaultName: identity.vaultName || label,
            version: identity.version,
            lastSeen: new Date().toISOString(),
        };

        this.data.vaults.push(newEntry);
        await this.saveRegistry();
        this.notifyUpdate();
        this.pushHealthToBackend();
        return newEntry;
    }

    public async openLocalVault(payload: { dir: string }): Promise<VaultEntry> {
        if (!this.supervisor) {
            throw new Error('Local vault supervisor is not available');
        }
        const resolvedDir = path.resolve(payload.dir.trim());
        const dbPath = path.join(resolvedDir, '.wallpaper-vault', 'vault.db');
        try {
            await fs.promises.access(dbPath, fs.constants.R_OK);
        } catch {
            throw new Error('Selected folder does not contain a valid vault (.wallpaper-vault/vault.db not found).');
        }

        for (const existing of this.data.vaults) {
            if (existing.kind === 'local' && existing.vaultDir) {
                if (this.normalizePath(existing.vaultDir) === this.normalizePath(resolvedDir)) {
                    throw new Error(`This vault folder is already registered as "${existing.label}".`);
                }
            }
        }

        const id = crypto.randomUUID();
        const startRes = await this.supervisor.start(id, resolvedDir);
        if (!startRes.healthy || !startRes.port) {
            throw new Error(startRes.error || 'Failed to start backend for this local vault.');
        }

        const url = `http://127.0.0.1:${startRes.port}`;
        const identity = await this.testConnection(url);
        if (!identity.success) {
            this.supervisor.stop(id);
            throw new Error(identity.error || 'Failed to verify local vault identity.');
        }
        if (identity.vaultId) {
            const dup = this.data.vaults.find((v) => v.vaultId === identity.vaultId);
            if (dup) {
                this.supervisor.stop(id);
                throw new Error(`This vault is already registered as "${dup.label}".`);
            }
        }

        const label = identity.vaultName || path.basename(resolvedDir) || 'Local Vault';
        const newEntry: VaultEntry = {
            id,
            label,
            url,
            apiKey: '',
            isLocal: false,
            kind: 'local',
            vaultDir: resolvedDir,
            status: 'online',
            vaultId: identity.vaultId,
            vaultName: identity.vaultName,
            version: identity.version,
            lastSeen: new Date().toISOString(),
        };

        this.data.vaults.push(newEntry);
        await this.saveRegistry();
        this.notifyUpdate();
        this.pushHealthToBackend();
        return newEntry;
    }

    public async retryLocalVault(id: string): Promise<VaultEntry> {
        if (!this.supervisor) {
            throw new Error('Local vault supervisor is not available');
        }
        const vault = this.data.vaults.find((v) => v.id === id);
        if (!vault || vault.kind !== 'local' || !vault.vaultDir) {
            throw new Error(`Local vault with id ${id} not found`);
        }

        const res = await this.supervisor.retry(vault.id, vault.vaultDir, vault.label);
        if (res.healthy && res.port > 0) {
            vault.url = `http://127.0.0.1:${res.port}`;
            const identity = await this.testConnection(vault.url);
            vault.status = identity.status;
            vault.statusDetail = identity.success ? undefined : identity.error;
            if (identity.success) {
                vault.vaultId = identity.vaultId;
                vault.vaultName = identity.vaultName;
                vault.version = identity.version;
                vault.lastSeen = new Date().toISOString();
            }
        } else {
            const exists = await this.supervisor.checkFolderExists(vault.vaultDir);
            vault.status = exists ? 'error' : 'folder-missing';
            vault.statusDetail = res.error;
        }

        await this.saveRegistry();
        this.notifyUpdate();
        this.pushHealthToBackend();
        return vault;
    }

    public testConnection(url: string, apiKey?: string): Promise<TestConnectionResult> {
        return new Promise((resolve) => {
            const cleanUrl = this.getCleanUrl(url);
            let parsedUrl: URL;
            try {
                parsedUrl = new URL(cleanUrl);
            } catch {
                return resolve({
                    success: false,
                    status: 'offline',
                    error: 'Invalid URL format'
                });
            }

            const isHttps = parsedUrl.protocol === 'https:';
            const client = isHttps ? https : http;
            const port = parsedUrl.port || (isHttps ? HTTPS_DEFAULT_PORT : HTTP_DEFAULT_PORT);

            const headers: Record<string, string> = {};
            if (apiKey) {
                headers['X-API-Key'] = apiKey;
            }

            const endpointPath = `${parsedUrl.pathname.replace(/\/+$/, '')}/api/vault/identity`;

            const req = client.request({
                hostname: parsedUrl.hostname,
                port: port,
                path: endpointPath,
                method: 'GET',
                headers: headers,
                timeout: HTTP_TIMEOUT_MS
            }, (res) => {
                let body = '';
                res.on('data', (chunk) => {
                    body += chunk;
                });
                res.on('end', () => {
                    if (res.statusCode === HTTP_STATUS_OK) {
                        try {
                            const json = JSON.parse(body);
                            resolve({
                                success: true,
                                status: 'online',
                                vaultId: json.vault_id,
                                vaultName: json.vault_name,
                                version: json.version
                            });
                        } catch {
                            resolve({
                                success: true,
                                status: 'online'
                            });
                        }
                    } else if (res.statusCode === HTTP_STATUS_UNAUTHORIZED) {
                        resolve({
                            success: false,
                            status: 'unauthorized',
                            error: 'Unauthorized: Invalid or missing API key'
                        });
                    } else {
                        resolve({
                            success: false,
                            status: 'offline',
                            error: `Server returned HTTP status ${res.statusCode}`
                        });
                    }
                });
            });

            req.on('error', (err) => {
                resolve({
                    success: false,
                    status: 'offline',
                    error: err.message || 'Connection failed'
                });
            });

            req.on('timeout', () => {
                req.destroy();
                resolve({
                    success: false,
                    status: 'offline',
                    error: 'Connection timed out'
                });
            });

            req.end();
        });
    }

    public startHealthMonitoring(onUpdate: (data: VaultRegistryData) => void): void {
        this.onUpdateCallback = onUpdate;
        if (this.healthTimer) {
            clearInterval(this.healthTimer);
        }

        let isInitialRun = true;
        const runCheck = async () => {
            const results = await Promise.allSettled(
                this.data.vaults.map(async (vault) => {
                    if (vault.kind === 'local' && vault.vaultDir && this.supervisor) {
                        const folderExists = await this.supervisor.checkFolderExists(vault.vaultDir);
                        if (!folderExists) {
                            this.supervisor.stop(vault.id);
                            return {
                                vault,
                                res: {
                                    success: false,
                                    status: 'folder-missing' as VaultStatus,
                                    error: `Folder not found: ${vault.vaultDir}`,
                                },
                            };
                        }
                        if (vault.status === 'starting' || vault.status === 'error' || vault.status === 'folder-missing') {
                            return {
                                vault,
                                res: {
                                    success: false,
                                    status: vault.status,
                                    error: vault.statusDetail,
                                },
                            };
                        }
                    }
                    const res = await this.testConnection(vault.url, vault.apiKey);
                    return { vault, res };
                })
            );

            let changed = false;
            for (const result of results) {
                if (result.status === 'fulfilled') {
                    const { vault, res } = result.value;
                    const oldStatus = vault.status;
                    const oldDetail = vault.statusDetail;
                    vault.status = res.status;
                    vault.statusDetail = res.success ? undefined : res.error;
                    if (res.success) {
                        vault.vaultId = res.vaultId;
                        vault.vaultName = res.vaultName;
                        vault.version = res.version;
                        vault.lastSeen = new Date().toISOString();
                    }
                    if (oldStatus !== vault.status || oldDetail !== vault.statusDetail) {
                        changed = true;
                    }
                }
            }

            if (changed || isInitialRun) {
                if (changed) {
                    await this.saveRegistry();
                    this.notifyUpdate();
                }
                // Push remote vault health status to local backend on initial startup or when status changes
                this.pushHealthToBackend();
                isInitialRun = false;
            }
        };

        void runCheck();
        this.healthTimer = setInterval(() => {
            void runCheck();
        }, HEALTH_CHECK_INTERVAL_MS);
    }

    private pushHealthToBackend(removedVault?: VaultEntry): void {
        const localPort = this.getLocalPort();
        const localVault = this.data.vaults.find((v) => v.isLocal);
        const localApiKey = localVault?.apiKey || '';

        const updates = this.data.vaults
            .filter((v) => !v.isLocal && v.vaultId)
            .map((v) => ({
                vault_id: v.vaultId,
                url: v.url,
                is_online: v.status === 'online',
                vault_name: v.label || v.vaultName,
                api_key: v.apiKey || null
            }));

        if (removedVault?.vaultId) {
            updates.push({
                vault_id: removedVault.vaultId,
                url: removedVault.url,
                is_online: false,
                vault_name: removedVault.label || removedVault.vaultName,
                api_key: removedVault.apiKey || null
            });
        }

        if (updates.length === 0) return;

        const bodyData = JSON.stringify(updates);
        const options: http.RequestOptions = {
            hostname: '127.0.0.1',
            port: localPort,
            path: '/api/vault/health',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(bodyData),
                ...(localApiKey ? { 'X-API-Key': localApiKey } : {})
            },
            timeout: HTTP_TIMEOUT_MS
        };

        const req = http.request(options, (res) => {
            res.resume();
        });
        req.on('error', () => {
            // Ignored if local backend is starting up or unavailable
        });
        req.on('timeout', () => {
            req.destroy();
        });
        req.write(bodyData);
        req.end();
    }

    public stopHealthMonitoring(): void {
        if (this.healthTimer) {
            clearInterval(this.healthTimer);
            this.healthTimer = null;
        }
    }

    private notifyUpdate(): void {
        if (this.onUpdateCallback) {
            this.onUpdateCallback(this.data);
        }
    }
}
