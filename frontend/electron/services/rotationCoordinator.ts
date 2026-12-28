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

export interface ActiveRotationRuleInfo {
    id: number;
    name: string;
    source: 'entire_library' | 'playlist';
    playlist_id?: number | string | null;
    style?: GlobalRotationConfig['style'] | null;
}

const SCHEDULE_CHECK_INTERVAL_MS = 60_000;
const SCHEDULE_BOUNDARY_BUFFER_MS = 250;

type FetchActiveRuleResult =
    | { ok: true; rule: ActiveRotationRuleInfo | null }
    | { ok: false };

export class RotationCoordinator {
    private context: AppContext;
    private activeSsePort: number | null = null;
    private activeSseRequest: http.ClientRequest | null = null;
    private sseReconnectTimeout: NodeJS.Timeout | null = null;
    private isStopped = false;
    private nativeRotationTimers: Map<number, NodeJS.Timeout> = new Map();
    private activeMonitorWallpapers: Map<string, { title: string; author: string }> = new Map();
    private activeMonitorImageIds: Map<string, number> = new Map();
    private connectedMonitorIndices: Set<number> | null = null;
    private recentlyAppliedManualWallpapers: Map<string, number> = new Map();
    private rotationNotificationsEnabled = true;
    private pendingTriggerMonitors: Set<number> = new Set();
    private pendingMonitorTimeouts: Map<number, NodeJS.Timeout> = new Map();
    private activeFetchSettingsPromise: Promise<boolean> | null = null;
    private pendingRefetchSettingsPort: number | null = null;
    private setupTimersDebounceTimeout: NodeJS.Timeout | null = null;
    private setupTimersGeneration = 0;
    private scheduleAlignTimeout: NodeJS.Timeout | null = null;
    private scheduleCheckInterval: NodeJS.Timeout | null = null;

    private baseGlobalConfig: GlobalRotationConfig = {
        mode: 'displayfusion',
        interval: 15,
        source: 'entire_library',
        playlistId: '',
        favoriteProbability: 0.4,
        style: 'fill',
        paused: false
    };
    private baseMonitorConfigs: Map<number, MonitorRotationConfig> = new Map();
    private hasLoadedBaseSettings = false;
    private activeRule: ActiveRotationRuleInfo | null = null;
    private lastActiveRuleId: number | null = null;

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

    public getBaseGlobalConfig(): GlobalRotationConfig {
        return this.baseGlobalConfig;
    }

    public getActiveRuleName(): string | null {
        return this.activeRule ? this.activeRule.name : null;
    }

    public isPaused(): boolean {
        return this.globalRotationConfig.paused;
    }

    public recordManualWallpaper(targetMonitor: string, imageId: number): void {
        this.recentlyAppliedManualWallpapers.set(targetMonitor, imageId);
        if (targetMonitor === 'all') {
            this.activeMonitorImageIds.set('global', imageId);
        } else {
            this.activeMonitorImageIds.set(targetMonitor, imageId);
        }
    }

    private isMonitorConnected(key: string): boolean {
        if (!this.connectedMonitorIndices) return true;
        const parsed = parseInt(key, 10);
        if (isNaN(parsed)) return true;
        return this.connectedMonitorIndices.has(parsed);
    }

    private updateConnectedMonitorIndices(displays: Array<{ index: number }>): boolean {
        if (displays.length === 0) {
            return false;
        }
        this.connectedMonitorIndices = new Set(displays.map((d) => d.index));
        return this.pruneDisconnectedMonitors();
    }

    private pruneDisconnectedMonitors(): boolean {
        if (!this.connectedMonitorIndices) return false;
        let pruned = false;
        for (const key of Array.from(this.activeMonitorWallpapers.keys())) {
            if (key === 'global') continue;
            if (!this.isMonitorConnected(key)) {
                this.activeMonitorWallpapers.delete(key);
                pruned = true;
            }
        }
        return pruned;
    }

    public async syncConnectedMonitors(): Promise<boolean> {
        try {
            const displays = await getOrderedDisplays();
            const pruned = this.updateConnectedMonitorIndices(displays);
            if (pruned) {
                this.onMenuUpdateCallback?.();
            }
            return pruned;
        } catch {
            return false;
        }
    }

    private updateActiveWallpaperForTarget(targetMonitor: string, title: string, author: string): void {
        if (targetMonitor === 'all') {
            this.pruneDisconnectedMonitors();
            this.activeMonitorWallpapers.set('global', { title, author });
            if (this.connectedMonitorIndices && this.connectedMonitorIndices.size > 0) {
                this.connectedMonitorIndices.forEach((idx) => {
                    this.activeMonitorWallpapers.set(String(idx), { title, author });
                });
            } else if (this.activeMonitorWallpapers.size > 1) {
                Array.from(this.activeMonitorWallpapers.keys()).forEach((k) => {
                    if (k !== 'global') {
                        this.activeMonitorWallpapers.set(k, { title, author });
                    }
                });
            }
        } else if (this.isMonitorConnected(targetMonitor)) {
            this.activeMonitorWallpapers.set(targetMonitor, { title, author });
        }
    }

    private notifyWallpaperUpdate(targetMonitor: string, title: string, author: string): void {
        this.updateActiveWallpaperForTarget(targetMonitor, title, author);
        this.onMenuUpdateCallback?.();

        if (this.rotationNotificationsEnabled) {
            this.showWallpaperNotification();
        }
    }

    public fetchCurrentWallpaperInfo(port: number): void {
        const url = `http://127.0.0.1:${port}/api/rotation-history/current-monitors`;
        http.get(url, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                void (async () => {
                    try {
                        if (res.statusCode === HTTP_STATUS_OK) {
                            const monitorsObj = JSON.parse(data);
                            try {
                                const displays = await getOrderedDisplays();
                                if (displays.length > 0) {
                                    this.connectedMonitorIndices = new Set(displays.map((d) => d.index));
                                }
                            } catch {
                                // Keep previously known connected monitor set if enumeration fails
                            }

                            this.activeMonitorWallpapers.clear();
                            this.activeMonitorImageIds.clear();

                            if (monitorsObj && typeof monitorsObj === 'object') {
                                Object.keys(monitorsObj).forEach((key) => {
                                    if (key !== 'global' && !this.isMonitorConnected(key)) {
                                        return;
                                    }
                                    const img = monitorsObj[key];
                                    if (img) {
                                        if (typeof img.id === 'number') {
                                            this.activeMonitorImageIds.set(key, img.id);
                                        }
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
                })();
            });
        }).on('error', () => {});
    }

    private showWallpaperNotification(): void {
        try {
            if (!Notification.isSupported()) return;

            const lines: string[] = [];
            const numericKeys = Array.from(this.activeMonitorWallpapers.keys())
                .filter((k) => !isNaN(parseInt(k, 10)) && this.isMonitorConnected(k))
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
            const activeRuleName = this.getActiveRuleName();
            const title = activeRuleName ? `Wallpaper Changed (${activeRuleName})` : 'Wallpaper Changed';

            const notification = new Notification({
                title,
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

    private fetchActiveRotationRule(port: number): Promise<FetchActiveRuleResult> {
        return new Promise((resolve) => {
            const url = `http://127.0.0.1:${port}/api/rotation-rules/active`;
            http.get(url, (res) => {
                if (res.statusCode !== HTTP_STATUS_OK) {
                    res.resume();
                    resolve({ ok: false });
                    return;
                }
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    try {
                        const rule = JSON.parse(data);
                        resolve({ ok: true, rule: rule && rule.id ? rule : null });
                    } catch {
                        resolve({ ok: false });
                    }
                });
            }).on('error', () => {
                resolve({ ok: false });
            });
        });
    }

    private isSameRuleState(a: ActiveRotationRuleInfo | null, b: ActiveRotationRuleInfo | null): boolean {
        if (a === b) return true;
        if (!a || !b) return false;
        return (
            a.id === b.id &&
            a.name === b.name &&
            a.source === b.source &&
            String(a.playlist_id ?? '') === String(b.playlist_id ?? '') &&
            String(a.style ?? '') === String(b.style ?? '')
        );
    }

    private recomputeEffectiveConfigs(): void {
        const effectiveGlobal: GlobalRotationConfig = {
            ...this.baseGlobalConfig
        };

        if (this.activeRule) {
            effectiveGlobal.source = this.activeRule.source;
            effectiveGlobal.playlistId =
                this.activeRule.source === 'playlist' && this.activeRule.playlist_id != null
                    ? String(this.activeRule.playlist_id)
                    : '';
            if (this.activeRule.style) {
                effectiveGlobal.style = this.activeRule.style;
            }
        }

        this.globalRotationConfig = effectiveGlobal;

        const nextMonitorConfigs = new Map<number, MonitorRotationConfig>();
        this.baseMonitorConfigs.forEach((rawConfig, index) => {
            if (rawConfig.enabled) {
                nextMonitorConfigs.set(index, { ...rawConfig });
            } else {
                nextMonitorConfigs.set(index, {
                    enabled: false,
                    mode: effectiveGlobal.mode,
                    interval: effectiveGlobal.interval,
                    source: effectiveGlobal.source,
                    playlistId: effectiveGlobal.playlistId,
                    favoriteProbability: effectiveGlobal.favoriteProbability,
                    style: effectiveGlobal.style
                });
            }
        });

        this.monitorConfigs = nextMonitorConfigs;
    }

    private getEffectiveConfigForMonitor(monitorIndex: number): MonitorRotationConfig | GlobalRotationConfig {
        if (monitorIndex === -1) {
            return this.globalRotationConfig;
        }
        const monitorConf = this.monitorConfigs.get(monitorIndex);
        return monitorConf && monitorConf.enabled ? monitorConf : this.globalRotationConfig;
    }

    public async refreshActiveRotationRule(port: number): Promise<{
        idChanged: boolean;
        stateChanged: boolean;
        activeRule: ActiveRotationRuleInfo | null;
    }> {
        if (this.activeFetchSettingsPromise) {
            await this.activeFetchSettingsPromise;
        }

        const result = await this.fetchActiveRotationRule(port);
        if (!result.ok) {
            return {
                idChanged: false,
                stateChanged: false,
                activeRule: this.activeRule
            };
        }

        const nextRule = result.rule;
        const prevId = this.lastActiveRuleId;
        const nextId = nextRule ? nextRule.id : null;
        const idChanged = prevId !== nextId;
        const stateChanged = !this.isSameRuleState(this.activeRule, nextRule);

        this.activeRule = nextRule;
        this.lastActiveRuleId = nextId;

        if (stateChanged) {
            if (nextRule) {
                console.log(`[Rotation Coordinator] Applying active scheduled rule override: "${nextRule.name}"`);
            } else if (prevId !== null) {
                console.log('[Rotation Coordinator] Active scheduled rule expired; restoring global defaults.');
            }

            if (!this.hasLoadedBaseSettings) {
                this.baseGlobalConfig = { ...this.globalRotationConfig };
                const snapshotMonitors = new Map<number, MonitorRotationConfig>();
                this.monitorConfigs.forEach((cfg, idx) => {
                    snapshotMonitors.set(idx, { ...cfg });
                });
                this.baseMonitorConfigs = snapshotMonitors;
                this.hasLoadedBaseSettings = true;
            }

            this.recomputeEffectiveConfigs();
            this.onMenuUpdateCallback?.();
        }

        return { idChanged, stateChanged, activeRule: nextRule };
    }

    private startScheduleBoundaryCheck(port: number): void {
        this.clearScheduleTimers();
        if (!this.isSupported || this.isStopped) {
            return;
        }

        const msUntilNextMinute =
            SCHEDULE_CHECK_INTERVAL_MS - (Date.now() % SCHEDULE_CHECK_INTERVAL_MS) + SCHEDULE_BOUNDARY_BUFFER_MS;

        this.scheduleAlignTimeout = setTimeout(() => {
            this.scheduleAlignTimeout = null;
            if (this.isStopped || this.context.isQuitting()) {
                return;
            }
            void this.checkScheduleBoundary(port);
            this.scheduleCheckInterval = setInterval(() => {
                if (this.isStopped || this.context.isQuitting()) {
                    return;
                }
                void this.checkScheduleBoundary(port);
            }, SCHEDULE_CHECK_INTERVAL_MS);
        }, msUntilNextMinute);
    }

    private clearScheduleTimers(): void {
        if (this.scheduleAlignTimeout) {
            clearTimeout(this.scheduleAlignTimeout);
            this.scheduleAlignTimeout = null;
        }
        if (this.scheduleCheckInterval) {
            clearInterval(this.scheduleCheckInterval);
            this.scheduleCheckInterval = null;
        }
    }

    public async checkScheduleBoundary(port: number): Promise<void> {
        if (this.isStopped || this.globalRotationConfig.paused || getPowerStateSuspended()) {
            return;
        }

        const { idChanged } = await this.refreshActiveRotationRule(port);
        if (!idChanged) {
            return;
        }

        const displays = await getOrderedDisplays();
        if (displays.length === 0) {
            if (this.globalRotationConfig.mode === 'native') {
                await this.triggerNativeRotation(port, -1, true);
            }
            return;
        }

        for (const display of displays) {
            const config = this.monitorConfigs.get(display.index);
            const isOverride = Boolean(config && config.enabled);
            if (!isOverride && this.globalRotationConfig.mode === 'native') {
                await this.triggerNativeRotation(port, display.index, true);
            }
        }
    }

    public async fetchRotationSettings(port: number): Promise<boolean> {
        if (this.activeFetchSettingsPromise) {
            this.pendingRefetchSettingsPort = port;
            return this.activeFetchSettingsPromise.then(async (prevOk) => {
                if (this.pendingRefetchSettingsPort !== null && !this.isStopped) {
                    const nextPort = this.pendingRefetchSettingsPort;
                    this.pendingRefetchSettingsPort = null;
                    return this.fetchRotationSettings(nextPort);
                }
                return prevOk;
            });
        }
        this.activeFetchSettingsPromise = this.doFetchRotationSettings(port).finally(() => {
            this.activeFetchSettingsPromise = null;
        });
        return this.activeFetchSettingsPromise;
    }

    private async doFetchRotationSettings(port: number): Promise<boolean> {
        const displays = await getOrderedDisplays();
        this.updateConnectedMonitorIndices(displays);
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

                            const parsedGlobalFav = parseFloat(String(getVal('favorite_rotation_probability', '0.4')));
                            this.baseGlobalConfig = {
                                mode: String(getVal('wallpaper_rotation_mode', 'displayfusion')) as any,
                                interval: parseInt(String(getVal('wallpaper_rotation_interval', '15')), 10) || 15,
                                source: String(getVal('wallpaper_rotation_source', 'entire_library')) as any,
                                playlistId: String(getVal('wallpaper_rotation_playlist_id', '')),
                                favoriteProbability: Number.isNaN(parsedGlobalFav) ? 0.4 : parsedGlobalFav,
                                style: String(getVal('wallpaper_rotation_style', 'fill')) as any,
                                paused: String(getVal('wallpaper_rotation_paused', 'false')) === 'true'
                            };
                            this.rotationNotificationsEnabled = String(getVal('wallpaper_rotation_notifications_enabled', 'true')) !== 'false';

                            const baseMonitors = new Map<number, MonitorRotationConfig>();
                            displays.forEach((display) => {
                                const index = display.index;
                                const overrideVal = getVal(`monitor_${index}_override_enabled`, false);
                                const overrideEnabled = overrideVal === true || String(overrideVal) === 'true';
                                const parsedMonFav = parseFloat(
                                    String(getVal(`monitor_${index}_favorite_rotation_probability`, String(this.baseGlobalConfig.favoriteProbability)))
                                );

                                baseMonitors.set(index, {
                                    enabled: overrideEnabled,
                                    mode: String(getVal(`monitor_${index}_wallpaper_rotation_mode`, this.baseGlobalConfig.mode)) as any,
                                    interval: parseInt(String(getVal(`monitor_${index}_wallpaper_rotation_interval`, String(this.baseGlobalConfig.interval))), 10) || 15,
                                    source: String(getVal(`monitor_${index}_wallpaper_rotation_source`, this.baseGlobalConfig.source)) as any,
                                    playlistId: String(getVal(`monitor_${index}_wallpaper_rotation_playlist_id`, this.baseGlobalConfig.playlistId)),
                                    favoriteProbability: Number.isNaN(parsedMonFav) ? 0.4 : parsedMonFav,
                                    style: String(getVal(`monitor_${index}_wallpaper_rotation_style`, this.baseGlobalConfig.style)) as any
                                });
                            });
                            this.baseMonitorConfigs = baseMonitors;
                            this.hasLoadedBaseSettings = true;

                            this.fetchCurrentWallpaperInfo(port);

                            void this.fetchActiveRotationRule(port).then((result) => {
                                if (result.ok) {
                                    if (result.rule) {
                                        console.log(`[Rotation Coordinator] Applying active scheduled rule override: "${result.rule.name}"`);
                                    }
                                    this.activeRule = result.rule;
                                    this.lastActiveRuleId = result.rule ? result.rule.id : null;
                                }
                                this.recomputeEffectiveConfigs();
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
        const generation = ++this.setupTimersGeneration;
        this.nativeRotationTimers.forEach((timer) => clearInterval(timer));
        this.nativeRotationTimers.clear();
        this.pendingTriggerMonitors.clear();
        this.pendingMonitorTimeouts.forEach((timeout) => clearTimeout(timeout));
        this.pendingMonitorTimeouts.clear();

        if (!this.isSupported || this.isStopped) {
            return;
        }

        if (this.globalRotationConfig.paused || getPowerStateSuspended()) {
            console.log('[Rotation Coordinator] Native rotation timers bypassed (paused or system suspended).');
            return;
        }

        const displays = await getOrderedDisplays();
        if (
            generation !== this.setupTimersGeneration ||
            this.isStopped ||
            this.globalRotationConfig.paused ||
            getPowerStateSuspended()
        ) {
            console.log('[Rotation Coordinator] Aborting timer setup (state changed while enumerating displays).');
            return;
        }
        if (this.updateConnectedMonitorIndices(displays)) {
            this.onMenuUpdateCallback?.();
        }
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

    public async triggerNativeRotation(
        port: number,
        monitorIndex: number,
        skipRuleRefresh = false,
        allowWhenPaused = false
    ): Promise<void> {
        if (this.isStopped || (!allowWhenPaused && this.globalRotationConfig.paused)) {
            console.log(`[Rotation Coordinator] Rotation skipped (stopped or paused) for Monitor ${monitorIndex === -1 ? 'All' : monitorIndex + 1}.`);
            return;
        }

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

        if (!skipRuleRefresh) {
            await this.refreshActiveRotationRule(port);
        }

        if (this.isStopped || (!allowWhenPaused && this.globalRotationConfig.paused)) {
            console.log(`[Rotation Coordinator] Rotation skipped after async checks (stopped or paused) for Monitor ${monitorIndex === -1 ? 'All' : monitorIndex + 1}.`);
            return;
        }

        if (monitorIndex === -1) {
            const displays = await getOrderedDisplays();
            for (const display of displays) {
                await this.triggerNativeRotation(port, display.index, true, allowWhenPaused);
            }
            return;
        }

        console.log(`[Rotation Coordinator] Triggering native rotation for Monitor ${monitorIndex + 1}...`);

        const config = this.getEffectiveConfigForMonitor(monitorIndex);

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
            } else {
                await this.refreshActiveRotationRule(port);
            }

            const displays = await getOrderedDisplays();
            const plan = planSkip(targetMonitor, this.globalRotationConfig, this.monitorConfigs, displays);

            if (plan.invokeDisplayFusion) {
                void this.dfService.nextImage();
            }

            for (const monIdx of plan.nativeMonitors) {
                await this.triggerNativeRotation(port, monIdx, true, true);
            }
        });
    }

    public handleRotationEvent(port: number, image: any, targetMonitor: string, eventData?: any): void {
        console.log(`[Rotation Coordinator] Rotation event for image ID ${image?.id || eventData?.vault_image_id || 'remote'} on target monitor: ${targetMonitor}`);

        if (image) {
            if (typeof image.id === 'number') {
                if (targetMonitor === 'all') {
                    this.activeMonitorImageIds.set('global', image.id);
                    if (this.connectedMonitorIndices && this.connectedMonitorIndices.size > 0) {
                        this.connectedMonitorIndices.forEach((idx) => {
                            this.activeMonitorImageIds.set(String(idx), image.id);
                        });
                    }
                } else {
                    this.activeMonitorImageIds.set(targetMonitor, image.id);
                }
            }
            const title = image.set_title || image.filename || 'Wallpaper';
            const creators = image.creator_names || [];
            const author = Array.isArray(creators) && creators.length > 0 ? creators.join(', ') : 'Unknown Creator';

            if (this.connectedMonitorIndices === null) {
                void this.syncConnectedMonitors().finally(() => {
                    this.notifyWallpaperUpdate(targetMonitor, title, author);
                });
            } else {
                this.notifyWallpaperUpdate(targetMonitor, title, author);
            }
        } else if (eventData?.is_cross_vault) {
            const title = `Remote Wallpaper (${eventData.vault_id})`;
            const author = `Vault Image #${eventData.vault_image_id}`;

            if (this.connectedMonitorIndices === null) {
                void this.syncConnectedMonitors().finally(() => {
                    this.notifyWallpaperUpdate(targetMonitor, title, author);
                });
            } else {
                this.notifyWallpaperUpdate(targetMonitor, title, author);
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
            const config = this.getEffectiveConfigForMonitor(monitorIdx);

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
        const config = this.getEffectiveConfigForMonitor(monitorIndex);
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
            this.startScheduleBoundaryCheck(port);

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

    private getActiveImageId(): number | null {
        const globalId = this.activeMonitorImageIds.get('global');
        if (typeof globalId === 'number') return globalId;

        const numericKeys = Array.from(this.activeMonitorImageIds.keys())
            .filter((k) => !isNaN(parseInt(k, 10)) && this.isMonitorConnected(k))
            .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

        for (const key of numericKeys) {
            const id = this.activeMonitorImageIds.get(key);
            if (typeof id === 'number') return id;
        }
        return null;
    }

    private showSimpleNotification(title: string, body: string): void {
        try {
            if (!Notification.isSupported() || !this.rotationNotificationsEnabled) return;
            const notification = new Notification({ title, body, silent: true });
            notification.show();
        } catch (err) {
            console.error('[Rotation Coordinator] Failed to show notification:', err);
        }
    }

    private httpGetJson<T>(port: number, requestPath: string): Promise<{ statusCode: number; data: T | null }> {
        return new Promise((resolve) => {
            const req = http.get(`http://127.0.0.1:${port}${requestPath}`, (res) => {
                let raw = '';
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    const statusCode = res.statusCode ?? 0;
                    if (statusCode < 200 || statusCode >= 300) {
                        resolve({ statusCode, data: null });
                        return;
                    }
                    try {
                        resolve({ statusCode, data: JSON.parse(raw) as T });
                    } catch {
                        resolve({ statusCode, data: null });
                    }
                });
            });
            req.on('error', () => {
                resolve({ statusCode: 0, data: null });
            });
        });
    }

    private httpSendJson<T>(
        port: number,
        method: 'POST' | 'PUT' | 'PATCH',
        requestPath: string,
        body: Record<string, unknown>
    ): Promise<{ statusCode: number; data: T | null }> {
        const payload = JSON.stringify(body);
        return new Promise((resolve) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: requestPath,
                method,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                },
            }, (res) => {
                let raw = '';
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    const statusCode = res.statusCode ?? 0;
                    if (statusCode < 200 || statusCode >= 300) {
                        resolve({ statusCode, data: null });
                        return;
                    }
                    try {
                        resolve({ statusCode, data: raw ? (JSON.parse(raw) as T) : null });
                    } catch {
                        resolve({ statusCode, data: null });
                    }
                });
            });
            req.on('error', () => {
                resolve({ statusCode: 0, data: null });
            });
            req.write(payload);
            req.end();
        });
    }

    private async resolveCurrentImageId(port: number): Promise<number | null> {
        const cached = this.getActiveImageId();
        if (cached !== null) return cached;

        const current = await this.httpGetJson<{ id?: number }>(port, '/api/rotation-history/current');
        if (current.data && typeof current.data.id === 'number') {
            this.activeMonitorImageIds.set('global', current.data.id);
            return current.data.id;
        }
        return null;
    }

    public async previousWallpaper(port?: number): Promise<{ success: boolean; error?: string }> {
        const targetPort = port || this.activeSsePort || this.context.getBackendPort() || DEFAULT_PORT;
        void this.context.logToCombined(`[Hotkey] Navigating to previous wallpaper on port ${targetPort}...`);

        const historyRes = await this.httpGetJson<Array<{ id: number; filename?: string }>>(
            targetPort,
            '/api/rotation-history/history'
        );
        const history = Array.isArray(historyRes.data) ? historyRes.data : [];
        if (history.length === 0) {
            return { success: false, error: 'No previous wallpaper in history' };
        }

        const activeId = await this.resolveCurrentImageId(targetPort);
        const previous = activeId !== null
            ? history.find((item) => item.id !== activeId)
            : history.length > 1
                ? history[1]
                : undefined;

        if (!previous) {
            return { success: false, error: 'No previous wallpaper available' };
        }

        const style = this.globalRotationConfig.style || 'fill';
        const setRes = await this.httpSendJson(
            targetPort,
            'POST',
            '/api/rotation-history/set-wallpaper',
            {
                image_id: previous.id,
                target_monitor: 'all',
                style,
            }
        );

        if (setRes.statusCode < 200 || setRes.statusCode >= 300) {
            return { success: false, error: `Failed to restore previous wallpaper (HTTP ${setRes.statusCode})` };
        }

        this.activeMonitorImageIds.set('global', previous.id);
        if (this.globalRotationConfig.mode === 'native') {
            void this.applyNativeWallpaper(targetPort, previous, -1);
        }
        this.fetchCurrentWallpaperInfo(targetPort);
        return { success: true };
    }

    public async favoriteCurrentWallpaper(port?: number): Promise<{ success: boolean; isFavorite?: boolean; error?: string }> {
        const targetPort = port || this.activeSsePort || this.context.getBackendPort() || DEFAULT_PORT;
        const imageId = await this.resolveCurrentImageId(targetPort);
        if (imageId === null) {
            return { success: false, error: 'No active wallpaper to favorite' };
        }

        const currentRes = await this.httpGetJson<{ is_favorite?: boolean }>(targetPort, `/api/images/${imageId}`);
        if (!currentRes.data) {
            return { success: false, error: `Failed to load image ${imageId}` };
        }

        const nextFavorite = !currentRes.data.is_favorite;
        const patchRes = await this.httpSendJson<{ is_favorite?: boolean }>(
            targetPort,
            'PATCH',
            `/api/images/${imageId}`,
            { is_favorite: nextFavorite }
        );

        if (patchRes.statusCode < 200 || patchRes.statusCode >= 300) {
            return { success: false, error: `Failed to update favorite state (HTTP ${patchRes.statusCode})` };
        }

        void this.context.logToCombined(`[Hotkey] Image ${imageId} is_favorite set to ${nextFavorite}`);
        this.showSimpleNotification(
            nextFavorite ? 'Wallpaper Favorited' : 'Favorite Removed',
            nextFavorite ? 'Added current wallpaper to favorites.' : 'Removed current wallpaper from favorites.'
        );
        return { success: true, isFavorite: nextFavorite };
    }

    public async blacklistCurrentWallpaper(port?: number): Promise<{ success: boolean; error?: string }> {
        const targetPort = port || this.activeSsePort || this.context.getBackendPort() || DEFAULT_PORT;
        const imageId = await this.resolveCurrentImageId(targetPort);
        if (imageId === null) {
            return { success: false, error: 'No active wallpaper to blacklist' };
        }

        const patchRes = await this.httpSendJson(
            targetPort,
            'PATCH',
            `/api/images/${imageId}`,
            { is_blacklisted: true }
        );

        if (patchRes.statusCode < 200 || patchRes.statusCode >= 300) {
            return { success: false, error: `Failed to blacklist image (HTTP ${patchRes.statusCode})` };
        }

        void this.context.logToCombined(`[Hotkey] Image ${imageId} blacklisted; triggering skip.`);
        this.showSimpleNotification('Wallpaper Blacklisted', 'Blacklisted current wallpaper and skipping to next.');
        this.triggerSkipViaApi(targetPort);
        return { success: true };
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
        this.setupTimersGeneration++;
        this.pendingRefetchSettingsPort = null;
        this.clearScheduleTimers();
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
