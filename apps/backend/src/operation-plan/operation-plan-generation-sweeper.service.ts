import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { OperationPlanService } from '@gitroom/nestjs-libraries/database/prisma/operation-plan/operation-plan.service';

// Re-drives operation-plan rows stuck in GENERATING — the background generate +
// bill job never advanced them past the initial stub (worker crash, interrupted
// deploy). Mirrors OperationPlanReconciliationService (setInterval on boot), but
// for the GENERATING stage rather than BILLING_PENDING.
@Injectable()
export class OperationPlanGenerationSweeperService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(OperationPlanGenerationSweeperService.name);
  private timer?: NodeJS.Timeout;
  private renewalTimer?: NodeJS.Timeout;

  constructor(private readonly operationPlanService: OperationPlanService) {}

  onApplicationBootstrap(): void {
    const intervalMs = Number(
      process.env.OPERATION_PLAN_GENERATION_SWEEP_INTERVAL_MS ?? 60_000
    );
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    // Active generation renews its timestamp. Only a worker that claims
    // the observed stale version may drive recovery.
    const staleMs = Number(
      process.env.OPERATION_PLAN_GENERATION_STALE_MS ?? 1_200_000
    );
    let renewing = false;
    const renew = () => {
      if (!renewing) {
        renewing = true;
        this.operationPlanService.renewDuePlans()
          .catch((error) => this.logger.warn('Plan renewal sweep failed', error))
          .finally(() => { renewing = false; });
      }
    };
    renew();
    this.renewalTimer = setInterval(renew, 15 * 60_000);
    this.renewalTimer.unref();
    const run = () => {
      this.operationPlanService.resumeStuckGenerations(staleMs).catch((error) => {
        this.logger.error(
          'Operation plan generation sweep failed',
          error instanceof Error ? error.stack : error
        );
      });
    };
    run();
    this.timer = setInterval(run, intervalMs);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.renewalTimer) clearInterval(this.renewalTimer);
  }
}
