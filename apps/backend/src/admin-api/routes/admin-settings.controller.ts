import { isAccountBoundSendingEnabled } from '@gitroom/nestjs-libraries/extension/account-bound-sending.config';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  Param,
  Post,
  Put,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SettingsService } from '@gitroom/nestjs-libraries/database/prisma/settings/settings.service';
import {
  ENGAGE_OPPORTUNITY_TTL_DAYS_BY_PLATFORM_KEY,
  EngageScanConfigService,
} from '@gitroom/nestjs-libraries/engage/engage-scan-config.service';
import {
  ENGAGE_REPLY_DAILY_CEILING_KEY,
  PLATFORM_REPLY_RISK_CEILING,
  resolveReplyDailyCeilings,
} from '@gitroom/nestjs-libraries/engage/engage-reply-schedule';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { AiPricingService } from '@gitroom/nestjs-libraries/database/prisma/ai-pricing/ai-pricing.service';
import { UpdateAiPricingDto } from '@gitroom/nestjs-libraries/dtos/admin/ai-pricing.dto';
import { ListSettingsQueryDto } from '@gitroom/nestjs-libraries/dtos/admin/settings-query.dto';
import { UpdateSettingDto } from '@gitroom/nestjs-libraries/dtos/admin/settings-body.dto';
import {
  OPERATION_PLAN_PLATFORM_CADENCE_KEY,
  resolvePlatformCadence,
} from '@gitroom/nestjs-libraries/database/prisma/operation-plan/platform-cadence';
import {
  EXTENSION_PUBLISH_SEGMENT_GAP_KEY,
  ExtensionPublishConfigService,
} from '@gitroom/nestjs-libraries/database/prisma/posts/extension-publish-config.service';
import { SuperAdmin } from '@gitroom/backend/services/auth/admin/super-admin.decorator';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { User } from '@prisma/client';
import { SEND_ACCOUNT_POLICY_KEY, SendPolicyService } from '@gitroom/nestjs-libraries/extension/send-policy.service';
import { SaveSystemSendPolicyDto } from '@gitroom/nestjs-libraries/extension/send-policy.dto';
import { SendModeService, SEND_MODE_SYSTEM_KEY, SEND_MODE_ORGANIZATION_PREFIX, SEND_MAINTENANCE_RECOVERY_PREFIX } from '@gitroom/nestjs-libraries/extension/send-mode.service';
import { SaveSystemSendModeDto } from '@gitroom/nestjs-libraries/extension/send-mode.dto';
import { resolveUserProviderPolicy, USER_PROVIDER_ALLOWLIST_KEY } from '@gitroom/nestjs-libraries/integrations/user-provider-policy';

const RESERVED_KEYS = ['ai_model_pricing', SEND_ACCOUNT_POLICY_KEY, SEND_MODE_SYSTEM_KEY];
const reservedKey = (key: string) => RESERVED_KEYS.includes(key) || (key.startsWith(SEND_MODE_ORGANIZATION_PREFIX) || key.startsWith(SEND_MAINTENANCE_RECOVERY_PREFIX));

function safePage(val?: string): number {
  const n = val ? Number(val) : 1;
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function safePageSize(val?: string): number {
  const n = val ? Number(val) : 20;
  if (!Number.isFinite(n) || n < 1) return 20;
  return Math.min(Math.floor(n), 100);
}

@ApiTags('Admin')
@Controller('/admin')
@SuperAdmin()
export class AdminSettingsController {
  constructor(
    private _settingsService: SettingsService,
    private _aiPricingService: AiPricingService,
    private _engageScanConfigService: EngageScanConfigService,
    private _extensionPublishConfigService: ExtensionPublishConfigService,
    private _integrationManager: IntegrationManager,
    private _sendPolicy?: SendPolicyService,
    private _sendMode?: SendModeService
  ) {}

  // ============ Social providers ============

  /**
   * GET /admin/social-providers
   *
   * The full list of registered social providers ({ identifier, name }) — the
   * single source of truth behind admin pickers such as the operation-plan
   * platform allowlist. Sourced from the provider registry so it never drifts
   * from what the backend actually implements.
   */
  @Get('/social-providers')
  listSocialProviders() {
    return this._integrationManager.getSocialProviderList();
  }

  // ============ Settings CRUD ============

  @Get('/settings')
  async listSettings(@Query() query: ListSettingsQueryDto) {
    return this._settingsService.paginate({
      page: safePage(query.page),
      pageSize: safePageSize(query.pageSize),
      keyword: query.keyword,
      type: query.type,
    });
  }

  // ============ Engage initial-scan effective budget ============
  // NOTE: must be declared before @Get('/settings/:key') so NestJS doesn't
  // swallow the literal path segment as the :key parameter.

  /**
   * GET /admin/settings/engage-initial-scan-budget
   *
   * Returns the currently effective budget values for each platform's keyword
   * initial scan, resolved through the same priority chain the orchestrator uses:
   *   admin settings DB → platform env var → generic env var → hardcoded constant
   *
   * Also returns the per-key source so the UI can show where each value came from.
   */
  @Get('/settings/engage-initial-scan-budget')
  async getEngageInitialScanBudget() {
    const PREFIX = 'engage.keyword_initial_scan.';
    const DEFAULT_MAX_UNITS = 10;
    const DEFAULT_MAX_CALLS = 5;

    const dbRows = await this._settingsService.listByPrefix(PREFIX);
    const db = new Map<string, unknown>(dbRows.map((r: any) => [r.key, r.value]));

    const resolve = (
      dbKey: string,
      envSpecific: string,
      envGeneric: string,
      fallback: number
    ): { value: number; source: 'db' | 'env' | 'default' } => {
      if (db.has(dbKey)) {
        const v = Number(db.get(dbKey));
        if (Number.isFinite(v) && v > 0) return { value: v, source: 'db' };
      }
      const fromEnv = process.env[envSpecific] ?? process.env[envGeneric];
      if (fromEnv) {
        const v = Number(fromEnv);
        if (Number.isFinite(v) && v > 0) return { value: v, source: 'env' };
      }
      return { value: fallback, source: 'default' };
    };

    const resolveShared = (
      dbKey: string,
      envGeneric: string,
      fallback: number
    ): { value: number; source: 'db' | 'env' | 'default' } => {
      if (db.has(dbKey)) {
        const v = Number(db.get(dbKey));
        if (Number.isFinite(v) && v > 0) return { value: v, source: 'db' };
      }
      const fromEnv = process.env[envGeneric];
      if (fromEnv) {
        const v = Number(fromEnv);
        if (Number.isFinite(v) && v > 0) return { value: v, source: 'env' };
      }
      return { value: fallback, source: 'default' };
    };

    // Resolved through the same allowlist the scan task-producer uses:
    // an explicitly saved providers.user_allowed_platforms, otherwise
    // ENGAGE_SUPPORTED_PLATFORMS (absent catalog only).
    const platforms = await this._engageScanConfigService.getSupportedScanPlatforms();
    const result: Record<string, any> = {};
    for (const platform of platforms) {
      const envPrefix = platform.toUpperCase();
      result[platform] = {
        maxUnits: resolve(
          `${PREFIX}${platform}.max_units`,
          `ENGAGE_${envPrefix}_KEYWORD_INITIAL_SCAN_MAX_UNITS`,
          'ENGAGE_KEYWORD_INITIAL_SCAN_MAX_UNITS',
          DEFAULT_MAX_UNITS
        ),
        maxCalls: resolve(
          `${PREFIX}${platform}.max_calls`,
          `ENGAGE_${envPrefix}_KEYWORD_INITIAL_SCAN_MAX_CALLS`,
          'ENGAGE_KEYWORD_INITIAL_SCAN_MAX_CALLS',
          DEFAULT_MAX_CALLS
        ),
      };
    }

    const [scanFreshnessHours, opportunityTtlDays, storedReplyDailyCeilings] =
      await Promise.all([
        this._engageScanConfigService.getFreshnessHoursMap(),
        this._engageScanConfigService.getOpportunityTtlDaysMap(),
        this._settingsService.get(ENGAGE_REPLY_DAILY_CEILING_KEY),
      ]);
    const ceilings = resolveReplyDailyCeilings(storedReplyDailyCeilings);

    return {
      platforms: result,
      platformSettings: {
        scanFreshnessHours,
        opportunityTtlDays,
        replyDailyCeilings: Object.fromEntries(
          Object.keys(PLATFORM_REPLY_RISK_CEILING).map((platform) => [
            platform,
            ceilings[platform],
          ])
        ),
      },
      shared: {
        lookbackHours: resolveShared(`${PREFIX}lookback_hours`, 'ENGAGE_KEYWORD_INITIAL_SCAN_LOOKBACK_HOURS', 24),
        maxAttempts:   resolveShared(`${PREFIX}max_attempts`,   'ENGAGE_KEYWORD_INITIAL_SCAN_MAX_ATTEMPTS',   3),
        retryMs:       resolveShared(`${PREFIX}retry_ms`,       'ENGAGE_KEYWORD_INITIAL_SCAN_RETRY_MS',       900_000),
        staleMs:       resolveShared(`${PREFIX}stale_ms`,       'ENGAGE_KEYWORD_INITIAL_SCAN_STALE_MS',       1_800_000),
      },
      // Pagination pacing (page caps + inter-page/inter-unit delays + jitter +
      // per-session cap), split by workflow vs extension path. Stored under the
      // `engage_scan_pacing` settings key; edit it via PUT /admin/settings/:key.
      pacing: await this._engageScanConfigService.getPacing(),
      // Per-call page size for X keyword scans (X `max_results`), with its source.
      // Stored under the `engage.keyword_x_scan_max_results` settings key; edit it
      // via PUT /admin/settings/:key. Clamped to X's valid [10, 100] range.
      xScanMaxResults: await this._engageScanConfigService.resolveXScanMaxResults(),
    };
  }

  /**
   * GET /admin/settings/extension-publish-segment-gap
   *
   * The EFFECTIVE per-platform thread segment-gap ranges ([minSeconds,
   * maxSeconds]) the extension publish queue paces with. The stored
   * `extension_publish.segment_gap` setting is `{ default: [min, max],
   * platforms: { <platform>: [min, max] } }`; each platform resolves
   * platform override → stored global default → built-in default, malformed
   * tiers falling through. Edit the raw value via
   * PUT /admin/settings/extension_publish.segment_gap.
   */
  @Get('/settings/extension-publish-segment-gap')
  async getExtensionPublishSegmentGap() {
    return {
      key: EXTENSION_PUBLISH_SEGMENT_GAP_KEY,
      value: await this._extensionPublishConfigService.getSegmentGaps(),
    };
  }

  private async sendPolicy() {
    const enabled = this._sendMode ? (await this._sendMode.getSystem()).effectiveEnabled : isAccountBoundSendingEnabled();
    if (!enabled || !this._sendPolicy)
      throw new ServiceUnavailableException('ACCOUNT_BINDINGS_NOT_ENABLED');
    return this._sendPolicy;
  }

  private sendMode() {
    if (!this._sendMode) throw new ServiceUnavailableException('SEND_MODE_UNAVAILABLE');
    return this._sendMode;
  }

  @Get('/settings/sending.account_bound_enabled')
  getSendModeCapability() {
    return this.sendMode().getSystem();
  }

  @Post('/settings/sending.account_bound_enabled')
  saveSendModeCapability(@GetUserFromRequest() user: User, @Body() body: SaveSystemSendModeDto) {
    return this.sendMode().saveSystem(user.id, body);
  }

  @Put('/settings/sending.account_bound_enabled')
  putSendModeCapability(@GetUserFromRequest() user: User, @Body() body: SaveSystemSendModeDto) {
    return this.saveSendModeCapability(user, body);
  }

  @Get('/settings/sending.account_selection_policy')
  async getSendPolicy() {
    return { key: SEND_ACCOUNT_POLICY_KEY, value: await (await this.sendPolicy()).getSystem() };
  }

  @Post('/settings/sending.account_selection_policy')
  async saveSendPolicy(@GetUserFromRequest() user: User, @Body() body: SaveSystemSendPolicyDto) {
    return (await this.sendPolicy()).saveSystem(user.id, body);
  }

  @Put('/settings/sending.account_selection_policy')
  putSendPolicy(@GetUserFromRequest() user: User, @Body() body: SaveSystemSendPolicyDto) {
    return this.saveSendPolicy(user, body);
  }

  @Get('/settings/:key')
  async getSetting(@Param('key') key: string) {
    if (key === USER_PROVIDER_ALLOWLIST_KEY) {
      const { source, allowedProviderIds } = await resolveUserProviderPolicy(
        this._settingsService,
        this._integrationManager.getAllowedSocialsIntegrations(),
      );
      return { key, source, value: allowedProviderIds };
    }
    const value = await this._settingsService.get(key);
    if (key === OPERATION_PLAN_PLATFORM_CADENCE_KEY) {
      const platforms = this._integrationManager.getSocialProviderList()
        .map((provider) => provider.identifier);
      return { key, value: resolvePlatformCadence(platforms, value) };
    }
    if (value === null) {
      throw new HttpException(`Setting "${key}" not found`, 404);
    }
    return { key, value };
  }

  /**
   * PUT /admin/settings/:key
   *
   * Upsert: creates the setting if it doesn't exist yet, otherwise updates
   * its value in place. There's no separate create-only endpoint — the
   * underlying repository write is already a DB-level upsert, so layering a
   * create/update distinction on top of it only added friction for callers.
   */
  @Put('/settings/:key')
  async upsertSetting(
    @Param('key') key: string,
    @Body() body: UpdateSettingDto
  ) {
    if (reservedKey(key)) {
      throw new HttpException(
        `Setting "${key}" is managed by a dedicated API, use the corresponding endpoint instead`,
        400
      );
    }
    if (key === USER_PROVIDER_ALLOWLIST_KEY) {
      const registered = new Set(this._integrationManager.getAllowedSocialsIntegrations());
      const ids: unknown = body.value;
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !registered.has(id))) {
        throw new HttpException('INVALID_USER_PROVIDER_ALLOWLIST', 400);
      }
      await this._settingsService.set(key, [...new Set<string>(ids)], { type: 'json', description: body.description });
      return { key, upserted: true };
    }
    const value = key === ENGAGE_OPPORTUNITY_TTL_DAYS_BY_PLATFORM_KEY
      ? await this._engageScanConfigService.preserveLegacyOpportunityTtlOnCreate(body.value)
      : body.value;
    await this._settingsService.set(key, value, {
      type: body.type,
      description: body.description,
    });
    return { key, upserted: true };
  }

  @Delete('/settings/:key')
  async deleteSetting(@Param('key') key: string) {
    if (reservedKey(key)) {
      throw new HttpException(
        `Setting "${key}" is managed by a dedicated API and cannot be deleted here`,
        400
      );
    }
    const deleted = await this._settingsService.delete(key);
    if (!deleted) {
      throw new HttpException(`Setting "${key}" not found`, 404);
    }
    return { key, deleted: true };
  }

  // ============ AI Pricing ============

  @Get('/ai-pricing')
  async getAiPricing() {
    const config = await this._aiPricingService.getPricingConfig();
    return config || {};
  }

  @Post('/ai-pricing')
  async createAiPricing(@Body() body: UpdateAiPricingDto) {
    const existing = await this._aiPricingService.getPricingConfig();
    if (existing) {
      throw new HttpException('AI pricing config already exists, use PUT to update', 409);
    }
    await this._aiPricingService.setPricingConfig(body);
    return { created: true };
  }

  @Put('/ai-pricing')
  async updateAiPricing(@Body() body: UpdateAiPricingDto) {
    const existing = await this._aiPricingService.getPricingConfig();
    if (!existing) {
      throw new HttpException('AI pricing config not found, use POST to create', 404);
    }
    await this._aiPricingService.setPricingConfig(body);
    return { updated: true };
  }
}
