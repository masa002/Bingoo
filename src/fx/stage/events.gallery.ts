import { registerGallery } from '../gallery'
import { playFinalBall } from './events'

// 大画面の特別なイベントのギャラリー。後ろに大画面の配置（HUD・抽選機・結果・会場・番号の盤）を薄く描いて、
// 重ねたときの見え方も確かめられるようにする

const G = '大画面: イベント'

function backdrop(host: HTMLElement): HTMLElement {
  const boxes: readonly (readonly [string, number, number, number, number])[] = [
    ['HUD', 0, 0, 1920, 90],
    ['抽選機', 40, 90, 1200, 700],
    ['結果パネル', 1270, 110, 610, 390],
    ['会場ビュー', 1270, 520, 610, 260],
    ['番号の盤', 40, 800, 1840, 260],
  ]
  for (const [label, x, y, w, h] of boxes) {
    const box = document.createElement('div')
    box.textContent = label
    box.style.cssText =
      `position:absolute; left:${x}px; top:${y}px; width:${w}px; height:${h}px; box-sizing:border-box; padding:12px 18px;` +
      'border:2px solid rgba(138,147,184,.28); border-radius:18px; background:rgba(22,32,74,.35);' +
      'color:rgba(200,210,255,.45); font:800 28px system-ui, sans-serif'
    host.append(box)
  }
  return host
}

registerGallery(
  {
    id: 'stage-event-final',
    group: G,
    label: 'この 1 球で景品がなくなる！（残り 3 個）',
    screen: 'stage',
    play: (host, tl) => playFinalBall(backdrop(host), { speed: tl.speed, prizesLeft: 3 }),
  },
  {
    id: 'stage-event-final-many',
    group: G,
    label: 'この 1 球で景品がなくなる！（残り 14 個）',
    screen: 'stage',
    play: (host, tl) => playFinalBall(backdrop(host), { speed: tl.speed, prizesLeft: 14 }),
  },
)
