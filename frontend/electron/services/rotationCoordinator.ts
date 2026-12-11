/**
 * @file
 * Desktop rotation coordinator service.
 * Manages SSE streams, native rotation timers, active wallpaper tracking, and desktop notifications.
 */
/* eslint-disable no-magic-numbers, @typescript-eslint/no-explicit-any */
import { Notification } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { DisplayFusionService, displayFusionService } from './displayFusion';
import { planSkip } from './rotationSkipPlan';
import { app } from 'electron';
import { type AppContext, DEFAULT_PORT, HTTP_STATUS_OK } from './appContext';
import { psDaemon, isNativeWallpaperSupported } from './powerShellDaemon';
import {
    getOrderedDisplays,
    setWallpaperNatively,
    getPowerStateSuspended
} from './monitorLayout';

function getExtensionForContentType(contentType?: string | string[]): string {
    const value = (Array.isArray(contentType) ? contentType[0] : contentType || '').toLowerCase();
    if (value.includes('image/bmp')) return '.bmp';
    if (value.includes('image/png')) return '.png';
    if (value.includes('image/webp')) return '.webp';
    return '.jpg';
}

export interface MonitorRotationConfig {
    mode: 'displayfusion' | 'native';
    interval: number;
    source: 'entire_library' | 'playlist';
    playlistId: string;
    favoriteProbability: number;
    enabled: boolean;
    style: 'fill' | 'fit' | 'stretch' | 'tile' | 'center' | 'span';
}

export interface GlobalRotationConfig {
    mode: 'displayfusion' | 'native';
    interval: number;
    source: 'entire_library' | 'playlist';
    playlistId: string;
    favoriteProbability: number;
    style: 'fill' | 'fit' | 'stretch' | 'tile' | 'center' | 'span';
    paused: boolean;
}

export class RotationCoordinator {
    private context: AppContext;
    private activeSsePort: number | null = null;
    private activeSseRequest: http.ClientRequest | null = null;
    private sseReconnectTimeout: NodeJS.Timeout | null = null;
    private isStopped = false;
    private nativeRotationTimers: Map<number, NodeJS.Timeout> = new Map();
    private activeMonitorWallpapers: Map<string, { title: string; author: string }> = new Map();
    private recentlyAppliedManualWallpapers: Map<string, number> = new Map();
    private rotationNotificationsEnabled = true;
    private pendingTriggerMonitors: Set<number> = new Set();
    private pendingMonitorTimeouts: Map<number, NodeJS.Timeout> = new Map();
    private activeFetchSettingsPromise: Promise<boolean> | null = null;
    private setupTimersDebounceTimeout: NodeJS.Timeout | null = null;

    private globalRotationConfig: GlobalRotationConfig = {
        mode: 'displayfusion',
        interval: 15,
        source: 'entire_library',
        playlistId: '',
        favoriteProbability: 0.4,
        style: 'fill',
        paused: false
    };

    private monitorConfigs: Map<number, MonitorRotationConfig> = new Map();
    private onMenuUpdateCallback?: () => void;
    private dfService: DisplayFusionService;
    private readonly isSupported: boolean;

    constructor(context: AppContext, onMenuUpdate?: () => void, dfService?: DisplayFusionService, isSupported?: boolean) {
        this.context = context;
        this.onMenuUpdateCallback = onMenuUpdate;
        this.dfService = dfService || displayFusionService;
        this.isSupported = isSupported ?? isNativeWallpaperSupported;
    }

    public setMenuUpdateCallback(callback: () => void): void {
        this.onMenuUpdateCallback = callback;
    }

    public getActiveMonitorWallpapers(): Map<string, { title: string; author: string }> {
        return this.activeMonitorWallpapers;
    }

    public getGlobalConfig(): GlobalRotationConfig {
        return this.globalRotationConfig;
    }

    public isPaused(): boolean {
        return this.globalRotationConfig.paused;
    }

    public recordManualWallpaper(targetMonitor: string, imageId: number): void {
        this.recentlyAppliedManualWallpapers.set(targetMonitor, imageId);
    }

    public fetchCurrentWallpaperInfo(port: number): void {
        const url = `http://127.0.0.1:${port}/api/rotation-history/current-monitors`;
        http.get(url, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    if (res.statusCode === HTTP_STATUS_OK) {
                        const monitorsObj = JSON.parse(data);
                        this.activeMonitorWallpapers.clear();

                        if (monitorsObj && typeof monitorsObj === 'object') {
                            Object.keys(monitorsObj).forEach((key) => {
                                const img = monitorsObj[key];
                                if (img) {
                                    const title = img.set_title || img.filename || 'Unknown Title';
                                    const creators = img.creator_names || [];
                                    const author = Array.isArray(creators) && creators.length > 0 ? creators.join(', ') : 'Unknown Author';
                                    this.activeMonitorWallpapers.set(key, { title, author });
                                }
                            });
                        }
                        this.onMenuUpdateCallback?.();
                    }
                } catch {
                    // ignore parsing error
                }
            });
        }).on('error', () => {});
    }

    private showWallpaperNotification(): void {
        try {
            if (!Notification.isSupported()) return;

            const lines: string[] = [];
            const numericKeys = Array.from(this.activeMonitorWallpapers.keys())
                .filter((k) => !isNaN(parseInt(k, 10)))
                .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

            if (numericKeys.length > 0) {
                numericKeys.forEach((key) => {
                    const index = parseInt(key, 10);
                    const info = this.activeMonitorWallpapers.get(key);
                    if (info) {
                        lines.push(`M${index + 1}: ${info.title} by ${info.author}`);
                    }
                });
            } else if (this.activeMonitorWallpapers.has('global')) {
                const info = this.activeMonitorWallpapers.get('global')!;
                lines.push(`M1: ${info.title} by ${info.author}`);
            }

            const body = lines.join(' | ');

            const notification = new Notification({
                title: 'Wallpaper Changed',
                body: body || 'Updated desktop background',
                silent: false
            });
            notification.on('click', () => {
                const mainWindow = this.context.getMainWindow();
                if (mainWindow) {
                    if (mainWindow.isMinimized()) mainWindow.restore();
                    mainWindow.show();
                    mainWindow.focus();
                }
            });
            notification.show();
        } catch (err) {
            console.error('[Rotation Coordinator] Failed to display desktop notification:', err);
        }
    }

    private fetchActiveRotationRule(port: number): Promise<any> {
        return new Promise((resolve) => {
            const url = `http://127.0.0.1:${port}/api/rotation-rules/active`;
            http.get(url, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    try {
                        const rule = JSON.parse(data);
                        resolve(rule && rule.id ? rule : null);
                    } catch {
                        resolve(null);
                    }
                });
            }).on('error', () => {
                resolve(null);
            });
        });
    }

    public async fetchRotationSettings(port: number): Promise<boolean> {
        if (this.activeFetchSettingsPromise) {
            return this.activeFetchSettingsPromise;
        }
        this.activeFetchSettingsPromise = this.doFetchRotationSettings(port).finally(() => {
            this.activeFetchSettingsPromise = null;
        });
        return this.activeFetchSettingsPromise;
    }

    private async doFetchRotationSettings(port: number): Promise<boolean> {
        const displays = await getOrderedDisplays();
        return new Promise((resolve) => {
            const url = `http://127.0.0.1:${port}/api/settings/`;
            http.get(url, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    try {
                        const settingsArray = JSON.parse(data);
                        if (Array.isArray(settingsArray)) {
                            const getVal = (key: string, def: any): any => {
                                const found = settingsArray.find((s: any) => s.key === key);
                                return found !== undefined && found.value !== null ? found.value : def;
                            };

                            this.globalRotationConfig = {
                                mode: String(getVal('wallpaper_rotation_mode', 'displayfusion')) as any,
                                interval: parseInt(String(getVal('wallpaper_rotation_interval', '15')), 10) || 15,
                                source: String(getVal('wallpaper_rotation_source', 'entire_library')) as any,
                                playlistId: String(getVal('wallpaper_rotation_playlist_id', '')),
                                favoriteProbability: parseFloat(String(getVal('favorite_rotation_probability', '0.4'))) || 0.4,
                                style: String(getVal('wallpaper_rotation_style', 'fill')) as any,
                                paused: String(getVal('wallpaper_rotation_paused', 'false')) === 'true'
                            };
                            this.rotationNotificationsEnabled = String(getVal('wallpaper_rotation_notifications_enabled', 'true')) !== 'false';
                            this.fetchCurrentWallpaperInfo(port);

                            void this.fetchActiveRotationRule(port).then((activeRule) => {
                                if (activeRule) {
                                    console.log(`[Rotation Coordinator] Applying active scheduled rule override: "${activeRule.name}"`);
                                    this.globalRotationConfig.source = activeRule.source;
                                    if (activeRule.playlist_id) {
                                        this.globalRotationConfig.playlistId = String(activeRule.playlist_id);
                                    }
                                    if (activeRule.style) {
                                        this.globalRotationConfig.style = activeRule.style;
                                    }
                                }

                                const newConfigs = new Map<number, MonitorRotationConfig>();

                                displays.forEach((display) => {
                                    const index = display.index;
                                    const overrideVal = getVal(`monitor_${index}_override_enabled`, false);
                                    const overrideEnabled = overrideVal === true || String(overrideVal) === 'true';

                                    newConfigs.set(index, {
                                        enabled: overrideEnabled,
                                        mode: (overrideEnabled ? String(getVal(`monitor_${index}_wallpaper_rotation_mode`, this.globalRotationConfig.mode)) : this.globalRotationConfig.mode) as any,
                                        interval: overrideEnabled ? (parseInt(String(getVal(`monitor_${index}_wallpaper_rotation_interval`, String(this.globalRotationConfig.interval))), 10) || 15) : this.globalRotationConfig.interval,
                                        source: (overrideEnabled ? String(getVal(`monitor_${index}_wallpaper_rotation_source`, this.globalRotationConfig.source)) : this.globalRotationConfig.source) as any,
                                        playlistId: overrideEnabled ? String(getVal(`monitor_${index}_wallpaper_rotation_playlist_id`, this.globalRotationConfig.playlistId)) : this.globalRotationConfig.playlistId,
                                        favoriteProbability: overrideEnabled ? (parseFloat(String(getVal(`monitor_${index}_favorite_rotation_probability`, String(this.globalRotationConfig.favoriteProbability)))) || 0.4) : this.globalRotationConfig.favoriteProbability,
                                        style: (overrideEnabled ? String(getVal(`monitor_${index}_wallpaper_rotation_style`, this.globalRotationConfig.style)) : this.globalRotationConfig.style) as any
                                    });
                                });

                                this.monitorConfigs = newConfigs;
                                this.onMenuUpdateCallback?.();
                                resolve(true);
                            });
                        } else {
                            resolve(false);
                        }
                    } catch {
                        resolve(false);
                    }
                });
            }).on('error', () => {
                resolve(false);
            });
        });
    }

    public async setupNativeTimers(port: number): Promise<void> {
        if (this.setupTimersDebounceTimeout) {
            clearTimeout(this.setupTimersDebounceTimeout);
        }
        return new Promise<void>((resolve) => {
            this.setupTimersDebounceTimeout = setTimeout(async () => {
                this.setupTimersDebounceTimeout = null;
                await this.executeSetupNativeTimers(port);
                resolve();
            }, 300);
        });
    }

    private async executeSetupNativeTimers(port: number): Promise<void> {
        this.nativeRotationTimers.forEach((timer) => clearInterval(timer));
        this.nativeRotationTimers.clear();
        this.pendingTriggerMonitors.clear();
        this.pendingMonitorTimeouts.forEach((timeout) => clearTimeout(timeout));
        this.pendingMonitorTimeouts.clear();

        if (!this.isSupported) {
            return;
        }

        if (this.globalRotationConfig.paused || getPowerStateSuspended()) {
            console.log('[Rotation Coordinator] Native rotation timers bypassed (paused or system suspended).');
            return;
        }

        const displays = await getOrderedDisplays();
        let nativeMonitorsCount = 0;

        displays.forEach((display) => {
            const index = display.index;
            const config = this.monitorConfigs.get(index);
            const isOverride = Boolean(config && config.enabled);
            const effectiveMode = isOverride ? config!.mode : this.globalRotationConfig.mode;
            const effectiveInterval = isOverride ? config!.interval : this.globalRotationConfig.interval;

            if (effectiveMode === 'native') {
                nativeMonitorsCount++;
                const intervalMs = effectiveInterval * 60 * 1000;
                console.log(`[Rotation Coordinator] Spawning timer for Monitor ${index + 1} (${effectiveInterval} mins)`);
                const timer = setInterval(() => {
                    void this.triggerNativeRotation(port, index);
                }, intervalMs);
                this.nativeRotationTimers.set(index, timer);
            }
        });

        if (nativeMonitorsCount === 0 && displays.length === 0 && this.globalRotationConfig.mode === 'native') {
            const intervalMs = this.globalRotationConfig.interval * 60 * 1000;
            console.log(`[Rotation Coordinator] No displays detected. Spawning fallback global native timer (${this.globalRotationConfig.interval} mins)`);
            const timer = setInterval(() => {
                void this.triggerNativeRotation(port, -1);
            }, intervalMs);
            this.nativeRotationTimers.set(-1, timer);
        }
    }

    public async triggerNativeRotation(port: number, monitorIndex: number): Promise<void> {
        if (monitorIndex !== -1 && this.pendingTriggerMonitors.has(monitorIndex)) {
            console.log(`[Rotation Coordinator] Rotation already pending for Monitor ${monitorIndex + 1}. Skipping trigger.`);
            return;
        }

        try {
            const isFullscreenRaw = await psDaemon.run('[FullscreenHelper]::IsFullscreen()');
            if (isFullscreenRaw.trim().toLowerCase() === 'true') {
                console.log(`[Rotation Coordinator] Fullscreen/Game active. Deferring rotation for Monitor ${monitorIndex === -1 ? 'All' : monitorIndex + 1}.`);
                return;
            }
        } catch (err) {
            console.warn('[Rotation Coordinator] Fullscreen/Game check failed:', err);
        }

        if (monitorIndex === -1) {
            const displays = await getOrderedDisplays();
            for (const display of displays) {
                await this.triggerNativeRotation(port, display.index);
            }
            return;
        }

        console.log(`[Rotation Coordinator] Triggering native rotation for Monitor ${monitorIndex + 1}...`);

        const config = this.monitorConfigs.get(monitorIndex) || this.globalRotationConfig;

        let randomUrl = `/api/images/random/file`;
        if (config.source === 'playlist' && config.playlistId) {
            randomUrl = `/api/playlists/${config.playlistId}/random/file`;
        }

        const params = new URLSearchParams();
        params.append('log_rotation', 'true');
        if (config.favoriteProbability !== undefined) {
            params.append('favorite_probability', String(config.favoriteProbability));
        }
        params.append('target_monitor', String(monitorIndex));

        const displays = await getOrderedDisplays();
        const display = displays.find(d => d.index === monitorIndex);
        if (display) {
            const { width, height } = display.bounds;
            const scale = display.scaleFactor ?? 1;
            const physW = Math.round(width * scale);
            const physH = Math.round(height * scale);
            const orientation = width > height ? 'landscape' : 'portrait';
            params.append('orientation', orientation);
            if (physW > 0 && physH > 0) {
                params.append('target_width', String(physW));
                params.append('target_height', String(physH));
                params.append('format', 'jpeg');
            }
            console.log(`[Rotation Coordinator] Auto-detected orientation for Monitor ${monitorIndex + 1}: ${orientation} (${physW}x${physH})`);
        }

        const releasePendingMonitor = () => {
            const timeout = this.pendingMonitorTimeouts.get(monitorIndex);
            if (timeout) {
                clearTimeout(timeout);
                this.pendingMonitorTimeouts.delete(monitorIndex);
            }
            this.pendingTriggerMonitors.delete(monitorIndex);
        };

        this.pendingTriggerMonitors.add(monitorIndex);
        let onTimeoutAbort: (() => void) | null = null;
        const fallbackTimeout = setTimeout(() => {
            if (this.pendingTriggerMonitors.has(monitorIndex)) {
                console.warn(`[Rotation Coordinator] Monitor ${monitorIndex + 1} rotation timed out after 30s. Clearing pending state.`);
                if (onTimeoutAbort) {
                    onTimeoutAbort();
                } else {
                    releasePendingMonitor();
                }
            }
        }, 30000);
        this.pendingMonitorTimeouts.set(monitorIndex, fallbackTimeout);

        const tempDir = app.getPath('temp');
        const prefix = `wallpaper-vault-active-monitor-${monitorIndex}-`;
        const timestamp = Date.now();

        try {
            const files = await fs.promises.readdir(tempDir);
            await Promise.all(
                files.map(async (file) => {
                    if (file.startsWith(prefix)) {
                        try {
                            await fs.promises.unlink(path.join(tempDir, file));
                        } catch {
                            // ignore cleanup error
                        }
                    }
                })
            );
        } catch (err) {
            console.warn('[Rotation Coordinator] Failed to clean up old temp files:', err);
        }

        const safeCleanupTempFile = (stream: fs.WriteStream, filePath: string) => {
            stream.destroy();
            stream.once('close', () => {
                void fs.promises.unlink(filePath).catch(() => {});
            });
        };

        const style = config.style || 'fill';
        const url = `http://127.0.0.1:${port}${randomUrl}?${params.toString()}`;

        await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
                if (!settled) {
                    settled = true;
                    releasePendingMonitor();
                    resolve();
                }
            };

            const req = http.get(url, (res) => {
                if (res.statusCode !== HTTP_STATUS_OK) {
                    console.error(`[Rotation Coordinator] Failed to fetch random wallpaper file. HTTP status: ${res.statusCode}`);
                    res.resume();
                    finish();
                    return;
                }

                const ext = getExtensionForContentType(res.headers['content-type']);
                const tempPath = path.join(tempDir, `${prefix}rot-${timestamp}${ext}`);
                const fileStream = fs.createWriteStream(tempPath);

                fileStream.on('error', (err) => {
                    console.error('[Rotation Coordinator] File write stream error:', err);
                    req.destroy();
                    finish();
                });

                res.pipe(fileStream);
                res.on('error', (err) => {
                    console.error('[Rotation Coordinator] Response stream error:', err);
                    safeCleanupTempFile(fileStream, tempPath);
                    finish();
                });
                fileStream.on('finish', () => {
                    fileStream.close();
                    void setWallpaperNatively(tempPath, monitorIndex, style)
                        .catch((err) => {
                            console.error(`[Rotation Coordinator] Native wallpaper apply failed for Monitor ${monitorIndex + 1}:`, err);
                        })
                        .finally(() => {
                            finish();
                        });
                });
            });
            onTimeoutAbort = () => {
                req.destroy();
                finish();
            };
            req.on('error', (err) => {
                console.error('[Rotation Coordinator] Failed to trigger rotation:', err);
                finish();
            });
        });
    }

    public handleSkipEvent(port: number, targetMonitor: string): void {
        console.log(`[Rotation Coordinator] Skip event triggered for monitor target: ${targetMonitor}`);

        void this.fetchRotationSettings(port).then(async (ok) => {
            if (ok) {
                void this.setupNativeTimers(port);
            }

            const displays = await getOrderedDisplays();
            const plan = planSkip(targetMonitor, this.globalRotationConfig, this.monitorConfigs, displays);

            if (plan.invokeDisplayFusion) {
                void this.dfService.nextImage();
            }

            for (const monIdx of plan.nativeMonitors) {
                await this.triggerNativeRotation(port, monIdx);
            }
        });
    }

    public handleRotationEvent(port: number, image: any, targetMonitor: string, eventData?: any): void {
        console.log(`[Rotation Coordinator] Rotation event for image ID ${image?.id || eventData?.vault_image_id || 'remote'} on target monitor: ${targetMonitor}`);

        if (image) {
            const title = image.set_title || image.filename || 'Wallpaper';
            const creators = image.creator_names || [];
            const author = Array.isArray(creators) && creators.length > 0 ? creators.join(', ') : 'Unknown Creator';

            if (targetMonitor === 'all') {
                this.activeMonitorWallpapers.set('global', { title, author });
                if (this.activeMonitorWallpapers.size > 1) {
                    Array.from(this.activeMonitorWallpapers.keys()).forEach((k) => {
                        if (k !== 'global') {
                            this.activeMonitorWallpapers.set(k, { title, author });
                        }
                    });
                }
            } else {
                this.activeMonitorWallpapers.set(targetMonitor, { title, author });
            }

            this.onMenuUpdateCallback?.();

            if (this.rotationNotificationsEnabled) {
                this.showWallpaperNotification();
            }
        } else if (eventData?.is_cross_vault) {
            const title = `Remote Wallpaper (${eventData.vault_id})`;
            const author = `Vault Image #${eventData.vault_image_id}`;

            if (targetMonitor === 'all') {
                this.activeMonitorWallpapers.set('global', { title, author });
                if (this.activeMonitorWallpapers.size > 1) {
                    Array.from(this.activeMonitorWallpapers.keys()).forEach((k) => {
                        if (k !== 'global') {
                            this.activeMonitorWallpapers.set(k, { title, author });
                        }
                    });
                }
            } else {
                this.activeMonitorWallpapers.set(targetMonitor, { title, author });
            }

            this.onMenuUpdateCallback?.();

            if (this.rotationNotificationsEnabled) {
                this.showWallpaperNotification();
            }
        }

        if (image && this.recentlyAppliedManualWallpapers.get(targetMonitor) === image.id) {
            console.log(`[Rotation Coordinator] Bypassing duplicate native apply for image ID ${image.id} on ${targetMonitor} (manually applied).`);
            this.recentlyAppliedManualWallpapers.delete(targetMonitor);
            return;
        }

        const monitorIdx = targetMonitor === 'all' ? -1 : parseInt(targetMonitor, 10);
        if (!image || this.pendingTriggerMonitors.has(monitorIdx)) {
            return;
        }

        if (targetMonitor === 'all') {
            if (this.globalRotationConfig.mode === 'native') {
                void this.applyNativeWallpaper(port, image, -1);
            }
        } else {
            const config = this.monitorConfigs.get(monitorIdx) || this.globalRotationConfig;

            if (config.mode === 'native') {
                void this.applyNativeWallpaper(port, image, monitorIdx);
            }
        }
    }

    private async applyNativeWallpaper(port: number, image: any, monitorIndex: number): Promise<void> {
        const tempDir = app.getPath('temp');
        const prefix = `wallpaper-vault-active-monitor-${monitorIndex === -1 ? 'all' : monitorIndex}-id-`;

        try {
            const files = await fs.promises.readdir(tempDir);
            await Promise.all(
                files.map(async (file) => {
                    if (file.startsWith(prefix)) {
                        try {
                            await fs.promises.unlink(path.join(tempDir, file));
                        } catch {
                            // ignore cleanup error
                        }
                    }
                })
            );
        } catch (err) {
            console.warn('[Rotation Coordinator] Failed to clean up old temp files:', err);
        }

        const params = new URLSearchParams({ format: 'jpeg' });
        if (monitorIndex !== -1) {
            const displays = await getOrderedDisplays();
            const display = displays.find(d => d.index === monitorIndex);
            if (display && display.bounds.width > 0 && display.bounds.height > 0) {
                const scale = display.scaleFactor ?? 1;
                params.append('target_width', String(Math.round(display.bounds.width * scale)));
                params.append('target_height', String(Math.round(display.bounds.height * scale)));
            }
        }

        const fileUrl = `http://127.0.0.1:${port}/api/images/file/${image.id}?${params.toString()}`;
        const config = monitorIndex === -1 ? this.globalRotationConfig : (this.monitorConfigs.get(monitorIndex) || this.globalRotationConfig);
        const style = config.style || 'fill';

        const safeCleanupTempFile = (stream: fs.WriteStream, filePath: string) => {
            stream.destroy();
            stream.once('close', () => {
                void fs.promises.unlink(filePath).catch(() => {});
            });
        };

        const req = http.get(fileUrl, (res) => {
            if (res.statusCode !== HTTP_STATUS_OK) {
                console.error(`[Rotation Coordinator] Failed to download active image. HTTP status: ${res.statusCode}`);
                res.resume();
                return;
            }

            const ext = getExtensionForContentType(res.headers['content-type']);
            const tempPath = path.join(tempDir, `${prefix}${image.id}${ext}`);
            console.log(`[Rotation Coordinator] Downloading active image for Monitor ${monitorIndex === -1 ? 'Global' : monitorIndex + 1} to ${tempPath}`);
            const fileStream = fs.createWriteStream(tempPath);
            fileStream.on('error', (err) => {
                console.error('[Rotation Coordinator] File write stream error:', err);
            });

            res.pipe(fileStream);
            res.on('error', (err) => {
                console.error('[Rotation Coordinator] Image download response error:', err);
                safeCleanupTempFile(fileStream, tempPath);
            });
            fileStream.on('finish', () => {
                fileStream.close();
                void setWallpaperNatively(tempPath, monitorIndex, style).catch((err) => {
                    console.error('[Rotation Coordinator] Native wallpaper apply failed:', err);
                });
            });
        });
        req.on('error', (err) => {
            console.error('[Rotation Coordinator] File download error:', err);
        });
    }

    public start(port: number, force = false): void {
        if (!this.isSupported) {
            console.log(`[Rotation Coordinator] Native rotation is not supported on ${process.platform}. Skipping.`);
            return;
        }
        this.isStopped = false;
        if (this.sseReconnectTimeout) {
            clearTimeout(this.sseReconnectTimeout);
            this.sseReconnectTimeout = null;
        }
        if (!force && this.activeSsePort === port && this.activeSseRequest && !this.activeSseRequest.destroyed) {
            return;
        }
        this.activeSsePort = port;

        if (this.activeSseRequest) {
            this.activeSseRequest.destroy();
            this.activeSseRequest = null;
        }

        const scheduleReconnect = () => {
            if (this.isStopped || this.context.isQuitting()) return;
            if (!this.sseReconnectTimeout) {
                this.activeSsePort = null;
                this.sseReconnectTimeout = setTimeout(() => {
                    this.sseReconnectTimeout = null;
                    if (!this.isStopped && !this.context.isQuitting()) {
                        this.start(port);
                    }
                }, 5000);
            }
        };

        void this.fetchRotationSettings(port).then((ok) => {
            if (this.isStopped || this.context.isQuitting()) return;
            if (ok) {
                void this.setupNativeTimers(port);
            }

            const url = `http://127.0.0.1:${port}/api/rotation-history/events`;
            console.log(`[Rotation Coordinator] Connecting to SSE at ${url}`);

            this.activeSseRequest = http.get(url, (res) => {
                let buffer = '';
                res.on('data', (chunk) => {
                    buffer += chunk.toString();
                    const lines = buffer.split('\n');
                    buffer = lines.pop() || '';

                    for (const line of lines) {
                        if (line.startsWith('data: ')) {
                            try {
                                const data = JSON.parse(line.slice(6));
                                if (data.event === 'skip') {
                                    this.handleSkipEvent(port, data.target_monitor || 'all');
                                } else if (data.event === 'rotation') {
                                    this.handleRotationEvent(port, data.image, data.target_monitor || 'all', data);
                                } else if (data.event === 'ping') {
                                    void this.fetchRotationSettings(port).then((okVal) => {
                                        if (okVal) void this.setupNativeTimers(port);
                                    });
                                }
                            } catch {
                                // ignore parsing errors
                            }
                        }
                    }
                });

                res.on('end', () => {
                    console.log('[Rotation Coordinator] SSE stream closed. Reconnecting...');
                    scheduleReconnect();
                });
            });

            this.activeSseRequest.on('error', (err) => {
                console.error('[Rotation Coordinator] SSE error:', err);
                scheduleReconnect();
            });
        });
    }

    public triggerSkipViaApi(port?: number): void {
        const targetPort = port || this.activeSsePort || this.context.getBackendPort() || DEFAULT_PORT;
        void this.context.logToCombined(`[Tray] Skipping wallpaper via API request to port ${targetPort}...`);
        const req = http.request({
            hostname: '127.0.0.1',
            port: targetPort,
            path: `/api/rotation-history/skip`,
            method: 'POST'
        }, (res) => {
            res.resume();
        });
        req.on('error', (err) => {
            console.error('[Tray] API request failed to trigger skip:', err);
        });
        req.end();
    }

    public togglePauseStateViaApi(): void {
        const port = this.activeSsePort || this.context.getBackendPort() || DEFAULT_PORT;
        const nextPaused = !this.globalRotationConfig.paused;
        const data = JSON.stringify({ value: String(nextPaused) });

        void this.context.logToCombined(`[Tray] Toggling pause state via API request to port ${port}...`);

        const req = http.request({
            hostname: '127.0.0.1',
            port: port,
            path: `/api/settings/wallpaper_rotation_paused`,
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': data.length
            }
        }, (res) => {
            res.on('data', () => {});
            res.on('end', () => {
                void this.context.logToCombined(`[Tray] API response status: ${res.statusCode}. Toggled pause state.`);
                if (res.statusCode === HTTP_STATUS_OK) {
                    void this.fetchRotationSettings(port).then((ok) => {
                        if (ok) void this.setupNativeTimers(port);
                    });
                }
            });
        });

        req.on('error', (err) => {
            console.error('[Tray] API request failed to toggle pause state:', err);
        });

        req.write(data);
        req.end();
    }

    public stop(): void {
        this.isStopped = true;
        if (this.setupTimersDebounceTimeout) {
            clearTimeout(this.setupTimersDebounceTimeout);
            this.setupTimersDebounceTimeout = null;
        }
        if (this.sseReconnectTimeout) {
            clearTimeout(this.sseReconnectTimeout);
            this.sseReconnectTimeout = null;
        }
        if (this.activeSseRequest) {
            this.activeSseRequest.destroy();
            this.activeSseRequest = null;
        }
        this.activeSsePort = null;
        this.nativeRotationTimers.forEach((timer) => clearInterval(timer));
        this.nativeRotationTimers.clear();
        this.pendingMonitorTimeouts.forEach((timeout) => clearTimeout(timeout));
        this.pendingMonitorTimeouts.clear();
        this.pendingTriggerMonitors.clear();
    }
}
