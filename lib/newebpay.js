/**
 * NewebPay (藍新) 訂閱金流整合
 *
 * M1 限制（GOAL「Out of scope」）：
 *   - **只允許測試模式**：一律指向測試端點 ccore.newebpay.com；設定 NEWEBPAY_MODE=production
 *     會直接拋錯。正式金流屬 M3，需 Sean 核准後才解除。
 *   - **不寫死價格**：金額取自方案設定（config/plans.json 或 BILLING_PLANS_JSON）。
 *     價格尚未決定（price: null）時無法建立結帳。
 *   - 尚未經沙箱端到端驗證（M2）。
 *
 * NewebPay MPG (Multi Payment Gateway) flow:
 *   1. Server creates TradeInfo (AES-CBC encrypted with HashKey/HashIV)
 *   2. Client posts encrypted TradeInfo to the MPG gateway
 *   3. NewebPay redirects user → 3D Secure / ATM / Credit Card
 *   4. User completes payment → NewebPay POSTs to ReturnURL + NotifyURL
 *   5. We decrypt + verify + update user tier
 *
 * This module implements the encryption + signature + tier resolution.
 * Webhook handling lives in /api/webhook/newebpay/route.ts.
 */

const crypto = require('node:crypto')
const planConfig = require('./billing/plan-config')

const NEWEBPAY_ENDPOINTS = {
  // 正式端點僅列出供 M3 參考；M1 的 getEnv() 永遠不會回傳它。
  production: 'https://core.newebpay.com',
  test: 'https://ccore.newebpay.com',
}

/** NewebPay 只支援新台幣。 */
const NEWEBPAY_CURRENCY = 'TWD'

/**
 * 可透過 NewebPay 訂閱的方案。金額不寫死：`amount` 取自方案設定，尚未決定時為 null。
 */
function defineTier(planId, code) {
  return {
    code,
    tier: planId,
    get name() {
      return planConfig.getPlanOrFree(planId).name
    },
    get amount() {
      const plan = planConfig.findPlan(planId)
      if (!plan || !plan.price || plan.price.currency !== NEWEBPAY_CURRENCY) return null
      return plan.price.amount
    },
    get productDescription() {
      return `繁中 TTS 與有聲書工作台 — ${planConfig.getPlanOrFree(planId).name}（月訂閱）`
    },
  }
}

const NEWEBPAY_TIERS = {
  personal: defineTier('personal', 'PERSONAL'),
  creator: defineTier('creator', 'CREATOR'),
  business: defineTier('business', 'BUSINESS'),
}

/** M1 一律為測試模式；要求正式模式時拋錯。 */
function resolveMode() {
  const requested = (process.env.NEWEBPAY_MODE || 'test').toLowerCase()
  if (requested !== 'test') {
    throw new Error('NewebPay 在 M1 只允許測試模式（NEWEBPAY_MODE 必須為 test 或不設定）')
  }
  return 'test'
}

function getEnv() {
  const merchantId = process.env.NEWEBPAY_MERCHANT_ID || ''
  const hashKey = process.env.NEWEBPAY_HASH_KEY || ''
  const hashIV = process.env.NEWEBPAY_HASH_IV || ''
  const mode = resolveMode()
  return {
    merchantId,
    hashKey,
    hashIV,
    mode,
    endpoint: NEWEBPAY_ENDPOINTS[mode],
    returnUrl: process.env.NEWEBPAY_RETURN_URL || 'https://text-to-speech-mvp.vercel.app/billing/success',
    notifyUrl: process.env.NEWEBPAY_NOTIFY_URL || 'https://text-to-speech-mvp.vercel.app/api/webhook/newebpay',
    isProd: false,
  }
}

/**
 * NewebPay uses AES-256-CBC with PKCS7 padding.
 * Key/IV are 32/16 chars ASCII (not bytes); Node truncates to length.
 */
function aesEncrypt(plain, hashKey, hashIV) {
  const key = Buffer.from(hashKey, 'ascii').slice(0, 32)
  const iv = Buffer.from(hashIV, 'ascii').slice(0, 16)
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv)
  let encrypted = cipher.update(plain, 'utf8', 'hex')
  encrypted += cipher.final('hex')
  return encrypted
}

function aesDecrypt(cipherHex, hashKey, hashIV) {
  const key = Buffer.from(hashKey, 'ascii').slice(0, 32)
  const iv = Buffer.from(hashIV, 'ascii').slice(0, 16)
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv)
  let decrypted = decipher.update(cipherHex, 'hex', 'utf8')
  decrypted += decipher.final('utf8')
  return decrypted
}

/**
 * NewebPay MPG 2.0 的 TradeSha：SHA256("HashKey=<key>&<TradeInfo hex>&HashIV=<iv>").toUpperCase()
 * 結帳表單與 NotifyURL 都用它驗證 TradeInfo 未被竄改（先驗 TradeSha，再解密）。
 */
function tradeSha(tradeInfoHex, hashKey, hashIV) {
  return crypto
    .createHash('sha256')
    .update(`HashKey=${hashKey}&${tradeInfoHex}&HashIV=${hashIV}`)
    .digest('hex')
    .toUpperCase()
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8')
  const y = Buffer.from(String(b || ''), 'utf8')
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/** 依 http_build_query 規則編碼（值一律 URL encode，避免參數注入）。 */
function buildQuery(params) {
  return Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&')
}

const EMAIL_RE = /^[^\s@&=?#]+@[^\s@&=?#]+\.[^\s@&=?#]+$/

/**
 * @typedef {Object} CheckoutOptions
 * @property {string} tier
 * @property {string} userId
 * @property {string} [email]
 */
/**
 * 建立 MPG 結帳表單欄位。
 *   - TradeInfo = AES-256-CBC(http_build_query(交易參數))
 *   - TradeSha  = SHA256("HashKey=..&" + TradeInfo + "&HashIV=..")
 * 呼叫端必須把回傳的訂單（merchant_order_no、userId、tier、amount）存成待付款訂單，
 * NotifyURL 只接受伺服器端存在且金額相符的待付款訂單。
 *
 * @param {CheckoutOptions} opts
 */
function createCheckout(opts) {
  const { tier, userId, email } = opts
  const env = getEnv()
  if (!env.merchantId || !env.hashKey || !env.hashIV) {
    throw new Error('NewebPay credentials not configured (NEWEBPAY_MERCHANT_ID, NEWEBPAY_HASH_KEY, NEWEBPAY_HASH_IV)')
  }
  const cfg = NEWEBPAY_TIERS[tier]
  if (!cfg) throw new Error(`Unknown tier: ${tier}`)
  if (email && !EMAIL_RE.test(email)) {
    const err = new Error('Email 格式不正確')
    err.code = 'BAD_EMAIL'
    throw err
  }

  // 金額只來自伺服器端方案設定；尚未決定價格時不得建立訂單
  const amt = cfg.amount
  if (amt === null) {
    const err = new Error(`方案 ${tier} 的價格尚未設定（待定），無法建立結帳`)
    err.code = 'PRICE_NOT_CONFIGURED'
    throw err
  }

  const merchantOrderNo = `HTS${Date.now()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`

  const tradeInfoParams = {
    MerchantID: env.merchantId,
    RespondType: 'JSON',
    TimeStamp: Math.floor(Date.now() / 1000),
    Version: '2.0',
    MerchantOrderNo: merchantOrderNo,
    Amt: amt,
    ItemDesc: cfg.productDescription,
    Email: email || '',
    LoginType: '0',
    NotifyURL: env.notifyUrl,
    ReturnURL: env.returnUrl,
    ClientBackURL: env.returnUrl,
    Lang: 'zh-tw',
  }

  const tradeInfo = aesEncrypt(buildQuery(tradeInfoParams), env.hashKey, env.hashIV)

  return {
    endpoint: `${env.endpoint}/MPG/mpg_gateway`,
    method: 'POST',
    fields: {
      MerchantID: env.merchantId,
      TradeInfo: tradeInfo,
      TradeSha: tradeSha(tradeInfo, env.hashKey, env.hashIV),
      Version: '2.0',
    },
    merchant_order_no: merchantOrderNo,
    amount: amt,
    tier: cfg.tier,
    user_id: userId,
    is_production: env.isProd,
  }
}

/**
 * 驗證並解密 NotifyURL 內容。
 *
 * 先以 TradeSha（timing-safe）驗證 TradeInfo，通過後才解密，所以無法把端點當成
 * padding oracle：TradeSha 不符與解密失敗回傳同一個 null。
 *
 * 回傳 { status, merchantId, orderNo, amount, tradeNo, paymentType } 或 null。
 * NewebPay（RespondType=JSON）解密後為 {"Status":"SUCCESS","Message":"..","Result":{...}}。
 */
function verifyAndParseNotify(tradeInfoHex, providedSha) {
  const env = getEnv()
  if (!env.hashKey || !env.hashIV) return null
  if (!tradeInfoHex || !/^[0-9a-fA-F]+$/.test(tradeInfoHex)) return null
  if (!safeEqual(tradeSha(tradeInfoHex, env.hashKey, env.hashIV), String(providedSha || '').toUpperCase())) return null

  let plain
  try {
    plain = aesDecrypt(tradeInfoHex, env.hashKey, env.hashIV)
  } catch {
    return null
  }
  let data
  try {
    data = JSON.parse(plain)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const result = data.Result && typeof data.Result === 'object' ? data.Result : {}
  return {
    status: typeof data.Status === 'string' ? data.Status : '',
    merchantId: String(result.MerchantID || ''),
    orderNo: String(result.MerchantOrderNo || ''),
    amount: Number(result.Amt),
    tradeNo: String(result.TradeNo || ''),
    paymentType: String(result.PaymentType || 'unknown'),
  }
}

/**
 * 可安全寫入 log 的交易摘要：只含狀態、訂單號與金額。
 * 不含 Email、卡號片段、付款人資訊、銀行授權碼等個資，也不輸出整筆解密內容。
 */
function summarizeTradeForLog(trade) {
  const t = trade || {}
  return {
    status: String(t.status || ''),
    orderNo: String(t.orderNo || ''),
    amount: Number.isFinite(t.amount) ? t.amount : 0,
  }
}

module.exports = {
  NEWEBPAY_TIERS,
  createCheckout,
  verifyAndParseNotify,
  summarizeTradeForLog,
  tradeSha,
  NEWEBPAY_CURRENCY,
  aesEncrypt,
  aesDecrypt,
  getMerchantId: () => getEnv().merchantId,
}
