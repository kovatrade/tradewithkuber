import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AuthService } from './auth.service';

/** Every week (from Saturday 00:00 IST) all demo accounts are signed out and reset; checked every 10 minutes. */
@Injectable()
export class DemoRefreshService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('DemoRefresh');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly auth: AuthService) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return; // tests call run() directly
    this.timer = setInterval(() => void this.run(), 10 * 60_000);
    setTimeout(() => void this.run(), 60_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async run(now = new Date()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const n = await this.auth.refreshDemoAccountsForWeek(now);
      if (n) this.log.log(`Weekly demo refresh: ${n} demo account(s) signed out and reset`);
      return n;
    } catch (e) {
      this.log.error(`Weekly demo refresh failed: ${(e as Error).message}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}
