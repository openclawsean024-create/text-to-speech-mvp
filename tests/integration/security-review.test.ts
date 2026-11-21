/**
 * 2026-11-22 審查後的安全修正回歸測試（子代理安全審查 findings）。
 */
import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import { POST as keysPost } from '@/app/api/v1/keys/route'
import { GET as lexGet, POST as lexPost } from '@/app/api/lexicon/route'
import { buildOrchestrator, isValidAzureRegion } from '@/lib/tts/synthesis'
import { resolveIdentity, isDemoModeAllowed } from '@/lib/identity'
import { resolveServerPlan } from '@/lib/billing/plans'
import { cancelUserSubscription, storeUserSubscription } from '@/lib/subscriptions'
import { normalizeEntry, LexiconValidationError } from '@/lib/lexicon'
import { fetchCalls, signInAs, unconfigureClerk } from '../helpers/auth'
import { getRequest, jsonRequest, uniqueUser } from '../helpers/http'

const env = process.env as Record<string, string | undefined>

describe('AC-003 Azure region 不能把伺服器金鑰送到任意主機', () => {
  function capture() {
    const seen: Array<{ region?: string; apiKey?: string }> = []
    const fn = async (o: { region?: string; apiKey?: string }) => {
      seen.push({ region: o.region, apiKey: o.apiKey })
      return { buffer: Buffer.from([0]), mimeType: 'audio/mpeg' }
    }
    return { seen, fn }
  }
  const opts = { text: '測試', voice: { id: 'zh-TW' }, speed: 1 }

  it('AC-003 region 格式驗證', () => {
    expect(isValidAzureRegion('eastasia')).toBe(true)
    for (const bad of ['attacker.example/a#', 'east asia', 'EASTASIA', '', null, 'a.b']) expect(isValidAzureRegion(bad)).toBe(false)
  })

  it('AC-003 使用伺服器金鑰時忽略用戶端 region；BYOK 只接受合法 region', async () => {
    env.NODE_ENV = 'development'
    delete env.TTS_PROVIDER
    env.AZURE_SPEECH_KEY = 'placeholder-server-key'
    env.AZURE_SPEECH_REGION = 'eastasia'

    const a = capture()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await buildOrchestrator({ engine: 'azure', region: 'attacker.example/a#', synthesizeFn: a.fn as any }).synthesize(opts as any)
    expect(a.seen[0]).toEqual({ region: 'eastasia', apiKey: 'placeholder-server-key' })

    const b = capture()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await buildOrchestrator({ engine: 'azure', region: 'japaneast', apiKey: 'byok-placeholder', synthesizeFn: b.fn as any }).synthesize(opts as any)
    expect(b.seen[0].region).toBe('japaneast')

    const c = capture()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await buildOrchestrator({ engine: 'azure', region: 'evil.example/', apiKey: 'byok-placeholder', synthesizeFn: c.fn as any }).synthesize(opts as any)
    expect(c.seen[0].region).toBe('eastasia')
  })
})

describe('AC-003 測試隔離也涵蓋 OpenAI SDK（node-fetch）', () => {
  it('AC-003 OpenAI SDK 的請求被攔下並記錄，不會連網', async () => {
    const OpenAI = createRequire(import.meta.url)('openai') as new (o: object) => {
      audio: { speech: { create(o: object): Promise<unknown> } }
    }
    const client = new OpenAI({ apiKey: 'placeholder-not-a-real-key', maxRetries: 0 })
    await expect(client.audio.speech.create({ model: 'gpt-4o-mini-tts', voice: 'nova', input: 'x' })).rejects.toThrow()
    expect(fetchCalls().some((u) => u.includes('api.openai.com'))).toBe(true)
  })
})

describe('AC-008 API key 等級不得超過擁有者目前的訂閱', () => {
  it('AC-008 訂閱取消後，舊的 creator 金鑰只剩 free 方案', async () => {
    const owner = uniqueUser('keyowner')
    signInAs(owner)
    await storeUserSubscription(owner, 'creator', { lastOrderNo: 'TEST-ORDER-KEY' })
    const created = await keysPost(jsonRequest('/api/v1/keys', { tier: 'creator' }))
    expect(created.status).toBe(201)
    const { api_key } = await created.json()

    const req = getRequest('/api/audiobook', { authorization: `Bearer ${api_key}` })
    const before = await resolveIdentity(req, { allowApiKey: true })
    expect(before).toMatchObject({ kind: 'apiKey', tier: 'creator' })
    expect((await resolveServerPlan(before)).id).toBe('creator')

    await cancelUserSubscription(owner)
    const after = await resolveIdentity(req, { allowApiKey: true })
    expect(after).toMatchObject({ kind: 'apiKey', tier: 'free' })
    expect((await resolveServerPlan(after)).id).toBe('free')
  })

  it('AC-008 每位使用者最多 5 把有效金鑰（避免多建金鑰放大後製額度）', async () => {
    signInAs(uniqueUser('keyhoarder'))
    for (let i = 0; i < 5; i++) expect((await keysPost(jsonRequest('/api/v1/keys', {}))).status).toBe(201)
    const sixth = await keysPost(jsonRequest('/api/v1/keys', {}))
    expect(sixth.status).toBe(409)
    expect((await sixth.json()).code).toBe('KEY_LIMIT')
  })
})

describe('AC-007 正式環境不得退回共用 demo 身分', () => {
  it('AC-007 NODE_ENV／VERCEL_ENV=production 且未設定 Clerk 時一律匿名（401）；ALLOW_DEMO_MODE=1 可明確開啟', async () => {
    unconfigureClerk()
    try {
      env.NODE_ENV = 'production'
      expect(isDemoModeAllowed()).toBe(false)
      expect((await resolveIdentity(getRequest('/api/lexicon'))).kind).toBe('anonymous')
      expect((await lexGet(getRequest('/api/lexicon'))).status).toBe(401)
      expect((await keysPost(jsonRequest('/api/v1/keys', {}))).status).toBe(401)

      env.NODE_ENV = 'test'
      env.VERCEL_ENV = 'production'
      expect(isDemoModeAllowed()).toBe(false)

      env.ALLOW_DEMO_MODE = '1'
      expect(isDemoModeAllowed()).toBe(true)
      expect((await resolveIdentity(getRequest('/api/lexicon'))).kind).toBe('demo')
    } finally {
      env.NODE_ENV = 'test'
      delete env.VERCEL_ENV
      delete env.ALLOW_DEMO_MODE
    }
  })
})

describe('AC-006 詞庫不能被用來放大合成量', () => {
  it('AC-006 替代讀法最多為原詞長度的 4 倍', async () => {
    expect(() => normalizeEntry({ term: 'a', replacement: 'x'.repeat(100) })).toThrow(LexiconValidationError)
    expect(() => normalizeEntry({ term: 'a', replacement: 'abcde' })).toThrow(/4 倍/)
    expect(normalizeEntry({ term: 'a', replacement: 'abcd' }).replacement).toBe('abcd')
    signInAs(uniqueUser('amplifier'))
    expect((await lexPost(jsonRequest('/api/lexicon', { entries: [{ term: 'a', replacement: '很長'.repeat(40) }] }))).status).toBe(400)
  })
})

describe('AC-004 有聲書：解析前先做便宜的檢查', () => {
  it('AC-004 非測試模式直接 503；額度用完直接 402，都不會讀取與解析檔案', async () => {
    const { POST: audiobookPost } = await import('@/app/api/audiobook/route')
    const { reserveChars } = await import('@/lib/billing/usage')
    const { getPlanOrFree } = await import('@/lib/billing/plans')
    const { uploadRequest } = await import('../helpers/http')

    const userId = uniqueUser('bookdos')
    signInAs(userId)
    const free = getPlanOrFree('free')
    expect((await reserveChars(userId, getPlanOrFree('custom'), free.monthlyCharLimit as number)).ok).toBe(true)
    // 無效的檔案內容：若真的被解析會回 4xx 的檔案錯誤，而不是 402
    const exhausted = await audiobookPost(uploadRequest('/api/audiobook', { rightsConfirmed: 'true' }, { name: 'x.pdf', content: 'not a pdf' }))
    expect(exhausted.status).toBe(402)

    env.NODE_ENV = 'development'
    delete env.TTS_PROVIDER
    const notMock = await audiobookPost(uploadRequest('/api/audiobook', { rightsConfirmed: 'true' }, { name: 'x.pdf', content: 'not a pdf' }))
    expect(notMock.status).toBe(503)
    expect((await notMock.json()).code).toBe('AUDIOBOOK_MOCK_ONLY')
  })
})
