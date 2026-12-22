/**
 * @file
 * Supervisor for Electron-managed self-contained local vault backends.
 * Spawns one backend process per registered local vault on a dynamic free port
 * bound to 127.0.0.1, tracks status/lock conflicts, and stops all processes on quit.
 */
import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

// Distinct from Uvicorn's STARTUP_FAILURE (3)
export const LOCK_CONFLICT_EXIT_CODE = 42;
const STARTUP_TIMEOUT_MS = 25000;
const HEALTH_POLL_INTERVAL_MS = 500;
const HEALTH_PING_TIMEOUT_MS = 1500;
const HTTP_STATUS_OK = 200;
const EXIT_REASON_WAIT_MS = 1000;
const GRACEFUL_KILL_TIMEOUT_MS = 3000;
const LOCK_CONFLICT_STDERR_MARKER = 'Vault is already open by another process';

export type LocalVaultRuntimeStatus = 'starting' | 'online' | 'offline' | 'folder-missing' | 'error';

export interface LocalVaultStatusEvent {
    vaultEntryId: string;
    status: LocalVaultRuntimeStatus;
    statusDetail?: string;
    port?: number;
}

interface ManagedProcess {
    vaultEntryId: string;
    vaultDir: string;
    port: number;
    process: ChildProcess | null;
    stopping: boolean;
    generation: number;
}

function killProcessTree(child: ChildProcess): void {
    const pid = child.pid;
    if (!pid) return;
    try {
        if (process.platform === 'win32') {
            const graceful = spawnSync('taskkill', ['/PID', String(pid), '/T'], {
                stdio: 'ignore',
                windowsHide: true,
                timeout: GRACEFUL_KILL_TIMEOUT_MS,
            });
            if (graceful.status !== 0) {
                spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
                    stdio: 'ignore',
                    windowsHide: true,
                });
            }
        } else {
            child.kill('SIGTERM');
        }
    } catch {
        try {
            child.kill();
        } catch {
            // ignore already exited process
        }
    }
}

export class LocalVaultSupervisor {
    private processes: Map<string, ManagedProcess> = new Map();
    private generations: Map<string, number> = new Map();
    private onStatusChange?: (event: LocalVaultStatusEvent) => void;
    private isQuitting = false;

    constructor(onStatusChange?: (event: LocalVaultStatusEvent) => void) {
        this.onStatusChange = onStatusChange;
    }

    public setStatusChangeHandler(handler: (event: LocalVaultStatusEvent) => void): void {
        this.onStatusChange = handler;
    }

    public getPort(vaultEntryId: string): number | undefined {
        return this.processes.get(vaultEntryId)?.port;
    }

    public isRunning(vaultEntryId: string): boolean {
        const entry = this.processes.get(vaultEntryId);
        return Boolean(entry && entry.process && !entry.process.killed && entry.process.exitCode === null);
    }

    private emit(event: LocalVaultStatusEvent): void {
        this.onStatusChange?.(event);
    }

    private nextGeneration(vaultEntryId: string): number {
        const next = (this.generations.get(vaultEntryId) ?? 0) + 1;
        this.generations.set(vaultEntryId, next);
        return next;
    }

    public async allocateFreePort(): Promise<number> {
        return new Promise((resolve, reject) => {
            const server = net.createServer();
            server.unref();
            server.on('error', reject);
            server.listen(0, '127.0.0.1', () => {
                const address = server.address();
                if (address && typeof address === 'object') {
                    const port = address.port;
                    server.close((err) => {
                        if (err) reject(err);
                        else resolve(port);
                    });
                } else {
                    server.close(() => reject(new Error('Failed to allocate free port')));
                }
            });
        });
    }

    public async checkFolderExists(vaultDir: string): Promise<boolean> {
        try {
            await fs.promises.access(vaultDir, fs.constants.R_OK);
            const stat = await fs.promises.stat(vaultDir);
            return stat.isDirectory();
        } catch {
            return false;
        }
    }

    private pingHealth(port: number): Promise<boolean> {
        return new Promise((resolve) => {
            const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: HEALTH_PING_TIMEOUT_MS }, (res) => {
                res.resume();
                resolve(res.statusCode === HTTP_STATUS_OK);
            });
            req.on('error', () => resolve(false));
            req.on('timeout', () => {
                req.destroy();
                resolve(false);
            });
        });
    }

    public async waitForHealthy(vaultEntryId: string, port: number, timeoutMs = STARTUP_TIMEOUT_MS): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (this.isQuitting) return false;
            const entry = this.processes.get(vaultEntryId);
            if (!entry || entry.stopping || (entry.process && entry.process.exitCode !== null)) {
                return false;
            }
            const ok = await this.pingHealth(port);
            if (ok) return true;
            await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
        }
        return false;
    }

    private resolveBackendSpawnConfig(): { command: string; backendPath: string; isBinary: boolean } {
        if (process.resourcesPath) {
            const prodBackendPath = path.join(process.resourcesPath, 'backend');
            const binaryPath = path.join(prodBackendPath, 'wallpaper-vault-backend.exe');
            if (fs.existsSync(binaryPath)) {
                return { command: binaryPath, backendPath: prodBackendPath, isBinary: true };
            }
        }
        const appPath = app?.getAppPath ? app.getAppPath() : process.cwd();
        const devBackendCandidates = [
            path.resolve(appPath, '..', 'backend'),
            path.resolve(process.cwd(), '..', 'backend'),
            path.resolve(process.cwd(), 'backend'),
        ];
        const backendPath = devBackendCandidates.find((p) => fs.existsSync(path.join(p, 'app', 'main.py')))
            || devBackendCandidates[0];
        return { command: 'uv', backendPath, isBinary: false };
    }

    public async start(vaultEntryId: string, vaultDir: string, vaultName?: string): Promise<{ port: number; healthy: boolean; error?: string }> {
        this.stop(vaultEntryId);
        const gen = this.nextGeneration(vaultEntryId);

        const exists = await this.checkFolderExists(vaultDir);
        if (this.isQuitting || this.generations.get(vaultEntryId) !== gen) {
            return { port: 0, healthy: false, error: 'Startup cancelled' };
        }
        if (!exists) {
            this.emit({
                vaultEntryId,
                status: 'folder-missing',
                statusDetail: `Folder not found: ${vaultDir}`,
            });
            return { port: 0, healthy: false, error: `Folder not found: ${vaultDir}` };
        }

        const resolvedDir = path.resolve(vaultDir);
        const dataDir = path.join(resolvedDir, '.wallpaper-vault');
        const logsDir = path.join(dataDir, 'logs');
        await fs.promises.mkdir(logsDir, { recursive: true });
        await fs.promises.mkdir(path.join(dataDir, 'thumbs'), { recursive: true });

        const port = await this.allocateFreePort();
        if (this.isQuitting || this.generations.get(vaultEntryId) !== gen) {
            return { port: 0, healthy: false, error: 'Startup cancelled' };
        }

        const logFilePath = path.join(logsDir, 'backend.log');
        const portStr = String(port);
        this.emit({ vaultEntryId, status: 'starting', port });

        const { command, backendPath, isBinary } = this.resolveBackendSpawnConfig();
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            VAULT_DIR: resolvedDir,
            PARENT_PID: String(process.pid),
            // Explicitly blank API_KEY so pydantic-settings does not load backend/.env's API_KEY
            API_KEY: '',
        };
        delete env.DATABASE_URL;
        if (vaultName) {
            env.VAULT_NAME = vaultName;
        } else {
            delete env.VAULT_NAME;
        }

        const child = isBinary
            ? spawn(command, ['--port', portStr, '--host', '127.0.0.1', '--vault-dir', resolvedDir], {
                cwd: backendPath,
                env,
                shell: false,
            })
            : spawn(
                command,
                ['run', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', portStr],
                {
                    cwd: backendPath,
                    env,
                    shell: process.platform === 'win32',
                }
            );

        const managed: ManagedProcess = {
            vaultEntryId,
            vaultDir: resolvedDir,
            port,
            process: child,
            stopping: false,
            generation: gen,
        };
        this.processes.set(vaultEntryId, managed);

        const logStream = fs.createWriteStream(logFilePath, { flags: 'a' });
        logStream.on('error', () => {
            // ignore log write failures (e.g. drive unplugged)
        });
        logStream.write(`[Supervisor] [${new Date().toISOString()}] Starting local vault backend on 127.0.0.1:${port} (dir=${resolvedDir})\n`);

        let sawLockConflict = false;
        const captureLockMarker = (chunk: Buffer) => {
            if (chunk.toString('utf-8').includes(LOCK_CONFLICT_STDERR_MARKER)) {
                sawLockConflict = true;
            }
        };
        child.stdout?.on('data', captureLockMarker);
        child.stderr?.on('data', captureLockMarker);
        child.stdout?.pipe(logStream);
        child.stderr?.pipe(logStream);

        let lastExitError: string | undefined;
        let closeResolve: (() => void) | undefined;
        const closePromise = new Promise<void>((resolve) => {
            closeResolve = resolve;
        });

        child.on('error', (err) => {
            lastExitError = err.message;
            logStream.write(`[Supervisor] [${new Date().toISOString()}] Spawn error: ${err.message}\n`);
            if (!managed.stopping && !this.isQuitting) {
                this.emit({
                    vaultEntryId,
                    status: 'error',
                    statusDetail: `Failed to spawn backend: ${err.message}`,
                    port,
                });
            }
        });

        child.on('close', (code) => {
            logStream.write(`[Supervisor] [${new Date().toISOString()}] Process exited with code ${code}\n`);
            logStream.end();
            managed.process = null;
            if (this.processes.get(vaultEntryId)?.generation === gen) {
                this.processes.delete(vaultEntryId);
            }
            if (!managed.stopping && !this.isQuitting) {
                if (code === LOCK_CONFLICT_EXIT_CODE || sawLockConflict) {
                    lastExitError = 'Vault is already open elsewhere';
                    this.emit({
                        vaultEntryId,
                        status: 'error',
                        statusDetail: 'Vault is already open elsewhere',
                        port,
                    });
                } else {
                    lastExitError = `Backend exited unexpectedly (code ${code})`;
                    this.emit({
                        vaultEntryId,
                        status: 'error',
                        statusDetail: lastExitError,
                        port,
                    });
                }
            }
            closeResolve?.();
        });

        const healthy = await this.waitForHealthy(vaultEntryId, port);
        if (healthy) {
            this.emit({ vaultEntryId, status: 'online', port });
            return { port, healthy: true };
        }

        const current = this.processes.get(vaultEntryId);
        if (current && current.generation === gen && current.process && current.process.exitCode === null && !current.stopping) {
            this.stop(vaultEntryId);
            const timeoutMsg = 'Backend timed out while starting';
            this.emit({ vaultEntryId, status: 'error', statusDetail: timeoutMsg, port });
            return { port, healthy: false, error: timeoutMsg };
        }

        // Wait briefly for 'close' handler to populate lastExitError
        await Promise.race([closePromise, new Promise((r) => setTimeout(r, EXIT_REASON_WAIT_MS))]);
        return { port, healthy: false, error: lastExitError || (sawLockConflict ? 'Vault is already open elsewhere' : 'Backend failed to start') };
    }

    public stop(vaultEntryId: string): void {
        this.nextGeneration(vaultEntryId);
        const entry = this.processes.get(vaultEntryId);
        if (!entry) return;
        entry.stopping = true;
        if (entry.process && entry.process.exitCode === null) {
            killProcessTree(entry.process);
        }
        this.processes.delete(vaultEntryId);
    }

    public async retry(vaultEntryId: string, vaultDir: string, vaultName?: string): Promise<{ port: number; healthy: boolean; error?: string }> {
        return await this.start(vaultEntryId, vaultDir, vaultName);
    }

    public stopAll(): void {
        this.isQuitting = true;
        for (const id of Array.from(this.processes.keys())) {
            this.stop(id);
        }
    }
}
