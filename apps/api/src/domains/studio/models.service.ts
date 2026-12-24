// What the member may use and how much allowance is left.
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { AppError, ENTITLEMENT_PORT, formatNanoUsd, GATEWAY_CLIENT, planToolsOf } from '@muxai/contracts';
import type {
  EntitlementPort,
  GatewayClient,
  ModelDescriptor,
  PlanTool,
  SessionPrincipal,
  StudioContextDto,
  StudioModelDto,
  UnitPrices,
  UnitPricesDto,
} from '@muxai/contracts';
import { ENV } from '../../common/tokens.ts';

@Injectable()
export class StudioModelsService {
  private readonly logger = new Logger('Studio');

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(GATEWAY_CLIENT) private readonly gateway: GatewayClient,
    @Inject(ENTITLEMENT_PORT) private readonly entitlements: EntitlementPort,
  ) {}

  /** Access and price rules are enforced again by the gateway and billing on every call. */
  async require(principal: SessionPrincipal, modelId: string): Promise<ModelDescriptor> {
    const model = (await this.gateway.listModels(principal)).find((m) => m.id === modelId);
    if (!model) throw new AppError(404, 'MODEL_NOT_AVAILABLE', 'This model is not available to you');
    return model;
  }

  /** Models the member's plan allows; null when it does not restrict them. */
  async planModels(principal: SessionPrincipal): Promise<string[] | null> {
    return (await this.entitlements.getAllowance(principal))?.allowedModels ?? null;
  }

  /**
   * Plan features (assistants, knowledge, image, audio, video). Called before anything is stored,
   * queued or reserved. Chat, playground and comparison belong to every plan and need no call.
   */
  async requireTool(principal: SessionPrincipal, ...needed: PlanTool[]): Promise<void> {
    const tools = await this.tools(principal);
    if (!tools) throw new AppError(402, 'NO_ACTIVE_SUBSCRIPTION', 'An active subscription seat is required');
    const missing = needed.find((tool) => !tools.includes(tool));
    if (missing) {
      throw new AppError(403, 'TOOL_NOT_IN_PLAN', 'Your plan does not include this feature', { tool: missing });
    }
  }

  /** The plan features of the member's seat; null without a seat. */
  async tools(principal: SessionPrincipal): Promise<PlanTool[] | null> {
    const info = await this.entitlements.getAllowance(principal);
    return info ? planToolsOf(info.tools ?? []) : null;
  }

  async context(principal: SessionPrincipal): Promise<StudioContextDto> {
    let allowance: StudioContextDto['allowance'] = null;
    let allowanceUnavailable: StudioContextDto['allowanceUnavailable'] = null;
    let planModels: string[] | null = null;
    let tools: PlanTool[] = [];
    try {
      const info = await this.entitlements.getAllowance(principal);
      if (info) {
        planModels = info.allowedModels;
        tools = planToolsOf(info.tools ?? []);
        allowance = {
          planName: info.planName,
          limit: formatNanoUsd(info.limit),
          consumed: formatNanoUsd(info.consumed),
          reserved: formatNanoUsd(info.reserved),
          remaining: formatNanoUsd(info.remaining),
          resetAt: info.resetAt,
          expiresAt: info.expiresAt,
        };
      } else allowanceUnavailable = 'NO_ACTIVE_SUBSCRIPTION';
    } catch (error) {
      this.logger.error(`allowance unavailable: ${error instanceof Error ? error.message : 'error'}`);
      allowanceUnavailable = 'ALLOWANCE_UNAVAILABLE';
    }
    const models = (await this.gateway.listModels(principal, { surface: 'studio' }))
      // Chat-capable models only (embedding models have no streaming chat).
      .filter((m) => !m.capabilities.embeddings && m.capabilities.streaming)
      .filter((m) => !planModels || planModels.includes(m.id))
      .map(toModelDto);
    return { mode: this.env.MUXAI_MODE, models, allowance, allowanceUnavailable, tools };
  }
}

function toModelDto(model: ModelDescriptor): StudioModelDto {
  return { ...model, prices: model.prices ? toPricesDto(model.prices) : null };
}

function toPricesDto(prices: UnitPrices): UnitPricesDto {
  return Object.fromEntries(
    Object.entries(prices).map(([key, value]) => [key, formatNanoUsd(value as bigint)]),
  ) as unknown as UnitPricesDto;
}
