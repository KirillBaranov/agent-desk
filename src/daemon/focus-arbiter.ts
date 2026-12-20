import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface FrontmostAppController {
  getFrontmostApp(): Promise<string | null>;
  activateApp(appName: string): Promise<void>;
}

const defaultMacController: FrontmostAppController = {
  async getFrontmostApp(): Promise<string | null> {
    if (process.platform !== 'darwin') return null;
    try {
      const { stdout } = await execFileAsync('osascript', [
        '-e',
        'tell application "System Events" to get name of first application process whose frontmost is true',
      ]);
      const name = stdout.trim();
      return name || null;
    } catch {
      return null;
    }
  },
  async activateApp(appName: string): Promise<void> {
    if (process.platform !== 'darwin' || !appName) return;
    try {
      const escaped = appName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      await execFileAsync('osascript', [
        '-e',
        `tell application "${escaped}" to activate`,
      ]);
    } catch {
      // Best-effort restore only.
    }
  },
};

export interface FocusArbiterOptions {
  controller?: FrontmostAppController;
  restoreFrontmost?: boolean;
  onChange?: (owner: string | null, queueLength: number) => void;
}

/**
 * Serializes foreground desktop actions across all connected agents so
 * two agents never steal focus from each other simultaneously, and restores
 * the user's previous frontmost macOS app when the lease completes.
 */
export class FocusArbiter {
  private readonly controller: FrontmostAppController;
  private readonly restoreFrontmost: boolean;
  private readonly onChange?: (owner: string | null, queueLength: number) => void;

  private activeOwner: string | null = null;
  private queue: Array<{
    sessionId: string;
    run: () => Promise<void>;
  }> = [];
  private draining = false;

  constructor(options: FocusArbiterOptions = {}) {
    this.controller = options.controller ?? defaultMacController;
    this.restoreFrontmost = options.restoreFrontmost ?? true;
    this.onChange = options.onChange;
  }

  getOwner(): string | null {
    return this.activeOwner;
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  withFocusLease<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        sessionId,
        run: async () => {
          this.activeOwner = sessionId;
          this.onChange?.(this.activeOwner, this.queue.length);

          let previousApp: string | null = null;
          if (this.restoreFrontmost) {
            previousApp = await this.controller.getFrontmostApp();
          }

          try {
            const value = await fn();
            resolve(value);
          } catch (err) {
            reject(err);
          } finally {
            if (this.restoreFrontmost && previousApp) {
              const afterApp = await this.controller.getFrontmostApp();
              if (afterApp && afterApp !== previousApp) {
                await this.controller.activateApp(previousApp);
              }
            }
            this.activeOwner = null;
            this.onChange?.(this.activeOwner, this.queue.length);
          }
        },
      });
      this.onChange?.(this.activeOwner, this.queue.length);
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        await next.run();
      }
    } finally {
      this.draining = false;
    }
  }
}
