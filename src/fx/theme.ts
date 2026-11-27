// 演出の共通の型と色。演出の部品はゲームの処理にも通信にも依存しない（後で使い回すため）

export type { Tier } from '../core/show'
export { MY_TIER_WORD, TIER_NAME, TIER_QUIET, TIER_SHAPE } from '../core/show'
export type { MachineStyle } from '../core/show'
import type { Tier } from '../core/show'

// 段階の色: 青 緑 赤 金。虹（4）は単色ではなく RAINBOW のグラデーションで描く
export const TIER_COLOR: Readonly<Record<Tier, string>> = {
  0: '#3b82f6',
  1: '#22c55e',
  2: '#ef4444',
  3: '#f5c542',
  4: '#ffffff',
}

export const RAINBOW = ['#ff5a5a', '#ffb84d', '#fff15a', '#5aff8c', '#5ad2ff', '#a85aff'] as const
export const GOLD = ['#f5c542', '#ffe08a', '#fff4cc', '#d9a520'] as const

// CSS で虹を描くときのグラデーション（明るさは一定のまま、色だけを hue-rotate で回す）
// 虹の描き方は 2 つだけ: 玉は円すい（RAINBOW_CSS）、面（帯・文字・札）は横のグラデーション（RAINBOW_FACE_CSS）
export const RAINBOW_CSS =
  'conic-gradient(from 0deg, #ff5a5a, #ffb84d, #fff15a, #5aff8c, #5ad2ff, #a85aff, #ff5a5a)'
export const RAINBOW_FACE_CSS = 'linear-gradient(90deg, #ff5a5a, #ffb84d, #fff15a, #5aff8c, #5ad2ff, #a85aff)'

// 固定サイズで組んで、画面側で縮小表示する
export const STAGE_W = 1920
export const STAGE_H = 1080
export const PHONE_W = 390
export const PHONE_H = 844
