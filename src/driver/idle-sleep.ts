import { spawn } from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';

export interface IdleSleepChildHandle {
  pid?: number;
  unref?: () => void;
  kill: (signal?: NodeJS.Signals) => boolean;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface IdleSleepCoordinatorOptions {
  platform?: NodeJS.Platform;
  pid?: number;
  enabled?: boolean;
  spawnFn?: (command: string, args: string[]) => IdleSleepChildHandle | null;
}

function defaultSpawnInhibitor(command: string, args: string[]): IdleSleepChildHandle | null {
  try {
    const child = spawn(command, args, {
      stdio: 'ignore',
      detached: false,
    });
    child.unref?.();
    return child;
  } catch {
    return null;
  }
}

function resolveInhibitorCommand(platform: NodeJS.Platform, pid: number): { command: string; args: string[] } | null {
  if (platform === 'darwin') {
    return {
      command: 'caffeinate',
      args: ['-i', '-w', String(pid)],
    };
  }
  if (platform === 'linux' && fs.existsSync('/run/systemd/system')) {
    return {
      command: 'systemd-inhibit',
      args: [
        '--what=idle',
        '--who=xioflow',
        '--why=Persistent execution active',
        '--mode=block',
        'tail',
        '-f',
        '/dev/null',
      ],
    };
  }
  return null;
}

/**
 * Reference-counted best-effort OS idle-sleep inhibitor (`caffeinate -i -w` on macOS).
 * Prevents idle system suspend while autonomous long-horizon rounds or waits run,
 * while allowing display sleep and screen lock. All errors are swallowed cleanly.
 */
export class IdleSleepCoordinator {
  private readonly platform: NodeJS.Platform;
  private readonly pid: number;
  private readonly enabled: boolean;
  private readonly spawnFn: (command: string, args: string[]) => IdleSleepChildHandle | null;
  private readonly activeTokens = new Set<symbol>();
  private child: IdleSleepChildHandle | null = null;
  private closed = false;

  public constructor(options: IdleSleepCoordinatorOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.pid = options.pid ?? process.pid;
    this.enabled = options.enabled ?? true;
    this.spawnFn = options.spawnFn ?? defaultSpawnInhibitor;
  }

  public acquire(reason?: string): () => void {
    if (this.closed) {
      return () => {};
    }
    const token = Symbol(reason ?? 'idle-sleep-guard');
    this.activeTokens.add(token);
    if (this.activeTokens.size === 1 && this.enabled) {
      this.ensureStarted();
    }
    return () => {
      this.release(token);
    };
  }

  public getRefCount(): number {
    return this.activeTokens.size;
  }

  public isActive(): boolean {
    return this.child !== null;
  }

  public close(): void {
    this.closed = true;
    this.activeTokens.clear();
    this.stopChild();
  }

  private release(token: symbol): void {
    if (!this.activeTokens.delete(token)) {
      return;
    }
    if (this.activeTokens.size === 0) {
      this.stopChild();
    }
  }

  private ensureStarted(): void {
    if (this.child || this.closed || !this.enabled) {
      return;
    }
    const spec = resolveInhibitorCommand(this.platform, this.pid);
    if (!spec) {
      return;
    }
    try {
      const child = this.spawnFn(spec.command, spec.args);
      if (!child) {
        return;
      }
      this.child = child;
      child.on?.('error', () => {
        if (this.child === child) {
          this.child = null;
        }
      });
      child.on?.('exit', () => {
        if (this.child === child) {
          this.child = null;
        }
      });
    } catch {
      this.child = null;
    }
  }

  private stopChild(): void {
    const child = this.child;
    if (!child) {
      return;
    }
    this.child = null;
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already-exited inhibitor processes.
    }
  }
}
