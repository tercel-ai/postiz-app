import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AiseeBusinessType, AiseeClient } from './aisee.client';

/**
 * getTaskDetail field mapping — in particular the `version` provenance field,
 * which the aisee payload carries as `version_name` (e.g. "12.0", the analysis
 * revision). It maps to OperationPlan.sourceTaskVersion (audit only; unrelated
 * to Engage). Regression guard for the null-sourceTaskVersion bug.
 */
describe('AiseeClient.getTaskDetail field mapping', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.AISEE_ORCHESTRATOR_URL = 'http://aisee.test';
    process.env.JWT_SECRET = 'test-secret';
  });
  afterEach(() => {
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  function stubFetch(payload: Record<string, unknown>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => payload }))
    );
  }

  it('resolves the latest tree without filtering away a newer unfinished analysis', async () => {
    const result = { code_web_analyzer: { keywords: ['latest'] } };
    stubFetch({ id: 'latest', user_id: 'user', product_id: 'proj', status: 'pending', version_name: '3.0', result });
    const response = await new AiseeClient().getLatestAnalysisTree('proj');
    expect(fetch).toHaveBeenCalledWith('http://aisee.test/task/product-latest-tasks/proj', expect.anything());
    expect(response).toMatchObject({ ok: true, task: { id: 'latest', status: 'pending', version: '3.0', result } });
  });

  it('retries a plan charge when the orchestrator returns a retryable error in HTTP 200', async () => {
    stubFetch({ success: false, error: 'Credit deduction conflict. Please retry.' });
    const client = new AiseeClient();
    const request = { userId: 'owner', taskId: 'operation_plan:plan', amount: '5', description: 'Plan' };
    expect(await client.deductCredits({
      ...request, data: { business_type: AiseeBusinessType.OPERATION_PLAN },
    })).toMatchObject({ success: false, retryable: true });
    expect(await client.deductCredits(request)).not.toHaveProperty('retryable');
  });

  it('uses the shared route with a funded amount for renewals and preserves the credit shortfall code', async () => {
    stubFetch({ success: false, code: 'RENEWAL_INSUFFICIENT_FUNDS', error: 'Not enough credits' });
    expect(await new AiseeClient().deductCredits({
      userId: 'owner', taskId: 'operation_plan:renewal', amount: '5', description: 'Plan',
      data: { business_type: AiseeBusinessType.OPERATION_PLAN, fundedRenewal: true },
    })).toMatchObject({ success: false, code: 'RENEWAL_INSUFFICIENT_FUNDS' });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'http://aisee.test/credit/deduct', expect.anything()
    );
    const init = vi.mocked(fetch).mock.calls[0][1];
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ billing_policy: 'funded_subscription', funded_amount: '5' });
    expect(body).not.toHaveProperty('amount');
  });

  it('keeps billing recoverable when older Core rejects the funded request without normal fallback', async () => {
    const request = vi.fn(async () => ({ ok: false, status: 422 }));
    vi.stubGlobal('fetch', request);
    const client = new AiseeClient();
    expect(await client.deductCredits({
      userId: 'owner', taskId: 'operation_plan:renewal', amount: '5', description: 'Plan',
      data: { business_type: AiseeBusinessType.OPERATION_PLAN, fundedRenewal: true },
    })).toMatchObject({ success: false, retryable: true, code: 'RENEWAL_BILLING_UNAVAILABLE' });
    expect(request).toHaveBeenCalledOnce();
  });

  it('recognizes the empty project response without treating it as an analysis', async () => {
    stubFetch({ success: false, message: 'No task found for this product' });
    expect(await new AiseeClient().getLatestAnalysisTree('proj')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('maps version_name -> version when version/task_version are absent', async () => {
    stubFetch({
      id: 't1',
      user_id: 'u1',
      product_id: 'p1',
      status: 'completed',
      result: { summary: 'x' },
      product_snapshot: { keywords: [] },
      url: 'https://x',
      version_name: '12.0',
    });

    const res = await new AiseeClient().getTaskDetail('t1');

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.task.version).toBe('12.0');
      expect(res.task.productId).toBe('p1');
    }
  });

  it('prefers an explicit version over version_name', async () => {
    stubFetch({
      id: 't1',
      user_id: 'u1',
      product_id: 'p1',
      status: 'completed',
      result: {},
      product_snapshot: {},
      version: 'v9',
      version_name: '12.0',
    });

    const res = await new AiseeClient().getTaskDetail('t1');
    if (res.ok) expect(res.task.version).toBe('v9');
  });
});
