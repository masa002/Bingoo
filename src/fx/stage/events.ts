import './events.css'
import { bgm, sfx } from '../../audio'
import { GOLD, Particles } from '../particles'
import { Timeline, el, prefersReducedMotion } from '../runtime'
import { STAGE_H, STAGE_W } from '../theme'

// 大画面の特別なイベント（1920×1080 の大画面全体に重ねる）。演出が終わったら自分で片付けてから解決する。
//   playFinalBall   「この 1 球で景品がなくなる！」の予告（約 3.7 秒）
// 重なり順はイベントの層が z-index 42、粒子の canvas が 60。
// 時間はすべて Timeline で進める（speed で縮む）。host が画面から外されたら、その場で片付けて解決する。
// 山場では BGM を下げ（bgm.duck）、終わったら戻す。

interface StageEventBase {
  speed?: number
}

// ---- 共通の部品 ------------------------------------------------------------------

// 取り消されたときに、演出の途中から抜けるための印
const CANCELLED = Symbol('cancelled')

const fmt = (n: number): string => n.toLocaleString('ja-JP')
const count = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0)

// 付けたクラスの transition が必ず効くように、いったん配置を確定させてから付ける
function on(node: Element, cls = 'on'): void {
  void node.getBoundingClientRect()
  node.classList.add(cls)
}

// 1 つの演出の舞台。層・時間・粒子・揺れをまとめて持ち、最後に全部片付ける
class Scene {
  readonly tl: Timeline
  readonly root: HTMLElement
  readonly dim: HTMLElement
  readonly body: HTMLElement // 揺らす層（暗転は揺らさない）
  readonly rm = prefersReducedMotion()
  private now = 0 // 演出上の現在時刻（ms）
  private fx: Particles | null = null
  private canvas: HTMLCanvasElement | null = null
  private readonly attached: boolean

  constructor(
    readonly host: HTMLElement,
    name: string,
    z: number,
    speed: number,
  ) {
    this.tl = new Timeline(Number.isFinite(speed) && speed > 0 ? speed : 1)
    this.attached = host.isConnected
    this.root = el('div', `fxe fxe-${name}${this.rm ? ' fxe-rm' : ''}`)
    this.root.style.zIndex = String(z)
    this.timeVars(this.root)
    this.dim = el('div', 'fxe-dim')
    this.body = el('div', 'fxe-body')
    this.root.append(this.dim, this.body)
    host.append(this.root)
  }

  // CSS の時間の単位。繰り返す光は、速度を上げても 1 秒に 3 回を超えない周期にとどめる
  private timeVars(node: HTMLElement): void {
    const { tl } = this
    node.style.setProperty('--u', `${tl.ms(1000)}ms`)
    node.style.setProperty('--pulse', `${Math.max(700, tl.ms(1400))}ms`)
  }

  // 演出の始まりから t ms の時刻まで待つ。取り消されたら（host が外されたときも）CANCELLED を投げて抜ける
  async until(t: number): Promise<void> {
    if (t > this.now) {
      await this.tl.wait(t - this.now)
      this.now = t
    }
    if (this.attached && !this.host.isConnected) this.tl.cancel()
    if (this.tl.cancelled) throw CANCELLED
  }

  // 演出の始まりから t ms の時刻に fn を呼ぶ（待たない）
  at(t: number, fn: () => void): void {
    this.tl.at(t - this.now, fn)
  }

  add(cls: string, html = '', parent: HTMLElement = this.body): HTMLElement {
    const node = el('div', cls, html)
    parent.append(node)
    return node
  }

  // 暗転（明るさを下げるだけなので、動きを減らす設定でもなめらかに変える）
  dimTo(opacity: number, ms: number): void {
    void this.dim.getBoundingClientRect()
    this.dim.style.transition = `opacity ${this.tl.ms(ms)}ms ease`
    this.dim.style.opacity = String(opacity)
  }

  // 粒子の canvas（z-index 60、いちばん手前）。動きを減らす設定のときは出さない
  particles(): Particles | null {
    if (this.rm) return null
    if (!this.fx) {
      const c = el('canvas', 'fxe-canvas')
      c.width = STAGE_W
      c.height = STAGE_H
      this.timeVars(c)
      this.host.append(c)
      this.canvas = c
      this.fx = new Particles(c)
      this.fx.speed = this.tl.speed
    }
    return this.fx
  }

  // 揺れ（金のときだけ使う。8px 以内、300ms 以内）
  shake(px: number, ms: number): void {
    if (this.rm) return
    const a = Math.min(8, px)
    const frames = [0, a, -a * 0.8, a * 0.55, -a * 0.3, 0].map((x, i) => ({
      transform: `translate(${x}px, ${(i % 2 ? -0.4 : 0.3) * x}px)`,
    }))
    this.body.animate(frames, { duration: Math.min(300, this.tl.ms(ms)), easing: 'linear' })
  }

  // 全体をふわっと消す（片付けは dispose）
  out(): void {
    this.root.classList.add('fxe-out')
    this.canvas?.classList.add('fxe-out')
  }

  dispose(): void {
    this.tl.cancel()
    this.fx?.clear()
    this.canvas?.remove()
    this.root.remove()
  }
}

// 演出を 1 つ流す。最後まで流れても途中で取り消されても、必ず片付けて BGM を戻してから解決する
async function run(host: HTMLElement, name: string, z: number, o: StageEventBase, body: (s: Scene) => Promise<void>): Promise<void> {
  const s = new Scene(host, name, z, o.speed ?? 1)
  bgm.duck(true)
  try {
    await body(s)
  } catch (err) {
    if (err !== CANCELLED) throw err
  } finally {
    s.dispose()
    bgm.duck(false)
  }
}

// ---- 「この 1 球で景品がなくなる！」 -----------------------------------------------

// 「この 1 球で景品がなくなる！」の予告（抽選を始める前に出す）。
// 警報のような高まりを、赤の点滅ではなく金と白のゆっくりした脈動で作る
export async function playFinalBall(host: HTMLElement, o: StageEventBase & { prizesLeft: number }): Promise<void> {
  const left = count(o.prizesLeft)
  await run(host, 'final', 42, o, async (s) => {
    const fx = s.particles()
    // 流れる文字と光の振れは、速度を上げても速くなりすぎないようにする
    s.root.style.setProperty('--marq', `${Math.max(6000, s.tl.ms(12000))}ms`)
    s.root.style.setProperty('--sweep', `${Math.max(1000, s.tl.ms(1600))}ms`)
    const text = `★ この 1 球で景品がなくなる ★ 景品 残り ${fmt(left)} 個 `.repeat(4)
    const band = (pos: string): HTMLElement =>
      s.add(`fxe-f-band ${pos}`, `<div class="fxe-f-track"><span>${text}</span><span>${text}</span></div>`)
    // 残りが 10 個までなら、景品の箱も並べる
    const gifts =
      left > 0 && left <= 10
        ? `<span class="fxe-f-gifts">${Array.from({ length: left }, (_, i) => `<i class="fxe-f-gift" style="--k:${i}"></i>`).join('')}</span>`
        : ''

    const halo = s.add('fxe-f-halo')
    const beams = [s.add('fxe-f-beam l'), s.add('fxe-f-beam r')]
    const bands = [band('top'), band('bottom')]
    const center = s.add(
      'fxe-f-center',
      `<div class="fxe-f-pre">この 1 球で</div>
       <div class="fxe-f-main" data-text="景品がなくなる！"><b>景品がなくなる！</b></div>
       <div><div class="fxe-f-left">残り <b>${fmt(left)}</b> 個${gifts}</div></div>`,
    )
    const main = center.querySelector<HTMLElement>('.fxe-f-main')!

    sfx.finalBall()
    s.dimTo(0.45, 400)
    for (const b of bands) on(b)
    await s.until(200)
    on(halo)
    for (const b of beams) on(b)
    await s.until(450)
    on(center.querySelector('.fxe-f-pre')!)
    await s.until(850)
    on(main)
    // 文字が着地した瞬間（金なので揺れてよい）
    s.at(1100, () => {
      s.shake(5, 240)
      fx?.burst(960, 470, { count: 140, colors: GOLD, speed: 14, shape: 'spark', gravity: 0.15, life: 55 })
    })
    await s.until(1300)
    main.classList.add('pulse')
    on(center.querySelector('.fxe-f-left')!)
    // 金の粒が下から立ちのぼり続けて、緊張を高める
    for (let t = 1300; t < 3100; t += 450) s.at(t, () => fx?.rise(36, GOLD, 120, 1800, 1000))
    await s.until(3250)
    s.out()
    await s.until(3750)
  })
}
