import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { sign } from 'jsonwebtoken';
import { randomBytes } from 'crypto';

// ---------------------------------------------------------------------------
// Business type constants — align with Aisee analytics categories
// ---------------------------------------------------------------------------

export const AiseeBusinessType = {
  AI_COPYWRITING: 'ai_copywriting',  // generate text
  IMAGE_GEN: 'image_gen',  // image generate
  // TODO: VIDEO_GEN billing — pending KieAI cost integration with Aisee billing.
  // Once KieAI reports usage info, use this type in media.service.ts generateVideo().
  VIDEO_GEN: 'video_gen',  // video generate
  POST_OVERAGE: 'post_overage', // post beyond the subscription limit
  ENGAGE_REPLY: 'engage_reply', // engage reply-draft generation (priced by length)
  POST_ANALYTICS: 'post_analytics', // post analytics monitoring per integration per run
  OPERATION_PLAN: 'operation_plan', // project operation-plan generation
} as const;

export type AiseeBusinessType =
  (typeof AiseeBusinessType)[keyof typeof AiseeBusinessType];

export const AiseeConsumptionType = {
  TEXT: 'text',
  IMAGE: 'image',
  VIDEO: 'video',
} as const;

export type AiseeConsumptionType =
  (typeof AiseeConsumptionType)[keyof typeof AiseeConsumptionType];

// ---------------------------------------------------------------------------
// Business sub-type constants — fine-grained categorization within businessType
// ---------------------------------------------------------------------------

export const AiseeBusinessSubType = {
  CHAT: 'chat',
  POST_GEN: 'post_gen',
  // Post generation seeded from a user-picked EngageOpportunity as
  // inspiration (docs/engage/reference-post-generation.md §7). Kept distinct
  // from POST_GEN — reusing it would make the two flows indistinguishable in
  // BillingRecord.subType, the one indexed column meant for exactly this kind
  // of split within a businessType.
  POST_GEN_REFERENCE: 'post_gen_reference',
  IMAGE: 'image',
  VIDEO: 'video',
} as const;

export type AiseeBusinessSubType =
  (typeof AiseeBusinessSubType)[keyof typeof AiseeBusinessSubType];

/** One line-item within a deduction — stored in Aisee transaction.data for audit */
export interface AiseeCostItem {
  /** text / image / video */
  type: AiseeConsumptionType;
  /** Decimal string cost for this item */
  amount: string;
  /** e.g. "gpt-4.1", "dall-e-3" */
  model: string;
  /** per_token or per_image */
  billing_mode: 'per_token' | 'per_image';
  /** per_token: total_tokens, per_image: image count */
  quantity: number;
  /**
   * The prompt/completion split behind `quantity`, for per_token items only.
   *
   * ABSENT on three kinds of item, and every reader must treat absent as
   * "unknown", never as zero:
   *   - rows written before the split was persisted (no backfill is possible —
   *     `logAiUsage` only ever logged it),
   *   - per_image items, where `quantity` is an image count,
   *   - flat-rate items (post_overage / engage_reply / post_analytics), which
   *     carry a synthetic quantity of 0 and no real token usage.
   * `/admin/billing/stats` reports `chargesWithTokenSplit` so an operator can
   * see how much of a window the split actually covers.
   */
  prompt_tokens?: number;
  completion_tokens?: number;
  cached_prompt_tokens?: number;
}

/** The BillingRecord token columns derived from a row's cost items. */
export interface AiseeTokenColumns {
  totalTokens: number;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedPromptTokens: number | null;
}

/**
 * Derive the denormalised token columns from the cost items being written.
 *
 * Single source of truth for the rule, used by every BillingRecord write path and
 * mirrored by the backfill migration — if the two disagree, a backfilled row and a
 * freshly written one report different numbers for the same data.
 *
 * - `totalTokens` counts `quantity` on **per_token** items only. per_image items
 *   are skipped because their `quantity` is an image COUNT, a different unit
 *   entirely. A flat-rate charge (post_overage / engage_reply / post_analytics,
 *   which write a synthetic item with quantity 0) therefore lands on 0, which is
 *   accurate: it used no LLM tokens.
 * - The split is populated only when EVERY per_token item carries one. A partial
 *   sum would look precise while failing to account for `totalTokens`, so the
 *   honest answer is null — the same rule the read path applies per record.
 */
export function deriveTokenColumns(
  costItems: AiseeCostItem[]
): AiseeTokenColumns {
  let totalTokens = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedPromptTokens = 0;
  let perTokenItems = 0;
  let itemsWithSplit = 0;

  for (const item of costItems) {
    if (item?.billing_mode !== 'per_token') {
      continue;
    }
    perTokenItems += 1;
    totalTokens += Number(item.quantity) || 0;

    if (
      typeof item.prompt_tokens === 'number' &&
      typeof item.completion_tokens === 'number'
    ) {
      itemsWithSplit += 1;
      promptTokens += item.prompt_tokens;
      completionTokens += item.completion_tokens;
      cachedPromptTokens += item.cached_prompt_tokens ?? 0;
    }
  }

  const splitCoversEverything =
    perTokenItems > 0 && itemsWithSplit === perTokenItems;

  return {
    totalTokens,
    promptTokens: splitCoversEverything ? promptTokens : null,
    completionTokens: splitCoversEverything ? completionTokens : null,
    cachedPromptTokens: splitCoversEverything ? cachedPromptTokens : null,
  };
}

// ---------------------------------------------------------------------------
// Request / Response interfaces
// ---------------------------------------------------------------------------

export interface AiseeDeductRequest {
  userId: string;
  /** Total cost — decimal string, sum of all cost_items */
  amount: string;
  /** Idempotency key, e.g. "postiz_{postId}" */
  taskId: string;
  description: string;
  /**
   * Source-service / business-module identifier stored in Transaction.channel.
   * Defaults to AiseeClient.CHANNEL ('postiz'). Engage deductions pass
   * AiseeClient.ENGAGE_CHANNEL ('engage') so credit consumption can be
   * attributed to the engage module vs the post module in the ledger.
   */
  channel?: string;
  /** Related business entity ID (e.g. threadId, mediaId) — stored in Transaction.related_id column */
  relatedId?: string;
  /**
   * All business metadata sent to Aisee as `data` dict.
   * Aisee stores it as-is in transaction.data and transaction.output.
   * Contains: business_type, sub_type, cost_items, postiz_billing_id, prompt, etc.
   */
  data?: Record<string, unknown>;
}

export interface AiseeDeductResponse {
  code?: string;
  success: boolean;
  skipped?: boolean;
  transactionId?: string;
  remainingBalance?: string;
  /** Non-null when user balance went negative */
  debtAmount?: string;
  error?: string;
  /**
   * A temporary storage problem or an uncertain plan deduction can be
   * reconciled using the same task id. A final business rejection cannot.
   */
  retryable?: boolean;
}

export interface AiseeConfirmRequest {
  taskId: string;
  status: 'success' | 'failed';
}

export interface AiseeConfirmResponse {
  success: boolean;
  transactionId?: string;
  status?: string;
  refundedAmount?: string;
  error?: string;
}

export interface AiseeCreditBalance {
  subscription: number;
  top_up: number;
  bonus: number;
  total: number;
}

export interface AiseeProduct {
  id: string;
  userId: string;
  status: string;
  /**
   * aisee-core's operational activation switch for the product. False means the
   * owner switched the project off: reads stay allowed, but every action
   * (posting, plan generation, engage, scanning, channel binding) must be
   * refused. Defaults to true when aisee-core omits the field, so an older core
   * keeps behaving exactly as before.
   */
  isActive: boolean;
}

/**
 * `ok: false, reason: 'unavailable'` covers both "Aisee not configured" and
 * transport/5xx failures — callers must treat both as "cannot validate right
 * now", not as "project doesn't exist" (project-scoped-post-engage-design.md
 * §4: fail closed rather than silently treating an outage as a 404).
 */
export type AiseeProductLookup =
  | { ok: true; product: AiseeProduct }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'unavailable' };

export interface AiseeTaskDetail {
  id: string;
  userId: string;
  productId: string;
  status: string;
  result: unknown;
  productSnapshot: unknown;
  url?: string;
  version?: string;
  type?: string;
}

export type AiseeTaskLookup =
  | { ok: true; task: AiseeTaskDetail }
  | { ok: false; reason: 'not_found' | 'unavailable' };

export interface AiseeUserCreditPackage {
  postSendLimit: number;
  postChannelLimit: number;
  interval: string;
  periodStart: string;
  periodEnd: string;
  name: string;
  status: string;
  /**
   * Normalised base tier code (e.g. "developer"), derived by aisee-core itself
   * from product_code ("developer-month" -> "developer") and stored on the
   * subscription record — see payment_service.py / subscription_service.py.
   * More reliable than parsing `name`; undefined on older records that predate
   * this field.
   */
  plan?: string;
}

// The base subscription tiers aisee-core sells. Shared across every Postiz
// module that maps a tier to its own limits (engage entitlements, post plan
// limits) so the plan vocabulary stays in one place.
// 'starter' | 'developer' | 'pro' are legacy tiers kept so existing
// subscriptions (and their stored `plan`/`name` values) keep resolving after
// aisee-core stopped selling them in favour of the single 'growth-loop' plan.
export type AiseePlanCode = 'starter' | 'developer' | 'pro' | 'growth-loop';
export const AISEE_PLAN_CODES: readonly AiseePlanCode[] = [
  'starter',
  'developer',
  'pro',
  'growth-loop',
];

/**
 * Fuzzy fallback: normalise an aisee plan DISPLAY name ("Starter Plan
 * (Monthly)", "pro", "Growth Loop", …) to a plan code by substring match.
 * Only for records that predate the exact `plan` field — prefer
 * resolveAiseePlanCode, which uses that exact code when present. Returns null
 * when nothing matches. `growth-loop`/`growth loop` is checked before `pro`
 * so a display name like "Growth Loop Pro" (if that ever exists) doesn't
 * misresolve to the legacy 'pro' tier.
 */
export function normalizeAiseePlanName(
  name: string | undefined | null
): AiseePlanCode | null {
  if (!name) return null;
  const n = name.toLowerCase();
  if (n.includes('growth loop') || n.includes('growth-loop')) return 'growth-loop';
  if (n.includes('developer')) return 'developer';
  if (n.includes('pro')) return 'pro';
  if (n.includes('starter')) return 'starter';
  return null;
}

/**
 * Resolve a package's plan code: the exact aisee-derived `plan` field wins;
 * the free-text display name is only a fallback for older records.
 */
export function resolveAiseePlanCode(pkg: {
  plan?: string;
  name?: string | null;
}): AiseePlanCode | null {
  return (
    (pkg.plan && (AISEE_PLAN_CODES as readonly string[]).includes(pkg.plan)
      ? (pkg.plan as AiseePlanCode)
      : null) ?? normalizeAiseePlanName(pkg.name)
  );
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

@Injectable()
export class AiseeClient {
  private readonly logger = new Logger(AiseeClient.name);

  static readonly CHANNEL = 'postiz';
  /** Channel value for engage-module deductions (post vs engage attribution). */
  static readonly ENGAGE_CHANNEL = 'engage';

  private _cachedToken: string | null = null;
  private _tokenExpiresAt = 0;

  private get baseUrl(): string {
    return process.env.AISEE_ORCHESTRATOR_URL || 'http://localhost:8000';
  }

  public get enabled(): boolean {
    return !!process.env.AISEE_ORCHESTRATOR_URL;
  }

  /**
   * Sign a short-lived JWT with system-internal role for service-to-service auth.
   * Uses the same JWT_SECRET as the rest of the platform.
   * Cached and reused until 1 minute before expiry.
   */
  private signInternalToken(): string {
    const now = Math.floor(Date.now() / 1000);
    if (this._cachedToken && now < this._tokenExpiresAt - 60) {
      return this._cachedToken;
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      throw new Error('JWT_SECRET is not configured');
    }

    const expiresIn = 120; // 2 minutes
    this._cachedToken = sign(
      { roles: ['system-internal'], iss: 'postiz', is_super_user: true },
      secret,
      { expiresIn }
    );
    this._tokenExpiresAt = now + expiresIn;
    return this._cachedToken;
  }

  private get authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.signInternalToken()}` };
  }

  // -------------------------------------------------------------------------
  // GET /credit/balance/{user_id}
  // -------------------------------------------------------------------------

  async getBalance(userId: string): Promise<AiseeCreditBalance | null> {
    if (!this.enabled) {
      return null;
    }

    try {
      const url = `${this.baseUrl}/credit/balance/${encodeURIComponent(userId)}`;
      const headers = this.authHeaders;
      this.logger.log(`[getBalance] GET ${url}`);

      const response = await fetch(url, { headers });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        this.logger.error(
          `Balance query failed: ${response.status} | body=${errorBody}`
        );
        return null;
      }

      const data = await response.json();
      return {
        subscription: Number(data.subscription),
        top_up: Number(data.top_up),
        bonus: Number(data.bonus),
        total: Number(data.total),
      };
    } catch (error) {
      this.logger.error('Balance query error:', error);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // GET /user-credit-package/uid/{userId}
  // -------------------------------------------------------------------------

  async getUserCreditPackage(userId: string, options?: { failOnUnavailable?: boolean }): Promise<AiseeUserCreditPackage | null> {
    if (!this.enabled) {
      this.logger.warn('Not configured, skipping credit package query');
      return null;
    }

    let httpStatus: number | undefined;
    try {
      const url = `${this.baseUrl}/user-credit-package/uid/${encodeURIComponent(userId)}`;
      // A slow billing response must let node reports fall back to existing-account sync.
      const signal = options?.failOnUnavailable ? AbortSignal.timeout(4_000) : undefined;
      const response = await fetch(url, { headers: this.authHeaders, signal });

      httpStatus = response.status;
      if (!response.ok) throw new Error('Package lookup was rejected');

      const data = await response.json();
      if (options?.failOnUnavailable && (!data || typeof data !== 'object' || Array.isArray(data) ||
          data.success === false || (Object.keys(data).length && !('credit_package' in data))))
        throw new Error('Package lookup returned an invalid response');
      const pkg = data?.credit_package;
      if (options?.failOnUnavailable && pkg != null &&
          (typeof pkg !== 'object' || Array.isArray(pkg) || typeof data.status !== 'string' || !data.status.trim()))
        throw new Error('Package lookup returned an invalid package');
      if (!pkg) {
        return null;
      }

      const rawChannelLimit = pkg.post_channel_limit;
      const numericChannelLimit = typeof rawChannelLimit === 'number' ||
        (typeof rawChannelLimit === 'string' && rawChannelLimit.trim().length > 0);
      return {
        postSendLimit: Number(pkg.post_send_limit),
        postChannelLimit: !options?.failOnUnavailable || numericChannelLimit ? Number(rawChannelLimit) : NaN,
        interval: pkg.interval,
        periodStart: data.period_start,
        periodEnd: data.period_end,
        name: data.name,
        status: data.status,
        plan: typeof data?.data?.plan === 'string' ? data.data.plan : undefined,
      };
    } catch (error) {
      const errorType = error instanceof SyntaxError ? 'invalid JSON' : 'lookup failed';
      this.logger.warn(`Credit package ${errorType} for user=${userId} (HTTP ${httpStatus ?? 'unavailable'})`);
      if (options?.failOnUnavailable)
        throw new ServiceUnavailableException('ACCOUNT_CHANNEL_ENTITLEMENT_UNAVAILABLE');
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // POST /credit/deduct  — phase 1: consume credits (status = CONFIRMED)
  // -------------------------------------------------------------------------

  async deductCredits(req: AiseeDeductRequest): Promise<AiseeDeductResponse> {
    const planCharge = req.data?.business_type === AiseeBusinessType.OPERATION_PLAN;
    const fundedRenewal = planCharge && req.data?.fundedRenewal === true;
    if (!this.enabled) {
      if (fundedRenewal) return { success: false, code: 'RENEWAL_BILLING_UNAVAILABLE', error: 'Funded renewal billing is unavailable.' };
      this.logger.warn('Not configured, skipping credit deduction');
      return { success: true, skipped: true };
    }

    try {
      const url = `${this.baseUrl}/credit/deduct`;
      const authHeaders = this.authHeaders;
      const payload: Record<string, unknown> = {
        user_id: req.userId,
        // Older Core requires amount. Omitting it prevents an older worker
        // from ignoring the billing policy and accepting debt.
        ...(fundedRenewal
          ? { billing_policy: 'funded_subscription', funded_amount: req.amount }
          : { amount: req.amount }),
        task_id: req.taskId,
        description: req.description,
        channel: req.channel || AiseeClient.CHANNEL,
        related_id: req.relatedId || undefined,
        data: req.data || undefined,
      };
      const bodyStr = JSON.stringify(payload);
      this.logger.log(`[deductCredits] POST ${url} body=${bodyStr}`);

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: bodyStr,
      });

      if (!response.ok) {
        if (fundedRenewal && response.status === 422) {
          this.logger.warn(`Strict renewal billing request rejected for task ${req.taskId} (HTTP 422)`);
          return {
            success: false,
            retryable: true,
            code: 'RENEWAL_BILLING_UNAVAILABLE',
            error: 'Funded renewal billing is unavailable.',
          };
        }
        const errorText = await response.text();
        this.logger.error(
          `Credit deduction failed: ${response.status} | body=${errorText}`
        );
        return {
          success: false,
          ...(planCharge && (response.status >= 500 || [408, 429].includes(response.status))
            ? { retryable: true } : {}),
          error: `HTTP ${response.status}: ${errorText}`,
        };
      }

      const data = await response.json();
      if (!data.success) {
        return {
          success: false,
          ...(planCharge && typeof data.error === 'string' && /Please retry\.\s*$/i.test(data.error)
            ? { retryable: true } : {}),
          ...(typeof data.code === 'string' && { code: data.code }),
          error: data.error || 'Unknown error from orchestrator',
        };
      }

      return {
        success: true,
        transactionId: data.transaction_id,
        remainingBalance: data.remaining_balance,
        debtAmount: data.debt_amount || undefined,
      };
    } catch (error) {
      this.logger.error('Credit deduction error:', error);
      return {
        success: false,
        ...(planCharge && { retryable: true }),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // -------------------------------------------------------------------------
  // POST /credit/deduct/confirm  — phase 2: finalise to SUCCESS or FAILED
  // -------------------------------------------------------------------------

  async confirmDeduction(
    req: AiseeConfirmRequest
  ): Promise<AiseeConfirmResponse> {
    if (!this.enabled) {
      return { success: true };
    }

    try {
      const response = await fetch(`${this.baseUrl}/credit/deduct/confirm`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.authHeaders,
        },
        body: JSON.stringify({
          task_id: req.taskId,
          status: req.status,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Deduction confirm failed: ${response.status} ${errorText}`
        );
        return {
          success: false,
          error: `HTTP ${response.status}: ${errorText}`,
        };
      }

      const data = await response.json();
      if (!data.success) {
        return {
          success: false,
          error: data.error || 'Unknown error from orchestrator',
        };
      }

      return {
        success: true,
        transactionId: data.transaction_id,
        status: data.status,
        refundedAmount: data.refunded_amount || undefined,
      };
    } catch (error) {
      this.logger.error('Deduction confirm error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // -------------------------------------------------------------------------
  // GET /product/{product_id}  — resolve a projectId's owning user for
  // project-scoped Post/Engage authorization (project-scoped-post-engage-
  // design.md §4). Aisee's own ownership check on this route is bypassed for
  // our internal-JWT caller (is_super_user=true), so the returned userId MUST
  // still be compared against the organization's resolved owner by the caller
  // (ProjectValidationService) — this method only fetches, it does not
  // authorize.
  // -------------------------------------------------------------------------

  async getProduct(productId: string): Promise<AiseeProductLookup> {
    if (!this.enabled) {
      return { ok: false, reason: 'unavailable' };
    }

    try {
      const url = `${this.baseUrl}/product/${encodeURIComponent(productId)}`;
      const response = await fetch(url, { headers: this.authHeaders });

      if (response.status === 404) {
        return { ok: false, reason: 'not_found' };
      }

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        this.logger.error(
          `getProduct failed: ${response.status} | body=${errorBody}`
        );
        return { ok: false, reason: 'unavailable' };
      }

      const data = await response.json();
      return {
        ok: true,
        product: {
          id: data.id,
          userId: data.user_id,
          status: data.status,
          isActive: data.is_active !== false,
        },
      };
    } catch (error) {
      this.logger.error(`getProduct error for productId=${productId}:`, error);
      return { ok: false, reason: 'unavailable' };
    }
  }

  getTaskDetail(taskId: string): Promise<AiseeTaskLookup> {
    return this.fetchAnalysisTree('detail', taskId);
  }

  getLatestAnalysisTree(projectId: string): Promise<AiseeTaskLookup> {
    return this.fetchAnalysisTree('product-latest-tasks', projectId);
  }

  private async fetchAnalysisTree(
    route: 'detail' | 'product-latest-tasks', id: string
  ): Promise<AiseeTaskLookup> {
    if (!this.enabled) return { ok: false, reason: 'unavailable' };
    const path = `/task/${route}/${encodeURIComponent(id)}`;
    const requestId = randomBytes(8).toString('hex');
    try {
      this.logger.debug({ requestId, path }, 'Analysis tree request');
      const response = await fetch(this.baseUrl + path, { headers: this.authHeaders });
      this.logger.debug({ requestId, status: response.status }, 'Analysis tree response');
      if (response.status === 404) return { ok: false, reason: 'not_found' };
      if (!response.ok) {
        this.logger.warn({ requestId, path, status: response.status }, 'Analysis tree request failed');
        return { ok: false, reason: 'unavailable' };
      }
      const data = await response.json();
      // Only log report metadata. Snapshots and result bodies contain private data.
      this.logger.debug({
        requestId, id: data?.id, product_id: data?.product_id, status: data?.status,
        version_name: data?.version_name, success: data?.success,
      }, 'Analysis tree response metadata');
      if (data?.success === false) return { ok: false, reason: 'not_found' };
      if (typeof data?.id !== 'string' || !data.id.trim() || typeof data.status !== 'string') {
        this.logger.warn({ requestId, path }, 'Invalid analysis tree response');
        return { ok: false, reason: 'unavailable' };
      }
      this.logger.debug({
        requestId, taskId: data.id, version: data.version ?? data.task_version ?? data.version_name,
      }, 'Analysis tree resolved');
      return {
        ok: true,
        task: {
          id: data.id,
          userId: data.user_id,
          productId: data.product_id,
          status: data.status,
          result: data.result,
          productSnapshot: data.product_snapshot,
          url: data.url,
          // `version_name` is the analysis revision (e.g. "12.0"); the aisee
          // payload uses that field, so include it in the fallback chain — it
          // becomes OperationPlan.sourceTaskVersion (audit/provenance only,
          // unrelated to Engage).
          version: data.version ?? data.task_version ?? data.version_name,
          type: data.type ?? data.task_type,
        },
      };
    } catch (error) {
      this.logger.warn({ requestId, path, error: error instanceof Error ? error.name : 'unknown' }, 'Analysis tree lookup failed');
      return { ok: false, reason: 'unavailable' };
    }
  }

  // -------------------------------------------------------------------------
  // POST /post-agent/integration/update  — sync integration state changes
  // -------------------------------------------------------------------------

  syncIntegration(userId: string, channelId: string, data: Record<string, unknown>): void {
    if (!this.enabled) return;

    fetch(`${this.baseUrl}/post-agent/integration/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.authHeaders },
      body: JSON.stringify({ user_id: userId, data: { id: channelId, ...data } }),
    }).catch((err) =>
      this.logger.warn(`[syncIntegration] Failed to sync channel ${channelId}: ${err.message}`)
    );
  }

  // -------------------------------------------------------------------------
  // POST /post-agent/operation-plan/callback — push a terminal plan status
  // -------------------------------------------------------------------------

  // Notify Aisee of a terminal operation-plan outcome. Only needed for the
  // generation-failure path: that path never bills, so Aisee gets no signal from
  // the credit-deduct confirm callback (which covers success). Fire-and-forget —
  // a lost notification just leaves Aisee's status stale until a later sweep.
  notifyOperationPlanStatus(
    projectId: string,
    planId: string,
    status: 'success' | 'failed'
  ): void {
    if (!this.enabled) return;

    fetch(`${this.baseUrl}/post-agent/operation-plan/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.authHeaders },
      body: JSON.stringify({ project_id: projectId, plan_id: planId, status }),
    }).catch((err) =>
      this.logger.warn(
        `[notifyOperationPlanStatus] Failed to notify plan ${planId}: ${err.message}`
      )
    );
  }

  /**
   * Build a unique task_id: postiz_{label}_{random}
   * The random suffix prevents collisions when Date.now() overlaps.
   */
  static buildTaskId(label: string): string {
    const rand = randomBytes(4).toString('hex');
    return `postiz_${label}_${rand}`;
  }
}
