/**
 * NewebPay 待付款訂單（伺服器端）。
 *
 * 結帳時記錄 orderNo → { userId, tier, amount }；NotifyURL 只接受這裡存在、金額相符、
 * 尚未處理過的訂單。用戶端拿到的 TradeInfo 無法改變升級對象、方案或金額，
 * 同一筆通知重送也不會再次延長訂閱。
 */
import { getStore } from '@/lib/kv-store'

export const ORDER_KEY_PREFIX = 'order:'
const ORDER_TTL_SECONDS = 7 * 86400

export interface PendingOrder {
  orderNo: string
  userId: string
  tier: string
  amount: number
  createdAt: number
}

export async function createPendingOrder(order: Omit<PendingOrder, 'createdAt'>): Promise<PendingOrder> {
  const record: PendingOrder = { ...order, createdAt: Date.now() }
  await getStore().set(`${ORDER_KEY_PREFIX}${order.orderNo}`, record, { ex: ORDER_TTL_SECONDS })
  return record
}

export async function getPendingOrder(orderNo: string): Promise<PendingOrder | null> {
  if (!orderNo) return null
  return getStore().get<PendingOrder>(`${ORDER_KEY_PREFIX}${orderNo}`)
}

/** 原子性地標記訂單已處理；第一次呼叫回傳 true，之後（重送／重放）回傳 false。 */
export async function markOrderPaid(orderNo: string): Promise<boolean> {
  const n = await getStore().incrby(`${ORDER_KEY_PREFIX}${orderNo}:paid`, 1, { ex: 400 * 86400 })
  return n === 1
}
