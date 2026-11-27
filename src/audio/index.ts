import { bgm } from './bgm'
import { engine } from './engine'
import { drawSfx } from './sfx-draw'
import { eventSfx } from './sfx-events'
import { oripaSfx } from './sfx-oripa'
import { spinSfx } from './sfx-spin'
import type { DrawSfx, EventSfx, OripaSfx, SpinSfx } from './types'

export type Sfx = DrawSfx & EventSfx & SpinSfx & OripaSfx

// 演出のコードはこの sfx と bgm だけを呼ぶ。実装は this に頼らない関数で書く（ここで合成するため）
export const sfx: Sfx = { ...drawSfx, ...eventSfx, ...spinSfx, ...oripaSfx }
export { bgm, engine }
export type { BgmScene } from './types'
