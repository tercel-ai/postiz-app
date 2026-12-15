import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import { AiseeCreditService } from './aisee-credit.service';
import { AiseeBusinessType, AiseeClient, AiseeCostItem } from './aisee.client';

/**
 * `taskId` is unique on BillingRecord and, for callers that derive it from the
 * billed entity, it is the ONLY thing standing between a replayed call and a
 * double charge. Post overage does exactly that
 * (`postiz_post_overage_<postId>`): every re-save of the same post calls back
 * in with the same taskId. Production logged a stream of
 * "Unique constraint failed on the fields: (`taskId`)" — the create failed, was
 * logged, and the flow charged Aisee AGAIN with no local record.
 */
const COST_ITEMS: AiseeCostItem[] = [
  {
    type: 'text',
    amount: '25.000000',
    model: 'post_send',
    billing_mode: 'per_token',
    quantity: 0,
  },
];

const TASK_ID = 'postiz_post_overage_post-1';

function duplicateTaskIdError() {
  return new Prisma.PrismaClientKnownRequestError(
    'Unique constraint failed on the fields: (`taskId`)',
    { code: 'P2002', clientVersion: '5.0.0', meta: { target: ['taskId'] } }
  );
}

function createService(
  existing: { id: string; status: string; transactionId?: string | null; costItems?: string } | null
) {
  const billingRecordModel = {
    create: vi.fn().mockRejectedValue(duplicateTaskIdError()),
    findUnique: vi.fn().mockResolvedValue(existing),
    update: vi.fn().mockImplementation(async ({ where }: any) => ({ id: where.id })),
  };
  const aiseeClient = {
    deductCredits: vi.fn().mockResolvedValue({
      success: true,
      transactionId: 'tx-1',
    }),
    confirmDeduction: vi.fn().mockResolvedValue({ success: true }),
  };
  const service = new AiseeCreditService(
    aiseeClient as any,
    {} as any,
    { model: { billingRecord: billingRecordModel } } as any,
    {
      model: {
        userOrganization: { findFirst: vi.fn().mockResolvedValue({ userId: 'user-1' }) },
      },
    } as any,
    // PrismaTransaction — only the accrual path uses it. Throw rather than pass
    // an empty stub, so a future test that unexpectedly reaches accrual says so
    // instead of failing on an undefined property.
    {
      model: {
        $transaction: () => {
          throw new Error('idempotency tests must not reach the accrual path');
        },
      },
    } as any
  );
  return { service, billingRecordModel, aiseeClient };
}

describe('AiseeCreditService — duplicate taskId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['pending', 'success', 'skipped', 'internal'])(
    'skips the deduction when a %s record already exists for the task',
    async (status) => {
      const { service, aiseeClient } = createService({ id: 'rec-1', status });

      const result = await service.deductAndConfirm({
        userId: 'org-1',
        taskId: TASK_ID,
        businessType: AiseeBusinessType.POST_OVERAGE,
        description: 'Post overage',
        costItems: COST_ITEMS,
      });

      expect(result).toEqual({ success: true, skipped: true });
      expect(aiseeClient.deductCredits).not.toHaveBeenCalled();
      expect(aiseeClient.confirmDeduction).not.toHaveBeenCalled();
    }
  );

  // No money moved on a `failed` row, so the retry must go through — and reuse
  // the existing row rather than orphaning it.
  it('retries the deduction when the previous attempt failed', async () => {
    const { service, billingRecordModel, aiseeClient } = createService({
      id: 'rec-1',
      status: 'failed',
    });

    const result = await service.deductAndConfirm({
      userId: 'org-1',
      taskId: TASK_ID,
      businessType: AiseeBusinessType.POST_OVERAGE,
      description: 'Post overage',
      costItems: COST_ITEMS,
    });

    expect(result.success).toBe(true);
    expect(aiseeClient.deductCredits).toHaveBeenCalledOnce();
    expect(billingRecordModel.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rec-1' },
        data: expect.objectContaining({ status: 'pending', error: null }),
      })
    );
  });

  // Row gone / read failed: unknown state, so take the side that cannot
  // double-charge.
  it('skips the deduction when the existing record cannot be read', async () => {
    const { service, aiseeClient } = createService(null);

    const result = await service.deductAndConfirm({
      userId: 'org-1',
      taskId: TASK_ID,
      businessType: AiseeBusinessType.POST_OVERAGE,
      description: 'Post overage',
      costItems: COST_ITEMS,
    });

    expect(result).toEqual({ success: true, skipped: true });
    expect(aiseeClient.deductCredits).not.toHaveBeenCalled();
  });

  // A DB outage is NOT a duplicate — delivered work still has to be billed.
  it('still charges when the create fails for a non-uniqueness reason', async () => {
    const { service, billingRecordModel, aiseeClient } = createService(null);
    billingRecordModel.create.mockRejectedValue(new Error('connection reset'));

    const result = await service.deductAndConfirm({
      userId: 'org-1',
      taskId: TASK_ID,
      businessType: AiseeBusinessType.POST_OVERAGE,
      description: 'Post overage',
      costItems: COST_ITEMS,
    });

    expect(result.success).toBe(true);
    expect(aiseeClient.deductCredits).toHaveBeenCalledOnce();
    expect(billingRecordModel.findUnique).not.toHaveBeenCalled();
  });
});

/**
 * The retry path. `reconcileAwaitedDeduction` is only ever reached for a row
 * that exists with NO transactionId — i.e. the charge provably never completed
 * (a crash or a DB error between the create and the Aisee call). Its whole job
 * is to charge it now. The conservative duplicate default is exactly wrong
 * here: it would classify that `pending` row as already billed, return a
 * skipped response, and — because the caller (operation-plan `_reconcilePending`)
 * treats skipped as success — promote the plan to READY, materialize its posts,
 * and leave the taskId permanently occupied so nothing could ever bill it.
 */
describe('AiseeCreditService.reconcileAwaitedDeduction — retrying an unbilled task', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const RECONCILE_OPTS = {
    userId: 'org-1',
    taskId: 'operation_plan:plan-1',
    businessType: AiseeBusinessType.OPERATION_PLAN,
    description: 'Generate operation plan',
  };

  it('does not count a concurrent initial deduction as a confirmed charge', async () => {
    const { service, aiseeClient } = createService({
      id: 'rec-1', status: 'pending', transactionId: null, costItems: JSON.stringify(COST_ITEMS),
    });
    await expect((service as any).deductWithItems(RECONCILE_OPTS, COST_ITEMS, true))
      .rejects.toThrow('Reconcile the existing record');
    expect(aiseeClient.deductCredits).not.toHaveBeenCalled();
  });

  it('charges a pending row instead of reporting it as already billed', async () => {
    const { service, billingRecordModel, aiseeClient } = createService({
      id: 'rec-1',
      status: 'pending',
      transactionId: null,
      costItems: JSON.stringify(COST_ITEMS),
    });

    const result = await service.reconcileAwaitedDeduction(RECONCILE_OPTS);

    expect(aiseeClient.deductCredits).toHaveBeenCalledOnce();
    expect(result?.deduction).toEqual(
      expect.objectContaining({ success: true, transactionId: 'tx-1' })
    );
    expect(result?.deduction.skipped).toBeUndefined();
    // The existing row is reused, not orphaned.
    expect(billingRecordModel.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'rec-1' } })
    );
  });

  it('still charges when the duplicate row cannot be read back', async () => {
    const { service, billingRecordModel, aiseeClient } = createService({
      id: 'rec-1',
      status: 'pending',
      transactionId: null,
      costItems: JSON.stringify(COST_ITEMS),
    });
    // First read (reconcileAwaitedDeduction's own lookup) succeeds; the second
    // one — inside the duplicate handler — fails.
    billingRecordModel.findUnique
      .mockResolvedValueOnce({
        id: 'rec-1',
        status: 'pending',
        transactionId: null,
        costItems: JSON.stringify(COST_ITEMS),
      })
      .mockRejectedValueOnce(new Error('connection reset'));

    const result = await service.reconcileAwaitedDeduction(RECONCILE_OPTS);

    expect(aiseeClient.deductCredits).toHaveBeenCalledOnce();
    expect(result?.deduction.success).toBe(true);
  });

  it.each(['success', 'skipped', 'internal'])(
    'does NOT re-charge a %s row',
    async (status) => {
      const { service, aiseeClient } = createService({
        id: 'rec-1',
        status,
        transactionId: null,
        costItems: JSON.stringify(COST_ITEMS),
      });

      const result = await service.reconcileAwaitedDeduction(RECONCILE_OPTS);

      expect(aiseeClient.deductCredits).not.toHaveBeenCalled();
      expect(result?.deduction).toEqual({ success: true, skipped: true });
    }
  );

  it('confirms instead of re-deducting when the row already has a transactionId', async () => {
    const { service, aiseeClient } = createService({
      id: 'rec-1',
      status: 'success',
      transactionId: 'tx-existing',
      costItems: JSON.stringify(COST_ITEMS),
    });

    const result = await service.reconcileAwaitedDeduction(RECONCILE_OPTS);

    expect(aiseeClient.deductCredits).not.toHaveBeenCalled();
    expect(aiseeClient.confirmDeduction).toHaveBeenCalledWith({
      taskId: RECONCILE_OPTS.taskId,
      status: 'success',
    });
    expect(result?.deduction.transactionId).toBe('tx-existing');
  });

  // The default (non-retry) callers must keep the conservative behaviour: a
  // post re-saved while a sibling charge is in flight must not be charged twice.
  it('leaves the default duplicate policy untouched for non-retry callers', async () => {
    const { service, aiseeClient } = createService({ id: 'rec-1', status: 'pending' });

    const result = await service.deductAndConfirm({
      userId: 'org-1',
      taskId: TASK_ID,
      businessType: AiseeBusinessType.POST_OVERAGE,
      description: 'Post overage',
      costItems: COST_ITEMS,
    });

    expect(result).toEqual({ success: true, skipped: true });
    expect(aiseeClient.deductCredits).not.toHaveBeenCalled();
  });
});


/**
 * The other way the create can fail, and the one that used to cost money: a
 * SCHEMA error. Every write path now names the four denormalised token columns, so
 * a build deployed ahead of `prisma db push` cannot write a billing row — and the
 * generic catch used to log "proceeding" and charge Aisee anyway, leaving the user
 * debited with no local record and therefore no taskId row to stop the retry
 * charging again.
 */
function schemaErrorService(code: string) {
  const billingRecordModel = {
    create: vi.fn().mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError(
        `The column \`BillingRecord.totalTokens\` does not exist in the current database.`,
        { code, clientVersion: '5.0.0', meta: { column: 'totalTokens' } }
      )
    ),
    findUnique: vi.fn(),
    update: vi.fn(),
  };
  const aiseeClient = {
    deductCredits: vi.fn().mockResolvedValue({ success: true, transactionId: 'tx-1' }),
    confirmDeduction: vi.fn().mockResolvedValue({ success: true }),
  };
  const service = new AiseeCreditService(
    aiseeClient as any,
    {} as any,
    { model: { billingRecord: billingRecordModel } } as any,
    {
      model: {
        userOrganization: { findFirst: vi.fn().mockResolvedValue({ userId: 'user-1' }) },
      },
    } as any,
    {
      model: {
        $transaction: () => {
          throw new Error('schema-error tests must not reach the accrual path');
        },
      },
    } as any
  );
  return { service, billingRecordModel, aiseeClient };
}

const deduct = (service: AiseeCreditService) =>
  service.deductAndConfirm({
    userId: 'org-1',
    taskId: TASK_ID,
    businessType: AiseeBusinessType.POST_OVERAGE,
    description: 'Post overage',
    costItems: COST_ITEMS,
  });

describe('AiseeCreditService — schema error on the billing record', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['P2021', 'P2022'])(
    'refuses to charge when the create fails with %s',
    async (code) => {
      const { service, aiseeClient } = schemaErrorService(code);

      const result = await deduct(service);

      // The money assertion: no local row was written, so nothing may be charged.
      expect(aiseeClient.deductCredits).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.error).toBe('billing_record_schema_error');
    }
  );

  // retryable distinguishes "a migration fixes this" from "the user is out of
  // credits". Callers that record a TERMINAL failure (operation-plan writes
  // BILLING_FAILED, which nothing reconciles) must not burn the work on the first.
  it('marks the refusal retryable', async () => {
    const { service } = schemaErrorService('P2022');

    expect((await deduct(service)).retryable).toBe(true);
  });

  // P2010 is Prisma's generic "raw query failed" and carries transient Postgres
  // codes (deadlock, serialization, statement timeout). It cannot reach this catch
  // — the create goes through the query builder — but if it ever did, refusing
  // would throw away a charge a retry would have completed.
  it('still charges past a non-structural create failure', async () => {
    const { service, aiseeClient } = schemaErrorService('P2010');

    const result = await deduct(service);

    expect(aiseeClient.deductCredits).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
  });
});

it('treats a lost plan deduction response as uncertain and keeps the same task id', async () => {
  vi.stubEnv('AISEE_ORCHESTRATOR_URL', 'http://aisee.test');
  vi.stubEnv('JWT_SECRET', 'test-secret');
  const fetcher = vi.fn().mockRejectedValue(new Error('response lost'));
  vi.stubGlobal('fetch', fetcher);
  try {
    const result = await new AiseeClient().deductCredits({
      taskId: 'operation_plan:p', userId: 'u', amount: '1', description: 'plan',
      data: { business_type: AiseeBusinessType.OPERATION_PLAN },
    });
    expect(result).toMatchObject({ success: false, retryable: true });
    expect(JSON.parse(fetcher.mock.calls[0][1].body).task_id).toBe('operation_plan:p');
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
