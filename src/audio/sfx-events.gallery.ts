import { registerGallery, type GalleryItem } from '../fx/gallery'
import type { Timeline } from '../fx/runtime'
import { TIER_NAME, type Tier } from '../fx/theme'
import { sfx } from './index'

// カード・リーチ・ビンゴと、手元のあおりの効果音をギャラリーに登録する（URL に ?gallery を付けて開く）。
// 単発の音はそのまま鳴らし、あおりは、本番に近い流れで続けて鳴らす

const CARD = '音: カード・ビンゴ'
const AORI = '音: あおり'

function item(id: string, group: string, label: string, play: GalleryItem['play']): GalleryItem {
  return { id: `sfx-ev-${id}`, group, label, screen: 'sound', play }
}

// 手元のあおり: 始まり → 高まり（4 回、だんだん詰まる）→ 成功／失敗
async function aoriFlow(tl: Timeline, tier: Tier, success: boolean): Promise<void> {
  sfx.aoriStart(tier)
  await tl.wait(tier === 4 ? 1500 : 900)
  for (let i = 0; i < 4; i++) {
    if (tl.cancelled) return
    sfx.aoriPulse(tier)
    await tl.wait(620 - i * 70)
  }
  if (tl.cancelled) return
  if (success) sfx.aoriSuccess(tier)
  else sfx.aoriFail()
  await tl.wait(2000)
}

const tiers: Tier[] = [0, 1, 2, 3, 4]

registerGallery(
  // カード・リーチ・ビンゴ
  item('stamp', CARD, '穴が開く', () => sfx.stamp()),
  item('stamp-run', CARD, '穴が続けて開く（5 回）', async (_host, tl) => {
    for (let i = 0; i < 5 && !tl.cancelled; i++) {
      sfx.stamp()
      await tl.wait(320)
    }
  }),
  item('reach-1', CARD, 'リーチ（1 本）', () => sfx.reach(1)),
  item('reach-2', CARD, 'ダブルリーチ（2 本）', () => sfx.reach(2)),
  item('bingo', CARD, 'ビンゴ', () => sfx.bingo()),

  // 手元のあおり
  ...tiers.map((t) => item(`aori-ok-${t}`, AORI, `あおり ${TIER_NAME[t]} → 成功`, (_host, tl) => aoriFlow(tl, t, true))),
  ...([1, 2, 3] as Tier[]).map((t) => item(`aori-ng-${t}`, AORI, `あおり ${TIER_NAME[t]} → 失敗`, (_host, tl) => aoriFlow(tl, t, false))),
  item('aori-fail', AORI, '失敗の音だけ', () => sfx.aoriFail()),
  item('aori-fail-3', AORI, '失敗の音を 3 回続けて（聞き飽きないか）', async (_host, tl) => {
    for (let i = 0; i < 3 && !tl.cancelled; i++) {
      sfx.aoriFail()
      await tl.wait(1500)
    }
  }),
  ...tiers.map((t) => item(`aori-start-${t}`, AORI, `始まりだけ（${TIER_NAME[t]}）`, () => sfx.aoriStart(t))),
)
