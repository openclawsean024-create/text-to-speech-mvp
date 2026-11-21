/**
 * 呼叫者身分解析（伺服器端）。
 *
 * 優先序：
 *   1. `Authorization: Bearer hms_…` 企業 API key（需 allowApiKey）。
 *   2. Clerk session（已設定 Clerk 時）。
 *   3. 未設定 Clerk（demo mode）→ 共用的 demo 使用者 `demo-user-001`（需 allowDemo）。
 *   4. 其餘為匿名。
 *
 * 注意：demo 使用者只存在於「未設定 Clerk」的部署，所有訪客共用同一身分與額度，
 * 資料只在記憶體後備；正式上線必須設定 Clerk（見 STATUS.md 待定案事項）。
 */

import { getClerkConfigured, safeAuth } from '@/lib/auth-helper'
import { extractBearer, findApiKey, type ApiKeyRecord, type Tier } from '@/lib/api-keys'
import { getEffectiveTier } from '@/lib/subscriptions'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planConfig = require('./billing/plan-config') as { planRank(id: string): number }

export const DEMO_USER_ID = 'demo-user-001'

export type Identity =
  | { kind: 'user'; userId: string }
  | { kind: 'demo'; userId: typeof DEMO_USER_ID }
  | { kind: 'apiKey'; apiKeyId: string; ownerId: string; tier: Tier; hashedKey: string }
  | { kind: 'anonymous'; reason: 'not-signed-in' | 'invalid-api-key' | 'demo-not-allowed' }

export interface ResolveOptions {
  /** 是否接受企業 API key（預設 false）。 */
  allowApiKey?: boolean
  /** 未設定 Clerk 時是否回退為 demo 使用者（預設 true）。 */
  allowDemo?: boolean
}

interface HeaderCarrier {
  headers: { get(name: string): string | null }
}

/**
 * demo mode（未設定 Clerk 時所有訪客共用 demo 使用者）只允許在非正式環境使用。
 * 正式環境（NODE_ENV 或 VERCEL_ENV 為 production）若 Clerk 設定缺漏，一律視為匿名（fail closed），
 * 除非明確設定 ALLOW_DEMO_MODE=1（例如本機 `pnpm start` 試跑）。
 */
export function isDemoModeAllowed(): boolean {
  if (process.env.ALLOW_DEMO_MODE === '1') return true
  return process.env.NODE_ENV !== 'production' && process.env.VERCEL_ENV !== 'production'
}

export async function resolveIdentity(req?: HeaderCarrier | null, opts: ResolveOptions = {}): Promise<Identity> {
  const { allowApiKey = false, allowDemo = true } = opts

  if (allowApiKey && req) {
    const bearer = extractBearer(req.headers.get('authorization'))
    if (bearer) {
      const record = await findApiKey(bearer)
      if (!record) return { kind: 'anonymous', reason: 'invalid-api-key' }
      return {
        kind: 'apiKey',
        apiKeyId: record.id,
        ownerId: record.ownerId,
        tier: await effectiveApiKeyTier(record),
        hashedKey: record.hashedKey,
      }
    }
  }

  if (getClerkConfigured()) {
    const { userId } = await safeAuth()
    if (userId) return { kind: 'user', userId }
    return { kind: 'anonymous', reason: 'not-signed-in' }
  }

  if (allowDemo && isDemoModeAllowed()) return { kind: 'demo', userId: DEMO_USER_ID }
  return { kind: 'anonymous', reason: 'demo-not-allowed' }
}

/**
 * API key 實際可用的等級：金鑰建立時核定的 tier 與擁有者「目前」有效訂閱取較低者。
 * 訂閱到期或降級後，舊金鑰不能繼續使用較高方案。
 */
export async function effectiveApiKeyTier(record: Pick<ApiKeyRecord, 'tier' | 'ownerId'>): Promise<Tier> {
  const ownerTier = (await getEffectiveTier(record.ownerId)) as Tier
  if (ownerTier === record.tier) return record.tier
  const keyRank = planConfig.planRank(record.tier)
  const ownerRank = planConfig.planRank(ownerTier)
  if (keyRank < 0 || ownerRank < 0) return 'free'
  return keyRank <= ownerRank ? record.tier : ownerTier
}

/** 計量與資料歸屬用的使用者 ID；匿名回傳 null。 */
export function identityUserId(identity: Identity): string | null {
  switch (identity.kind) {
    case 'user':
    case 'demo':
      return identity.userId
    case 'apiKey':
      return identity.ownerId
    default:
      return null
  }
}

export function isAuthenticated(identity: Identity): identity is Exclude<Identity, { kind: 'anonymous' }> {
  return identity.kind !== 'anonymous'
}
