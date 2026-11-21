import { NextRequest, NextResponse } from 'next/server'
import { verifyAndParseNotify, summarizeTradeForLog, getMerchantId } from '@/lib/newebpay'
import { getPendingOrder, markOrderPaid } from '@/lib/billing/orders'
import { storeUserSubscription, type Subscription } from '@/lib/subscriptions'

export const dynamic = 'force-dynamic'

/**
 * NewebPay NotifyURL handler（M1：只限測試模式）。
 *
 * 1. 以 TradeSha 驗證 TradeInfo，通過後才解密（TradeSha 不符與解密失敗回同一個錯誤，不提供 padding oracle）。
 * 2. 只有解密內容中的 Status === 'SUCCESS' 才處理；外層表單的 Status 不採信。
 * 3. 只接受結帳時存在伺服器端的訂單，且商店代號、金額相符；升級對象與方案取自訂單，不取自通知內容。
 * 4. 同一訂單只處理一次（重送或重放回 OK 但不再延長訂閱）。
 *
 * Log 規則：只記錄 summarizeTradeForLog() 的狀態／訂單號／金額，不輸出解密內容或使用者 ID。
 */
const INVALID = () => new NextResponse('INVALID', { status: 400 })

export async function POST(req: NextRequest) {
  try {
    const ct = req.headers.get('content-type') || ''
    let tradeInfoHex = ''
    let sha = ''
    if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
      const formData = await req.formData()
      tradeInfoHex = String(formData.get('TradeInfo') || '')
      sha = String(formData.get('TradeSha') || '')
    } else {
      const body = await req.json().catch(() => ({}))
      tradeInfoHex = String(body.TradeInfo || '')
      sha = String(body.TradeSha || '')
    }

    const trade = verifyAndParseNotify(tradeInfoHex, sha)
    if (!trade) {
      console.warn('[newebpay] Notify rejected: invalid TradeInfo/TradeSha')
      return INVALID()
    }

    const summary = summarizeTradeForLog(trade)
    console.log('[newebpay] Notify received:', JSON.stringify(summary))

    if (trade.status !== 'SUCCESS') {
      console.log(`[newebpay] Non-success status for order=${summary.orderNo}`)
      return new NextResponse('OK')
    }

    const order = await getPendingOrder(trade.orderNo)
    if (!order || trade.merchantId !== getMerchantId() || trade.amount !== order.amount) {
      console.warn(`[newebpay] Notify does not match a pending order: order=${summary.orderNo}`)
      return new NextResponse('INVALID_ORDER', { status: 400 })
    }

    if (!(await markOrderPaid(order.orderNo))) {
      console.log(`[newebpay] Duplicate notify ignored: order=${summary.orderNo}`)
      return new NextResponse('OK')
    }

    await storeUserSubscription(order.userId, order.tier as Subscription['tier'], {
      paymentMethod: trade.paymentType,
      lastOrderNo: order.orderNo,
      totalPaid: order.amount,
      autoRenew: false,
    })
    console.log(`[newebpay] Subscription updated: order=${summary.orderNo} tier=${order.tier}`)
    return new NextResponse('OK')
  } catch (err: unknown) {
    console.error('[newebpay] Webhook error:', err instanceof Error ? err.message : 'unknown error')
    return new NextResponse('INTERNAL_ERROR', { status: 500 })
  }
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    handler: 'NewebPay NotifyURL',
    description: 'POST TradeInfo + TradeSha here (test mode only in M1). Returns "OK" on success.',
  })
}
