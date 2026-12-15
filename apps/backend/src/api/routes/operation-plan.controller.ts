import { SendModeService } from '@gitroom/nestjs-libraries/extension/send-mode.service';
import { BadRequestException, Body, Controller, Get, Param, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization, User } from '@prisma/client';
import { OperationPlanService } from '@gitroom/nestjs-libraries/database/prisma/operation-plan/operation-plan.service';
import { PlanExecutionService } from '@gitroom/nestjs-libraries/extension/plan-execution.service';
import { IsPlanRouteMap, PlanRouteMap, SavePlanExecutionDto } from '@gitroom/nestjs-libraries/extension/plan-execution.dto';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { ArrayNotEmpty, IsArray, IsISO8601, IsOptional, IsString } from 'class-validator';

export class CreateOperationPlanDto {
  @IsString()
  taskId!: string;

  @IsISO8601({ strict: true })
  startAt!: string;

  @IsISO8601({ strict: true })
  endAt!: string;

  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  platforms!: string[];

  // Optional curated Engage keyword set for the plan's reply policies. When
  // non-empty these are used verbatim; when omitted/empty the generator falls
  // back to the product snapshot's keywords.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  keywords?: string[];

  @IsOptional()
  @IsPlanRouteMap()
  executionRoutes?: PlanRouteMap;
}

@ApiTags('Operation Plans')
@Controller()
export class OperationPlanController {
  constructor(private _operationPlanService: OperationPlanService, private _planExecution?: PlanExecutionService, private _modes?: SendModeService) {}

  // Resolve project access from the persisted plan; omitting projectId cannot bypass it.
  @Get('/operation-plans/:id')
  getOverview(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._operationPlanService.getOverview(org.id, id);
  }

  // The project's active plan id (READY, startsAt<=now<=endsAt), if any — the
  // one entry point a client needs before it can call anything else plan-scoped
  // (GET /operation-plans/:id for detail, POST /posts/schedule {planId} to
  // activate it). Returns `{ id: null }` rather than 404 when there isn't
  // one: "no active plan" is a normal, expected state for a project that
  // hasn't generated one yet, not an error.
  @Get('/projects/:projectId/operation-plans/active')
  getActivePlanId(
    @GetOrgFromRequest() org: Organization,
    @Param('projectId') projectId: string
  ) {
    return this._operationPlanService.getActivePlanId(org.id, projectId);
  }

  // `?dryRun=true` returns the generated + validated plan WITHOUT billing,
  // persistence, or Post materialization — a preview to eyeball generation
  // quality before committing credits + DB rows. Any other value runs the real
  // flow. The LLM generation call still runs (real token cost), but no user
  // credit is deducted and nothing is written.
  @Post('/projects/:projectId/operation-plans/:id/execution-routes')
  async saveExecutionRoutes(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() body: SavePlanExecutionDto
  ) {
    if (!this._planExecution || !(await this._modes?.getSystem())?.effectiveEnabled) throw new ServiceUnavailableException('PROJECT_ACCOUNT_BINDINGS_DISABLED');
    return this._planExecution.save(org.id, user.id, projectId, id, body);
  }

  @Post('/projects/:projectId/operation-plans')
  create(
    @GetOrgFromRequest() org: Organization,
    @Param('projectId') projectId: string,
    @Body() body: CreateOperationPlanDto,
    @Query('dryRun') dryRun?: string,
    @Query('retryBillingForPlanId') retryBillingForPlanId?: string
  ) {
    const preview = dryRun === 'true' || dryRun === '1';
    if (retryBillingForPlanId) {
      if (preview) throw new BadRequestException('Billing recovery cannot run in preview');
      return this._operationPlanService.retryPlanBilling(org.id, projectId, retryBillingForPlanId);
    }
    return this._operationPlanService.create(org.id, projectId, body, { dryRun: preview });
  }
}
