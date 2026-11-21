import { describe, it, expect, vi } from 'vitest'
import newebpay from '@/lib/newebpay'
import { POST as notifyPost } from '@/app/api/webhook/newebpay/route'
import { POST as checkoutPost, GET as checkoutGet } from '@/app/api/billing/checkout/route'
import { getUserSubscription } from '@/lib/subscriptions'
import { signInAs } from '../helpers/auth'
import { jsonRequest, uniqueUser } from '../helpers/http'

// 明顯的假金鑰（長度符合 AES-256-CBC：key 32、iv 16），不是任何真實商店的憑證。
const FAKE_HASH_KEY = 'fake-hash-key-for-tests-00000000'
const FAKE_HASH_IV = 'fake-iv-tests-00'

function useFakeMerchant() {
  process.env.NEWEBPAY_MERCHANT_ID = 'MS-TEST-000000'
  process.env.NEWEBPAY_HASH_KEY = FAKE_HASH_KEY
  process.env.NEWEBPAY_HASH_IV = FAKE_HASH_IV
}

/** 用測試價格覆寫方案設定（僅供測試；正式價格尚未決定）。 */
function useTestPrices() {
  process.env.BILLING_PLANS_JSON = JSON.stringify({
    plans: [
      { id: 'free', name: '免費版', paid: false, monthlyCharLimit: 1000, lexiconEntryLimit: 5, price: null },
      { id: 'personal', name: '個人版', paid: true, monthlyCharLimit: 5000, lexiconEntryLimit: 10, price: { amount: 123, currency: 'TWD' } },
      { id: 'creator', name: '創作者版', paid: true, monthlyCharLimit: 9000, lexiconEntryLimit: 20, price: { amount: 456, currency: 'TWD' } },
      { id: 'business', name: '企業版', paid: true, monthlyCharLimit: 20000, lexiconEntryLimit: 30, price: { amount: 7, currency: 'USD' } },
    ],
  })
}

const SENSITIVE = {
  Email: 'payer@example.com',
  Card6No: '400022',
  Card4No: '1111',
  PayerAccount5Code: '54321',
  Auth: 'AUTH-930637',
  IP: '198.51.100.23',
}

/** 依 NewebPay MPG 2.0（RespondType=JSON）格式產生 NotifyURL 內容。 */
function notifyPayload(result: Record<string, string | number>, status: string | null = 'SUCCESS') {
  // status 為 null 時，解密內容不帶 Status 欄位
  const data: Record<string, unknown> = { Message: '授權成功', Result: { MerchantID: 'MS-TEST-000000', TradeNo: 'T0001', PaymentType: 'CREDIT', ...result } }
  if (status !== null) data.Status = status
  const TradeInfo = newebpay.aesEncrypt(JSON.stringify(data), FAKE_HASH_KEY, FAKE_HASH_IV)
  return { Status: 'SUCCESS', MerchantID: 'MS-TEST-000000', Version: '2.0', TradeInfo, TradeSha: newebpay.tradeSha(TradeInfo, FAKE_HASH_KEY, FAKE_HASH_IV) }
}

/** 以使用者身分建立 creator 結帳（測試價格 456），回傳伺服器端訂單號。 */
async function checkoutAs(userId: string, tier = 'creator') {
  signInAs(userId)
  const res = await checkoutPost(jsonRequest('/api/billing/checkout', { tier }))
  expect(res.status).toBe(200)
  return (await res.json()) as { merchant_order_no: string; amount: number; fields: Record<string, string> }
}

const notify = (payload: Record<string, unknown>) => notifyPost(jsonRequest('/api/webhook/newebpay', payload))

function captureLogs() {
  const calls: string[] = []
  const record = (...args: unknown[]) => {
    calls.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
  }
  vi.spyOn(console, 'log').mockImplementation(record)
  vi.spyOn(console, 'warn').mockImplementation(record)
  vi.spyOn(console, 'error').mockImplementation(record)
  vi.spyOn(console, 'info').mockImplementation(record)
  return calls
}

describe('NewebPay 安全（FR-017；GOAL 範圍：僅測試模式、不寫死價格）', () => {
  it('FR-017 通知處理不把解密後的完整交易（含個資）寫進 log', async () => {
    useFakeMerchant()
    useTestPrices()
    const userId = uniqueUser('payer')
    const order = await checkoutAs(userId)
    const logs = captureLogs()

    const res = await notify(notifyPayload({ MerchantOrderNo: order.merchant_order_no, Amt: 456, ...SENSITIVE }))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('OK')
    expect((await getUserSubscription(userId))?.tier).toBe('creator')

    const all = logs.join('\n')
    expect(all).toContain(order.merchant_order_no) // 訂單號可記錄，供對帳
    for (const value of Object.values(SENSITIVE)) expect(all, `log 不得包含 ${value}`).not.toContain(value)
    expect(all).not.toContain(userId)
    expect(all).not.toContain('Decrypted')
  })

  it('FR-017 伺服器端不存在的訂單被拒，log 不含個資', async () => {
    useFakeMerchant()
    useTestPrices()
    const logs = captureLogs()
    const res = await notify(notifyPayload({ MerchantOrderNo: 'HTS-UNKNOWN', Amt: 456, ...SENSITIVE }))
    expect(res.status).toBe(400)
    for (const value of Object.values(SENSITIVE)) expect(logs.join('\n')).not.toContain(value)
  })

  it('FR-017 TradeSha 不符或缺少即拒絕；解密失敗與驗章失敗回應相同（無 padding oracle）', async () => {
    useFakeMerchant()
    useTestPrices()
    captureLogs()
    const userId = uniqueUser('forged')
    const order = await checkoutAs(userId)
    signInAs(uniqueUser('other'))

    const good = notifyPayload({ MerchantOrderNo: order.merchant_order_no, Amt: 456 })
    const badSha = await notify({ ...good, TradeSha: '0'.repeat(64) })
    const noSha = await notify({ TradeInfo: good.TradeInfo })
    // 有效 TradeSha、但內容無法解密（亂碼密文）
    const garbage = 'ab'.repeat(32)
    const badCipher = await notify({ TradeInfo: garbage, TradeSha: newebpay.tradeSha(garbage, FAKE_HASH_KEY, FAKE_HASH_IV) })
    for (const res of [badSha, noSha, badCipher]) {
      expect(res.status).toBe(400)
      expect(await res.text()).toBe('INVALID')
    }
    expect(await getUserSubscription(userId)).toBeNull()
  })

  it('FR-017 結帳表單拿到的 TradeInfo/TradeSha 不能拿來當付款成功通知', async () => {
    useFakeMerchant()
    useTestPrices()
    captureLogs()
    const userId = uniqueUser('replay-checkout')
    const order = await checkoutAs(userId)
    const res = await notify({ TradeInfo: order.fields.TradeInfo, TradeSha: order.fields.TradeSha })
    expect(res.status).toBe(400)
    expect(await getUserSubscription(userId)).toBeNull()
  })

  it('FR-017 內層沒有 Status 或非 SUCCESS 時不升級（不採信外層 Status）', async () => {
    useFakeMerchant()
    useTestPrices()
    captureLogs()
    const userId = uniqueUser('nostatus')
    const order = await checkoutAs(userId)
    expect((await notify(notifyPayload({ MerchantOrderNo: order.merchant_order_no, Amt: 456 }, null))).status).toBe(200)
    expect((await notify(notifyPayload({ MerchantOrderNo: order.merchant_order_no, Amt: 456 }, 'FAILED'))).status).toBe(200)
    expect(await getUserSubscription(userId)).toBeNull()
  })

  it('FR-017 通知金額或商店代號與訂單不符就不升級', async () => {
    useFakeMerchant()
    useTestPrices()
    captureLogs()
    const userId = uniqueUser('underpay')
    const order = await checkoutAs(userId)
    expect((await notify(notifyPayload({ MerchantOrderNo: order.merchant_order_no, Amt: 1 }))).status).toBe(400)
    expect((await notify(notifyPayload({ MerchantOrderNo: order.merchant_order_no, Amt: 456, MerchantID: 'MS-OTHER' }))).status).toBe(400)
    expect(await getUserSubscription(userId)).toBeNull()
  })

  it('FR-017 同一筆通知重送只處理一次，不會延長訂閱', async () => {
    useFakeMerchant()
    useTestPrices()
    captureLogs()
    const userId = uniqueUser('replay')
    const order = await checkoutAs(userId)
    const payload = notifyPayload({ MerchantOrderNo: order.merchant_order_no, Amt: 456 })
    expect(await (await notify(payload)).text()).toBe('OK')
    const first = await getUserSubscription(userId)
    await new Promise((r) => setTimeout(r, 5))
    expect(await (await notify(payload)).text()).toBe('OK')
    const second = await getUserSubscription(userId)
    expect(second?.startedAt).toBe(first?.startedAt)
    expect(second?.expiresAt).toBe(first?.expiresAt)
  })

  it('FR-017 Email 不合法（含 & 等參數注入字元）時拒絕結帳', async () => {
    useFakeMerchant()
    useTestPrices()
    signInAs(uniqueUser('buyer'))
    const res = await checkoutPost(jsonRequest('/api/billing/checkout', { tier: 'creator', email: 'a@b.co&Amt=1' }))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('BAD_EMAIL')
    const ok = await checkoutPost(jsonRequest('/api/billing/checkout', { tier: 'creator', email: 'buyer+tag@example.com' }))
    const decrypted = newebpay.aesDecrypt((await ok.json()).fields.TradeInfo, FAKE_HASH_KEY, FAKE_HASH_IV)
    expect(decrypted).toContain('Email=buyer%2Btag%40example.com')
    expect(decrypted.match(/(^|&)Amt=/g)).toHaveLength(1)
  })

  it('FR-017 M1 只能用測試模式：端點固定為 ccore（即使 NODE_ENV=production），正式模式直接拋錯', () => {
    useFakeMerchant()
    useTestPrices()
    const env = process.env as Record<string, string | undefined>

    const checkout = newebpay.createCheckout({ tier: 'personal', userId: 'demo-user-001' })
    expect(checkout.endpoint).toBe('https://ccore.newebpay.com/MPG/mpg_gateway')
    expect(checkout.is_production).toBe(false)

    env.NODE_ENV = 'production'
    const inProdRuntime = newebpay.createCheckout({ tier: 'personal', userId: 'demo-user-001' })
    expect(inProdRuntime.endpoint).toBe('https://ccore.newebpay.com/MPG/mpg_gateway')
    expect(inProdRuntime.endpoint).not.toContain('//core.newebpay.com')
    env.NODE_ENV = 'test'

    env.NEWEBPAY_MODE = 'production'
    expect(() => newebpay.createCheckout({ tier: 'personal', userId: 'demo-user-001' })).toThrow(/只允許測試模式/)
  })

  it('AC-005 價格不寫死：預設設定下價格為「待定」，無法建立結帳（503）', async () => {
    useFakeMerchant()
    signInAs(uniqueUser('buyer'))
    for (const tier of Object.values(newebpay.NEWEBPAY_TIERS)) expect(tier.amount).toBeNull()

    expect(() => newebpay.createCheckout({ tier: 'personal', userId: 'demo-user-001' })).toThrow(/價格尚未設定/)
    const res = await checkoutPost(jsonRequest('/api/billing/checkout', { tier: 'creator' }))
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe('PRICE_NOT_CONFIGURED')

    const listing = await (await checkoutGet()).json()
    expect(listing.mode).toBe('test')
    expect(listing.tiers.creator).toMatchObject({ amount: null, price_configured: false })
  })

  it('AC-005 價格來自設定檔；用戶端無法指定金額；非 TWD 價格不能走 NewebPay', async () => {
    useFakeMerchant()
    useTestPrices()
    signInAs(uniqueUser('buyer'))

    const res = await checkoutPost(jsonRequest('/api/billing/checkout', { tier: 'creator', amount: 1, price: 1 }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.amount).toBe(456)
    expect(body.is_production).toBe(false)
    const decrypted = newebpay.aesDecrypt(body.fields.TradeInfo, FAKE_HASH_KEY, FAKE_HASH_IV)
    expect(decrypted).toContain('Amt=456')

    // business 在測試設定中是 USD → NewebPay 不可用
    expect(newebpay.NEWEBPAY_TIERS.business.amount).toBeNull()
    const usd = await checkoutPost(jsonRequest('/api/billing/checkout', { tier: 'business' }))
    expect(usd.status).toBe(503)
  })
})
