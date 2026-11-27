import { getAddress, type Address, type Hex } from 'viem';
import { PROTOCOL_CONSTANTS, TOKENS, type RfqPayload } from '@qoredark/shared';

const PRICE_SCALE = 100_000_000n; // 1e8 USD precision
const BPS_DENOMINATOR = 10_000n;

export class InsufficientInventoryError extends Error {
  readonly code = 'INSUFFICIENT_INVENTORY' as const;
  readonly token: Address;
  readonly required: bigint;
  readonly available: bigint;

  constructor(token: Address, required: bigint, available: bigint) {
    super(
      `Insufficient inventory for ${token}: required ${required.toString()}, available ${available.toString()}`,
    );
    this.name = 'InsufficientInventoryError';
    this.token = token;
    this.required = required;
    this.available = available;
  }
}

export class UnsupportedAssetPairError extends Error {
  readonly code = 'UNSUPPORTED_ASSET_PAIR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedAssetPairError';
  }
}

export class RfqExpiredError extends Error {
  readonly code = 'RFQ_EXPIRED' as const;

  constructor(deadline: bigint, nowSec: bigint) {
    super(`RFQ expired: deadline ${deadline.toString()} <= now ${nowSec.toString()}`);
    this.name = 'RfqExpiredError';
  }
}

export interface TakerFillStats {
  quotesIssued: number;
  fillsSettled: number;
  fillRatio: number | null;
}

export interface ActiveReservation {
  rfqId: Hex;
  amount: bigint;
  expiresAtMs: number;
  groupId: bigint;
}

export interface PricingEngineConfig {
  baseSpreadBps?: number;
  minSpreadBps?: number;
  maxSpreadBps?: number;
  highFillThreshold?: number;
  highFillMinQuotes?: number;
  highFillDiscountBps?: number;
  serialPingerThreshold?: number;
  serialPingerMinQuotes?: number;
  minPingerSurchargeBps?: number;
  maxPingerSurchargeBps?: number;
  defaultTtlSeconds?: number;
  tokenPricesUsd?: Record<string, number>;
  tokenDecimals?: Record<string, number>;
  initialNextGroupId?: bigint;
  now?: () => number;
}

export interface ComputedQuoteTerms {
  makerAmount: bigint;
  ttlSeconds: number;
  inventoryGroupId: bigint;
  effectiveSpreadBps: number;
  takerFillRatio: number | null;
}

interface TokenInventoryBucket {
  reservations: ActiveReservation[];
}

const DEFAULT_TOKEN_PRICES_USD: Record<string, number> = {
  [TOKENS.QOR.address.toLowerCase()]: 2.0,
  [TOKENS.fUSD.address.toLowerCase()]: 1.0,
  [TOKENS.fETH.address.toLowerCase()]: 3_200.0,
  [TOKENS.fBTC.address.toLowerCase()]: 95_000.0,
};

const DEFAULT_TOKEN_DECIMALS: Record<string, number> = {
  [TOKENS.QOR.address.toLowerCase()]: TOKENS.QOR.decimals,
  [TOKENS.fUSD.address.toLowerCase()]: TOKENS.fUSD.decimals,
  [TOKENS.fETH.address.toLowerCase()]: TOKENS.fETH.decimals,
  [TOKENS.fBTC.address.toLowerCase()]: TOKENS.fBTC.decimals,
};

function scaleUsdPrice(usdPrice: number, tokenKey: string): bigint {
  if (!Number.isFinite(usdPrice) || usdPrice <= 0) {
    throw new UnsupportedAssetPairError(`Invalid reference USD price for ${tokenKey}: ${usdPrice}`);
  }
  const scaled = BigInt(Math.round(usdPrice * Number(PRICE_SCALE)));
  if (scaled <= 0n) {
    throw new UnsupportedAssetPairError(`Reference price underflow for ${tokenKey}`);
  }
  return scaled;
}

/**
 * Inventory-aware dark RFQ pricing engine with strictly private, in-memory per-Taker fill-rate tracking
 * and shared-inventory `inventoryGroupId` bucketing to prevent concurrent-fill slashing.
 */
export class PricingEngine {
  readonly baseSpreadBps: number;
  readonly minSpreadBps: number;
  readonly maxSpreadBps: number;
  readonly highFillThreshold: number;
  readonly highFillMinQuotes: number;
  readonly highFillDiscountBps: number;
  readonly serialPingerThreshold: number;
  readonly serialPingerMinQuotes: number;
  readonly minPingerSurchargeBps: number;
  readonly maxPingerSurchargeBps: number;
  readonly defaultTtlSeconds: number;

  private readonly now: () => number;
  private nextGroupId: bigint;
  private readonly consumedGroupIds = new Set<bigint>();
  private readonly pricesScaled = new Map<string, bigint>();
  private readonly decimalsMap = new Map<string, number>();
  private readonly takerHistory = new Map<Address, { quotesIssued: number; fillsSettled: number }>();
  private readonly inventoryBuckets = new Map<string, TokenInventoryBucket>();

  constructor(config: PricingEngineConfig = {}) {
    this.baseSpreadBps = config.baseSpreadBps ?? 15;
    this.minSpreadBps = config.minSpreadBps ?? 2;
    this.maxSpreadBps = config.maxSpreadBps ?? 200;
    this.highFillThreshold = config.highFillThreshold ?? 0.7;
    this.highFillMinQuotes = config.highFillMinQuotes ?? 2;
    this.highFillDiscountBps = config.highFillDiscountBps ?? 4;
    this.serialPingerThreshold = config.serialPingerThreshold ?? 0.3;
    this.serialPingerMinQuotes = config.serialPingerMinQuotes ?? 3;
    this.minPingerSurchargeBps = config.minPingerSurchargeBps ?? 15;
    this.maxPingerSurchargeBps = config.maxPingerSurchargeBps ?? 30;
    this.defaultTtlSeconds = Math.min(
      config.defaultTtlSeconds ?? 120,
      PROTOCOL_CONSTANTS.maxQuoteTtlSeconds,
    );
    this.now = config.now ?? (() => Date.now());
    const defaultStartGroupId = BigInt(Math.max(1, Math.floor(this.now()))) * 1000n;
    this.nextGroupId =
      config.initialNextGroupId !== undefined && config.initialNextGroupId > 0n
        ? config.initialNextGroupId
        : defaultStartGroupId;

    for (const [addr, price] of Object.entries(DEFAULT_TOKEN_PRICES_USD)) {
      this.pricesScaled.set(addr.toLowerCase(), scaleUsdPrice(price, addr));
    }
    for (const [addr, dec] of Object.entries(DEFAULT_TOKEN_DECIMALS)) {
      this.decimalsMap.set(addr.toLowerCase(), dec);
    }

    if (config.tokenPricesUsd) {
      for (const [addr, price] of Object.entries(config.tokenPricesUsd)) {
        this.pricesScaled.set(addr.toLowerCase(), scaleUsdPrice(price, addr));
      }
    }
    if (config.tokenDecimals) {
      for (const [addr, dec] of Object.entries(config.tokenDecimals)) {
        if (!Number.isInteger(dec) || dec < 0 || dec > 36) {
          throw new UnsupportedAssetPairError(`Invalid decimals for ${addr}: ${dec}`);
        }
        this.decimalsMap.set(addr.toLowerCase(), dec);
      }
    }
  }

  /**
   * Records a settled (`filled = true`) or expired/unfilled (`filled = false`) quote outcome locally.
   * Never persisted on-chain or shared with the blind relay.
   */
  recordFillOutcome(taker: Address, filled: boolean): TakerFillStats {
    const normalized = getAddress(taker);
    const prev = this.takerHistory.get(normalized) ?? { quotesIssued: 0, fillsSettled: 0 };
    const next = {
      quotesIssued: prev.quotesIssued + 1,
      fillsSettled: prev.fillsSettled + (filled ? 1 : 0),
    };
    this.takerHistory.set(normalized, next);
    return {
      quotesIssued: next.quotesIssued,
      fillsSettled: next.fillsSettled,
      fillRatio: next.fillsSettled / next.quotesIssued,
    };
  }

  getTakerFillStats(taker: Address): TakerFillStats {
    const normalized = getAddress(taker);
    const stats = this.takerHistory.get(normalized);
    if (!stats || stats.quotesIssued === 0) {
      return { quotesIssued: 0, fillsSettled: 0, fillRatio: null };
    }
    return {
      quotesIssued: stats.quotesIssued,
      fillsSettled: stats.fillsSettled,
      fillRatio: stats.fillsSettled / stats.quotesIssued,
    };
  }

  computeEffectiveSpreadBps(
    taker: Address,
    explicitFillRatio?: number,
  ): { spreadBps: number; fillRatio: number | null } {
    let spread = this.baseSpreadBps;
    let fillRatio: number | null = null;

    if (explicitFillRatio !== undefined) {
      if (!Number.isFinite(explicitFillRatio) || explicitFillRatio < 0 || explicitFillRatio > 1) {
        throw new Error(`Invalid explicit takerFillRatio: ${explicitFillRatio}`);
      }
      fillRatio = explicitFillRatio;
      spread = this.applyFillRatioAdjustment(spread, fillRatio);
    } else {
      const stats = this.getTakerFillStats(taker);
      fillRatio = stats.fillRatio;
      if (stats.fillRatio !== null) {
        if (
          stats.quotesIssued >= this.highFillMinQuotes &&
          stats.fillRatio >= this.highFillThreshold
        ) {
          spread -= this.highFillDiscountBps;
        } else if (
          stats.quotesIssued >= this.serialPingerMinQuotes &&
          stats.fillRatio < this.serialPingerThreshold
        ) {
          spread += this.computePingerSurcharge(stats.fillRatio);
        }
      }
    }

    const clamped = Math.max(this.minSpreadBps, Math.min(this.maxSpreadBps, spread));
    return { spreadBps: clamped, fillRatio };
  }

  computeUsdNotional(token: Address, amount: bigint): number {
    const key = getAddress(token).toLowerCase();
    const priceScaled = this.pricesScaled.get(key);
    const decimals = this.decimalsMap.get(key);
    if (priceScaled === undefined || decimals === undefined) {
      throw new UnsupportedAssetPairError(`Unsupported token for pricing: ${token}`);
    }
    const wholeTimesScale = (amount * priceScaled) / 10n ** BigInt(decimals);
    return Number(wholeTimesScale) / Number(PRICE_SCALE);
  }

  markGroupConsumed(makerToken: Address, groupId: bigint): void {
    this.consumedGroupIds.add(groupId);
    const bucket = this.getOrCreateBucket(makerToken);
    bucket.reservations = bucket.reservations.filter((r) => r.groupId !== groupId);
  }

  releaseQuoteReservation(makerToken: Address, rfqId: Hex): void {
    const bucket = this.getOrCreateBucket(makerToken);
    const target = rfqId.toLowerCase();
    bucket.reservations = bucket.reservations.filter((r) => r.rfqId.toLowerCase() !== target);
  }

  getActiveReservations(makerToken: Address): ActiveReservation[] {
    const bucket = this.getOrCreateBucket(makerToken);
    this.pruneBucket(bucket, this.now());
    return bucket.reservations.map((r) => ({ ...r }));
  }

  computeQuote(
    rfq: Pick<
      RfqPayload,
      'rfqId' | 'taker' | 'takerToken' | 'takerAmount' | 'makerToken' | 'deadline'
    >,
    takerFillRatio?: number,
    inventoryAvailable?: bigint,
  ): ComputedQuoteTerms {
    if (rfq.takerAmount <= 0n) {
      throw new UnsupportedAssetPairError('takerAmount must be positive');
    }

    const takerTokenKey = getAddress(rfq.takerToken).toLowerCase();
    const makerTokenKey = getAddress(rfq.makerToken).toLowerCase();
    if (takerTokenKey === makerTokenKey) {
      throw new UnsupportedAssetPairError('takerToken and makerToken must differ');
    }

    const takerPrice = this.pricesScaled.get(takerTokenKey);
    const takerDecimals = this.decimalsMap.get(takerTokenKey);
    const makerPrice = this.pricesScaled.get(makerTokenKey);
    const makerDecimals = this.decimalsMap.get(makerTokenKey);
    if (
      takerPrice === undefined ||
      takerDecimals === undefined ||
      makerPrice === undefined ||
      makerDecimals === undefined
    ) {
      throw new UnsupportedAssetPairError(
        `Unsupported asset pair: ${rfq.takerToken} -> ${rfq.makerToken}`,
      );
    }

    const nowMs = this.now();
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    if (rfq.deadline <= nowSec) {
      throw new RfqExpiredError(rfq.deadline, nowSec);
    }
    const remainingSec = Number(rfq.deadline - nowSec);
    const ttlSeconds = Math.max(
      1,
      Math.min(this.defaultTtlSeconds, remainingSec, PROTOCOL_CONSTANTS.maxQuoteTtlSeconds),
    );

    const { spreadBps, fillRatio } = this.computeEffectiveSpreadBps(rfq.taker, takerFillRatio);

    // midMakerAmount = (takerAmount * takerPrice * 10^makerDecimals) / (makerPrice * 10^takerDecimals)
    const numerator = rfq.takerAmount * takerPrice * 10n ** BigInt(makerDecimals);
    const denominator = makerPrice * 10n ** BigInt(takerDecimals);
    const midMakerAmount = numerator / denominator;
    const makerAmount = (midMakerAmount * (BPS_DENOMINATOR - BigInt(spreadBps))) / BPS_DENOMINATOR;

    if (makerAmount <= 0n) {
      throw new UnsupportedAssetPairError('Calculated makerAmount rounded to zero');
    }

    if (inventoryAvailable !== undefined && makerAmount > inventoryAvailable) {
      throw new InsufficientInventoryError(rfq.makerToken, makerAmount, inventoryAvailable);
    }

    const expiresAtMs = nowMs + ttlSeconds * 1000;
    const inventoryGroupId = this.allocateInventoryGroup(
      rfq.makerToken,
      rfq.rfqId,
      makerAmount,
      expiresAtMs,
      nowMs,
      inventoryAvailable,
    );

    return {
      makerAmount,
      ttlSeconds,
      inventoryGroupId,
      effectiveSpreadBps: spreadBps,
      takerFillRatio: fillRatio,
    };
  }

  private applyFillRatioAdjustment(baseSpread: number, fillRatio: number): number {
    if (fillRatio >= this.highFillThreshold) {
      return baseSpread - this.highFillDiscountBps;
    }
    if (fillRatio < this.serialPingerThreshold) {
      return baseSpread + this.computePingerSurcharge(fillRatio);
    }
    return baseSpread;
  }

  private computePingerSurcharge(fillRatio: number): number {
    if (this.serialPingerThreshold <= 0) return this.maxPingerSurchargeBps;
    const ratioGap = Math.max(0, Math.min(1, (this.serialPingerThreshold - fillRatio) / this.serialPingerThreshold));
    return Math.round(
      this.minPingerSurchargeBps + ratioGap * (this.maxPingerSurchargeBps - this.minPingerSurchargeBps),
    );
  }

  private getOrCreateBucket(makerToken: Address): TokenInventoryBucket {
    const key = getAddress(makerToken).toLowerCase();
    let bucket = this.inventoryBuckets.get(key);
    if (!bucket) {
      bucket = {
        reservations: [],
      };
      this.inventoryBuckets.set(key, bucket);
    }
    return bucket;
  }

  private pruneBucket(bucket: TokenInventoryBucket, nowMs: number): void {
    bucket.reservations = bucket.reservations.filter(
      (r) => r.expiresAtMs > nowMs && !this.consumedGroupIds.has(r.groupId),
    );
  }

  private allocateInventoryGroup(
    makerToken: Address,
    rfqId: Hex,
    makerAmount: bigint,
    expiresAtMs: number,
    nowMs: number,
    inventoryAvailable?: bigint,
  ): bigint {
    const bucket = this.getOrCreateBucket(makerToken);
    this.pruneBucket(bucket, nowMs);

    const rfqKey = rfqId.toLowerCase();
    const existingForRfq = bucket.reservations.find((r) => r.rfqId.toLowerCase() === rfqKey);
    if (existingForRfq) {
      existingForRfq.amount = makerAmount;
      existingForRfq.expiresAtMs = expiresAtMs;
      return existingForRfq.groupId;
    }

    if (inventoryAvailable === undefined || bucket.reservations.length === 0) {
      const groupId = this.nextGroupId++;
      bucket.reservations.push({ rfqId, amount: makerAmount, expiresAtMs, groupId });
      return groupId;
    }

    // Group active reservations by inventoryGroupId: at most one fill per groupId can settle on-chain.
    const groupMaxMap = new Map<bigint, bigint>();
    const groupOrder: bigint[] = [];
    for (const res of bucket.reservations) {
      const prevMax = groupMaxMap.get(res.groupId);
      if (prevMax === undefined) {
        groupMaxMap.set(res.groupId, res.amount);
        groupOrder.push(res.groupId);
      } else if (res.amount > prevMax) {
        groupMaxMap.set(res.groupId, res.amount);
      }
    }

    let totalWorstCaseExposure = 0n;
    for (const amt of groupMaxMap.values()) {
      totalWorstCaseExposure += amt;
    }

    if (totalWorstCaseExposure + makerAmount <= inventoryAvailable) {
      const groupId = this.nextGroupId++;
      bucket.reservations.push({ rfqId, amount: makerAmount, expiresAtMs, groupId });
      return groupId;
    }

    // Shared-inventory contention: reuse an active groupId (most recent first) if worst-case liability stays <= available.
    for (let i = groupOrder.length - 1; i >= 0; i--) {
      const candidateGroupId = groupOrder[i];
      const candidateMax = groupMaxMap.get(candidateGroupId)!;
      const newGroupMax = makerAmount > candidateMax ? makerAmount : candidateMax;
      const newTotalExposure = totalWorstCaseExposure - candidateMax + newGroupMax;
      if (newTotalExposure <= inventoryAvailable) {
        bucket.reservations.push({
          rfqId,
          amount: makerAmount,
          expiresAtMs,
          groupId: candidateGroupId,
        });
        return candidateGroupId;
      }
    }

    throw new InsufficientInventoryError(
      makerToken,
      totalWorstCaseExposure + makerAmount,
      inventoryAvailable,
    );
  }
}
